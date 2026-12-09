//! Native trust boundary. Page code can neither grant roots nor introduce descendants.
use crate::{
    MAX_BLOB,
    atlas_v4::{IndexCodec, decode_fam1, decode_pag1, decompress_bounded},
    verify,
};
use anyhow::{Context, Result, ensure};
use secp256k1::{Message, Secp256k1, XOnlyPublicKey, schnorr::Signature};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub const MAX_CATALOG_MAPS: usize = 128;
const MAX_POLICY_LINKS: usize = 4_000_000;

pub fn hash(value: &str) -> Result<[u8; 32]> {
    ensure!(
        value.len() == 64
            && value
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "Expected lowercase SHA-256"
    );
    Ok(hex::decode(value)?.try_into().unwrap())
}
pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Event {
    pub id: String,
    pub pubkey: String,
    pub created_at: u64,
    pub kind: u64,
    pub tags: Vec<Vec<String>>,
    pub content: String,
    pub sig: String,
}
impl Event {
    pub fn digest(&self) -> Result<[u8; 32]> {
        Ok(Sha256::digest(serde_json::to_vec(&json!([
            0,
            self.pubkey,
            self.created_at,
            self.kind,
            self.tags,
            self.content
        ]))?)
        .into())
    }
    fn tag(&self, name: &str) -> Result<&str> {
        let tags: Vec<_> = self
            .tags
            .iter()
            .filter(|t| t.first().map(String::as_str) == Some(name))
            .collect();
        ensure!(
            tags.len() == 1 && tags[0].len() == 2,
            "Missing or ambiguous {name} tag"
        );
        Ok(&tags[0][1])
    }
    fn has_tag(&self, name: &str, value: &str) -> bool {
        self.tags
            .iter()
            .any(|t| t.len() >= 2 && t[0] == name && t[1] == value)
    }
    fn check(&self, publisher: &str, peer: &str, time: u64) -> Result<(Value, u64, Option<Value>)> {
        ensure!(
            self.content.len() <= 256 * 1024 && self.kind == 30064 && self.pubkey == publisher,
            "Untrusted map publisher or kind"
        );
        let digest = self.digest()?;
        ensure!(hash(&self.id)? == digest, "Announcement ID mismatch");
        Secp256k1::verification_only()
            .verify_schnorr(
                &Signature::from_slice(&hex::decode(&self.sig)?)?,
                &Message::from_digest(digest),
                &XOnlyPublicKey::from_slice(&hash(publisher)?)?,
            )
            .context("Invalid map announcement signature")?;
        let expires: u64 = self.tag("expiration")?.parse()?;
        ensure!(
            self.created_at <= time.saturating_add(300)
                && expires > time
                && Some(expires) <= self.created_at.checked_add(7 * 86400),
            "Map announcement expired or outside validity window"
        );
        ensure!(
            !self.tags.iter().any(|t| {
                matches!(
                    t.first().map(String::as_str),
                    Some("key" | "encryptedKey" | "selfEncryptedKey")
                )
            }),
            "Encrypted map offers are not supported"
        );
        ensure!(
            self.has_tag("t", "atlas-map") && self.tag("native-peer")? == peer,
            "Map does not authorize this native provider"
        );
        let content: Value = serde_json::from_str(&self.content)?;
        ensure!(
            content["version"] == 1 && content["nativeProfile"] == "atlas-native-v1",
            "Unsupported native discovery profile"
        );
        let offer = content["map"].clone();
        let map_id = offer["id"].as_str().context("Missing map id")?;
        let is_v4 = offer.get("formatVersion").and_then(Value::as_u64) == Some(4);
        if is_v4 {
            ensure!(
                self.has_tag("l", "atlas-v4"),
                "Map does not authorize this native provider"
            );
            let snapshot = offer["manifest"]["snapshot"]
                .as_str()
                .context("Missing snapshot")?;
            hash(snapshot)?;
            ensure!(
                self.tag("hash")? == snapshot && self.tag("d")? == format!("atlas/{map_id}"),
                "Signed root/address mismatch"
            );
            ensure!(
                offer["url"] == format!("atlas-v4://{snapshot}"),
                "Native maps must use content-addressed references"
            );
        } else {
            ensure!(
                self.has_tag("l", "hashtree"),
                "Map does not authorize this native provider"
            );
            let root = offer["hashtree"]["root"]
                .as_str()
                .context("Missing map root")?;
            hash(root)?;
            ensure!(
                self.tag("hash")? == root && self.tag("d")? == format!("atlas/{map_id}"),
                "Signed root/address mismatch"
            );
            ensure!(
                offer["url"] == format!("htree://{root}"),
                "Native maps must use content-addressed references"
            );
        }
        let f = &offer["manifest"];
        hash(f["snapshot"].as_str().context("Missing snapshot")?)?;
        ensure!(
            f["name"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.len() < 512),
            "Invalid map name"
        );
        let b = f["bounds"].as_array().context("Missing map bounds")?;
        ensure!(b.len() == 4, "Invalid bounds");
        let n: Vec<f64> = b
            .iter()
            .map(|v| v.as_f64().context("Invalid bound"))
            .collect::<Result<_>>()?;
        ensure!(
            n[0] >= -180.
                && n[2] <= 180.
                && n[1] >= -90.
                && n[3] <= 90.
                && n[0] < n[2]
                && n[1] < n[3],
            "Invalid geographic bounds"
        );
        ensure!(
            f["minZoom"].as_u64().is_some()
                && f["maxZoom"].as_u64().is_some()
                && f["minZoom"].as_u64() <= f["maxZoom"].as_u64()
                && f["maxZoom"].as_u64() <= Some(18),
            "Invalid zoom range"
        );
        let server = content
            .get("server")
            .filter(|v| v.is_object())
            .cloned();
        Ok((offer, expires, server))
    }
}
#[derive(Clone, Debug, PartialEq)]
enum LinkKind {
    Leaf,
    HashtreeNode,
    V4Fam1 {
        codec: IndexCodec,
        family_id: String,
        merkle_root: [u8; 32],
    },
    V4Pag1 {
        codec: IndexCodec,
        page_key: String,
        page_content_hash: [u8; 32],
    },
}
#[derive(Clone, Debug, PartialEq)]
struct Link {
    kind: LinkKind,
    size: u64,
    depth: u8,
}
struct Root {
    expires: u64,
    links: HashMap<String, Link>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Node {
    t: u8,
    l: Vec<NodeLink>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NodeLink {
    #[serde(with = "serde_bytes")]
    h: Vec<u8>,
    s: u64,
    t: u8,
}
pub struct Policy {
    roots: HashMap<String, Root>,
    pub offers: Vec<Value>,
    pub server: Option<Value>,
    grants: HashSet<String>,
    count: usize,
}
impl Policy {
    pub fn discover(bytes: &[u8], publisher: &str, peer: &str, time: u64) -> Result<Self> {
        ensure!(bytes.len() <= MAX_BLOB, "Catalog too large");
        let events: Vec<Event> = serde_json::from_slice(bytes)?;
        ensure!(
            !events.is_empty() && events.len() <= MAX_CATALOG_MAPS,
            "Native catalog must contain 1–{MAX_CATALOG_MAPS} maps"
        );
        let mut p = Self {
            roots: HashMap::new(),
            offers: vec![],
            server: None,
            grants: HashSet::new(),
            count: 0,
        };
        let mut ids = std::collections::HashSet::new();
        for e in events {
            let (offer, expires, server) = e.check(publisher, peer, time)?;
            if p.server.is_none() && server.is_some() {
                p.server = server;
            }
            ensure!(
                ids.insert(e.tag("d")?.to_owned()),
                "Ambiguous map revision in catalog"
            );
            let size = offer["bytes"].as_u64().context("Invalid map size")?;
            ensure!(
                size > 0 && size <= 9_007_199_254_740_991,
                "Invalid map size"
            );
            if offer.get("formatVersion").and_then(Value::as_u64) == Some(4) {
                let root = offer["manifest"]["snapshot"].as_str().unwrap().to_owned();
                let families = offer["families"]
                    .as_array()
                    .context("Missing v4 family descriptors")?;
                ensure!(
                    !families.is_empty() && families.len() <= 256,
                    "Invalid v4 family catalog"
                );
                let mut fam_ids = std::collections::HashSet::new();
                let mut links = HashMap::new();
                for fam in families {
                    let fid = fam["id"].as_str().context("Missing family id")?;
                    ensure!(
                        !fid.is_empty() && fid.len() <= 128 && fam_ids.insert(fid.to_owned()),
                        "Invalid or duplicate family id"
                    );
                    let mroot = fam["merkleRoot"]
                        .as_str()
                        .context("Missing family merkleRoot")?;
                    let mroot_bytes = hash(mroot)?;
                    let dir_hash = fam["directoryRootHash"]
                        .as_str()
                        .context("Missing family directoryRootHash")?;
                    hash(dir_hash)?;
                    let dir_len = fam["directoryRootLength"]
                        .as_u64()
                        .context("Missing family directoryRootLength")?;
                    ensure!(
                        dir_len > 0 && dir_len <= MAX_BLOB as u64,
                        "Invalid family directoryRootLength"
                    );
                    let dir_codec = match fam["directoryRootCodec"].as_str() {
                        Some("zstd") => IndexCodec::Zstd,
                        Some("gzip") => IndexCodec::Gzip,
                        _ => anyhow::bail!("Invalid family directoryRootCodec"),
                    };
                    ensure!(
                        fam["blockPrefix"]
                            .as_str()
                            .is_some_and(|s| !s.is_empty() && s.ends_with('/')),
                        "Invalid family blockPrefix"
                    );
                    ensure!(
                        fam["encoding"].as_str().is_some_and(|s| !s.is_empty()),
                        "Invalid family encoding"
                    );
                    ensure!(
                        fam["bytes"]
                            .as_u64()
                            .is_some_and(|n| n <= 9_007_199_254_740_991)
                            && fam["blockCount"]
                                .as_u64()
                                .is_some_and(|n| n <= 9_007_199_254_740_991),
                        "Invalid family byte/block counts"
                    );
                    if let Some(schema) = fam.get("schema") {
                        ensure!(
                            schema["id"].as_str().is_some_and(|s| !s.is_empty())
                                && schema["version"].as_u64().is_some_and(|v| v >= 1),
                            "Invalid family schema"
                        );
                    }
                    if let Some(tp) = fam.get("tilePack") {
                        ensure!(
                            tp["minZoom"].as_u64().is_some_and(|z| z <= 24)
                                && matches!(tp["packSize"].as_u64(), Some(4 | 8)),
                            "Invalid family tilePack"
                        );
                    }
                    let cov = &fam["coverage"];
                    let cb = cov["bounds"]
                        .as_array()
                        .context("Missing family coverage bounds")?;
                    ensure!(cb.len() == 4, "Invalid family bounds");
                    let cn: Vec<f64> = cb
                        .iter()
                        .map(|v| v.as_f64().context("Invalid family bound"))
                        .collect::<Result<_>>()?;
                    ensure!(
                        cn[0] >= -180.
                            && cn[2] <= 180.
                            && cn[1] >= -90.
                            && cn[3] <= 90.
                            && cn[0] < cn[2]
                            && cn[1] < cn[3],
                        "Invalid family geographic bounds"
                    );
                    if cov.get("minZoom").is_some() || cov.get("maxZoom").is_some() {
                        let lo = cov["minZoom"]
                            .as_u64()
                            .context("Invalid family coverage minZoom")?;
                        let hi = cov["maxZoom"]
                            .as_u64()
                            .context("Invalid family coverage maxZoom")?;
                        ensure!(lo <= hi && hi <= 24, "Invalid family coverage zoom range");
                    }
                    links.insert(
                        dir_hash.to_owned(),
                        Link {
                            kind: LinkKind::V4Fam1 {
                                codec: dir_codec,
                                family_id: fid.to_owned(),
                                merkle_root: mroot_bytes,
                            },
                            size: dir_len,
                            depth: 0,
                        },
                    );
                }
                ensure!(!p.roots.contains_key(&root), "Duplicate root");
                let added = links.len();
                p.roots.insert(root, Root { expires, links });
                p.offers.push(offer);
                p.count += added;
                continue;
            }
            let tree = &offer["hashtree"];
            let root = tree["root"].as_str().unwrap().to_owned();
            let chunk = tree["chunkBytes"].as_u64().context("Invalid chunk size")?;
            ensure!(
                tree["version"] == 1
                    && tree["bytes"] == size
                    && (16384..=MAX_BLOB as u64).contains(&chunk),
                "Invalid tree descriptor"
            );
            ensure!(!p.roots.contains_key(&root), "Duplicate root");
            p.roots.insert(
                root.clone(),
                Root {
                    expires,
                    links: HashMap::from([(
                        root,
                        Link {
                            kind: if size <= chunk {
                                LinkKind::Leaf
                            } else {
                                LinkKind::HashtreeNode
                            },
                            size,
                            depth: 0,
                        },
                    )]),
                },
            );
            p.offers.push(offer);
            p.count += 1;
        }
        Ok(p)
    }
    // Only invoked by the native UI; never exposed through the page bridge.
    pub fn select(&mut self, root: &str, time: u64) -> Result<()> {
        ensure!(
            self.roots.get(root).is_some_and(|r| r.expires > time),
            "Map root is not in the current signed catalog"
        );
        self.grants.clear();
        self.grants.insert(root.to_owned());
        Ok(())
    }
    /// Grant access to multiple verified catalog roots simultaneously for multi-map composition.
    pub fn select_many(&mut self, roots: &[String], time: u64) -> Result<()> {
        ensure!(
            !roots.is_empty() && roots.len() <= MAX_CATALOG_MAPS,
            "Select between 1 and {MAX_CATALOG_MAPS} maps"
        );
        let mut next = HashSet::with_capacity(roots.len());
        for root in roots {
            hash(root)?;
            ensure!(
                self.roots.get(root).is_some_and(|r| r.expires > time),
                "Map root is not in the current signed catalog"
            );
            next.insert(root.clone());
        }
        self.grants = next;
        Ok(())
    }
    pub fn check(&self, root: &str, blob: &str, time: u64) -> Result<()> {
        hash(root)?;
        hash(blob)?;
        ensure!(self.grants.contains(root), "Map resource grant denied");
        let r = self.roots.get(root).context("Unknown map root")?;
        ensure!(
            r.expires > time,
            "Map announcement expired; reconnect to refresh discovery"
        );
        ensure!(
            r.links.contains_key(blob),
            "Blob is not a verified descendant of the granted root"
        );
        Ok(())
    }
    pub fn accept(&mut self, root: &str, blob: &str, bytes: &[u8], time: u64) -> Result<()> {
        self.check(root, blob, time)?;
        ensure!(bytes.len() <= MAX_BLOB, "Oversized blob");
        verify(bytes, &hash(blob)?)?;
        let r = self.roots.get_mut(root).unwrap();
        let parent = r.links[blob].clone();
        match parent.kind {
            LinkKind::Leaf => {
                ensure!(
                    bytes.len() as u64 == parent.size,
                    "Blob payload length mismatch"
                );
                return Ok(());
            }
            LinkKind::V4Fam1 {
                codec,
                family_id,
                merkle_root,
            } => {
                ensure!(
                    bytes.len() as u64 == parent.size,
                    "FAM1 blob length mismatch"
                );
                let raw = decompress_bounded(bytes, codec, MAX_BLOB)?;
                let fam = decode_fam1(&raw)?;
                ensure!(fam.family_id == family_id, "FAM1 familyId mismatch");
                ensure!(fam.merkle_root == merkle_root, "FAM1 Merkle root mismatch");
                let mut children = HashMap::with_capacity(fam.pages.len());
                for p in fam.pages {
                    ensure!(
                        p.page_blob_length > 0 && p.page_blob_length as usize <= MAX_BLOB,
                        "Invalid PAG1 blob length in FAM1"
                    );
                    let page_codec = IndexCodec::from_u8(p.page_codec)?;
                    let h = hex::encode(p.page_blob_hash);
                    let child = Link {
                        kind: LinkKind::V4Pag1 {
                            codec: page_codec,
                            page_key: p.page_key,
                            page_content_hash: p.page_content_hash,
                        },
                        size: p.page_blob_length as u64,
                        depth: 1,
                    };
                    children.entry(h).or_insert(child);
                }
                let added = children
                    .keys()
                    .filter(|h| !r.links.contains_key(*h))
                    .count();
                ensure!(
                    self.count + added <= MAX_POLICY_LINKS,
                    "Resource proof limit reached"
                );
                r.links.extend(children);
                self.count += added;
                return Ok(());
            }
            LinkKind::V4Pag1 {
                codec,
                page_key,
                page_content_hash,
            } => {
                ensure!(
                    bytes.len() as u64 == parent.size,
                    "PAG1 blob length mismatch"
                );
                let raw = decompress_bounded(bytes, codec, MAX_BLOB)?;
                let page = decode_pag1(&raw)?;
                ensure!(page.page_key == page_key, "PAG1 pageKey mismatch");
                ensure!(
                    page.content_hash() == page_content_hash,
                    "PAG1 Merkle content hash mismatch"
                );
                let mut children = HashMap::with_capacity(page.entries.len());
                for e in page.entries {
                    ensure!(
                        e.stored_length <= MAX_BLOB as u64,
                        "Invalid v4 block storedLength"
                    );
                    let h = hex::encode(e.payload_hash);
                    let child = Link {
                        kind: LinkKind::Leaf,
                        size: e.stored_length,
                        depth: 2,
                    };
                    if let Some(old) = r.links.get(&h).or_else(|| children.get(&h)) {
                        ensure!(
                            old.size == child.size,
                            "Conflicting v4 block length for digest"
                        );
                    }
                    children.entry(h).or_insert(child);
                }
                let added = children
                    .keys()
                    .filter(|h| !r.links.contains_key(*h))
                    .count();
                ensure!(
                    self.count + added <= MAX_POLICY_LINKS,
                    "Resource proof limit reached"
                );
                r.links.extend(children);
                self.count += added;
                return Ok(());
            }
            LinkKind::HashtreeNode => {}
        }
        ensure!(parent.depth < 16, "Hashtree depth exceeded");
        let mut cursor = std::io::Cursor::new(bytes);
        let node = Node::deserialize(&mut rmp_serde::Deserializer::new(&mut cursor))
            .context("Invalid Hashtree file node")?;
        ensure!(
            cursor.position() == bytes.len() as u64,
            "Trailing Hashtree node data"
        );
        ensure!(
            node.t == 1 && !node.l.is_empty() && node.l.len() <= 128,
            "Unsupported Hashtree file node"
        );
        let mut sum = 0u64;
        let mut children = HashMap::new();
        for l in node.l {
            ensure!(
                l.h.len() == 32 && l.s > 0 && l.t <= 1 && (l.t != 0 || l.s <= MAX_BLOB as u64),
                "Invalid Hashtree child"
            );
            sum = sum.checked_add(l.s).context("Tree size overflow")?;
            ensure!(sum <= parent.size, "Hashtree subtree length mismatch");
            let h = hex::encode(l.h);
            let child = Link {
                kind: if l.t == 0 {
                    LinkKind::Leaf
                } else {
                    LinkKind::HashtreeNode
                },
                size: l.s,
                depth: parent.depth + 1,
            };
            if let Some(old) = r.links.get(&h).or_else(|| children.get(&h)) {
                ensure!(
                    old.kind == child.kind && old.size == child.size,
                    "Conflicting Hashtree child"
                );
            }
            children.insert(h, child);
        }
        ensure!(sum == parent.size, "Hashtree subtree length mismatch");
        let added = children
            .keys()
            .filter(|h| !r.links.contains_key(*h))
            .count();
        ensure!(
            self.count + added <= MAX_POLICY_LINKS,
            "Resource proof limit reached"
        );
        r.links.extend(children);
        self.count += added;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use secp256k1::{Keypair, SecretKey};
    fn fixture(root: &str, size: u64) -> (Vec<u8>, String) {
        let secp = Secp256k1::new();
        let key = Keypair::from_secret_key(&secp, &SecretKey::from_slice(&[7; 32]).unwrap());
        let publisher = key.x_only_public_key().0.to_string();
        let mut event=Event{id:String::new(),pubkey:publisher.clone(),created_at:1000,kind:30064,tags:vec![vec!["expiration".into(),"2000".into()],vec!["l".into(),"hashtree".into()],vec!["t".into(),"atlas-map".into()],vec!["native-peer".into(),"peer".into()],vec!["hash".into(),root.into()],vec!["d".into(),"atlas/test".into()]],content:json!({"version":1,"nativeProfile":"atlas-native-v1","map":{"id":"test","url":format!("htree://{root}"),"bytes":size,"manifest":{"snapshot":"00".repeat(32),"name":"Test","bounds":[0,0,1,1],"minZoom":0,"maxZoom":16},"hashtree":{"version":1,"root":root,"bytes":size,"chunkBytes":16384,"providers":[]}}}).to_string(),sig:String::new()};
        let digest = event.digest().unwrap();
        event.id = hex::encode(digest);
        event.sig = secp
            .sign_schnorr_no_aux_rand(&Message::from_digest(digest), &key)
            .to_string();
        (serde_json::to_vec(&vec![event]).unwrap(), publisher)
    }
    #[test]
    fn rejects_signature_publisher_peer_expiry_and_ambiguous_catalog() {
        let (bytes, p) = fixture(&"00".repeat(32), 20000);
        assert!(Policy::discover(&bytes, &p, "peer", 1001).is_ok());
        assert!(Policy::discover(&bytes, &"11".repeat(32), "peer", 1001).is_err());
        assert!(Policy::discover(&bytes, &p, "other", 1001).is_err());
        assert!(Policy::discover(&bytes, &p, "peer", 2000).is_err());
        assert!(Policy::discover(&bytes, &p, "peer", 699).is_err());
        let mut events: Vec<Event> = serde_json::from_slice(&bytes).unwrap();
        events[0].sig = "00".repeat(64);
        assert!(Policy::discover(&serde_json::to_vec(&events).unwrap(), &p, "peer", 1001).is_err());
        let events: Vec<Event> = serde_json::from_slice(&bytes).unwrap();
        assert!(
            Policy::discover(
                &serde_json::to_vec(&vec![events[0].clone(), events[0].clone()]).unwrap(),
                &p,
                "peer",
                1001
            )
            .is_err()
        );
    }
    #[test]
    fn grants_membership_hash_and_expiry_are_independent() {
        #[derive(Serialize)]
        struct Child {
            #[serde(with = "serde_bytes")]
            h: Vec<u8>,
            s: u64,
            t: u8,
        }
        #[derive(Serialize)]
        struct Parent {
            l: Vec<Child>,
            t: u8,
        }
        let leaf = vec![42; 20000];
        let child = hex::encode(Sha256::digest(&leaf));
        let node = rmp_serde::to_vec_named(&Parent {
            l: vec![Child {
                h: hex::decode(&child).unwrap(),
                s: 20000,
                t: 0,
            }],
            t: 1,
        })
        .unwrap();
        let root = hex::encode(Sha256::digest(&node));
        let (catalog, p) = fixture(&root, 20000);
        let mut policy = Policy::discover(&catalog, &p, "peer", 1001).unwrap();
        assert!(policy.check(&root, &root, 1001).is_err());
        policy.select(&root, 1001).unwrap();
        assert!(policy.check(&root, &child, 1001).is_err());
        assert!(policy.accept(&root, &root, b"corrupt", 1001).is_err());
        assert!(policy.check(&root, &child, 1001).is_err());
        policy.accept(&root, &root, &node, 1001).unwrap();
        policy.accept(&root, &child, &leaf, 1001).unwrap();
        assert!(policy.check(&root, &child, 2000).is_err());
        assert!(policy.check(&child, &child, 1001).is_err());
        assert!(policy.select(&child, 1001).is_err());
    }
    #[test]
    fn malformed_tree_never_authorizes_children() {
        let node = rmp_serde::to_vec_named(&json!({"l":[],"t":1})).unwrap();
        let root = hex::encode(Sha256::digest(&node));
        let (c, p) = fixture(&root, 20000);
        let mut policy = Policy::discover(&c, &p, "peer", 1001).unwrap();
        policy.select(&root, 1001).unwrap();
        assert!(policy.accept(&root, &root, &node, 1001).is_err());
    }
    #[test]
    fn rejects_oversized_leaves_mismatched_lengths_and_trailing_node_data() {
        #[derive(Serialize)]
        struct Child {
            #[serde(with = "serde_bytes")]
            h: Vec<u8>,
            s: u64,
            t: u8,
        }
        #[derive(Serialize)]
        struct Parent {
            l: Vec<Child>,
            t: u8,
        }
        for (size, child_size, trailing) in [
            (20000, 19999, false),
            (MAX_BLOB as u64 + 1, MAX_BLOB as u64 + 1, false),
            (20000, 20000, true),
        ] {
            let child = "ab".repeat(32);
            let mut node = rmp_serde::to_vec_named(&Parent {
                l: vec![Child {
                    h: hex::decode(&child).unwrap(),
                    s: child_size,
                    t: 0,
                }],
                t: 1,
            })
            .unwrap();
            if trailing {
                node.push(0);
            }
            let root = hex::encode(Sha256::digest(&node));
            let (catalog, p) = fixture(&root, size);
            let mut policy = Policy::discover(&catalog, &p, "peer", 1001).unwrap();
            policy.select(&root, 1001).unwrap();
            assert!(policy.accept(&root, &root, &node, 1001).is_err());
            assert!(policy.check(&root, &child, 1001).is_err());
        }
    }

    fn sign_with_tags(root: &str, size: u64, tags: Vec<Vec<String>>) -> (Vec<u8>, String) {
        let secp = Secp256k1::new();
        let key = Keypair::from_secret_key(&secp, &SecretKey::from_slice(&[9; 32]).unwrap());
        let publisher = key.x_only_public_key().0.to_string();
        let mut event = Event {
            id: String::new(),
            pubkey: publisher.clone(),
            created_at: 1000,
            kind: 30064,
            tags,
            content: json!({
                "version": 1,
                "nativeProfile": "atlas-native-v1",
                "map": {
                    "id": "spatial-test",
                    "url": format!("htree://{root}"),
                    "bytes": size,
                    "manifest": {
                        "snapshot": "00".repeat(32),
                        "name": "Spatial Test",
                        "bounds": [15.3, 47.6, 15.72, 48.12],
                        "minZoom": 0,
                        "maxZoom": 16
                    },
                    "hashtree": {
                        "version": 1,
                        "root": root,
                        "bytes": size,
                        "chunkBytes": 65536,
                        "providers": []
                    }
                }
            })
            .to_string(),
            sig: String::new(),
        };
        let digest = event.digest().unwrap();
        event.id = hex::encode(digest);
        event.sig = secp
            .sign_schnorr_no_aux_rand(&Message::from_digest(digest), &key)
            .to_string();
        (serde_json::to_vec(&vec![event]).unwrap(), publisher)
    }

    #[test]
    fn accepts_spatial_nostr_tags_and_keeps_membership_strict() {
        let root = "ab".repeat(32);
        let spatial_tags = vec![
            vec!["d".into(), "atlas/spatial-test".into()],
            vec!["l".into(), "hashtree".into()],
            vec!["l".into(), "atlas-spatial".into(), "atlas".into()],
            vec!["t".into(), "atlas-map".into()],
            vec!["t".into(), "atlas-z5-17-11".into()],
            vec!["t".into(), "atlas-global".into()],
            vec!["hash".into(), root.clone()],
            vec!["expiration".into(), "2000".into()],
            vec!["native-peer".into(), "peer".into()],
            vec!["g".into(), "u2".into()],
            vec!["g".into(), "u2d".into()],
            vec!["cap".into(), "vector".into()],
            vec!["cap".into(), "routing:driving".into()],
            vec!["cap".into(), "ai-scene".into()],
            vec!["bbox".into(), "15.3,47.6,15.72,48.12".into()],
            vec!["bytes".into(), "20000".into()],
            vec!["epoch".into(), "cd".repeat(32)],
            vec!["source-date".into(), "2026-10-06".into()],
        ];
        let (bytes, publisher) = sign_with_tags(&root, 20000, spatial_tags.clone());
        let policy = Policy::discover(&bytes, &publisher, "peer", 1001).unwrap();
        assert_eq!(policy.offers.len(), 1);

        // Missing ["t", "atlas-map"] must still be rejected even when other `t` tags exist.
        let without_atlas_map: Vec<_> = spatial_tags
            .iter()
            .filter(|t| !(t[0] == "t" && t[1] == "atlas-map"))
            .cloned()
            .collect();
        let (bytes, publisher) = sign_with_tags(&root, 20000, without_atlas_map);
        assert!(Policy::discover(&bytes, &publisher, "peer", 1001).is_err());

        // Missing ["l", "hashtree"] must still be rejected even when other `l` tags exist.
        let without_hashtree: Vec<_> = spatial_tags
            .iter()
            .filter(|t| !(t[0] == "l" && t[1] == "hashtree"))
            .cloned()
            .collect();
        let (bytes, publisher) = sign_with_tags(&root, 20000, without_hashtree);
        assert!(Policy::discover(&bytes, &publisher, "peer", 1001).is_err());

        // Duplicate single-valued tags like `native-peer` or `hash` remain rejected.
        let mut dup_peer = spatial_tags.clone();
        dup_peer.push(vec!["native-peer".into(), "other".into()]);
        let (bytes, publisher) = sign_with_tags(&root, 20000, dup_peer);
        assert!(Policy::discover(&bytes, &publisher, "peer", 1001).is_err());
    }

    #[test]
    fn discovers_and_validates_v4_and_mixed_v3_v4_signed_catalogs() {
        let secp = Secp256k1::new();
        let secret = [13u8; 32];
        let key = Keypair::from_secret_key(&secp, &SecretKey::from_slice(&secret).unwrap());
        let publisher = key.x_only_public_key().0.to_string();

        let snapshot = "aa".repeat(32);
        let merkle_root = "bb".repeat(32);
        let dir_root_hash = "cc".repeat(32);
        let v4_offer = json!({
            "id": "v4-alps",
            "formatVersion": 4,
            "url": format!("atlas-v4://{snapshot}"),
            "bytes": 123456,
            "manifest": {
                "snapshot": snapshot,
                "name": "Alps V4",
                "bounds": [15.3, 47.6, 15.72, 48.12],
                "minZoom": 0,
                "maxZoom": 16
            },
            "families": [{
                "id": "tile:roads",
                "schema": { "id": "atlas/tile", "version": 3 },
                "merkleRoot": merkle_root,
                "directoryRootHash": dir_root_hash,
                "directoryRootLength": 512,
                "directoryRootCodec": "zstd",
                "blockPrefix": "tile/roads/",
                "encoding": "atlas-til3",
                "coverage": { "bounds": [15.3, 47.6, 15.72, 48.12], "minZoom": 0, "maxZoom": 16 },
                "bytes": 65432,
                "blockCount": 12,
                "tilePack": { "minZoom": 14, "packSize": 4 }
            }]
        });
        let v3_root = "dd".repeat(32);
        let v3_offer = json!({
            "id": "v3-legacy",
            "url": format!("htree://{v3_root}"),
            "bytes": 20000,
            "manifest": {
                "snapshot": "ee".repeat(32),
                "name": "Legacy V3",
                "bounds": [15.3, 47.6, 15.72, 48.12],
                "minZoom": 0,
                "maxZoom": 16
            },
            "hashtree": {
                "version": 1,
                "root": v3_root,
                "bytes": 20000,
                "chunkBytes": 65536,
                "providers": []
            }
        });

        let (signed_pub, bytes) =
            crate::server::signed_catalog(&[v4_offer.clone(), v3_offer], "peer", secret).unwrap();
        assert_eq!(signed_pub, publisher);
        let t = now();
        let mut policy = Policy::discover(&bytes, &publisher, "peer", t).unwrap();
        assert_eq!(policy.offers.len(), 2);
        assert_eq!(policy.offers[0]["formatVersion"], 4);
        assert!(policy.offers[0].get("hashtree").is_none());
        policy.select(&snapshot, t).unwrap();
        policy.check(&snapshot, &dir_root_hash, t).unwrap();
        assert!(policy.check(&snapshot, &"ff".repeat(32), t).is_err());

        // V4 event with wrong `l` tag (hashtree instead of atlas-v4) must be rejected.
        let mut events: Vec<Event> = serde_json::from_slice(&bytes).unwrap();
        let mut bad_event = events.remove(0);
        for tag in &mut bad_event.tags {
            if tag.len() == 2 && tag[0] == "l" {
                tag[1] = "hashtree".into();
            }
        }
        let d = bad_event.digest().unwrap();
        bad_event.id = hex::encode(d);
        bad_event.sig = secp
            .sign_schnorr_no_aux_rand(&Message::from_digest(d), &key)
            .to_string();
        let bad_bytes = serde_json::to_vec(&vec![bad_event]).unwrap();
        assert!(Policy::discover(&bad_bytes, &publisher, "peer", t).is_err());

        // V4 offer with empty families array must be rejected.
        let mut empty_fam = v4_offer;
        empty_fam["families"] = json!([]);
        let (_, empty_bytes) =
            crate::server::signed_catalog(&[empty_fam], "peer", secret).unwrap();
        assert!(Policy::discover(&empty_bytes, &publisher, "peer", t).is_err());
    }

    #[test]
    fn v4_merkle_chain_and_multi_map_composition_grants() {
        use crate::atlas_v4::{
            CODEC_ZSTD, Fam1PageEntry, Fam1Root, PAGE_KIND_ROOT, Pag1Entry, Pag1Page,
            compress_zstd, compute_family_merkle_root, encode_fam1, encode_pag1,
        };

        let secret = [29u8; 32];
        let mut offers = Vec::new();
        let mut roots = Vec::new();
        let mut first_chain = None;

        // Build 20 distinct v4 maps (exceeding the legacy 16-map limit).
        for idx in 0..20usize {
            let payload_raw = format!("TIL3-payload-{idx}").into_bytes();
            let payload_blob = compress_zstd(&payload_raw);
            let payload_hash: [u8; 32] = Sha256::digest(&payload_blob).into();

            let page = Pag1Page {
                page_key: "root".into(),
                entries: vec![Pag1Entry {
                    key: format!("tile/roads/0/0/{idx}"),
                    codec: CODEC_ZSTD,
                    stored_length: payload_blob.len() as u64,
                    raw_length: payload_raw.len() as u64,
                    features: 1,
                    z: Some(0),
                    x: Some(0),
                    y: Some(idx as u32),
                    payload_hash,
                }],
            };
            let page_raw = encode_pag1(&page).unwrap();
            let page_blob = compress_zstd(&page_raw);
            let page_blob_hash: [u8; 32] = Sha256::digest(&page_blob).into();
            let page_content_hash = page.content_hash();

            let merkle_root = compute_family_merkle_root(
                "tile:roads",
                "atlas/tile",
                3,
                &[page_content_hash],
            );
            let fam = Fam1Root {
                family_id: "tile:roads".into(),
                schema_id: "atlas/tile".into(),
                schema_version: 3,
                merkle_root,
                total_bytes: payload_blob.len() as u64,
                total_blocks: 1,
                tile_pack: None,
                pages: vec![Fam1PageEntry {
                    page_key: "root".into(),
                    page_kind: PAGE_KIND_ROOT,
                    z: None,
                    px: None,
                    py: None,
                    page_codec: CODEC_ZSTD,
                    block_count: 1,
                    page_blob_length: page_blob.len() as u32,
                    page_raw_length: page_raw.len() as u32,
                    page_blob_hash,
                    page_content_hash,
                }],
            };
            let fam_raw = encode_fam1(&fam).unwrap();
            let fam_blob = compress_zstd(&fam_raw);
            let fam_hash = hex::encode(Sha256::digest(&fam_blob));
            let snapshot = hex::encode(Sha256::digest(format!("snapshot-{idx}")));

            if idx == 0 {
                first_chain = Some((
                    snapshot.clone(),
                    fam_hash.clone(),
                    fam_blob.clone(),
                    hex::encode(page_blob_hash),
                    page_blob.clone(),
                    hex::encode(payload_hash),
                    payload_blob.clone(),
                ));
            }
            roots.push(snapshot.clone());
            offers.push(json!({
                "id": format!("shard-{idx}"),
                "formatVersion": 4,
                "url": format!("atlas-v4://{snapshot}"),
                "bytes": 10000 + idx as u64,
                "manifest": {
                    "snapshot": snapshot,
                    "name": format!("Shard {idx}"),
                    "bounds": [10.0, 46.0, 16.0, 49.0],
                    "minZoom": 0,
                    "maxZoom": 16
                },
                "families": [{
                    "id": "tile:roads",
                    "schema": { "id": "atlas/tile", "version": 3 },
                    "merkleRoot": hex::encode(merkle_root),
                    "directoryRootHash": fam_hash,
                    "directoryRootLength": fam_blob.len(),
                    "directoryRootCodec": "zstd",
                    "blockPrefix": "tile/roads/",
                    "encoding": "atlas-til3",
                    "coverage": { "bounds": [10.0, 46.0, 16.0, 49.0], "minZoom": 0, "maxZoom": 16 },
                    "bytes": payload_blob.len(),
                    "blockCount": 1
                }]
            }));
        }

        let (publisher, catalog_bytes) =
            crate::server::signed_catalog(&offers, "peer", secret).unwrap();
        let t = now();
        let mut policy = Policy::discover(&catalog_bytes, &publisher, "peer", t).unwrap();
        assert_eq!(policy.offers.len(), 20);

        // Select two roots simultaneously for multi-map composition.
        policy.select_many(&[roots[0].clone(), roots[19].clone()], t).unwrap();
        let (root0, fam_h, fam_blob, pag_h, pag_blob, leaf_h, leaf_blob) = first_chain.unwrap();

        // Unselected map remains denied.
        assert!(policy.check(&roots[5], &fam_h, t).is_err());

        // Descendant PAG1 and Leaf are denied until their parent FAM1/PAG1 is cryptographically verified.
        assert!(policy.check(&root0, &pag_h, t).is_err());
        assert!(policy.check(&root0, &leaf_h, t).is_err());

        // Tampered FAM1 blob is rejected and does NOT authorize PAG1.
        assert!(policy.accept(&root0, &fam_h, b"tampered", t).is_err());
        assert!(policy.check(&root0, &pag_h, t).is_err());

        // Valid FAM1 authorizes PAG1, but not yet Leaf.
        policy.accept(&root0, &fam_h, &fam_blob, t).unwrap();
        policy.check(&root0, &pag_h, t).unwrap();
        assert!(policy.check(&root0, &leaf_h, t).is_err());

        // Valid PAG1 authorizes Leaf payload.
        policy.accept(&root0, &pag_h, &pag_blob, t).unwrap();
        policy.check(&root0, &leaf_h, t).unwrap();

        // Tampered Leaf fails; exact Leaf passes.
        assert!(policy.accept(&root0, &leaf_h, b"wrong-payload", t).is_err());
        policy.accept(&root0, &leaf_h, &leaf_blob, t).unwrap();
    }
}
