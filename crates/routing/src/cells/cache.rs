//! Bounded decoded cell residency with O(1) LRU eviction and profile partitioning.
//! Supports both base z14 cells (RCL1–RCL4) and macro z11/z8 overlay cells (MLD1).
//! Switching transport profiles keeps cached cells warm within the shared memory budget.
use crate::{
    cells::codec::{Cell, CellAddr},
    hash::{FastMap, FastSet},
    mld::{MldCell, MLD_MAGIC},
};

#[derive(Clone, Copy, Debug, Hash, Eq, PartialEq)]
struct CacheKey {
    profile: u32,
    addr: CellAddr,
}

pub(crate) enum CachedCell {
    Base(Cell),
    Macro(MldCell),
}

impl CachedCell {
    fn memory(&self) -> usize {
        match self {
            Self::Base(c) => c.memory(),
            Self::Macro(m) => m.memory(),
        }
    }
}

struct LruSlot {
    key: CacheKey,
    value: Option<CachedCell>,
    prev: Option<usize>,
    next: Option<usize>,
}

pub(super) struct CellCache {
    index: FastMap<CacheKey, usize>,
    slots: Vec<LruSlot>,
    free: Vec<usize>,
    head: Option<usize>, // Most recently used
    tail: Option<usize>, // Least recently used
    empty: [FastSet<CellAddr>; 3],
    bytes: usize,
    budget: usize,
    stable_ids: [Option<bool>; 3],
}

impl CellCache {
    pub(super) fn new(budget: usize) -> Self {
        Self {
            index: FastMap::default(),
            slots: Vec::new(),
            free: Vec::new(),
            head: None,
            tail: None,
            empty: [FastSet::default(), FastSet::default(), FastSet::default()],
            bytes: 0,
            budget,
            stable_ids: [None; 3],
        }
    }

    pub(super) fn clear_empty(&mut self, profile: u32) {
        if let Some(set) = self.empty.get_mut(profile as usize) {
            set.clear();
        }
    }

    pub(super) fn mark_empty(&mut self, profile: u32, addr: CellAddr) {
        if let Some(set) = self.empty.get_mut(profile as usize) {
            set.insert(addr);
        }
    }

    pub(super) fn is_empty(&self, profile: u32, addr: &CellAddr) -> bool {
        self.empty
            .get(profile as usize)
            .is_some_and(|set| set.contains(addr))
    }

    pub(super) fn contains(&self, profile: u32, addr: &CellAddr) -> bool {
        self.index.contains_key(&CacheKey {
            profile,
            addr: *addr,
        })
    }

    pub(super) fn has(&self, profile: u32, addr: &CellAddr) -> bool {
        self.contains(profile, addr) || self.is_empty(profile, addr)
    }

    pub(super) fn memory(&self) -> usize {
        self.bytes
    }

    pub(super) fn len(&self) -> usize {
        self.index.len()
    }

    pub(super) fn get_base(&self, profile: u32, address: &(u32, u32)) -> Option<&Cell> {
        let key = CacheKey {
            profile,
            addr: CellAddr::base(address.0, address.1),
        };
        let &slot_idx = self.index.get(&key)?;
        match self.slots[slot_idx].value.as_ref()? {
            CachedCell::Base(c) => Some(c),
            CachedCell::Macro(_) => None,
        }
    }

    pub(super) fn get_base_mut(&mut self, profile: u32, address: &(u32, u32)) -> Option<&mut Cell> {
        let key = CacheKey {
            profile,
            addr: CellAddr::base(address.0, address.1),
        };
        let &slot_idx = self.index.get(&key)?;
        self.move_to_front(slot_idx);
        match self.slots[slot_idx].value.as_mut()? {
            CachedCell::Base(c) => Some(c),
            CachedCell::Macro(_) => None,
        }
    }

    pub(super) fn get_macro_mut(&mut self, profile: u32, addr: CellAddr) -> Option<&mut MldCell> {
        let key = CacheKey { profile, addr };
        let &slot_idx = self.index.get(&key)?;
        self.move_to_front(slot_idx);
        match self.slots[slot_idx].value.as_mut()? {
            CachedCell::Macro(m) => Some(m),
            CachedCell::Base(_) => None,
        }
    }

    #[inline]
    fn unlink(&mut self, idx: usize) {
        let prev = self.slots[idx].prev;
        let next = self.slots[idx].next;
        if let Some(p) = prev {
            self.slots[p].next = next;
        } else {
            self.head = next;
        }
        if let Some(n) = next {
            self.slots[n].prev = prev;
        } else {
            self.tail = prev;
        }
        self.slots[idx].prev = None;
        self.slots[idx].next = None;
    }

    #[inline]
    fn push_front(&mut self, idx: usize) {
        self.slots[idx].prev = None;
        self.slots[idx].next = self.head;
        if let Some(old_head) = self.head {
            self.slots[old_head].prev = Some(idx);
        } else {
            self.tail = Some(idx);
        }
        self.head = Some(idx);
    }

    #[inline]
    fn move_to_front(&mut self, idx: usize) {
        if self.head == Some(idx) {
            return;
        }
        self.unlink(idx);
        self.push_front(idx);
    }

    fn remove_key(&mut self, key: &CacheKey) {
        if let Some(idx) = self.index.remove(key) {
            self.unlink(idx);
            if let Some(val) = self.slots[idx].value.take() {
                self.bytes -= val.memory();
            }
            self.free.push(idx);
        }
    }

    /// Load either an RCL1–RCL4 z14 cell or an MLD1 z11/z8 overlay cell.
    /// Returns `Ok((true, is_mld))` on success, `Ok((false, is_mld))` on budget limit.
    pub(super) fn load(
        &mut self,
        bytes: &[u8],
        profile: u32,
        pinned: &FastSet<CellAddr>,
    ) -> Result<(bool, bool), String> {
        let (addr, entry, is_mld) = if bytes.len() >= 4 && &bytes[..4] == MLD_MAGIC {
            let m = MldCell::decode(bytes)?;
            if m.profile != profile {
                return Err("Routing macro-cell profile mismatch".into());
            }
            (m.address, CachedCell::Macro(m), true)
        } else {
            let c = Cell::decode(bytes)?;
            if c.graph.profile.unwrap_or(0) != profile {
                return Err("Routing cell profile mismatch".into());
            }
            let p_idx = profile as usize;
            if self.stable_ids[p_idx].is_some_and(|stable| stable != c.stable_ids) {
                return Err("Cannot mix legacy and OSM routing identities".into());
            }
            self.stable_ids[p_idx] = Some(c.stable_ids);
            (
                CellAddr::base(c.address.0, c.address.1),
                CachedCell::Base(c),
                false,
            )
        };

        let entry_bytes = entry.memory();
        if entry_bytes > self.budget {
            return Ok((false, is_mld));
        }
        let key = CacheKey { profile, addr };
        self.remove_key(&key);
        self.empty[profile as usize].remove(&addr);

        let idx = if let Some(slot) = self.free.pop() {
            self.slots[slot] = LruSlot {
                key,
                value: Some(entry),
                prev: None,
                next: None,
            };
            slot
        } else {
            let slot = self.slots.len();
            self.slots.push(LruSlot {
                key,
                value: Some(entry),
                prev: None,
                next: None,
            });
            slot
        };
        self.push_front(idx);
        self.index.insert(key, idx);
        self.bytes += entry_bytes;

        // O(1) amortized LRU eviction from tail, skipping pinned snap cells.
        while self.bytes > self.budget {
            let mut cur = self.tail;
            let mut victim = None;
            while let Some(slot_idx) = cur {
                let k = self.slots[slot_idx].key;
                if !(k.profile == profile && pinned.contains(&k.addr)) {
                    victim = Some(k);
                    break;
                }
                cur = self.slots[slot_idx].prev;
            }
            if let Some(old) = victim {
                self.remove_key(&old);
            } else {
                self.remove_key(&key);
                return Ok((false, is_mld));
            }
        }
        Ok((true, is_mld))
    }
}
