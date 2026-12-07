/** Visual rasters have their own provenance; they do not imply numeric elevation. */
export interface RasterLayer {
  id: string;
  name: string;
  version: 1;
  kind: "imagery" | "shaded-relief";
  crs: "EPSG:3857";
  matrix: "xyz";
  encoding: "png" | "jpeg" | "webp" | "avif";
  tileSize: 256 | 512;
  minZoom: number;
  maxZoom: number;
  bounds: [number, number, number, number];
  source: {
    url: string;
    attribution: string;
    license: string;
    sha256?: string;
  };
  /** Source metadata is retained as data, never interpreted as executable HTML. */
  mbtiles?: {
    filename: string;
    scheme: "tms" | "xyz";
    metadata: Record<string, string>;
  };
  provenance?: { archiveSnapshot: string; layerId: string };
  registration?: {
    method: "north-up-mercator-bounds";
    width: number;
    height: number;
    sha256: string;
    accuracy: string;
    resampling: "area-overviews-and-bilinear";
  };
  /** Optional GeoTIFF / Cloud-Optimized GeoTIFF source provenance. */
  cog?: {
    filename: string;
    crs: string;
    width: number;
    height: number;
    bands: number;
    resampling: "bilinear" | "area-overviews-and-bilinear";
    pixelScale?: [number, number];
    tiepoint?: [number, number, number, number, number, number];
  };
}
export function validateRasters(
  value: unknown,
): asserts value is RasterLayer[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 32)
    throw new Error("Invalid raster catalog");
  const ids = new Set();
  for (const r of value) {
    if (
      !r ||
      !/^[a-z][a-z0-9_-]{0,63}$/.test(r.id) ||
      ids.has(r.id) ||
      r.version !== 1 ||
      !["imagery", "shaded-relief"].includes(r.kind) ||
      r.crs !== "EPSG:3857" ||
      r.matrix !== "xyz" ||
      !["png", "jpeg", "webp", "avif"].includes(r.encoding) ||
      ![256, 512].includes(r.tileSize) ||
      typeof r.name !== "string" ||
      !r.name.length ||
      !Number.isInteger(r.minZoom) ||
      !Number.isInteger(r.maxZoom) ||
      r.minZoom < 0 ||
      r.maxZoom > 18 ||
      r.minZoom > r.maxZoom ||
      !Array.isArray(r.bounds) ||
      r.bounds.length !== 4 ||
      !r.bounds.every(Number.isFinite) ||
      r.bounds[0] < -180 ||
      r.bounds[2] > 180 ||
      r.bounds[1] < -85.05112878 ||
      r.bounds[3] > 85.05112878 ||
      r.bounds[0] >= r.bounds[2] ||
      r.bounds[1] >= r.bounds[3] ||
      !r.source ||
      ![r.source.url, r.source.attribution, r.source.license].every(
        (v) => typeof v === "string" && v.length > 0,
      )
    )
      throw new Error("Invalid raster layer descriptor");
    if (
      r.provenance &&
      (!/^[a-f0-9]{64}$/.test(r.provenance.archiveSnapshot) ||
        typeof r.provenance.layerId !== "string" ||
        !/^[a-z][a-z0-9_-]{0,63}$/.test(r.provenance.layerId))
    )
      throw new Error("Invalid raster provenance");
    if (
      r.source.sha256 !== undefined &&
      !/^[a-f0-9]{64}$/.test(r.source.sha256)
    )
      throw new Error("Invalid raster source fingerprint");
    if (
      r.mbtiles &&
      (typeof r.mbtiles.filename !== "string" ||
        !r.mbtiles.filename ||
        !["tms", "xyz"].includes(r.mbtiles.scheme) ||
        !r.mbtiles.metadata ||
        typeof r.mbtiles.metadata !== "object" ||
        Array.isArray(r.mbtiles.metadata) ||
        !Object.values(r.mbtiles.metadata).every(
          (v) => typeof v === "string",
        ) ||
        JSON.stringify(r.mbtiles).length > 1024 ** 2)
    )
      throw new Error("Invalid MBTiles provenance");
    if (r.registration) {
      const g = r.registration;
      if (
        g.method !== "north-up-mercator-bounds" ||
        !Number.isInteger(g.width) ||
        g.width < 1 ||
        !Number.isInteger(g.height) ||
        g.height < 1 ||
        !/^[a-f0-9]{64}$/.test(g.sha256) ||
        typeof g.accuracy !== "string" ||
        !g.accuracy ||
        g.resampling !== "area-overviews-and-bilinear"
      )
        throw new Error("Invalid image registration");
    }
    if (r.cog) {
      const c = r.cog;
      if (
        typeof c.filename !== "string" ||
        !c.filename ||
        c.filename.length > 255 ||
        typeof c.crs !== "string" ||
        !c.crs ||
        c.crs.length > 64 ||
        !Number.isInteger(c.width) ||
        c.width < 1 ||
        !Number.isInteger(c.height) ||
        c.height < 1 ||
        !Number.isInteger(c.bands) ||
        c.bands < 1 ||
        c.bands > 4 ||
        !["bilinear", "area-overviews-and-bilinear"].includes(c.resampling) ||
        (c.pixelScale !== undefined &&
          (!Array.isArray(c.pixelScale) ||
            c.pixelScale.length !== 2 ||
            !c.pixelScale.every((n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0))) ||
        (c.tiepoint !== undefined &&
          (!Array.isArray(c.tiepoint) ||
            c.tiepoint.length !== 6 ||
            !c.tiepoint.every(Number.isFinite))) ||
        JSON.stringify(c).length > 64 * 1024
      )
        throw new Error("Invalid GeoTIFF/COG provenance");
    }
    ids.add(r.id);
  }
}
export function pngTile(bytes: Uint8Array, size: number) {
  const [width, height] = rasterDimensions(bytes, "png");
  if (width !== size || height !== size)
    throw new Error("PNG tile dimensions disagree with raster catalog");
}

function ascii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

function webpDimensions(bytes: Uint8Array): [number, number] {
  if (
    bytes.length < 25 ||
    ascii4(bytes, 0) !== "RIFF" ||
    ascii4(bytes, 8) !== "WEBP"
  )
    throw new Error("Invalid or truncated WebP tile");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffSize = dv.getUint32(4, true);
  const riffEnd = 8 + riffSize;
  if (riffSize < 12 || riffEnd > bytes.length || bytes.length - riffEnd > 1)
    throw new Error("Invalid or truncated WebP tile");
  if (20 > riffEnd) throw new Error("Invalid or truncated WebP tile");
  const fourCC = ascii4(bytes, 12);
  const chunkSize = dv.getUint32(16, true);
  if (20 + chunkSize > riffEnd)
    throw new Error("Invalid or truncated WebP tile");

  if (fourCC === "VP8 ") {
    if (chunkSize < 10) throw new Error("Invalid WebP VP8 chunk");
    // Bit 0 of the 3-byte frame tag is 0 for keyframes.
    if ((bytes[20]! & 1) !== 0)
      throw new Error("Invalid WebP VP8 non-keyframe");
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a)
      throw new Error("Invalid WebP VP8 start code");
    const width = dv.getUint16(26, true) & 0x3fff;
    const height = dv.getUint16(28, true) & 0x3fff;
    if (width < 1 || height < 1) throw new Error("Invalid WebP VP8 dimensions");
    return [width, height];
  }

  if (fourCC === "VP8L") {
    if (chunkSize < 5 || bytes[20] !== 0x2f)
      throw new Error("Invalid WebP VP8L chunk");
    const bits = dv.getUint32(21, true);
    if ((bits >>> 29) !== 0) throw new Error("Unsupported WebP VP8L version");
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return [width, height];
  }

  if (fourCC === "VP8X") {
    if (chunkSize !== 10) throw new Error("Invalid WebP VP8X chunk");
    if (
      (bytes[20]! & 0xc1) !== 0 ||
      bytes[21] !== 0 ||
      bytes[22] !== 0 ||
      bytes[23] !== 0
    )
      throw new Error("Invalid WebP VP8X reserved bits");
    const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
    const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
    let hasImageChunk = false;
    let at = 20 + chunkSize;
    while (at < riffEnd) {
      if (at + 8 > riffEnd) throw new Error("Truncated WebP subchunk");
      const subCC = ascii4(bytes, at);
      const subSize = dv.getUint32(at + 4, true);
      const payloadEnd = at + 8 + subSize;
      if (payloadEnd > riffEnd) throw new Error("Truncated WebP subchunk");
      if (
        (subCC === "VP8 " || subCC === "VP8L" || subCC === "ANMF") &&
        subSize > 0
      )
        hasImageChunk = true;
      at = payloadEnd + (subSize & 1);
    }
    if (!hasImageChunk) throw new Error("WebP VP8X missing image bitstream");
    return [width, height];
  }

  throw new Error("Invalid or unsupported WebP tile");
}

interface IsoBox {
  type: string;
  dataStart: number;
  boxEnd: number;
}

function readIsoBox(
  bytes: Uint8Array,
  dv: DataView,
  start: number,
  end: number,
): IsoBox {
  if (start + 8 > end) throw new Error("Truncated ISO-BMFF box");
  const rawSize = dv.getUint32(start, false);
  const type = ascii4(bytes, start + 4);
  let headerLen = 8;
  let boxEnd: number;
  if (rawSize === 1) {
    if (start + 16 > end) throw new Error("Truncated ISO-BMFF 64-bit box");
    const large = Number(dv.getBigUint64(start + 8, false));
    if (!Number.isSafeInteger(large) || large < 16)
      throw new Error("Invalid ISO-BMFF 64-bit box size");
    headerLen = 16;
    boxEnd = start + large;
  } else if (rawSize === 0) {
    boxEnd = end;
  } else {
    if (rawSize < 8) throw new Error("Invalid ISO-BMFF box size");
    boxEnd = start + rawSize;
  }
  if (boxEnd > end || boxEnd < start + headerLen)
    throw new Error("ISO-BMFF box exceeds parent bounds");
  return { type, dataStart: start + headerLen, boxEnd };
}

function avifDimensions(bytes: Uint8Array): [number, number] {
  if (bytes.length < 16) throw new Error("Invalid or truncated AVIF tile");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ftyp = readIsoBox(bytes, dv, 0, bytes.length);
  if (ftyp.type !== "ftyp") throw new Error("Invalid AVIF ftyp header");
  const ftypPayload = ftyp.boxEnd - ftyp.dataStart;
  if (ftypPayload < 8 || (ftypPayload - 8) % 4 !== 0)
    throw new Error("Invalid AVIF ftyp box");
  const brands: string[] = [ascii4(bytes, ftyp.dataStart)];
  for (let off = ftyp.dataStart + 8; off + 4 <= ftyp.boxEnd; off += 4) {
    brands.push(ascii4(bytes, off));
  }
  if (!brands.includes("avif") && !brands.includes("avis"))
    throw new Error("Invalid AVIF brand (expected ftyp avif/avis)");

  let hasMediaData = false;
  let primaryItemId: number | undefined;
  let firstIspe: [number, number] | undefined;
  const ispeByIndex = new Map<number, [number, number]>();
  const itemProps = new Map<number, number[]>();

  let pos = ftyp.boxEnd;
  while (pos < bytes.length) {
    const box = readIsoBox(bytes, dv, pos, bytes.length);
    if (box.type === "mdat" && box.boxEnd > box.dataStart) {
      hasMediaData = true;
    } else if (box.type === "meta") {
      if (box.boxEnd - box.dataStart < 4)
        throw new Error("Truncated AVIF meta box");
      let mPos = box.dataStart + 4;
      while (mPos < box.boxEnd) {
        const child = readIsoBox(bytes, dv, mPos, box.boxEnd);
        if (child.type === "idat" && child.boxEnd > child.dataStart) {
          hasMediaData = true;
        } else if (child.type === "pitm") {
          const len = child.boxEnd - child.dataStart;
          if (len >= 6) {
            const version = bytes[child.dataStart]!;
            if (version === 0) {
              primaryItemId = dv.getUint16(child.dataStart + 4, false);
            } else if (len >= 8) {
              primaryItemId = dv.getUint32(child.dataStart + 4, false);
            }
          }
        } else if (child.type === "iprp") {
          let pPos = child.dataStart;
          while (pPos < child.boxEnd) {
            const propContainer = readIsoBox(bytes, dv, pPos, child.boxEnd);
            if (propContainer.type === "ipco") {
              let propIdx = 0;
              let cPos = propContainer.dataStart;
              while (cPos < propContainer.boxEnd) {
                const prop = readIsoBox(
                  bytes,
                  dv,
                  cPos,
                  propContainer.boxEnd,
                );
                propIdx++;
                if (prop.type === "ispe") {
                  if (prop.boxEnd - prop.dataStart < 12)
                    throw new Error("Truncated AVIF ispe box");
                  const width = dv.getUint32(prop.dataStart + 4, false);
                  const height = dv.getUint32(prop.dataStart + 8, false);
                  if (width < 1 || height < 1)
                    throw new Error("Invalid AVIF ispe dimensions");
                  ispeByIndex.set(propIdx, [width, height]);
                  if (!firstIspe) firstIspe = [width, height];
                }
                cPos = prop.boxEnd;
              }
            } else if (propContainer.type === "ipma") {
              const start = propContainer.dataStart;
              const end = propContainer.boxEnd;
              if (end - start >= 8) {
                const version = bytes[start]!;
                const flags =
                  (bytes[start + 1]! << 16) |
                  (bytes[start + 2]! << 8) |
                  bytes[start + 3]!;
                const entryCount = dv.getUint32(start + 4, false);
                let cur = start + 8;
                for (let e = 0; e < entryCount && cur < end; e++) {
                  let itemId: number;
                  if (version < 1) {
                    if (cur + 3 > end) break;
                    itemId = dv.getUint16(cur, false);
                    cur += 2;
                  } else {
                    if (cur + 5 > end) break;
                    itemId = dv.getUint32(cur, false);
                    cur += 4;
                  }
                  const assocCount = bytes[cur++]!;
                  const list = itemProps.get(itemId) ?? [];
                  for (let a = 0; a < assocCount; a++) {
                    if ((flags & 1) !== 0) {
                      if (cur + 2 > end) break;
                      list.push(dv.getUint16(cur, false) & 0x7fff);
                      cur += 2;
                    } else {
                      if (cur + 1 > end) break;
                      list.push(bytes[cur++]! & 0x7f);
                    }
                  }
                  itemProps.set(itemId, list);
                }
              }
            }
            pPos = propContainer.boxEnd;
          }
        }
        mPos = child.boxEnd;
      }
    }
    pos = box.boxEnd;
  }

  let dimensions: [number, number] | undefined;
  if (primaryItemId !== undefined) {
    for (const idx of itemProps.get(primaryItemId) ?? []) {
      const dims = ispeByIndex.get(idx);
      if (dims) {
        dimensions = dims;
        break;
      }
    }
  }
  dimensions ??= firstIspe;
  if (!hasMediaData || !dimensions)
    throw new Error("Invalid or unsupported AVIF tile");
  return dimensions;
}

/** Inspect dimensions before image decoding. Compressed bytes remain unchanged. */
export function rasterDimensions(
  bytes: Uint8Array,
  encoding: RasterLayer["encoding"],
): [number, number] {
  if (bytes.length > 8 * 1024 ** 2)
    throw new Error("Raster tile exceeds 8 MiB");
  if (encoding === "png") {
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (
      bytes.length < 33 ||
      signature.some((v, i) => bytes[i] !== v) ||
      String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR"
    )
      throw new Error("Invalid PNG tile");
    const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return [d.getUint32(16), d.getUint32(20)];
  }
  if (encoding === "webp") return webpDimensions(bytes);
  if (encoding === "avif") return avifDimensions(bytes);
  if (
    bytes.length < 4 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[bytes.length - 2] !== 0xff ||
    bytes[bytes.length - 1] !== 0xd9
  )
    throw new Error("Invalid or truncated JPEG tile");
  let dimensions: [number, number] | undefined;
  for (let at = 2; at < bytes.length; ) {
    if (bytes[at++] !== 0xff) break;
    while (bytes[at] === 0xff) at++;
    const marker = bytes[at++];
    if (marker === undefined || marker === 0xd9 || marker === 0x00) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (at + 2 > bytes.length) break;
    const length = bytes[at]! * 256 + bytes[at + 1]!;
    if (length < 2 || at + length > bytes.length) break;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (length < 8 || bytes[at + 2] !== 8) break;
      dimensions = [
        bytes[at + 5]! * 256 + bytes[at + 6]!,
        bytes[at + 3]! * 256 + bytes[at + 4]!,
      ];
      if (length !== 8 + 3 * bytes[at + 7]!) break;
    }
    // A frame header alone isn't an image. Require a scan and end-of-image marker.
    if (marker === 0xda) {
      if (
        dimensions &&
        dimensions.every((n) => n > 0) &&
        length >= 6 &&
        at + length < bytes.length - 2
      )
        return dimensions;
      break;
    }
    at += length;
  }
  throw new Error("Invalid or unsupported JPEG tile");
}
export function rasterTile(
  bytes: Uint8Array,
  layer: Pick<RasterLayer, "encoding" | "tileSize">,
) {
  const dimensions = rasterDimensions(bytes, layer.encoding);
  if (dimensions.some((n) => n !== layer.tileSize))
    throw new Error("Raster tile dimensions disagree with raster catalog");
}
export function rasterMime(encoding: RasterLayer["encoding"]): string {
  switch (encoding) {
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "avif":
      return "image/avif";
    default:
      return "image/png";
  }
}
