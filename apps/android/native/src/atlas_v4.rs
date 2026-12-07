//! Native Rust `.atlas` v4 container reader, `FAM1`/`PAG1` Merkle directory codec,
//! and direct `sha256 -> (offset, length)` block indexer.
//!
//! Matches `docs/FORMAT-V4.md` and the canonical v4 wire contract:
//! - Fixed 32-byte `ATLAS001` header (dual-read v3 and v4; v4 flags bit 0 = gzip, bit 1 = zstd)
//! - Bounded streaming `zstd` / `gzip` root footer and page decompression (<= 64 MiB)
//! - Domain-separated `leafHash`, `pageContentHash`, and `merkleRoot` verification
//! - Binary `FAM1` root and `PAG1` leaf directory blobs (all ints LE, strict EOF)
//! - Contiguous per-family `[PAG1[0..k-1] | FAM1]` physical layout prior to root footer

use crate::policy::hash;
use anyhow::{Context, Result, bail, ensure};
use flate2::{Compression, bufread::GzDecoder, write::GzEncoder};
use ruzstd::{
    decoding::StreamingDecoder,
    encoding::{CompressionLevel, compress_to_vec},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::File,
    io::{Read, Write},
    os::unix::fs::FileExt,
    path::Path,
};

pub const ATLAS_MAGIC: &[u8; 8] = b"ATLAS001";
pub const ATLAS_HEADER_SIZE: u64 = 32;
pub const ATLAS_VERSION_3: u32 = 3;
pub const ATLAS_VERSION_4: u32 = 4;

/// Header flag bit 0: root index footer is gzip-compressed.
pub const HEADER_FLAG_GZIP_INDEX: u32 = 1;
/// Header flag bit 1: root index footer is zstd-compressed (v4 default; mutually exclusive with bit 0).
pub const HEADER_FLAG_ZSTD_INDEX: u32 = 2;

/// Hard bound on decoded root footer / directory page metadata (64 MiB).
pub const MAX_METADATA: u64 = 64 * 1024 * 1024;
/// Maximum JS safe integer (`2^53 - 1`), enforced by `docs/FORMAT-V4.md` §2.1.
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
/// Maximum uncompressed block size allowed in descriptors (768 MiB).
pub const MAX_BLOCK_RAW_BYTES: u64 = 768 * 1024 * 1024;

pub const FAM1_MAGIC: &[u8; 4] = b"FAM1";
pub const PAG1_MAGIC: &[u8; 4] = b"PAG1";
pub const DIR_BLOB_VERSION: u16 = 1;
pub const FAM1_FLAG_HAS_TILE_PACK: u16 = 1;
pub const PAG1_ENTRY_HAS_ZXY: u8 = 1;

pub const CODEC_RAW: u8 = 0;
pub const CODEC_GZIP: u8 = 1;
pub const CODEC_ZSTD: u8 = 2;

pub const PAGE_KIND_ROOT: u8 = 0;
pub const PAGE_KIND_SPATIAL: u8 = 1;
pub const PAGE_KIND_PACKED: u8 = 2;

const MAX_FAMILIES: usize = 256;
const MAX_FAM1_PAGES: u32 = 1_000_000;
const MAX_PAG1_ENTRIES: u32 = 1_000_000;

/// Compression codec for the root index footer or blocks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IndexCodec {
    Raw,
    Gzip,
    Zstd,
}

impl IndexCodec {
    pub fn from_u8(v: u8) -> Result<Self> {
        match v {
            CODEC_RAW => Ok(Self::Raw),
            CODEC_GZIP => Ok(Self::Gzip),
            CODEC_ZSTD => Ok(Self::Zstd),
            other => bail!("Unsupported ATLAS v4 codec byte {other}"),
        }
    }

    pub fn from_opt_str(s: Option<&str>) -> Result<Self> {
        match s {
            None | Some("raw") => Ok(Self::Raw),
            Some("gzip") => Ok(Self::Gzip),
            Some("zstd") => Ok(Self::Zstd),
            Some(other) => bail!("Unsupported ATLAS v4 codec string '{other}'"),
        }
    }

    pub fn to_u8(self) -> u8 {
        match self {
            Self::Raw => CODEC_RAW,
            Self::Gzip => CODEC_GZIP,
            Self::Zstd => CODEC_ZSTD,
        }
    }

    pub fn as_str(self) -> Option<&'static str> {
        match self {
            Self::Raw => None,
            Self::Gzip => Some("gzip"),
            Self::Zstd => Some("zstd"),
        }
    }
}

/// Parsed 32-byte `ATLAS001` archive header (supports v3 and v4).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AtlasHeader {
    pub version: u32,
    pub flags: u32,
    pub index_offset: u64,
    pub file_length: u64,
}

impl AtlasHeader {
    pub fn index_codec(&self) -> Result<IndexCodec> {
        match self.flags {
            0 => Ok(IndexCodec::Raw),
            HEADER_FLAG_GZIP_INDEX => Ok(IndexCodec::Gzip),
            HEADER_FLAG_ZSTD_INDEX => Ok(IndexCodec::Zstd),
            other => bail!("Invalid ATLAS header flags 0x{other:x}"),
        }
    }

    pub fn index_length(&self) -> u64 {
        self.file_length - self.index_offset
    }

    pub fn payload_region_len(&self) -> u64 {
        self.index_offset - ATLAS_HEADER_SIZE
    }
}

/// Parse and strictly validate a 32-byte `ATLAS001` header (v3 or v4).
pub fn parse_header(bytes: &[u8]) -> Result<AtlasHeader> {
    ensure!(
        bytes.len() == ATLAS_HEADER_SIZE as usize && &bytes[0..8] == ATLAS_MAGIC,
        "Not an ATLAS package"
    );
    let version = u32::from_le_bytes(bytes[8..12].try_into().unwrap());
    ensure!(
        version == ATLAS_VERSION_3 || version == ATLAS_VERSION_4,
        "Unsupported ATLAS version {version}"
    );
    let flags = u32::from_le_bytes(bytes[12..16].try_into().unwrap());
    let allowed_flags = if version == ATLAS_VERSION_4 {
        HEADER_FLAG_GZIP_INDEX | HEADER_FLAG_ZSTD_INDEX
    } else {
        HEADER_FLAG_GZIP_INDEX
    };
    ensure!(
        (flags & !allowed_flags) == 0,
        "Unsupported ATLAS header flags 0x{flags:x} for version {version}"
    );
    ensure!(
        (flags & (HEADER_FLAG_GZIP_INDEX | HEADER_FLAG_ZSTD_INDEX))
            != (HEADER_FLAG_GZIP_INDEX | HEADER_FLAG_ZSTD_INDEX),
        "ATLAS header flags GZIP and ZSTD are mutually exclusive"
    );

    let index_offset = u64::from_le_bytes(bytes[16..24].try_into().unwrap());
    let file_length = u64::from_le_bytes(bytes[24..32].try_into().unwrap());
    ensure!(
        index_offset >= ATLAS_HEADER_SIZE
            && index_offset <= MAX_SAFE_INTEGER
            && file_length > index_offset
            && file_length <= MAX_SAFE_INTEGER
            && file_length - index_offset <= MAX_METADATA,
        "Invalid ATLAS header bounds (index_offset={index_offset}, file_length={file_length})"
    );
    Ok(AtlasHeader {
        version,
        flags,
        index_offset,
        file_length,
    })
}

/// Encode a validated 32-byte `ATLAS001` header.
pub fn encode_header(
    version: u32,
    flags: u32,
    index_offset: u64,
    file_length: u64,
) -> Result<[u8; 32]> {
    let mut buf = [0u8; 32];
    buf[0..8].copy_from_slice(ATLAS_MAGIC);
    buf[8..12].copy_from_slice(&version.to_le_bytes());
    buf[12..16].copy_from_slice(&flags.to_le_bytes());
    buf[16..24].copy_from_slice(&index_offset.to_le_bytes());
    buf[24..32].copy_from_slice(&file_length.to_le_bytes());
    parse_header(&buf)?;
    Ok(buf)
}

/// Peek only the 32-byte header of an `.atlas` file on disk.
pub fn peek_header(path: &Path) -> Result<AtlasHeader> {
    let file = File::open(path)?;
    let meta = file.metadata()?;
    ensure!(meta.len() >= ATLAS_HEADER_SIZE, "Truncated ATLAS header");
    let mut raw = [0u8; 32];
    file.read_exact_at(&mut raw, 0)?;
    let header = parse_header(&raw)?;
    ensure!(
        header.file_length == meta.len(),
        "ATLAS header fileLength {} does not match file size {}",
        header.file_length,
        meta.len()
    );
    Ok(header)
}

/// Decompress `zstd`, `gzip`, or raw bytes while strictly enforcing `max_bytes`.
pub fn decompress_bounded(bytes: &[u8], codec: IndexCodec, max_bytes: usize) -> Result<Vec<u8>> {
    match codec {
        IndexCodec::Raw => {
            ensure!(
                bytes.len() <= max_bytes,
                "Raw payload ({} B) exceeds limit ({max_bytes} B)",
                bytes.len()
            );
            Ok(bytes.to_vec())
        }
        IndexCodec::Gzip => {
            let mut decoder = GzDecoder::new(std::io::Cursor::new(bytes));
            let mut out = Vec::new();
            let mut limited = (&mut decoder).take((max_bytes as u64).saturating_add(1));
            limited
                .read_to_end(&mut out)
                .context("Failed decompressing gzip payload")?;
            ensure!(
                out.len() <= max_bytes,
                "Decompressed gzip payload exceeds limit ({max_bytes} B)"
            );
            ensure!(
                decoder.into_inner().position() as usize == bytes.len(),
                "Trailing bytes after gzip stream"
            );
            Ok(out)
        }
        IndexCodec::Zstd => {
            let mut cursor = std::io::Cursor::new(bytes);
            let mut decoder =
                StreamingDecoder::new(&mut cursor).context("Invalid zstd frame header")?;
            let mut out = Vec::new();
            let mut chunk = [0u8; 16384];
            loop {
                let n = decoder
                    .read(&mut chunk)
                    .context("Failed decompressing zstd payload")?;
                if n == 0 {
                    break;
                }
                ensure!(
                    out.len().saturating_add(n) <= max_bytes,
                    "Decompressed zstd payload exceeds limit ({max_bytes} B)"
                );
                out.extend_from_slice(&chunk[..n]);
            }
            drop(decoder);
            ensure!(
                cursor.position() as usize == bytes.len(),
                "Trailing bytes after zstd frame"
            );
            Ok(out)
        }
    }
}

/// Compress bytes using pure-Rust zstd (valid RFC 8878 zstd frame).
pub fn compress_zstd(raw: &[u8]) -> Vec<u8> {
    compress_to_vec(raw, CompressionLevel::Fastest)
}

/// Compress bytes using gzip.
pub fn compress_gzip(raw: &[u8]) -> Result<Vec<u8>> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(raw)?;
    Ok(enc.finish()?)
}

/// Domain-separated v4 leaf digest (`docs/FORMAT-V4.md` §3.1):
/// `SHA256("atlas-v4-leaf\0" || key_utf8 || "\0" || codec_u8 || rawLength_u64le || storedLength_u64le || payloadHash_32B)`
pub fn compute_leaf_hash(
    key: &str,
    codec_u8: u8,
    raw_length: u64,
    stored_length: u64,
    payload_hash: &[u8; 32],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"atlas-v4-leaf\0");
    h.update(key.as_bytes());
    h.update(b"\0");
    h.update([codec_u8]);
    h.update(raw_length.to_le_bytes());
    h.update(stored_length.to_le_bytes());
    h.update(payload_hash);
    h.finalize().into()
}

/// Domain-separated v4 page content digest (`docs/FORMAT-V4.md` §3.1):
/// `SHA256("atlas-v4-page\0" || pageKey_utf8 || "\0" || leafHash_0 || ... || leafHash_k)`
pub fn compute_page_content_hash(page_key: &str, leaf_hashes: &[[u8; 32]]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"atlas-v4-page\0");
    h.update(page_key.as_bytes());
    h.update(b"\0");
    for leaf in leaf_hashes {
        h.update(leaf);
    }
    h.finalize().into()
}

/// Domain-separated v4 family Merkle root (`docs/FORMAT-V4.md` §3.1):
/// `SHA256("atlas-v4-family\0" || familyId_utf8 || "\0" || schemaId_utf8 || "@" || schemaVersion_ascii || "\0" || pageContentHash_0 || ... || pageContentHash_n)`
pub fn compute_family_merkle_root(
    family_id: &str,
    schema_id: &str,
    schema_version: u32,
    page_content_hashes: &[[u8; 32]],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"atlas-v4-family\0");
    h.update(family_id.as_bytes());
    h.update(b"\0");
    h.update(schema_id.as_bytes());
    h.update(b"@");
    h.update(schema_version.to_string().as_bytes());
    h.update(b"\0");
    for page in page_content_hashes {
        h.update(page);
    }
    h.finalize().into()
}

// --- Binary `FAM1` & `PAG1` codecs ---

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TilePackDescriptor {
    pub min_zoom: u8,
    pub pack_size: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fam1PageEntry {
    pub page_key: String,
    pub page_kind: u8,
    pub z: Option<u8>,
    pub px: Option<u32>,
    pub py: Option<u32>,
    pub page_codec: u8,
    pub block_count: u32,
    pub page_blob_length: u32,
    pub page_raw_length: u32,
    pub page_blob_hash: [u8; 32],
    pub page_content_hash: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fam1Root {
    pub family_id: String,
    pub schema_id: String,
    pub schema_version: u32,
    pub merkle_root: [u8; 32],
    pub total_bytes: u64,
    pub total_blocks: u64,
    pub tile_pack: Option<TilePackDescriptor>,
    pub pages: Vec<Fam1PageEntry>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pag1Entry {
    pub key: String,
    pub codec: u8,
    pub stored_length: u64,
    pub raw_length: u64,
    pub features: u32,
    pub z: Option<u8>,
    pub x: Option<u32>,
    pub y: Option<u32>,
    pub payload_hash: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pag1Page {
    pub page_key: String,
    pub entries: Vec<Pag1Entry>,
}

struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|&e| e <= self.buf.len())
            .context("Unexpected EOF in binary directory blob")?;
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }

    fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }

    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }

    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }

    fn hash32(&mut self) -> Result<[u8; 32]> {
        Ok(self.take(32)?.try_into().unwrap())
    }

    fn str_u16(&mut self) -> Result<String> {
        let len = self.u16()? as usize;
        let bytes = self.take(len)?;
        Ok(std::str::from_utf8(bytes)
            .context("Invalid UTF-8 string in binary directory blob")?
            .to_owned())
    }

    fn ensure_eof(&self) -> Result<()> {
        ensure!(
            self.pos == self.buf.len(),
            "Trailing {} bytes in binary directory blob",
            self.buf.len() - self.pos
        );
        Ok(())
    }
}

fn write_str_u16(out: &mut Vec<u8>, s: &str) -> Result<()> {
    let len = u16::try_from(s.len()).context("Directory string exceeds u16 length")?;
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(s.as_bytes());
    Ok(())
}

/// Encode a `FAM1` root node to its canonical uncompressed binary representation.
pub fn encode_fam1(fam: &Fam1Root) -> Result<Vec<u8>> {
    ensure!(!fam.family_id.is_empty(), "Empty FAM1 family_id");
    ensure!(!fam.schema_id.is_empty(), "Empty FAM1 schema_id");
    ensure!(fam.schema_version >= 1, "Invalid FAM1 schema_version");

    let mut out = Vec::new();
    out.extend_from_slice(FAM1_MAGIC);
    out.extend_from_slice(&DIR_BLOB_VERSION.to_le_bytes());
    let flags = if fam.tile_pack.is_some() {
        FAM1_FLAG_HAS_TILE_PACK
    } else {
        0
    };
    out.extend_from_slice(&flags.to_le_bytes());
    write_str_u16(&mut out, &fam.family_id)?;
    write_str_u16(&mut out, &fam.schema_id)?;
    out.extend_from_slice(&fam.schema_version.to_le_bytes());
    out.extend_from_slice(&fam.merkle_root);
    out.extend_from_slice(&fam.total_bytes.to_le_bytes());
    out.extend_from_slice(&fam.total_blocks.to_le_bytes());
    if let Some(tp) = fam.tile_pack {
        ensure!(
            tp.min_zoom <= 24 && matches!(tp.pack_size, 4 | 8),
            "Invalid FAM1 tilePack"
        );
        out.push(tp.min_zoom);
        out.push(tp.pack_size);
    }
    let page_count = u32::try_from(fam.pages.len()).context("FAM1 page_count overflow")?;
    out.extend_from_slice(&page_count.to_le_bytes());

    let mut prev_key: Option<&[u8]> = None;
    for page in &fam.pages {
        if let Some(prev) = prev_key {
            ensure!(
                prev < page.page_key.as_bytes(),
                "FAM1 pages must be strictly sorted by UTF-8 page_key"
            );
        }
        prev_key = Some(page.page_key.as_bytes());
        ensure!(
            page.page_kind <= PAGE_KIND_PACKED,
            "Invalid FAM1 page_kind {}",
            page.page_kind
        );
        IndexCodec::from_u8(page.page_codec)?;
        write_str_u16(&mut out, &page.page_key)?;
        out.push(page.page_kind);
        if page.page_kind != PAGE_KIND_ROOT {
            let z = page.z.context("Spatial FAM1 page missing z")?;
            let px = page.px.context("Spatial FAM1 page missing px")?;
            let py = page.py.context("Spatial FAM1 page missing py")?;
            out.push(z);
            out.extend_from_slice(&px.to_le_bytes());
            out.extend_from_slice(&py.to_le_bytes());
        }
        out.push(page.page_codec);
        out.extend_from_slice(&page.block_count.to_le_bytes());
        out.extend_from_slice(&page.page_blob_length.to_le_bytes());
        out.extend_from_slice(&page.page_raw_length.to_le_bytes());
        out.extend_from_slice(&page.page_blob_hash);
        out.extend_from_slice(&page.page_content_hash);
    }
    Ok(out)
}

/// Decode and validate an uncompressed `FAM1` root node (strict trailing-byte & Merkle root check).
pub fn decode_fam1(bytes: &[u8]) -> Result<Fam1Root> {
    let mut r = BinReader::new(bytes);
    ensure!(r.take(4)? == FAM1_MAGIC, "Invalid FAM1 magic");
    let version = r.u16()?;
    ensure!(
        version == DIR_BLOB_VERSION,
        "Unsupported FAM1 version {version}"
    );
    let flags = r.u16()?;
    ensure!(
        (flags & !FAM1_FLAG_HAS_TILE_PACK) == 0,
        "Unknown FAM1 flags 0x{flags:x}"
    );
    let family_id = r.str_u16()?;
    ensure!(!family_id.is_empty(), "Empty FAM1 family_id");
    let schema_id = r.str_u16()?;
    ensure!(!schema_id.is_empty(), "Empty FAM1 schema_id");
    let schema_version = r.u32()?;
    ensure!(schema_version >= 1, "Invalid FAM1 schema_version");
    let merkle_root = r.hash32()?;
    let total_bytes = r.u64()?;
    let total_blocks = r.u64()?;
    let tile_pack = if (flags & FAM1_FLAG_HAS_TILE_PACK) != 0 {
        let min_zoom = r.u8()?;
        let pack_size = r.u8()?;
        ensure!(
            min_zoom <= 24 && matches!(pack_size, 4 | 8),
            "Invalid FAM1 tilePack ({min_zoom}, {pack_size})"
        );
        Some(TilePackDescriptor {
            min_zoom,
            pack_size,
        })
    } else {
        None
    };

    let page_count = r.u32()?;
    ensure!(
        page_count <= MAX_FAM1_PAGES,
        "FAM1 page_count {page_count} exceeds cap"
    );
    let mut pages = Vec::with_capacity(page_count.min(4096) as usize);
    let mut page_content_hashes = Vec::with_capacity(page_count.min(4096) as usize);
    let mut prev_key: Option<Vec<u8>> = None;
    let mut block_sum: u64 = 0;

    for _ in 0..page_count {
        let page_key = r.str_u16()?;
        ensure!(!page_key.is_empty(), "Empty FAM1 page_key");
        if let Some(prev) = &prev_key {
            ensure!(
                prev.as_slice() < page_key.as_bytes(),
                "FAM1 pages are not strictly sorted by UTF-8 page_key"
            );
        }
        prev_key = Some(page_key.as_bytes().to_vec());

        let page_kind = r.u8()?;
        ensure!(
            page_kind <= PAGE_KIND_PACKED,
            "Invalid FAM1 page_kind {page_kind}"
        );
        let (z, px, py) = if page_kind != PAGE_KIND_ROOT {
            (Some(r.u8()?), Some(r.u32()?), Some(r.u32()?))
        } else {
            (None, None, None)
        };
        let page_codec = r.u8()?;
        IndexCodec::from_u8(page_codec)?;
        let block_count = r.u32()?;
        let page_blob_length = r.u32()?;
        let page_raw_length = r.u32()?;
        ensure!(page_blob_length > 0, "FAM1 page has zero page_blob_length");
        let page_blob_hash = r.hash32()?;
        let page_content_hash = r.hash32()?;

        block_sum = block_sum
            .checked_add(block_count as u64)
            .context("FAM1 block_count overflow")?;
        page_content_hashes.push(page_content_hash);
        pages.push(Fam1PageEntry {
            page_key,
            page_kind,
            z,
            px,
            py,
            page_codec,
            block_count,
            page_blob_length,
            page_raw_length,
            page_blob_hash,
            page_content_hash,
        });
    }
    r.ensure_eof()?;

    ensure!(
        block_sum == total_blocks,
        "FAM1 total_blocks {total_blocks} != sum of page block_counts {block_sum}"
    );
    let expected_root =
        compute_family_merkle_root(&family_id, &schema_id, schema_version, &page_content_hashes);
    ensure!(
        expected_root == merkle_root,
        "FAM1 merkle_root mismatch against page_content_hashes"
    );

    Ok(Fam1Root {
        family_id,
        schema_id,
        schema_version,
        merkle_root,
        total_bytes,
        total_blocks,
        tile_pack,
        pages,
    })
}

/// Encode a `PAG1` leaf directory page to its canonical uncompressed binary representation.
pub fn encode_pag1(page: &Pag1Page) -> Result<Vec<u8>> {
    ensure!(!page.page_key.is_empty(), "Empty PAG1 page_key");
    let mut out = Vec::new();
    out.extend_from_slice(PAG1_MAGIC);
    out.extend_from_slice(&DIR_BLOB_VERSION.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // flags = 0
    write_str_u16(&mut out, &page.page_key)?;
    let entry_count = u32::try_from(page.entries.len()).context("PAG1 entry_count overflow")?;
    out.extend_from_slice(&entry_count.to_le_bytes());

    let mut prev_key: Option<&[u8]> = None;
    for entry in &page.entries {
        if let Some(prev) = prev_key {
            ensure!(
                prev < entry.key.as_bytes(),
                "PAG1 entries must be strictly sorted by UTF-8 key"
            );
        }
        prev_key = Some(entry.key.as_bytes());
        IndexCodec::from_u8(entry.codec)?;
        write_str_u16(&mut out, &entry.key)?;
        out.push(entry.codec);
        let has_zxy = entry.z.is_some() || entry.x.is_some() || entry.y.is_some();
        let entry_flags = if has_zxy { PAG1_ENTRY_HAS_ZXY } else { 0 };
        out.push(entry_flags);
        out.extend_from_slice(&entry.stored_length.to_le_bytes());
        out.extend_from_slice(&entry.raw_length.to_le_bytes());
        out.extend_from_slice(&entry.features.to_le_bytes());
        if has_zxy {
            let z = entry.z.context("PAG1 entry missing z")?;
            let x = entry.x.context("PAG1 entry missing x")?;
            let y = entry.y.context("PAG1 entry missing y")?;
            out.push(z);
            out.extend_from_slice(&x.to_le_bytes());
            out.extend_from_slice(&y.to_le_bytes());
        }
        out.extend_from_slice(&entry.payload_hash);
    }
    Ok(out)
}

/// Decode and validate an uncompressed `PAG1` leaf directory page (strict EOF & sort check).
pub fn decode_pag1(bytes: &[u8]) -> Result<Pag1Page> {
    let mut r = BinReader::new(bytes);
    ensure!(r.take(4)? == PAG1_MAGIC, "Invalid PAG1 magic");
    let version = r.u16()?;
    ensure!(
        version == DIR_BLOB_VERSION,
        "Unsupported PAG1 version {version}"
    );
    let flags = r.u16()?;
    ensure!(flags == 0, "Unknown PAG1 flags 0x{flags:x}");
    let page_key = r.str_u16()?;
    ensure!(!page_key.is_empty(), "Empty PAG1 page_key");
    let entry_count = r.u32()?;
    ensure!(
        entry_count <= MAX_PAG1_ENTRIES,
        "PAG1 entry_count {entry_count} exceeds cap"
    );

    let mut entries = Vec::with_capacity(entry_count.min(1024) as usize);
    let mut prev_key: Option<Vec<u8>> = None;
    for _ in 0..entry_count {
        let key = r.str_u16()?;
        ensure!(!key.is_empty(), "Empty PAG1 entry key");
        if let Some(prev) = &prev_key {
            ensure!(
                prev.as_slice() < key.as_bytes(),
                "PAG1 entries are not strictly sorted by UTF-8 key"
            );
        }
        prev_key = Some(key.as_bytes().to_vec());
        let codec = r.u8()?;
        IndexCodec::from_u8(codec)?;
        let entry_flags = r.u8()?;
        ensure!(
            (entry_flags & !PAG1_ENTRY_HAS_ZXY) == 0,
            "Unknown PAG1 entry_flags 0x{entry_flags:x}"
        );
        let stored_length = r.u64()?;
        let raw_length = r.u64()?;
        if codec == CODEC_RAW {
            ensure!(
                raw_length == stored_length,
                "PAG1 raw entry has raw_length {raw_length} != stored_length {stored_length}"
            );
        }
        let features = r.u32()?;
        let (z, x, y) = if (entry_flags & PAG1_ENTRY_HAS_ZXY) != 0 {
            (Some(r.u8()?), Some(r.u32()?), Some(r.u32()?))
        } else {
            (None, None, None)
        };
        let payload_hash = r.hash32()?;
        entries.push(Pag1Entry {
            key,
            codec,
            stored_length,
            raw_length,
            features,
            z,
            x,
            y,
            payload_hash,
        });
    }
    r.ensure_eof()?;
    Ok(Pag1Page { page_key, entries })
}

impl Pag1Page {
    /// Compute the deterministic `pageContentHash` of this `PAG1` page.
    pub fn content_hash(&self) -> [u8; 32] {
        let leaves: Vec<[u8; 32]> = self
            .entries
            .iter()
            .map(|e| {
                compute_leaf_hash(
                    &e.key,
                    e.codec,
                    e.raw_length,
                    e.stored_length,
                    &e.payload_hash,
                )
            })
            .collect();
        compute_page_content_hash(&self.page_key, &leaves)
    }
}

// --- Root index JSON structs & `DataFamilyV4` ---

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FamilySchema {
    pub id: String,
    pub version: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FamilyCoverage {
    pub bounds: [f64; 4],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_zoom: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_zoom: Option<u8>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFamilyV4 {
    pub id: String,
    #[serde(default = "default_family_version")]
    pub version: u32,
    pub schema: FamilySchema,
    pub encoding: String,
    pub block_prefix: String,
    pub coverage: FamilyCoverage,
    pub merkle_root: String,
    pub bytes: u64,
    pub block_count: u64,
    pub directory_root_hash: String,
    pub directory_root_offset: u64,
    pub directory_root_length: u64,
    pub directory_root_codec: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tile_pack: Option<TilePackDescriptor>,
}

fn default_family_version() -> u32 {
    1
}

impl DataFamilyV4 {
    pub fn validate(&self, payload_region_len: u64) -> Result<()> {
        ensure!(
            self.version == 1,
            "Unsupported DataFamilyV4 version {}",
            self.version
        );
        ensure!(
            !self.id.is_empty() && self.id.len() <= 128,
            "Invalid DataFamilyV4 id"
        );
        ensure!(
            !self.schema.id.is_empty() && self.schema.version >= 1,
            "Invalid DataFamilyV4 schema"
        );
        ensure!(!self.encoding.is_empty(), "Empty DataFamilyV4 encoding");
        ensure!(
            !self.block_prefix.is_empty()
                && self.block_prefix.ends_with('/')
                && !self.block_prefix.contains(".."),
            "Invalid DataFamilyV4 blockPrefix '{}'",
            self.block_prefix
        );
        let b = self.coverage.bounds;
        ensure!(
            b.iter().all(|v| v.is_finite())
                && b[0] >= -180.0
                && b[2] <= 180.0
                && b[1] >= -90.0
                && b[3] <= 90.0
                && b[0] < b[2]
                && b[1] < b[3],
            "Invalid DataFamilyV4 coverage bounds"
        );
        if self.coverage.min_zoom.is_some() || self.coverage.max_zoom.is_some() {
            let (Some(lo), Some(hi)) = (self.coverage.min_zoom, self.coverage.max_zoom) else {
                bail!("DataFamilyV4 coverage must specify both minZoom and maxZoom");
            };
            ensure!(lo <= hi && hi <= 24, "Invalid DataFamilyV4 zoom range");
        }
        hash(&self.merkle_root).context("Invalid DataFamilyV4 merkleRoot")?;
        hash(&self.directory_root_hash).context("Invalid DataFamilyV4 directoryRootHash")?;
        ensure!(
            self.bytes <= MAX_SAFE_INTEGER && self.block_count <= MAX_SAFE_INTEGER,
            "DataFamilyV4 counts exceed safe integer bound"
        );
        ensure!(
            self.directory_root_length > 0 && self.directory_root_length <= MAX_METADATA,
            "Invalid DataFamilyV4 directoryRootLength {}",
            self.directory_root_length
        );
        ensure!(
            self.directory_root_offset
                .checked_add(self.directory_root_length)
                .is_some_and(|end| end <= payload_region_len),
            "DataFamilyV4 directoryRoot range exceeds archive payload/directory region"
        );
        ensure!(
            matches!(self.directory_root_codec.as_str(), "zstd" | "gzip"),
            "Invalid DataFamilyV4 directoryRootCodec '{}'",
            self.directory_root_codec
        );
        if let Some(tp) = self.tile_pack {
            ensure!(
                tp.min_zoom <= 24 && matches!(tp.pack_size, 4 | 8),
                "Invalid DataFamilyV4 tilePack"
            );
        }
        Ok(())
    }

    /// Serialize into the exact `V3_MSG_CATALOG_REQ` v4 family advertisement JSON
    /// (excluding file-local `directoryRootOffset`).
    pub fn to_catalog_json(&self) -> Value {
        let mut coverage = json!({ "bounds": self.coverage.bounds });
        if let Some(min_z) = self.coverage.min_zoom {
            coverage["minZoom"] = json!(min_z);
        }
        if let Some(max_z) = self.coverage.max_zoom {
            coverage["maxZoom"] = json!(max_z);
        }
        let mut obj = json!({
            "id": self.id,
            "schema": {
                "id": self.schema.id,
                "version": self.schema.version,
            },
            "merkleRoot": self.merkle_root,
            "directoryRootHash": self.directory_root_hash,
            "directoryRootLength": self.directory_root_length,
            "directoryRootCodec": self.directory_root_codec,
            "blockPrefix": self.block_prefix,
            "encoding": self.encoding,
            "coverage": coverage,
            "bytes": self.bytes,
            "blockCount": self.block_count,
        });
        if let Some(tp) = self.tile_pack {
            obj["tilePack"] = json!({
                "minZoom": tp.min_zoom,
                "packSize": tp.pack_size,
            });
        }
        obj
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockDescriptor {
    pub key: String,
    pub offset: u64,
    pub length: u64,
    pub hash: String,
    #[serde(default)]
    pub features: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_length: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub z: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexPageDescriptor {
    pub key: String,
    pub offset: u64,
    pub length: u64,
    pub hash: String,
    #[serde(default)]
    pub features: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_length: Option<u64>,
    pub prefix: String,
    pub z: u32,
    pub x: u32,
    pub y: u32,
    pub count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merkle_hash: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
struct RootFooterRaw {
    manifest: Value,
    #[serde(default)]
    families: Vec<DataFamilyV4>,
    #[serde(default)]
    blocks: Vec<BlockDescriptor>,
    #[serde(default)]
    pages: Vec<IndexPageDescriptor>,
}

/// One indexed block slice inside an `.atlas` v4 file (`sha256 -> (abs_offset, length)`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct IndexedBlock {
    pub hash: [u8; 32],
    /// Absolute file byte offset (`ATLAS_HEADER_SIZE + rel_offset`).
    pub abs_offset: u64,
    /// Exact stored byte length on disk.
    pub length: u64,
}

/// Fully validated `.atlas` v4 archive index ready for zero-overfetch FIPS serving.
#[derive(Clone, Debug)]
pub struct AtlasV4Archive {
    pub header: AtlasHeader,
    pub manifest: Value,
    pub snapshot: String,
    pub families: Vec<DataFamilyV4>,
    /// All content-addressed blobs inside this archive:
    /// every `FAM1` root, every `PAG1` leaf page, and every payload block (root + spatial).
    pub indexed_blobs: Vec<IndexedBlock>,
}

fn validate_block_descriptor(b: &BlockDescriptor, max_rel_end: u64) -> Result<[u8; 32]> {
    ensure!(!b.key.is_empty(), "Empty block key");
    ensure!(
        b.offset <= MAX_SAFE_INTEGER && b.length <= MAX_SAFE_INTEGER,
        "Block range exceeds safe integer bound"
    );
    ensure!(
        b.offset
            .checked_add(b.length)
            .is_some_and(|end| end <= max_rel_end),
        "Block '{}' range [{}, +{}) exceeds archive bound {}",
        b.key,
        b.offset,
        b.length,
        max_rel_end
    );
    match b.codec.as_deref() {
        None => {
            ensure!(
                b.raw_length.is_none(),
                "Uncompressed block '{}' must not specify rawLength",
                b.key
            );
        }
        Some("gzip" | "zstd") => {
            let raw_len = b.raw_length.context("Compressed block missing rawLength")?;
            ensure!(
                raw_len <= MAX_BLOCK_RAW_BYTES,
                "Block '{}' rawLength {raw_len} exceeds cap",
                b.key
            );
        }
        Some(other) => bail!("Unsupported block codec '{other}' for '{}'", b.key),
    }
    hash(&b.hash).with_context(|| format!("Invalid block hash for '{}'", b.key))
}

fn validate_manifest(manifest: &Value) -> Result<String> {
    ensure!(
        manifest["format"] == "atlas" && manifest["version"] == 1,
        "Invalid ATLAS manifest format/version"
    );
    let snapshot = manifest["snapshot"]
        .as_str()
        .context("Missing manifest.snapshot")?;
    hash(snapshot).context("Invalid manifest.snapshot")?;
    ensure!(
        manifest["name"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.len() < 512),
        "Invalid manifest.name"
    );
    let b = manifest["bounds"]
        .as_array()
        .context("Missing manifest.bounds")?;
    ensure!(b.len() == 4, "Invalid manifest.bounds length");
    let n: Vec<f64> = b
        .iter()
        .map(|v| v.as_f64().context("Non-numeric manifest bound"))
        .collect::<Result<_>>()?;
    ensure!(
        n.iter().all(|v| v.is_finite())
            && n[0] >= -180.0
            && n[2] <= 180.0
            && n[1] >= -90.0
            && n[3] <= 90.0
            && n[0] < n[2]
            && n[1] < n[3],
        "Invalid manifest geographic bounds"
    );
    let min_z = manifest["minZoom"]
        .as_u64()
        .context("Missing manifest.minZoom")?;
    let max_z = manifest["maxZoom"]
        .as_u64()
        .context("Missing manifest.maxZoom")?;
    ensure!(min_z <= max_z && max_z <= 18, "Invalid manifest zoom range");
    Ok(snapshot.to_owned())
}

/// Open, validate, and build the complete direct `sha256 -> (abs_offset, length)` block index
/// for an `.atlas` v4 archive on disk.
///
/// Validates:
/// - 32-byte `ATLAS001` v4 header and exact file length
/// - Compressed root index footer (`zstd` or `gzip` or raw, bounded <= 64 MiB)
/// - Every `DataFamilyV4` descriptor (`merkleRoot`, `directoryRootHash`, bounds, counts)
/// - Every `FAM1` root blob (SHA-256 + binary decode + `merkle_root` recomputation)
/// - Every contiguous `PAG1` leaf directory blob prior to `FAM1` (SHA-256 verification)
/// - Every root payload block in `blocks[]` and every spatial payload block in `pages[]`
/// - Non-overlapping archive layout ranges
pub fn open_v4_archive(file: &File, file_len: u64) -> Result<AtlasV4Archive> {
    ensure!(file_len >= ATLAS_HEADER_SIZE, "Truncated ATLAS archive");
    let mut header_bytes = [0u8; 32];
    file.read_exact_at(&mut header_bytes, 0)?;
    let header = parse_header(&header_bytes)?;
    ensure!(
        header.version == ATLAS_VERSION_4,
        "Expected ATLAS v4 archive, got version {}",
        header.version
    );
    ensure!(
        header.file_length == file_len,
        "ATLAS header fileLength {} != actual file length {file_len}",
        header.file_length
    );

    let index_len = header.index_length() as usize;
    let mut index_compressed = vec![0u8; index_len];
    file.read_exact_at(&mut index_compressed, header.index_offset)?;
    let index_raw = decompress_bounded(
        &index_compressed,
        header.index_codec()?,
        MAX_METADATA as usize,
    )
    .context("Decompress ATLAS v4 root index footer")?;
    ensure!(!index_raw.is_empty(), "Empty ATLAS v4 root index footer");

    let footer: RootFooterRaw =
        serde_json::from_slice(&index_raw).context("Parse ATLAS v4 root index JSON")?;
    let snapshot = validate_manifest(&footer.manifest)?;

    ensure!(
        !footer.families.is_empty() && footer.families.len() <= MAX_FAMILIES,
        "ATLAS v4 archive must contain 1..={MAX_FAMILIES} DataFamilyV4 descriptors"
    );

    let payload_region_len = header.payload_region_len();
    let mut seen_fam_ids = HashSet::new();
    for fam in &footer.families {
        fam.validate(payload_region_len)?;
        ensure!(
            seen_fam_ids.insert(fam.id.clone()),
            "Duplicate DataFamilyV4 id '{}'",
            fam.id
        );
    }

    // Track non-overlapping relative byte intervals [start, end) across regions.
    let mut regions: Vec<(u64, u64)> = Vec::new();
    let mut indexed_blobs: Vec<IndexedBlock> = Vec::new();
    let mut indexed_payload_hashes: HashSet<[u8; 32]> = HashSet::new();

    // 1. Validate & index root non-spatial payload blocks.
    let mut root_keys = HashSet::new();
    for b in &footer.blocks {
        let digest = validate_block_descriptor(b, payload_region_len)?;
        ensure!(
            root_keys.insert(b.key.as_str()),
            "Duplicate root block '{}'",
            b.key
        );
        if b.length > 0 {
            regions.push((b.offset, b.offset + b.length));
        }
        indexed_payload_hashes.insert(digest);
        indexed_blobs.push(IndexedBlock {
            hash: digest,
            abs_offset: ATLAS_HEADER_SIZE + b.offset,
            length: b.length,
        });
    }

    // 2. Validate & index HTTPS spatial directory pages (`pages[]`) and every spatial payload block inside them.
    let mut seen_page_keys = HashSet::new();
    for page in &footer.pages {
        ensure!(
            !page.key.is_empty() && seen_page_keys.insert(page.key.as_str()),
            "Duplicate or empty IndexPage key '{}'",
            page.key
        );
        let page_hash = hash(&page.hash)
            .with_context(|| format!("Invalid IndexPage hash for '{}'", page.key))?;
        let page_codec = match page.codec.as_deref() {
            Some("zstd") => IndexCodec::Zstd,
            Some("gzip") => IndexCodec::Gzip,
            other => bail!(
                "Invalid IndexPage codec {:?} for '{}'",
                other,
                page.key
            ),
        };
        let raw_len = page
            .raw_length
            .context("IndexPage missing rawLength")?;
        ensure!(
            raw_len <= MAX_METADATA,
            "IndexPage '{}' rawLength exceeds MAX_METADATA",
            page.key
        );
        ensure!(
            page.length > 0 && page.length <= MAX_METADATA,
            "IndexPage '{}' invalid length {}",
            page.key,
            page.length
        );
        ensure!(
            page.offset
                .checked_add(page.length)
                .is_some_and(|end| end <= payload_region_len),
            "IndexPage '{}' range out of bounds",
            page.key
        );
        if let Some(mh) = &page.merkle_hash {
            hash(mh).with_context(|| format!("Invalid IndexPage merkleHash for '{}'", page.key))?;
        }
        regions.push((page.offset, page.offset + page.length));

        let mut page_bytes = vec![0u8; page.length as usize];
        file.read_exact_at(&mut page_bytes, ATLAS_HEADER_SIZE + page.offset)?;
        let actual_page_hash: [u8; 32] = Sha256::digest(&page_bytes).into();
        ensure!(
            actual_page_hash == page_hash,
            "IndexPage '{}' SHA-256 mismatch",
            page.key
        );

        let decompressed = decompress_bounded(&page_bytes, page_codec, raw_len as usize)
            .with_context(|| format!("Decompress IndexPage '{}'", page.key))?;
        ensure!(
            decompressed.len() as u64 == raw_len,
            "IndexPage '{}' decoded length {} != rawLength {raw_len}",
            page.key,
            decompressed.len()
        );
        let entries: Vec<BlockDescriptor> = serde_json::from_slice(&decompressed)
            .with_context(|| format!("Parse IndexPage JSON '{}'", page.key))?;
        ensure!(
            entries.len() == page.count as usize,
            "IndexPage '{}' entry count {} != declared count {}",
            page.key,
            entries.len(),
            page.count
        );

        let mut entry_keys = HashSet::new();
        for b in &entries {
            let digest = validate_block_descriptor(b, page.offset)?;
            ensure!(
                entry_keys.insert(b.key.as_str()),
                "Duplicate block '{}' in page '{}'",
                b.key,
                page.key
            );
            if b.length > 0 {
                regions.push((b.offset, b.offset + b.length));
            }
            indexed_payload_hashes.insert(digest);
            indexed_blobs.push(IndexedBlock {
                hash: digest,
                abs_offset: ATLAS_HEADER_SIZE + b.offset,
                length: b.length,
            });
        }
    }

    // 3. Validate & index every family's `FAM1` root blob AND contiguous preceding `PAG1` blobs!
    for fam in &footer.families {
        let expected_fam_hash = hash(&fam.directory_root_hash)?;
        let expected_merkle_root = hash(&fam.merkle_root)?;
        let fam_codec = IndexCodec::from_opt_str(Some(fam.directory_root_codec.as_str()))?;
        let fam_abs_offset = ATLAS_HEADER_SIZE + fam.directory_root_offset;

        let mut fam_bytes = vec![0u8; fam.directory_root_length as usize];
        file.read_exact_at(&mut fam_bytes, fam_abs_offset)?;
        let actual_fam_hash: [u8; 32] = Sha256::digest(&fam_bytes).into();
        ensure!(
            actual_fam_hash == expected_fam_hash,
            "FAM1 SHA-256 mismatch for family '{}'",
            fam.id
        );

        let fam_raw = decompress_bounded(&fam_bytes, fam_codec, MAX_METADATA as usize)
            .with_context(|| format!("Decompress FAM1 for family '{}'", fam.id))?;
        let fam1 = decode_fam1(&fam_raw)
            .with_context(|| format!("Decode FAM1 for family '{}'", fam.id))?;

        ensure!(
            fam1.family_id == fam.id
                && fam1.schema_id == fam.schema.id
                && fam1.schema_version == fam.schema.version
                && fam1.merkle_root == expected_merkle_root
                && fam1.total_bytes == fam.bytes
                && fam1.total_blocks == fam.block_count
                && fam1.tile_pack == fam.tile_pack,
            "FAM1 metadata mismatch against footer DataFamilyV4 for '{}'",
            fam.id
        );

        // Contiguous PAG1 blobs immediately precede FAM1 in exact FAM1.pages order.
        let total_pag_bytes: u64 = fam1
            .pages
            .iter()
            .try_fold(0u64, |acc, p| acc.checked_add(p.page_blob_length as u64))
            .context("Family PAG1 total byte overflow")?;
        let pag_start_rel = fam
            .directory_root_offset
            .checked_sub(total_pag_bytes)
            .with_context(|| {
                format!(
                    "Family '{}' PAG1 region ({total_pag_bytes} B) underflows directoryRootOffset {}",
                    fam.id, fam.directory_root_offset
                )
            })?;

        regions.push((
            pag_start_rel,
            fam.directory_root_offset + fam.directory_root_length,
        ));

        let mut cursor_rel = pag_start_rel;
        for p in &fam1.pages {
            let pag_len = p.page_blob_length as u64;
            let pag_abs = ATLAS_HEADER_SIZE + cursor_rel;
            let mut pag_bytes = vec![0u8; p.page_blob_length as usize];
            file.read_exact_at(&mut pag_bytes, pag_abs)?;
            let actual_pag_hash: [u8; 32] = Sha256::digest(&pag_bytes).into();
            ensure!(
                actual_pag_hash == p.page_blob_hash,
                "PAG1 '{}' SHA-256 mismatch in family '{}'",
                p.page_key,
                fam.id
            );

            // Verify PAG1 payload content hash & confirm every payload block it references is indexed!
            let pag_codec = IndexCodec::from_u8(p.page_codec)?;
            let pag_raw = decompress_bounded(&pag_bytes, pag_codec, p.page_raw_length as usize)
                .with_context(|| format!("Decompress PAG1 '{}'", p.page_key))?;
            ensure!(
                pag_raw.len() == p.page_raw_length as usize,
                "PAG1 '{}' decoded length {} != declared {}",
                p.page_key,
                pag_raw.len(),
                p.page_raw_length
            );
            let pag1 = decode_pag1(&pag_raw)
                .with_context(|| format!("Decode PAG1 '{}'", p.page_key))?;
            ensure!(
                pag1.page_key == p.page_key && pag1.entries.len() == p.block_count as usize,
                "PAG1 '{}' header/count mismatch against FAM1",
                p.page_key
            );
            ensure!(
                pag1.content_hash() == p.page_content_hash,
                "PAG1 '{}' content_hash mismatch against FAM1",
                p.page_key
            );
            for entry in &pag1.entries {
                ensure!(
                    indexed_payload_hashes.contains(&entry.payload_hash),
                    "PAG1 '{}' references unindexed payload hash for key '{}'",
                    p.page_key,
                    entry.key
                );
            }

            indexed_blobs.push(IndexedBlock {
                hash: p.page_blob_hash,
                abs_offset: pag_abs,
                length: pag_len,
            });
            cursor_rel += pag_len;
        }
        ensure!(
            cursor_rel == fam.directory_root_offset,
            "Family '{}' PAG1 cursor mismatch",
            fam.id
        );

        indexed_blobs.push(IndexedBlock {
            hash: expected_fam_hash,
            abs_offset: fam_abs_offset,
            length: fam.directory_root_length,
        });
    }

    // 4. Reject overlapping physical byte ranges anywhere in the archive!
    regions.sort_unstable();
    for pair in regions.windows(2) {
        ensure!(
            pair[0].1 <= pair[1].0,
            "Overlapping archive byte ranges [{}, {}) and [{}, {})",
            pair[0].0,
            pair[0].1,
            pair[1].0,
            pair[1].1
        );
    }

    Ok(AtlasV4Archive {
        header,
        manifest: footer.manifest,
        snapshot,
        families: footer.families,
        indexed_blobs,
    })
}

/// Build a canonical `.atlas` v4 archive in memory from raw payload blocks and family definitions.
/// Useful for deterministic unit & integration tests (mirrors `packages/format/` writer layout).
#[cfg(test)]
pub mod test_builder {
    use super::*;
    use std::collections::BTreeMap;

    pub struct TestInputBlock {
        pub key: String,
        pub stored_bytes: Vec<u8>,
        pub codec: IndexCodec,
        pub raw_length: u64,
        pub features: u32,
        pub spatial: Option<(String, u32, u32, u32)>, // (prefix, z, x, y)
    }

    pub struct TestFamilySpec {
        pub id: String,
        pub schema_id: String,
        pub schema_version: u32,
        pub encoding: String,
        pub block_prefix: String,
        pub bounds: [f64; 4],
        pub min_zoom: Option<u8>,
        pub max_zoom: Option<u8>,
        pub tile_pack: Option<TilePackDescriptor>,
        pub blocks: Vec<TestInputBlock>,
    }

    pub struct BuiltV4Archive {
        pub bytes: Vec<u8>,
        pub snapshot: String,
        pub families: Vec<DataFamilyV4>,
        pub fam1_hashes: Vec<[u8; 32]>,
        pub pag1_hashes: Vec<[u8; 32]>,
        pub payload_hashes: Vec<(String, [u8; 32], Vec<u8>)>,
    }

    pub fn build_v4_archive(
        name: &str,
        bounds: [f64; 4],
        min_zoom: u8,
        max_zoom: u8,
        families_spec: Vec<TestFamilySpec>,
        use_zstd: bool,
    ) -> Result<BuiltV4Archive> {
        let mut body: Vec<u8> = Vec::new();
        let mut root_blocks: Vec<BlockDescriptor> = Vec::new();
        let mut spatial_pages_map: BTreeMap<(String, u32, u32, u32), Vec<BlockDescriptor>> =
            BTreeMap::new();
        let mut payload_hashes: Vec<(String, [u8; 32], Vec<u8>)> = Vec::new();

        // Keep per-family block descriptors for PAG1/FAM1 generation.
        struct FamBlocks {
            spec: TestFamilySpec,
            descs: Vec<(BlockDescriptor, Option<(String, u32, u32, u32)>)>,
        }
        let mut fam_blocks_all: Vec<FamBlocks> = Vec::new();

        // 1. Write all payload blocks contiguously starting at relative offset 0.
        for mut spec in families_spec {
            let mut descs = Vec::new();
            for blk in std::mem::take(&mut spec.blocks) {
                let offset = body.len() as u64;
                let length = blk.stored_bytes.len() as u64;
                let digest: [u8; 32] = Sha256::digest(&blk.stored_bytes).into();
                let hash_hex = hex::encode(digest);
                body.extend_from_slice(&blk.stored_bytes);
                let desc = BlockDescriptor {
                    key: blk.key.clone(),
                    offset,
                    length,
                    hash: hash_hex,
                    features: blk.features as u64,
                    codec: blk.codec.as_str().map(str::to_owned),
                    raw_length: if blk.codec == IndexCodec::Raw {
                        None
                    } else {
                        Some(blk.raw_length)
                    },
                    z: blk.spatial.as_ref().map(|s| s.1),
                    x: blk.spatial.as_ref().map(|s| s.2),
                    y: blk.spatial.as_ref().map(|s| s.3),
                };
                if let Some((ref prefix, z, x, y)) = blk.spatial {
                    spatial_pages_map
                        .entry((prefix.clone(), z, x / 32, y / 32))
                        .or_default()
                        .push(desc.clone());
                } else {
                    root_blocks.push(desc.clone());
                }
                payload_hashes.push((blk.key, digest, blk.stored_bytes));
                descs.push((desc, blk.spatial));
            }
            fam_blocks_all.push(FamBlocks { spec, descs });
        }

        // 2. Write HTTPS IndexPage blobs (sorted by page key).
        let page_codec_str = if use_zstd { "zstd" } else { "gzip" };
        let page_codec_u8 = if use_zstd { CODEC_ZSTD } else { CODEC_GZIP };
        let mut index_pages: Vec<IndexPageDescriptor> = Vec::new();
        for ((prefix, z, px, py), entries) in spatial_pages_map {
            let key = format!("index/{prefix}/{z}/{px}/{py}");
            let raw = serde_json::to_vec(&entries)?;
            let stored = if use_zstd {
                compress_zstd(&raw)
            } else {
                compress_gzip(&raw)?
            };
            let offset = body.len() as u64;
            let length = stored.len() as u64;
            let page_hash = hex::encode(Sha256::digest(&stored));
            // Compute pageContentHash over entries sorted by UTF-8 key.
            let mut sorted_entries = entries.clone();
            sorted_entries.sort_by(|a, b| a.key.as_bytes().cmp(b.key.as_bytes()));
            let leaves: Vec<[u8; 32]> = sorted_entries
                .iter()
                .map(|b| {
                    let c = IndexCodec::from_opt_str(b.codec.as_deref())
                        .unwrap()
                        .to_u8();
                    let raw_len = b.raw_length.unwrap_or(b.length);
                    let ph = hash(&b.hash).unwrap();
                    compute_leaf_hash(&b.key, c, raw_len, b.length, &ph)
                })
                .collect();
            let merkle_hash = hex::encode(compute_page_content_hash(&key, &leaves));
            body.extend_from_slice(&stored);
            index_pages.push(IndexPageDescriptor {
                key,
                offset,
                length,
                hash: page_hash,
                features: 0,
                codec: Some(page_codec_str.to_owned()),
                raw_length: Some(raw.len() as u64),
                prefix,
                z,
                x: px,
                y: py,
                count: entries.len() as u32,
                merkle_hash: Some(merkle_hash),
            });
        }

        // 3. For each family, write contiguous PAG1[0..k-1] immediately followed by FAM1!
        let mut families_out: Vec<DataFamilyV4> = Vec::new();
        let mut fam1_hashes: Vec<[u8; 32]> = Vec::new();
        let mut pag1_hashes: Vec<[u8; 32]> = Vec::new();

        for fb in fam_blocks_all {
            let mut grouped: BTreeMap<String, (u8, Option<(u8, u32, u32)>, Vec<Pag1Entry>)> =
                BTreeMap::new();
            let mut non_spatial: Vec<Pag1Entry> = Vec::new();
            let mut fam_bytes: u64 = 0;
            let fam_blocks_count = fb.descs.len() as u64;

            for (b, sp) in &fb.descs {
                fam_bytes += b.length;
                let c = IndexCodec::from_opt_str(b.codec.as_deref())?.to_u8();
                let raw_len = b.raw_length.unwrap_or(b.length);
                let ph = hash(&b.hash)?;
                let entry = Pag1Entry {
                    key: b.key.clone(),
                    codec: c,
                    stored_length: b.length,
                    raw_length: raw_len,
                    features: b.features as u32,
                    z: sp.as_ref().map(|s| s.1 as u8),
                    x: sp.as_ref().map(|s| s.2),
                    y: sp.as_ref().map(|s| s.3),
                    payload_hash: ph,
                };
                if let Some((prefix, z, x, y)) = sp {
                    let px = x / 32;
                    let py = y / 32;
                    let pk = format!("index/{prefix}/{z}/{px}/{py}");
                    let kind = if prefix.ends_with("/p") {
                        PAGE_KIND_PACKED
                    } else {
                        PAGE_KIND_SPATIAL
                    };
                    grouped
                        .entry(pk)
                        .or_insert_with(|| (kind, Some((*z as u8, px, py)), Vec::new()))
                        .2
                        .push(entry);
                } else {
                    non_spatial.push(entry);
                }
            }
            non_spatial.sort_by(|a, b| a.key.as_bytes().cmp(b.key.as_bytes()));
            for (idx, chunk) in non_spatial.chunks(256).enumerate() {
                let pk = format!("root/{}/{idx}", fb.spec.id);
                grouped.insert(pk, (PAGE_KIND_ROOT, None, chunk.to_vec()));
            }

            let mut fam_pages: Vec<Fam1PageEntry> = Vec::new();
            let mut page_content_hashes: Vec<[u8; 32]> = Vec::new();
            for (pk, (kind, coords, mut entries)) in grouped {
                entries.sort_by(|a, b| a.key.as_bytes().cmp(b.key.as_bytes()));
                let pag = Pag1Page {
                    page_key: pk.clone(),
                    entries,
                };
                let content_hash = pag.content_hash();
                let pag_raw = encode_pag1(&pag)?;
                let pag_stored = if use_zstd {
                    compress_zstd(&pag_raw)
                } else {
                    compress_gzip(&pag_raw)?
                };
                let pag_blob_hash: [u8; 32] = Sha256::digest(&pag_stored).into();
                pag1_hashes.push(pag_blob_hash);
                body.extend_from_slice(&pag_stored);

                page_content_hashes.push(content_hash);
                fam_pages.push(Fam1PageEntry {
                    page_key: pk,
                    page_kind: kind,
                    z: coords.map(|c| c.0),
                    px: coords.map(|c| c.1),
                    py: coords.map(|c| c.2),
                    page_codec: page_codec_u8,
                    block_count: pag.entries.len() as u32,
                    page_blob_length: pag_stored.len() as u32,
                    page_raw_length: pag_raw.len() as u32,
                    page_blob_hash: pag_blob_hash,
                    page_content_hash: content_hash,
                });
            }

            let merkle_root = compute_family_merkle_root(
                &fb.spec.id,
                &fb.spec.schema_id,
                fb.spec.schema_version,
                &page_content_hashes,
            );
            let fam1 = Fam1Root {
                family_id: fb.spec.id.clone(),
                schema_id: fb.spec.schema_id.clone(),
                schema_version: fb.spec.schema_version,
                merkle_root,
                total_bytes: fam_bytes,
                total_blocks: fam_blocks_count,
                tile_pack: fb.spec.tile_pack,
                pages: fam_pages,
            };
            let fam1_raw = encode_fam1(&fam1)?;
            let fam1_stored = if use_zstd {
                compress_zstd(&fam1_raw)
            } else {
                compress_gzip(&fam1_raw)?
            };
            let fam1_offset = body.len() as u64;
            let fam1_len = fam1_stored.len() as u64;
            let fam1_hash: [u8; 32] = Sha256::digest(&fam1_stored).into();
            fam1_hashes.push(fam1_hash);
            body.extend_from_slice(&fam1_stored);

            families_out.push(DataFamilyV4 {
                id: fb.spec.id,
                version: 1,
                schema: FamilySchema {
                    id: fb.spec.schema_id,
                    version: fb.spec.schema_version,
                },
                encoding: fb.spec.encoding,
                block_prefix: fb.spec.block_prefix,
                coverage: FamilyCoverage {
                    bounds: fb.spec.bounds,
                    min_zoom: fb.spec.min_zoom,
                    max_zoom: fb.spec.max_zoom,
                },
                merkle_root: hex::encode(merkle_root),
                bytes: fam_bytes,
                block_count: fam_blocks_count,
                directory_root_hash: hex::encode(fam1_hash),
                directory_root_offset: fam1_offset,
                directory_root_length: fam1_len,
                directory_root_codec: page_codec_str.to_owned(),
                tile_pack: fb.spec.tile_pack,
            });
        }

        // 4. Compute deterministic snapshot and write compressed root footer + 32B header.
        let mut snap_hasher = Sha256::new();
        snap_hasher.update(name.as_bytes());
        for f in &families_out {
            snap_hasher.update(f.id.as_bytes());
            snap_hasher.update(f.merkle_root.as_bytes());
        }
        let snapshot = hex::encode(snap_hasher.finalize());
        let manifest = json!({
            "format": "atlas",
            "version": 1,
            "name": name,
            "bounds": bounds,
            "minZoom": min_zoom,
            "maxZoom": max_zoom,
            "features": 1,
            "peaks": 0,
            "places": [],
            "capabilities": ["vector-tiles"],
            "limitations": [],
            "snapshot": snapshot,
            "tileLayers": ["roads"],
            "source": {
                "url": "https://example.invalid/source.osm.pbf",
                "sha256": "aa".repeat(32),
                "attribution": "Test"
            }
        });
        let footer_json = serde_json::to_vec(&json!({
            "manifest": manifest,
            "families": families_out,
            "blocks": root_blocks,
            "pages": index_pages,
        }))?;
        let footer_stored = if use_zstd {
            compress_zstd(&footer_json)
        } else {
            compress_gzip(&footer_json)?
        };
        let index_offset = ATLAS_HEADER_SIZE + body.len() as u64;
        let file_length = index_offset + footer_stored.len() as u64;
        let flags = if use_zstd {
            HEADER_FLAG_ZSTD_INDEX
        } else {
            HEADER_FLAG_GZIP_INDEX
        };
        let header = encode_header(ATLAS_VERSION_4, flags, index_offset, file_length)?;

        let mut bytes = Vec::with_capacity(file_length as usize);
        bytes.extend_from_slice(&header);
        bytes.extend_from_slice(&body);
        bytes.extend_from_slice(&footer_stored);

        Ok(BuiltV4Archive {
            bytes,
            snapshot,
            families: families_out,
            fam1_hashes,
            pag1_hashes,
            payload_hashes,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::test_builder::*;
    use super::*;

    #[test]
    fn header_parsing_validates_v3_v4_flags_and_bounds() {
        // Valid v4 zstd header
        let h = encode_header(ATLAS_VERSION_4, HEADER_FLAG_ZSTD_INDEX, 1024, 2048).unwrap();
        let parsed = parse_header(&h).unwrap();
        assert_eq!(parsed.version, 4);
        assert_eq!(parsed.index_codec().unwrap(), IndexCodec::Zstd);
        assert_eq!(parsed.index_offset, 1024);
        assert_eq!(parsed.file_length, 2048);

        // Valid v4 gzip header and v3 gzip header
        let h_gz = encode_header(ATLAS_VERSION_4, HEADER_FLAG_GZIP_INDEX, 64, 128).unwrap();
        assert_eq!(parse_header(&h_gz).unwrap().index_codec().unwrap(), IndexCodec::Gzip);
        let h_v3 = encode_header(ATLAS_VERSION_3, HEADER_FLAG_GZIP_INDEX, 64, 128).unwrap();
        assert_eq!(parse_header(&h_v3).unwrap().version, 3);

        // Reject mutually exclusive flags (both gzip & zstd)
        assert!(encode_header(ATLAS_VERSION_4, 3, 64, 128).is_err());
        // Reject unknown flag bits
        assert!(encode_header(ATLAS_VERSION_4, 4, 64, 128).is_err());
        // Reject zstd flag on v3
        assert!(encode_header(ATLAS_VERSION_3, HEADER_FLAG_ZSTD_INDEX, 64, 128).is_err());
        // Reject unsupported versions
        assert!(encode_header(2, 0, 64, 128).is_err());
        assert!(encode_header(5, HEADER_FLAG_ZSTD_INDEX, 64, 128).is_err());
        // Reject out-of-bounds offsets / >64 MiB footer
        assert!(encode_header(ATLAS_VERSION_4, HEADER_FLAG_ZSTD_INDEX, 16, 128).is_err());
        assert!(encode_header(ATLAS_VERSION_4, HEADER_FLAG_ZSTD_INDEX, 128, 128).is_err());
        assert!(
            encode_header(
                ATLAS_VERSION_4,
                HEADER_FLAG_ZSTD_INDEX,
                64,
                64 + MAX_METADATA + 1
            )
            .is_err()
        );
    }

    #[test]
    fn fam1_and_pag1_binary_roundtrip_and_strict_validation() {
        let payload = b"synthetic-til3-payload";
        let payload_hash: [u8; 32] = Sha256::digest(payload).into();
        let pag = Pag1Page {
            page_key: "index/tile/roads/p/14/1/2".into(),
            entries: vec![
                Pag1Entry {
                    key: "tile/roads/14/p/32/64".into(),
                    codec: CODEC_ZSTD,
                    stored_length: payload.len() as u64,
                    raw_length: 128,
                    features: 12,
                    z: Some(14),
                    x: Some(32),
                    y: Some(64),
                    payload_hash,
                },
                Pag1Entry {
                    key: "tile/roads/14/p/33/64".into(),
                    codec: CODEC_RAW,
                    stored_length: payload.len() as u64,
                    raw_length: payload.len() as u64,
                    features: 4,
                    z: Some(14),
                    x: Some(33),
                    y: Some(64),
                    payload_hash,
                },
            ],
        };
        let mut pag_bin = encode_pag1(&pag).unwrap();
        assert_eq!(decode_pag1(&pag_bin).unwrap(), pag);

        // Trailing byte must be rejected!
        pag_bin.push(0x00);
        assert!(decode_pag1(&pag_bin).is_err());
        pag_bin.pop();

        let content_hash = pag.content_hash();
        let pag_zstd = compress_zstd(&pag_bin);
        let pag_blob_hash: [u8; 32] = Sha256::digest(&pag_zstd).into();
        let merkle_root = compute_family_merkle_root("tile:roads", "atlas/tile", 3, &[content_hash]);

        let fam = Fam1Root {
            family_id: "tile:roads".into(),
            schema_id: "atlas/tile".into(),
            schema_version: 3,
            merkle_root,
            total_bytes: (payload.len() * 2) as u64,
            total_blocks: 2,
            tile_pack: Some(TilePackDescriptor {
                min_zoom: 14,
                pack_size: 4,
            }),
            pages: vec![Fam1PageEntry {
                page_key: pag.page_key.clone(),
                page_kind: PAGE_KIND_PACKED,
                z: Some(14),
                px: Some(1),
                py: Some(2),
                page_codec: CODEC_ZSTD,
                block_count: 2,
                page_blob_length: pag_zstd.len() as u32,
                page_raw_length: pag_bin.len() as u32,
                page_blob_hash: pag_blob_hash,
                page_content_hash: content_hash,
            }],
        };
        let mut fam_bin = encode_fam1(&fam).unwrap();
        assert_eq!(decode_fam1(&fam_bin).unwrap(), fam);

        // Trailing byte must be rejected!
        fam_bin.push(0xff);
        assert!(decode_fam1(&fam_bin).is_err());
        fam_bin.pop();

        // Tampered merkle_root must fail verification!
        let mut bad_fam = fam.clone();
        bad_fam.merkle_root[0] ^= 0x01;
        let bad_bin = encode_fam1(&bad_fam).unwrap();
        assert!(decode_fam1(&bad_bin).is_err());
    }

    #[test]
    fn open_v4_archive_indexes_fam1_pag1_and_payload_blocks_for_zstd_and_gzip() {
        for use_zstd in [true, false] {
            let til3_raw = b"TIL3\x00\x00\x00\x00\x00\x00sample-tile-payload";
            let til3_stored = compress_zstd(til3_raw);
            let tpk1_raw = b"TPK1\x04\x01\x00\x0a\x00\x00\x00TIL3payload";
            let tpk1_stored = compress_zstd(tpk1_raw);
            let search_raw = br#"{"hits":["Vienna"]}"#;

            let built = build_v4_archive(
                "Synthetic V4 Alps",
                [15.3, 47.6, 15.72, 48.12],
                0,
                16,
                vec![
                    TestFamilySpec {
                        id: "tile:roads".into(),
                        schema_id: "atlas/tile".into(),
                        schema_version: 3,
                        encoding: "atlas-til3".into(),
                        block_prefix: "tile/roads/".into(),
                        bounds: [15.3, 47.6, 15.72, 48.12],
                        min_zoom: Some(0),
                        max_zoom: Some(16),
                        tile_pack: Some(TilePackDescriptor {
                            min_zoom: 14,
                            pack_size: 4,
                        }),
                        blocks: vec![
                            TestInputBlock {
                                key: "tile/roads/10/556/356".into(),
                                stored_bytes: til3_stored.clone(),
                                codec: IndexCodec::Zstd,
                                raw_length: til3_raw.len() as u64,
                                features: 7,
                                spatial: Some(("tile/roads".into(), 10, 556, 356)),
                            },
                            TestInputBlock {
                                key: "tile/roads/14/p/2224/1424".into(),
                                stored_bytes: tpk1_stored.clone(),
                                codec: IndexCodec::Zstd,
                                raw_length: tpk1_raw.len() as u64,
                                features: 16,
                                spatial: Some(("tile/roads/p".into(), 14, 2224, 1424)),
                            },
                        ],
                    },
                    TestFamilySpec {
                        id: "search".into(),
                        schema_id: "atlas/search".into(),
                        schema_version: 1,
                        encoding: "atlas-search".into(),
                        block_prefix: "search/".into(),
                        bounds: [15.3, 47.6, 15.72, 48.12],
                        min_zoom: None,
                        max_zoom: None,
                        tile_pack: None,
                        blocks: vec![TestInputBlock {
                            key: "search/locations".into(),
                            stored_bytes: search_raw.to_vec(),
                            codec: IndexCodec::Raw,
                            raw_length: search_raw.len() as u64,
                            features: 1,
                            spatial: None,
                        }],
                    },
                ],
                use_zstd,
            )
            .unwrap();

            let tmp = std::env::temp_dir().join(format!(
                "atlas-v4-test-{}-{}.atlas",
                std::process::id(),
                use_zstd
            ));
            std::fs::write(&tmp, &built.bytes).unwrap();
            let file = File::open(&tmp).unwrap();
            let parsed = open_v4_archive(&file, built.bytes.len() as u64).unwrap();
            let _ = std::fs::remove_file(&tmp);

            assert_eq!(parsed.header.version, 4);
            assert_eq!(parsed.snapshot, built.snapshot);
            assert_eq!(parsed.families.len(), 2);

            // Verify every FAM1, PAG1, and payload block is indexed at exact file offset!
            let by_hash: std::collections::HashMap<[u8; 32], (u64, u64)> = parsed
                .indexed_blobs
                .iter()
                .map(|b| (b.hash, (b.abs_offset, b.length)))
                .collect();

            for h in &built.fam1_hashes {
                let &(off, len) = by_hash.get(h).expect("FAM1 root must be indexed");
                let slice = &built.bytes[off as usize..(off + len) as usize];
                assert_eq!(Sha256::digest(slice).as_slice(), h);
            }
            for h in &built.pag1_hashes {
                let &(off, len) = by_hash.get(h).expect("PAG1 page must be indexed");
                let slice = &built.bytes[off as usize..(off + len) as usize];
                assert_eq!(Sha256::digest(slice).as_slice(), h);
            }
            for (_key, h, expected_bytes) in &built.payload_hashes {
                let &(off, len) = by_hash.get(h).expect("payload block must be indexed");
                let slice = &built.bytes[off as usize..(off + len) as usize];
                assert_eq!(slice, expected_bytes.as_slice());
            }

            // Determinism check: verify shared family merkleRoot/FAM1/PAG1 are identical
            // even when packaged without the sibling `search` family!
            let display_only = build_v4_archive(
                "Display Only Shard",
                [15.3, 47.6, 15.72, 48.12],
                0,
                16,
                vec![TestFamilySpec {
                    id: "tile:roads".into(),
                    schema_id: "atlas/tile".into(),
                    schema_version: 3,
                    encoding: "atlas-til3".into(),
                    block_prefix: "tile/roads/".into(),
                    bounds: [15.3, 47.6, 15.72, 48.12],
                    min_zoom: Some(0),
                    max_zoom: Some(16),
                    tile_pack: Some(TilePackDescriptor {
                        min_zoom: 14,
                        pack_size: 4,
                    }),
                    blocks: vec![
                        TestInputBlock {
                            key: "tile/roads/10/556/356".into(),
                            stored_bytes: til3_stored,
                            codec: IndexCodec::Zstd,
                            raw_length: til3_raw.len() as u64,
                            features: 7,
                            spatial: Some(("tile/roads".into(), 10, 556, 356)),
                        },
                        TestInputBlock {
                            key: "tile/roads/14/p/2224/1424".into(),
                            stored_bytes: tpk1_stored,
                            codec: IndexCodec::Zstd,
                            raw_length: tpk1_raw.len() as u64,
                            features: 16,
                            spatial: Some(("tile/roads/p".into(), 14, 2224, 1424)),
                        },
                    ],
                }],
                use_zstd,
            )
            .unwrap();
            assert_eq!(
                display_only.families[0].merkle_root,
                built.families[0].merkle_root
            );
            assert_eq!(
                display_only.families[0].directory_root_hash,
                built.families[0].directory_root_hash
            );
        }
    }

    #[test]
    fn decompress_bounded_enforces_limit_against_expansion_bombs() {
        let zeros = vec![0u8; 64 * 1024];
        let zstd_blob = compress_zstd(&zeros);
        assert!(zstd_blob.len() < 1024);
        assert!(decompress_bounded(&zstd_blob, IndexCodec::Zstd, 4096).is_err());
        assert_eq!(
            decompress_bounded(&zstd_blob, IndexCodec::Zstd, 64 * 1024).unwrap(),
            zeros
        );

        let gzip_blob = compress_gzip(&zeros).unwrap();
        assert!(gzip_blob.len() < 1024);
        assert!(decompress_bounded(&gzip_blob, IndexCodec::Gzip, 4096).is_err());
        assert_eq!(
            decompress_bounded(&gzip_blob, IndexCodec::Gzip, 64 * 1024).unwrap(),
            zeros
        );
    }

    #[test]
    fn zstd_interoperates_byte_for_byte_with_rust_libzstd_and_bun_l6_tpk1_vector() {
        // Exact canonical TPK1 zstd(L6) vector from `crates/osm-import` / `Bun.zstdCompressSync`.
        let expected_tpk1 = hex::decode(
            "54504b310442008e0000001e00000054494c3303000300000003000000020041310a005363686e6565626572670c00576573746175746f6261686e0201034000000001000000000000000000b9001e000504000000e803d007c8010000ac02c701ab020301022500010401000300000001000000030000006400f401c00263e0030006010100000004010002000000000000001c08010000000080004054494c3300000100000004060210000004010002000000a00fa00f63a001",
        )
        .unwrap();
        let compressed_l6 = hex::decode(
            "28b52ffd20bbb5040002081e298055690cd303d4244318e2515071e076081a4fa86ddbfde838aa7244ebad230e198646df4ada9652a6199f14a568d0c8556306073d5d466fe869270396ece97284e6aa263dbaf9fc08400bf0bbc0d39cf3af3655cb2e8cb25daecd02231726158841a8650f328152acbf6fc2c1b0fee9cfbc7054e361050a004815b23a206231acb85809496e5aae5890a8f23b8e1e5f6e0c",
        )
        .unwrap();
        let decoded = decompress_bounded(&compressed_l6, IndexCodec::Zstd, 4096).unwrap();
        assert_eq!(decoded, expected_tpk1);
    }

    #[test]
    fn open_v4_archive_rejects_tampered_fam1_pag1_index_and_truncated_files() {
        let til3_raw = b"TIL3\x00\x00\x00\x00\x00\x00tamper-check";
        let til3_stored = compress_zstd(til3_raw);
        let built = build_v4_archive(
            "Tamper Test",
            [15.0, 47.0, 16.0, 48.0],
            0,
            16,
            vec![TestFamilySpec {
                id: "tile:roads".into(),
                schema_id: "atlas/tile".into(),
                schema_version: 3,
                encoding: "atlas-til3".into(),
                block_prefix: "tile/roads/".into(),
                bounds: [15.0, 47.0, 16.0, 48.0],
                min_zoom: Some(0),
                max_zoom: Some(16),
                tile_pack: None,
                blocks: vec![TestInputBlock {
                    key: "tile/roads/10/556/356".into(),
                    stored_bytes: til3_stored,
                    codec: IndexCodec::Zstd,
                    raw_length: til3_raw.len() as u64,
                    features: 1,
                    spatial: Some(("tile/roads".into(), 10, 556, 356)),
                }],
            }],
            true,
        )
        .unwrap();

        let write_and_open = |tag: &str, data: &[u8]| {
            let p = std::env::temp_dir().join(format!(
                "atlas-v4-tamper-{}-{tag}.atlas",
                std::process::id()
            ));
            std::fs::write(&p, data).unwrap();
            let f = File::open(&p).unwrap();
            let res = open_v4_archive(&f, data.len() as u64);
            let _ = std::fs::remove_file(&p);
            res
        };

        // Baseline valid
        let ok = write_and_open("ok", &built.bytes).unwrap();
        let fam = &ok.families[0];
        let catalog_json = fam.to_catalog_json();
        assert!(catalog_json.get("directoryRootOffset").is_none());
        assert_eq!(catalog_json["id"], "tile:roads");
        assert_eq!(catalog_json["schema"]["id"], "atlas/tile");
        assert_eq!(catalog_json["schema"]["version"], 3);

        // 1. Truncated archive (file length != header.file_length)
        assert!(write_and_open("trunc", &built.bytes[..built.bytes.len() - 1]).is_err());

        // 2. Corrupted FAM1 byte -> SHA-256 mismatch
        let mut bad_fam1 = built.bytes.clone();
        let fam1_abs = (ATLAS_HEADER_SIZE + fam.directory_root_offset) as usize;
        bad_fam1[fam1_abs] ^= 0xff;
        assert!(write_and_open("bad-fam1", &bad_fam1).is_err());

        // 3. Corrupted PAG1 byte (immediately before FAM1) -> SHA-256 mismatch
        let mut bad_pag1 = built.bytes.clone();
        bad_pag1[fam1_abs - 1] ^= 0xff;
        assert!(write_and_open("bad-pag1", &bad_pag1).is_err());

        // 4. Corrupted root index footer magic/payload byte -> zstd/JSON failure
        let mut bad_footer = built.bytes.clone();
        let footer_start = ok.header.index_offset as usize;
        bad_footer[footer_start] ^= 0xff;
        assert!(write_and_open("bad-footer", &bad_footer).is_err());

        // 5. Trailing garbage appended to zstd/gzip streams must be rejected by decompress_bounded
        let mut zstd_trailing = compress_zstd(b"hello");
        zstd_trailing.push(0x42);
        assert!(decompress_bounded(&zstd_trailing, IndexCodec::Zstd, 64).is_err());
        let mut gzip_trailing = compress_gzip(b"hello").unwrap();
        gzip_trailing.push(0x42);
        assert!(decompress_bounded(&gzip_trailing, IndexCodec::Gzip, 64).is_err());
    }

    #[test]
    fn matches_ts_v4_format_fam1_pag1_and_merkle_vectors_byte_for_byte() {
        // Exact canonical vectors published by `@v4-format` (packages/format/src/merkle.ts, #238).
        let b0_payload = b"TIL3_SAMPLE_Z10";
        let b0_hash: [u8; 32] = Sha256::digest(b0_payload).into();
        assert_eq!(
            hex::encode(b0_hash),
            "67161fca48aee5b6ecd4961a5fb825ceafb590e327200271a973ba43d91e070b"
        );
        let b0_leaf = compute_leaf_hash("tile/roads/10/558/355", CODEC_RAW, 15, 15, &b0_hash);
        assert_eq!(
            hex::encode(b0_leaf),
            "c3e3b2a982a12d036577b47f761807d073b9efd9668cf387f754fd1487a35d77"
        );

        let b1_hash: [u8; 32] = hex::decode(
            "ff9825d5c2acd47ebc495c26959ab9f6344cb7b2d34ff06bbe014403ac0317f5",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let b1_leaf = compute_leaf_hash("tile/roads/14/p/2232/1420", CODEC_ZSTD, 19, 28, &b1_hash);
        assert_eq!(
            hex::encode(b1_leaf),
            "18a80eb675001b72fc9e6f6d885a2ac19defe03ee4ae31d4c6899e003e1953ab"
        );

        // PAG1[0] exact decode, re-encode, and pageContentHash parity
        let pag0_expected_hex = "50414731010000001900696e6465782f74696c652f726f6164732f31302f31372f313101000000150074696c652f726f6164732f31302f3535382f33353500010f000000000000000f00000000000000030000000a2e0200006301000067161fca48aee5b6ecd4961a5fb825ceafb590e327200271a973ba43d91e070b";
        let pag0_bytes = hex::decode(pag0_expected_hex).unwrap();
        assert_eq!(pag0_bytes.len(), 125);
        let pag0 = decode_pag1(&pag0_bytes).unwrap();
        assert_eq!(pag0.page_key, "index/tile/roads/10/17/11");
        assert_eq!(pag0.entries.len(), 1);
        assert_eq!(pag0.entries[0].key, "tile/roads/10/558/355");
        assert_eq!(pag0.entries[0].codec, CODEC_RAW);
        assert_eq!(pag0.entries[0].stored_length, 15);
        assert_eq!(pag0.entries[0].raw_length, 15);
        assert_eq!(pag0.entries[0].features, 3);
        assert_eq!((pag0.entries[0].z, pag0.entries[0].x, pag0.entries[0].y), (Some(10), Some(558), Some(355)));
        assert_eq!(hex::encode(encode_pag1(&pag0).unwrap()), pag0_expected_hex);
        assert_eq!(
            hex::encode(pag0.content_hash()),
            "2b8ada9912d5c03102100a2ddf437395a29064558ba825288fb82e902a959b3c"
        );

        // PAG1[1] exact decode, re-encode, and pageContentHash parity
        let pag1_expected_hex = "50414731010000001b00696e6465782f74696c652f726f6164732f702f31342f36392f343401000000190074696c652f726f6164732f31342f702f323233322f3134323002011c000000000000001300000000000000070000000eb80800008c050000ff9825d5c2acd47ebc495c26959ab9f6344cb7b2d34ff06bbe014403ac0317f5";
        let pag1_bytes = hex::decode(pag1_expected_hex).unwrap();
        assert_eq!(pag1_bytes.len(), 131);
        let pag1 = decode_pag1(&pag1_bytes).unwrap();
        assert_eq!(pag1.page_key, "index/tile/roads/p/14/69/44");
        assert_eq!(pag1.entries[0].codec, CODEC_ZSTD);
        assert_eq!(pag1.entries[0].stored_length, 28);
        assert_eq!(pag1.entries[0].raw_length, 19);
        assert_eq!(hex::encode(encode_pag1(&pag1).unwrap()), pag1_expected_hex);
        assert_eq!(
            hex::encode(pag1.content_hash()),
            "9e090c3ecef4f28edebd5c90048af672a3a72f4f940f8cf3c93944bd8241b6f7"
        );

        // FAM1 exact decode, re-encode, and merkleRoot parity
        let fam1_expected_hex = "46414d31010001000a0074696c653a726f6164730a0061746c61732f74696c6501000000173cc7216cf69f3bda3b3e02f5ae83a617053e48b312e636a81c1bec0ac03ade2b0000000000000002000000000000000e04020000001900696e6465782f74696c652f726f6164732f31302f31372f3131010a110000000b0000000201000000740000007d0000002c0064862846b036a451b2b2f636bd0ae7eb1f62c7aac4f468d7965d8b6984a92b8ada9912d5c03102100a2ddf437395a29064558ba825288fb82e902a959b3c1b00696e6465782f74696c652f726f6164732f702f31342f36392f3434020e450000002c00000002010000007e00000083000000972ea986939d812e0b85acb5f1ec0272e93cf65472dc1cc94ee91e9fb7fdfdd49e090c3ecef4f28edebd5c90048af672a3a72f4f940f8cf3c93944bd8241b6f7";
        let fam1_bytes = hex::decode(fam1_expected_hex).unwrap();
        assert_eq!(fam1_bytes.len(), 320);
        let fam1 = decode_fam1(&fam1_bytes).unwrap();
        assert_eq!(fam1.family_id, "tile:roads");
        assert_eq!(fam1.schema_id, "atlas/tile");
        assert_eq!(fam1.schema_version, 1);
        assert_eq!(fam1.total_bytes, 43);
        assert_eq!(fam1.total_blocks, 2);
        assert_eq!(
            fam1.tile_pack,
            Some(TilePackDescriptor {
                min_zoom: 14,
                pack_size: 4
            })
        );
        assert_eq!(
            hex::encode(fam1.merkle_root),
            "173cc7216cf69f3bda3b3e02f5ae83a617053e48b312e636a81c1bec0ac03ade"
        );
        assert_eq!(
            hex::encode(compute_family_merkle_root(
                "tile:roads",
                "atlas/tile",
                1,
                &[pag0.content_hash(), pag1.content_hash()]
            )),
            "173cc7216cf69f3bda3b3e02f5ae83a617053e48b312e636a81c1bec0ac03ade"
        );
        assert_eq!(hex::encode(encode_fam1(&fam1).unwrap()), fam1_expected_hex);
    }
}
