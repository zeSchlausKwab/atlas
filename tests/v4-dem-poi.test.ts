import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { AtlasReader, FileSource } from "../packages/format/src/reader";
import { HEADER_FLAG_ZSTD_INDEX } from "../packages/format/src/index";
import { DEFAULT_ZSTD_LEVEL, zstdCompress, zstdDecompressPure } from "../packages/format/src/zstd";
import {
  DEM1_DEFAULT_GRID_SIZE,
  DEM1_DEFAULT_NODATA,
  decodeDem1,
  decodeDem1Zstd,
  encodeDem1,
  encodeDem1Zstd,
  quantizeDem1Elevations,
  zigzagDecodeI16,
  zigzagEncodeI16,
} from "../packages/dem/src/codec";
import {
  buildDemAtlasBytes,
  encodeGeoTiff,
  importDemToAtlas,
  parseGeoTiff,
} from "../packages/dem/src/import";
import {
  demTileBounds,
  demTileKey,
  elevationProfile,
  lonLatToDemTile,
  readDemTile,
  sampleElevation,
} from "../packages/dem/src/query";
import {
  computeSlopeAspect,
  renderHillshadeRgba,
  renderSlopeRgba,
} from "../packages/dem/src/hillshade";
import { extractContours, extractContoursForTile } from "../packages/dem/src/contours";
import {
  adjustEdgeSecondsFromDem,
  cyclingSlopeFactor,
  slopeAdjustedSeconds,
  toblerSlopeFactor,
} from "../packages/dem/src/slope-routing";
import {
  decodeKno1,
  decodeKno1Zstd,
  decodePoi1,
  decodePoi1Zstd,
  encodeKno1,
  encodeKno1Zstd,
  encodePoi1,
  encodePoi1Zstd,
  type KnowledgeEntry,
  type PoiRecord,
} from "../packages/poi/src/codec";
import {
  buildPoiAtlasBytes,
  extractPoisFromSourceSqlite,
  importPoiToAtlas,
  parseWikidataJsonl,
} from "../packages/poi/src/build";
import {
  lookupKnowledge,
  lookupPoi,
  lookupPoiById,
  lookupPoiWithKnowledge,
} from "../packages/poi/src/query";

const toHex = (b: Uint8Array) =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) =>
  new Uint8Array(h.match(/../g)!.map((x) => parseInt(x, 16)));

// ============================================================================
// 1. DEM1 Binary Codec & Wire Parity Vectors
// ============================================================================
describe("DEM1 binary codec & strict validation", () => {
  // Locked wire vectors posted to @v4-earthly (#253)
  const LOCKED_DEM1_RAW =
    "44454d31040004006400f4010080000018001a00ceff0a000c000a0016001d00f6ff0f000a000900180002000300";
  const LOCKED_DEM1_ZSTD6 =
    "28b52ffd202e71010044454d31040004006400f4010080000018001a00ceff0a000c000a0016001d00f6ff0f000a000900180002000300";

  test("matches locked DEM1 4x4 raw and zstd(L6) hex test vectors byte-for-byte", () => {
    const elevations = [
      500.0, 501.2, 502.5, Number.NaN,
      500.5, 501.8, 503.0, 504.1,
      499.0, Number.NaN, 502.2, 503.5,
      498.5, 499.7, 501.0, 502.0,
    ];
    const { raw, compressed } = encodeDem1Zstd(elevations, {
      width: 4,
      height: 4,
      scaleMm: 100,
      offsetM: 500,
      nodataVal: -32768,
    });
    expect(toHex(raw)).toBe(LOCKED_DEM1_RAW);
    expect(toHex(compressed)).toBe(LOCKED_DEM1_ZSTD6);

    const decoded = decodeDem1Zstd(fromHex(LOCKED_DEM1_ZSTD6));
    expect(decoded.width).toBe(4);
    expect(decoded.height).toBe(4);
    expect(decoded.scaleMm).toBe(100);
    expect(decoded.offsetM).toBe(500);
    expect(decoded.nodataVal).toBe(-32768);
    expect(Array.from(decoded.quantized)).toEqual([
      0, 12, 25, -32768,
      5, 18, 30, 41,
      -10, -32768, 22, 35,
      -15, -3, 10, 20,
    ]);
    expect(Number.isNaN(decoded.elevations[3]!)).toBe(true);
    expect(Number.isNaN(decoded.elevations[9]!)).toBe(true);
    expect(decoded.elevations[0]!).toBeCloseTo(500.0, 4);
    expect(decoded.elevations[7]!).toBeCloseTo(504.1, 4);
    expect(decoded.elevations[12]!).toBeCloseTo(498.5, 4);

    // Pure-TS RFC 8878 browser zstd decompressor also matches byte-for-byte
    const pureRaw = zstdDecompressPure(compressed, raw.byteLength, true);
    expect(pureRaw).toEqual(raw);
    expect(decodeDem1(pureRaw).quantized).toEqual(decoded.quantized);
  });

  test("zigzag i16 bijection covers full [-32768, 32767] range", () => {
    for (const v of [-32768, -32767, -1000, -2, -1, 0, 1, 2, 1000, 32766, 32767]) {
      expect(zigzagDecodeI16(zigzagEncodeI16(v))).toBe(v);
    }
    expect(zigzagEncodeI16(0)).toBe(0);
    expect(zigzagEncodeI16(-1)).toBe(1);
    expect(zigzagEncodeI16(1)).toBe(2);
    expect(zigzagEncodeI16(-32768)).toBe(65535);
  });

  test("round-trips 258x258 alpine DEM grid with high compression and auto offset_m", () => {
    const w = DEM1_DEFAULT_GRID_SIZE;
    const h = DEM1_DEFAULT_GRID_SIZE;
    const alpine = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        // Realistic high-altitude Himalayan tile (~7.7 km wide, 3500m..5600m) requiring auto offsetM
        alpine[y * w + x] =
          4200 +
          900 * Math.sin(x / 80) * Math.cos(y / 90) +
          (x * 1.4 - y * 0.9);
      }
    }
    const { raw, compressed } = encodeDem1Zstd(alpine, { width: w, height: h });
    expect(raw.byteLength).toBe(14 + w * h * 2);
    // Smooth terrain Paeth residuals + zigzag + zstd L6 should compress dramatically (> 4x)
    expect(compressed.byteLength).toBeLessThan(raw.byteLength / 4);

    const dec = decodeDem1Zstd(compressed);
    expect(dec.offsetM).toBeGreaterThan(0);
    let maxErr = 0;
    for (let i = 0; i < alpine.length; i++) {
      const err = Math.abs(dec.elevations[i]! - alpine[i]!);
      if (err > maxErr) maxErr = err;
    }
    // Quantization step is 0.1m so max rounding error is <= 0.05m (+ f32 epsilon)
    expect(maxErr).toBeLessThan(0.051);
  });

  test("strictly rejects trailing bytes, truncation, invalid magic, and out-of-bounds headers", () => {
    const valid = fromHex(LOCKED_DEM1_RAW);
    expect(() => decodeDem1(valid.subarray(0, 10))).toThrow("Truncated");
    expect(() => decodeDem1(valid.subarray(0, valid.byteLength - 1))).toThrow("Truncated");
    const withTrailing = new Uint8Array(valid.byteLength + 1);
    withTrailing.set(valid);
    expect(() => decodeDem1(withTrailing)).toThrow("Trailing DEM1 bytes");

    const badMagic = valid.slice();
    badMagic[3] = 0x32; // "DEM2"
    expect(() => decodeDem1(badMagic)).toThrow("Invalid DEM1 magic");

    const zeroWidth = valid.slice();
    new DataView(zeroWidth.buffer).setUint16(4, 0, true);
    expect(() => decodeDem1(zeroWidth)).toThrow("Invalid DEM1 dimensions");

    const hugeWidth = valid.slice();
    new DataView(hugeWidth.buffer).setUint16(4, 2048, true);
    expect(() => decodeDem1(hugeWidth)).toThrow("Invalid DEM1 dimensions");

    const zeroScale = valid.slice();
    new DataView(zeroScale.buffer).setUint16(8, 0, true);
    expect(() => decodeDem1(zeroScale)).toThrow("Invalid DEM1 scale_mm");

    // Sentinel collision avoidance on quantization
    const q = quantizeDem1Elevations([-3276.8, Number.NaN], {
      width: 2,
      height: 1,
      scaleMm: 100,
      offsetM: 0,
      nodataVal: DEM1_DEFAULT_NODATA,
    });
    expect(q.quantized[0]).toBe(-32767);
    expect(q.quantized[1]).toBe(-32768);
  });
});

// ============================================================================
// 2. GeoTIFF Parser, Synthetic DEM Pyramid, Zero-Seam Hillshade/Contours/Profile
// ============================================================================
describe("GeoTIFF dem-import, zero-seam hillshade/contours/profile & determinism", () => {
  // Smooth tilted alpine mountain surface spanning a 2x2 block of z10 tiles around Austria:
  // z10 tile (558, 355) has east border at lon ~16.5234°, south border at lat ~47.9899°
  // Let's cover z10 tiles x in {557, 558}, y in {354, 355}:
  const bTL = demTileBounds(10, 557, 354);
  const bBR = demTileBounds(10, 558, 355);
  const sharedLon = bTL[2]; // exact vertical border between tx=557 and tx=558
  const sharedLat = bTL[1]; // exact horizontal border between ty=354 and ty=355
  const regionBounds: [number, number, number, number] = [
    bTL[0] - 0.05,
    bBR[1] - 0.05,
    bBR[2] + 0.05,
    bTL[3] + 0.05,
  ];

  /** Analytic smooth elevation function (meters) with a mountain peak near the shared 4-tile corner. */
  function analyticElevation(lon: number, lat: number): number {
    const dx = lon - sharedLon;
    const dy = lat - sharedLat;
    // Broad tilted ridge + Gaussian peak centered slightly east/north of shared corner
    return (
      650 +
      420 * (lon - regionBounds[0]) +
      260 * (lat - regionBounds[1]) +
      850 * Math.exp(-((dx - 0.04) ** 2 + (dy - 0.03) ** 2) / 0.015)
    );
  }

  function makeSyntheticGeoTiff(opts: {
    sampleType: "float32" | "int16";
    compression: "none" | "deflate";
    tiled?: { tileWidth: number; tileHeight: number };
    pixelIsPoint?: boolean;
  }) {
    const w = 160;
    const h = 160;
    const data = new Float32Array(w * h);
    const [west, south, east, north] = regionBounds;
    const isPt = opts.pixelIsPoint ?? false;
    for (let r = 0; r < h; r++) {
      const lat = isPt
        ? north - (r / (h - 1)) * (north - south)
        : north - ((r + 0.5) / h) * (north - south);
      for (let c = 0; c < w; c++) {
        const lon = isPt
          ? west + (c / (w - 1)) * (east - west)
          : west + ((c + 0.5) / w) * (east - west);
        data[r * w + c] = analyticElevation(lon, lat);
      }
    }
    return encodeGeoTiff({
      width: w,
      height: h,
      bounds: regionBounds,
      elevations: data,
      sampleType: opts.sampleType,
      compression: opts.compression,
      nodata: -32768,
      pixelIsPoint: isPt,
      tiled: opts.tiled,
    });
  }

  test("parses uncompressed float32, deflate tiled float32 (GLO-30 style), and deflate int16 GeoTIFFs", () => {
    const rawF32 = makeSyntheticGeoTiff({ sampleType: "float32", compression: "none" });
    const parsedRaw = parseGeoTiff(rawF32);
    expect(parsedRaw.width).toBe(160);
    expect(parsedRaw.height).toBe(160);
    expect(parsedRaw.epsg).toBe(4326);
    expect(parsedRaw.nodata).toBe(-32768);

    const deflateTiled = makeSyntheticGeoTiff({
      sampleType: "float32",
      compression: "deflate",
      tiled: { tileWidth: 64, tileHeight: 64 },
      pixelIsPoint: true,
    });
    const parsedTiled = parseGeoTiff(deflateTiled);
    expect(parsedTiled.pixelIsPoint).toBe(true);
    expect(parsedTiled.width).toBe(160);
    expect(parsedTiled.elevations[0]!).toBeCloseTo(
      analyticElevation(regionBounds[0], regionBounds[3]),
      2,
    );

    const deflateI16 = makeSyntheticGeoTiff({
      sampleType: "int16",
      compression: "deflate",
    });
    const parsedI16 = parseGeoTiff(deflateI16);
    expect(Math.abs(parsedI16.elevations[80 * 160 + 80]! - parsedRaw.elevations[80 * 160 + 80]!)).toBeLessThanOrEqual(0.51);
  });

  test("decodes TIFF Predictor=3 (IEEE float32 horizontal differencing, GLO-30 COG)", () => {
    // Construct a minimal 4x2 Float32 Deflate Predictor=3 GeoTIFF
    const w = 4;
    const h = 2;
    const vals = [100.5, 101.25, 102.0, 103.5, 200.0, 201.5, 203.0, 204.75];
    const encodedRows = new Uint8Array(w * h * 4);
    const tmp = new Uint8Array(4);
    const tmpDv = new DataView(tmp.buffer);
    for (let r = 0; r < h; r++) {
      const plane = new Uint8Array(w * 4);
      for (let c = 0; c < w; c++) {
        tmpDv.setFloat32(0, vals[r * w + c]!, false); // big-endian planes
        for (let b = 0; b < 4; b++) plane[b * w + c] = tmp[b]!;
      }
      // Horizontal byte differencing
      const rowOut = r * w * 4;
      encodedRows[rowOut] = plane[0]!;
      for (let k = 1; k < w * 4; k++) {
        encodedRows[rowOut + k] = (plane[k]! - plane[k - 1]!) & 0xff;
      }
    }
    const deflated = new Uint8Array(deflateSync(encodedRows));
    // Start from a regular deflate float32 GeoTIFF of 4x2 and patch Predictor tag + strip bytes
    const base = encodeGeoTiff({
      width: w,
      height: h,
      bounds: [15, 47, 16, 48],
      elevations: vals,
      sampleType: "float32",
      compression: "deflate",
    });
    // Build fresh IFD with Predictor=3 (tag 317)
    const u16 = (...xs: number[]) => {
      const b = new Uint8Array(xs.length * 2);
      const d = new DataView(b.buffer);
      xs.forEach((x, i) => d.setUint16(i * 2, x, true));
      return b;
    };
    const u32 = (...xs: number[]) => {
      const b = new Uint8Array(xs.length * 4);
      const d = new DataView(b.buffer);
      xs.forEach((x, i) => d.setUint32(i * 4, x, true));
      return b;
    };
    const f64 = (...xs: number[]) => {
      const b = new Uint8Array(xs.length * 8);
      const d = new DataView(b.buffer);
      xs.forEach((x, i) => d.setFloat64(i * 8, x, true));
      return b;
    };
    const tags = [
      { tag: 256, type: 4, count: 1, data: u32(w) },
      { tag: 257, type: 4, count: 1, data: u32(h) },
      { tag: 258, type: 3, count: 1, data: u16(32) },
      { tag: 259, type: 3, count: 1, data: u16(8) },
      { tag: 273, type: 4, count: 1, data: u32(0) },
      { tag: 277, type: 3, count: 1, data: u16(1) },
      { tag: 278, type: 4, count: 1, data: u32(h) },
      { tag: 279, type: 4, count: 1, data: u32(deflated.byteLength) },
      { tag: 317, type: 3, count: 1, data: u16(3) }, // Predictor = 3!
      { tag: 339, type: 3, count: 1, data: u16(3) },
      { tag: 33550, type: 12, count: 3, data: f64(0.25, 0.5, 0) },
      { tag: 33922, type: 12, count: 6, data: f64(0, 0, 0, 15, 48, 0) },
    ];
    let extraOff = 8 + 2 + tags.length * 12 + 4;
    const offs = new Map<number, number>();
    for (const t of tags) {
      if (t.data.byteLength > 4) {
        offs.set(t.tag, extraOff);
        extraOff += t.data.byteLength;
      }
    }
    tags.find((t) => t.tag === 273)!.data = u32(extraOff);
    const tifBuf = new Uint8Array(extraOff + deflated.byteLength);
    const dv = new DataView(tifBuf.buffer);
    tifBuf[0] = 0x49;
    tifBuf[1] = 0x49;
    dv.setUint16(2, 42, true);
    dv.setUint32(4, 8, true);
    dv.setUint16(8, tags.length, true);
    let p = 10;
    for (const t of tags) {
      dv.setUint16(p, t.tag, true);
      dv.setUint16(p + 2, t.type, true);
      dv.setUint32(p + 4, t.count, true);
      if (t.data.byteLength <= 4) tifBuf.set(t.data, p + 8);
      else {
        dv.setUint32(p + 8, offs.get(t.tag)!, true);
        tifBuf.set(t.data, offs.get(t.tag)!);
      }
      p += 12;
    }
    tifBuf.set(deflated, extraOff);
    expect(base.byteLength).toBeGreaterThan(0);

    const parsed = parseGeoTiff(tifBuf);
    for (let i = 0; i < vals.length; i++) {
      expect(parsed.elevations[i]!).toBeCloseTo(vals[i]!, 5);
    }
  });

  test("GeoTIFF -> .atlas v4 DEM1 pyramid yields seamless cross-tile elevation, hillshade, slope, contours, and profile", async () => {
    const geotiffBytes = makeSyntheticGeoTiff({
      sampleType: "float32",
      compression: "deflate",
      tiled: { tileWidth: 64, tileHeight: 64 },
      pixelIsPoint: true,
    });
    const { bytes, result } = await buildDemAtlasBytes({
      sources: [{ kind: "geotiff-bytes", bytes: geotiffBytes }],
      id: "glo30",
      minZoom: 8,
      maxZoom: 10,
      scaleMm: 100,
    });

    expect(result.familyId).toBe("dem:glo30");
    expect(result.tileCount).toBeGreaterThanOrEqual(4);

    const reader = await new AtlasReader(new FileSource(new Blob([bytes]))).open();
    try {
      expect(reader.index.header.version).toBe(4);
      expect(reader.index.header.flags).toBe(HEADER_FLAG_ZSTD_INDEX);

      // Verify DataFamilyV4 + FAM1/PAG1 cryptographic integrity
      const fam = reader.family("dem:glo30")!;
      expect(fam).toBeDefined();
      expect(fam.schema).toEqual({ id: "atlas/dem", version: 1 });
      expect(fam.encoding).toBe("dem1");
      expect(fam.merkleRoot).toBe(result.merkleRoot);
      const famRoot = await reader.readFamilyRoot("dem:glo30");
      expect(famRoot.totalBlocks).toBe(result.tileCount);
      const pag0 = await reader.readFamilyPage("dem:glo30", 0, famRoot);
      expect(pag0.entries.length).toBeGreaterThan(0);

      // 1. Exact shared 1-px border samples between adjacent z10 tiles (557,354) and (558,354)
      const leftGrid = (await readDemTile(reader, "glo30", 10, 557, 354))!;
      const rightGrid = (await readDemTile(reader, "glo30", 10, 558, 354))!;
      const bottomGrid = (await readDemTile(reader, "glo30", 10, 557, 355))!;
      expect(leftGrid).not.toBeNull();
      expect(rightGrid).not.toBeNull();
      expect(bottomGrid).not.toBeNull();
      expect(leftGrid.width).toBe(258);
      expect(leftGrid.height).toBe(258);

      // Horizontal seam: left tile col=256 matches right tile col=0; left col=257 matches right col=1!
      for (let row = 0; row < 258; row++) {
        expect(leftGrid.elevations[row * 258 + 256]!).toBeCloseTo(
          rightGrid.elevations[row * 258 + 0]!,
          4,
        );
        expect(leftGrid.elevations[row * 258 + 257]!).toBeCloseTo(
          rightGrid.elevations[row * 258 + 1]!,
          4,
        );
      }
      // Vertical seam: top tile row=256 matches bottom tile row=0; top row=257 matches bottom row=1!
      for (let col = 0; col < 258; col++) {
        expect(leftGrid.elevations[256 * 258 + col]!).toBeCloseTo(
          bottomGrid.elevations[0 * 258 + col]!,
          4,
        );
        expect(leftGrid.elevations[257 * 258 + col]!).toBeCloseTo(
          bottomGrid.elevations[1 * 258 + col]!,
          4,
        );
      }

      // 2. Point elevation accuracy & zero-jump continuity across tile boundary
      const testLat = (bTL[1] + bTL[3]) / 2;
      const eWest = (await sampleElevation(reader, sharedLon - 1e-5, testLat))!;
      const eBorder = (await sampleElevation(reader, sharedLon, testLat))!;
      const eEast = (await sampleElevation(reader, sharedLon + 1e-5, testLat))!;
      expect(eBorder).toBeCloseTo(analyticElevation(sharedLon, testLat), 0);
      expect(Math.abs(eBorder - analyticElevation(sharedLon, testLat))).toBeLessThan(1.5);
      // Crossing tile border at ±1e-5° (~0.7m) must have near-zero jump!
      expect(Math.abs(eWest - eBorder)).toBeLessThan(0.2);
      expect(Math.abs(eEast - eBorder)).toBeLessThan(0.2);

      // 3. Zero-seam Horn hillshade & slope-angle RGBA across horizontal tile border
      const hsLeft = renderHillshadeRgba(leftGrid, 10, 354);
      const hsRight = renderHillshadeRgba(rightGrid, 10, 354);
      expect(hsLeft.width).toBe(256);
      expect(hsLeft.height).toBe(256);
      expect(hsLeft.rgba.length).toBe(256 * 256 * 4);

      const slopeLeft = renderSlopeRgba(leftGrid, 10, 354);
      const slopeRight = renderSlopeRgba(rightGrid, 10, 354);
      const saLeft = computeSlopeAspect(leftGrid, 10, 354);
      expect(saLeft.slopeDegrees.length).toBe(256 * 256);

      // Compare shade & slope continuity across ix=255 (left tile) -> ix=0 (right tile)
      // vs interior step ix=254 -> ix=255: differences must be smooth (no tile-edge spike)!
      let maxBorderShadeJump = 0;
      let maxBorderSlopeJump = 0;
      for (let iy = 10; iy < 246; iy++) {
        const sPrev = hsLeft.rgba[(iy * 256 + 254) * 4]!;
        const sEdgeL = hsLeft.rgba[(iy * 256 + 255) * 4]!;
        const sEdgeR = hsRight.rgba[(iy * 256 + 0) * 4]!;
        const expectedR = 2 * sEdgeL - sPrev; // linear continuation across boundary
        maxBorderShadeJump = Math.max(maxBorderShadeJump, Math.abs(sEdgeR - expectedR));

        const gPrev = slopeLeft.slopeDegrees[iy * 256 + 254]!;
        const gEdgeL = slopeLeft.slopeDegrees[iy * 256 + 255]!;
        const gEdgeR = slopeRight.slopeDegrees[iy * 256 + 0]!;
        maxBorderSlopeJump = Math.max(
          maxBorderSlopeJump,
          Math.abs((gEdgeR - gEdgeL) - (gEdgeL - gPrev)),
        );
      }
      expect(maxBorderShadeJump).toBeLessThanOrEqual(2);
      expect(maxBorderSlopeJump).toBeLessThan(0.15);

      // 4. Zero-seam Marching-Squares Contours at 20m / 100m intervals across tile boundary
      const cLeft = await extractContoursForTile(reader, 10, 557, 354, {
        intervalMeters: 20,
        majorIntervalMeters: 100,
      });
      const cRight = extractContours(rightGrid, { z: 10, x: 558, y: 354 }, {
        intervalMeters: 20,
        majorIntervalMeters: 100,
      });
      expect(cLeft.length).toBeGreaterThan(5);
      expect(cLeft.some((c) => c.major)).toBe(true);
      expect(cLeft.some((c) => !c.major)).toBe(true);

      // Collect exact crossing points on the shared vertical edge (left fx==1 vs right fx==0)
      const collectEdgeYs = (lines: typeof cLeft, targetFx: number) => {
        const map = new Map<number, number[]>();
        for (const line of lines) {
          for (const [fx, fy] of line.tileCoordinates) {
            if (Math.abs(fx - targetFx) < 1e-6 && fy > 0.01 && fy < 0.99) {
              const list = map.get(line.elevationMeters) ?? [];
              list.push(fy);
              map.set(line.elevationMeters, list);
            }
          }
        }
        for (const list of map.values()) list.sort((a, b) => a - b);
        return map;
      };
      const leftCrossings = collectEdgeYs(cLeft, 1);
      const rightCrossings = collectEdgeYs(cRight, 0);
      expect(leftCrossings.size).toBeGreaterThan(3);
      let matchedCrossings = 0;
      for (const [elev, ysL] of leftCrossings) {
        const ysR = rightCrossings.get(elev);
        expect(ysR).toBeDefined();
        expect(ysR!.length).toBe(ysL.length);
        for (let k = 0; k < ysL.length; k++) {
          expect(Math.abs(ysL[k]! - ysR![k]!)).toBeLessThan(1e-6);
          matchedCrossings++;
        }
      }
      expect(matchedCrossings).toBeGreaterThan(3);

      // 5. Route Elevation Profile across the mountain pass (crossing all 4 tiles!)
      const route: Array<[number, number]> = [
        [sharedLon - 0.14, sharedLat - 0.08],
        [sharedLon + 0.04, sharedLat + 0.03], // near the Gaussian summit
        [sharedLon + 0.16, sharedLat - 0.06],
      ];
      const profile = await elevationProfile(reader, route, { sampleIntervalMeters: 250 });
      expect(profile.missingSamples).toBe(0);
      expect(profile.points.length).toBeGreaterThan(20);
      expect(profile.totalDistanceMeters).toBeGreaterThan(20_000);
      expect(profile.ascentMeters).toBeGreaterThan(500);
      expect(profile.descentMeters).toBeGreaterThan(400);
      expect(profile.maxElevationMeters!).toBeGreaterThan(1500);
      expect(profile.minElevationMeters!).toBeLessThan(1000);
      expect(profile.maxGradePercent).toBeGreaterThan(2);
      expect(profile.maxUphillGradePercent).toBeGreaterThan(2);
      expect(profile.maxDownhillGradePercent).toBeGreaterThan(2);
    } finally {
      reader.dispose();
    }
  });

  test("DEM determinism proof: independent in-memory, StreamWriter, and CLI builds yield identical merkleRoot", async () => {
    const dir = await mkdtemp("/tmp/atlas-v4-dem-det-");
    try {
      const tifBytes = makeSyntheticGeoTiff({
        sampleType: "float32",
        compression: "deflate",
      });
      const tifPath = join(dir, "glo30_fixture.tif");
      await Bun.write(tifPath, tifBytes);

      // Build A: in-memory encodePackage with name A
      const buildA = await buildDemAtlasBytes({
        sources: [{ kind: "geotiff-bytes", bytes: tifBytes }],
        id: "glo30",
        name: "Builder A Austria DEM",
        minZoom: 9,
        maxZoom: 10,
      });

      // Build B: disk StreamWriter with different archive name
      const outB = join(dir, "dem_b.atlas");
      const buildB = await importDemToAtlas({
        sources: [{ kind: "geotiff-file", path: tifPath }],
        output: outB,
        id: "glo30",
        name: "Builder B Completely Different Archive Name",
        minZoom: 9,
        maxZoom: 10,
      });

      // Build C: standalone scripts/import-dem.ts CLI
      const outC = join(dir, "dem_c.atlas");
      const proc = Bun.spawn(
        [
          "bun",
          "scripts/import-dem.ts",
          "--input",
          tifPath,
          "--output",
          outC,
          "--id",
          "glo30",
          "--min-zoom",
          "9",
          "--max-zoom",
          "10",
          "--format",
          "json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await proc.exited).toBe(0);
      const cliResult = JSON.parse(await new Response(proc.stdout).text()) as {
        merkleRoot: string;
        directoryRootHash: string;
        tileCount: number;
      };

      expect(buildB.merkleRoot).toBe(buildA.result.merkleRoot);
      expect(buildB.directoryRootHash).toBe(buildA.result.directoryRootHash);
      expect(cliResult.merkleRoot).toBe(buildA.result.merkleRoot);
      expect(cliResult.directoryRootHash).toBe(buildA.result.directoryRootHash);
      expect(cliResult.tileCount).toBe(buildA.result.tileCount);
      expect(demTileKey("glo30", 10, 558, 354)).toBe("dem/glo30/10/558/354");
      expect(lonLatToDemTile(sharedLon, sharedLat, 10).z).toBe(10);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 3. Tobler Hiking & Cycling Slope-Aware Routing Weights
// ============================================================================
describe("Slope-aware routing weights (Tobler hiking + cycling physics)", () => {
  test("Tobler hiking function matches flat baseline, -5% peak speed, and steep uphill/downhill penalties", () => {
    expect(toblerSlopeFactor(0)).toBeCloseTo(1.0, 10);
    // Fastest at -5% grade (6.0 km/h vs 5.037 km/h flat)
    expect(toblerSlopeFactor(-0.05)).toBeLessThan(0.86);
    expect(toblerSlopeFactor(-0.05)).toBeGreaterThan(0.82);

    const flat1km = slopeAdjustedSeconds({
      mode: "walking",
      distanceMeters: 1000,
      elevationDeltaMeters: 0,
      baseSeconds: 720,
    });
    expect(flat1km).toBeCloseTo(720, 6);

    const uphill20 = slopeAdjustedSeconds({
      mode: "walking",
      distanceMeters: 1000,
      elevationDeltaMeters: 200, // +20% climb
      baseSeconds: 720,
    });
    const gentleDown = slopeAdjustedSeconds({
      mode: "walking",
      distanceMeters: 1000,
      elevationDeltaMeters: -50, // -5% optimal descent
      baseSeconds: 720,
    });
    const steepDown = slopeAdjustedSeconds({
      mode: "walking",
      distanceMeters: 1000,
      elevationDeltaMeters: -300, // -30% steep descent
      baseSeconds: 720,
    });
    expect(gentleDown).toBeLessThan(flat1km);
    expect(uphill20).toBeGreaterThan(flat1km * 1.9);
    expect(steepDown).toBeGreaterThan(flat1km * 1.8);
  });

  test("cycling physics grade penalty scales monotonically uphill and brakes steep descents", () => {
    expect(cyclingSlopeFactor(0)).toBeCloseTo(1.0, 6);
    const f0 = cyclingSlopeFactor(0);
    const f5 = cyclingSlopeFactor(0.05);
    const f10 = cyclingSlopeFactor(0.1);
    const f15 = cyclingSlopeFactor(0.15);
    const fDown4 = cyclingSlopeFactor(-0.04);
    const fDown18 = cyclingSlopeFactor(-0.18);

    expect(fDown4).toBeLessThan(f0);
    expect(f5).toBeGreaterThan(f0 * 1.4);
    expect(f10).toBeGreaterThan(f5 * 1.3);
    expect(f15).toBeGreaterThan(f10 * 1.2);
    // Steep -18% descent applies braking penalty vs smooth -4% descent
    expect(fDown18).toBeGreaterThan(fDown4);
  });

  test("adjustEdgeSecondsFromDem computes asymmetric uphill vs downhill traversal times from DEM1 archive", async () => {
    // Simple ramp rising linearly eastward from 400m to 1400m across [15.0, 47.0, 15.2, 47.2]
    const w = 64;
    const h = 64;
    const ramp = new Float32Array(w * h);
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        ramp[r * w + c] = 400 + (c / (w - 1)) * 1000;
      }
    }
    const { bytes } = await buildDemAtlasBytes({
      sources: [
        { kind: "raw-grid", width: w, height: h, bounds: [15.0, 47.0, 15.2, 47.2], elevations: ramp },
      ],
      id: "glo30",
      minZoom: 10,
      maxZoom: 11,
    });
    const reader = await new AtlasReader(new FileSource(new Blob([bytes]))).open();
    try {
      const adjWalk = await adjustEdgeSecondsFromDem(
        reader,
        [15.04, 47.1],
        [15.14, 47.1],
        "walking",
      );
      expect(adjWalk.elevationDeltaMeters!).toBeGreaterThan(450);
      expect(adjWalk.forwardSeconds).toBeGreaterThan(adjWalk.reverseSeconds * 1.3);

      const adjBike = await adjustEdgeSecondsFromDem(
        reader,
        [15.04, 47.1],
        [15.14, 47.1],
        "cycling",
      );
      expect(adjBike.forwardSeconds).toBeGreaterThan(adjBike.reverseSeconds * 2.0);
    } finally {
      reader.dispose();
    }
  });
});

// ============================================================================
// 4. POI1 & KNO1 Codecs, SQLite v5 (zstd+gzip) Builder, Lookups & Determinism
// ============================================================================
describe("POI1 & KNO1 codecs, SQLite v5 builder, offline lookup & determinism", () => {
  // Locked wire vectors posted to @v4-earthly (#253)
  const LOCKED_POI1_RAW =
    "504f49310100000002000000150000000d002b34332031203533333337363304003230343902003234020034300c00436166652043656e7472616c0d004669736368657268756574746511004d6f2d53612030373a33302d32313a3030080051313432303137320700513639343735370d005665726b65687273627565726f0a00616c70696e655f6875740400636166650b00636f666665655f73686f701d0064653a4669736368657268c3bc74746520285363686e65656265726729180068747470733a2f2f6361666563656e7472616c2e7769656e0f00696e7465726e65745f61636365737308006e6f64652f31323308006f70657261746f7207007761792f3435360400776c616e03007965731100000058ba6b0940b2781c037f0000060000000b000000030000000400000015000000150000000e0000000800000002000000130000004d72c209cffbbb1cdf200100050000000c000000070000000f000000010000000d000000150000000900000002001000000014000000120000000a000000";
  const LOCKED_POI1_ZSTD6 =
    "28b52ffd6086002d0a0026d5493b404b9cc6c33020aa8e8a71688b360cc330bc8a47acdfb7da76112546249a251fb021e74f0c77d844a32622adfbb98b5339ee87a319827f82b03f053a003e003c00dc6651925309354fb6d6057d74bf6e041d3c7d24ad7333d47a3273c4d25e68d80b8c666147d965cbb2cc425d54a62d78fa0dfc8b5f713d80102109a8ad5503076e23462086dfd8d9f5bcb01bb29eec8e2ae8ebec04c58ffc11d2057946faad045d094f9b65d33097cd0d6cbb2c4cbb364b96c55d58c5ca02937127664cf9091d5d2c5a352143376858255d315ccab0abda88702e8de3769decd49d74eb0497cc05430cbaaae246b1d6ef030a28d0f5ecceafe304ffe31ff017f80538a65ff237fec80fb182f240c9f0a1836303d5fc04a43f40f4337ec80fe02d3028152e3470486098f0070900570981bc185bfb7656ea6e633bd96c3466045d831ba5449002";
  const LOCKED_KNO1_RAW =
    "4b4e4f31010000000200000008005131343230313732010002656e0d00466973636865726875657474653700416c70696e6520726566756765206e656172207468652073756d6d6974206f66205363686e65656265726720617420322c303439206d2e000007005136393437353702000264650d00436166c3a92043656e7472616c3600547261646974696f6e7372656963686573205769656e6572204b61666665656861757320696d2050616c616973204665727374656c2e0d00436166c3a92043656e7472616c02656e0c00436166652043656e7472616c2d00486973746f726963205669656e6e65736520636f66666565686f757365206f70656e656420696e20313837362e0d00436166c3a92043656e7472616c";
  const LOCKED_KNO1_ZSTD6 =
    "28b52ffd6018007d0600820e2f297069d301fcbfabffff1fc82e0aad0c80ecef2459ae484c83dc90dbf11e4b48c9e8070688993040fb32ce63b058d3d1f511cd77556b90efaefa743094db9e4b0424b8805e614c7f6e0fb1cb35ad055369572df64bd28a78afcf07bb3328bf4e5bbe8cd636a033ad7dfa872526a4f5c0c5230595a7e0691c8e04011019941d4d6380f15b9eec217e651083a5e6971455399f3defbafa934afafa9a11d3013e7fef15db33c82504177a0515ccb3349866916000222a88a858141222010500a5c0800a57d0245113109dd26129";

  test("matches locked POI1 and KNO1 raw & zstd(L6) hex test vectors byte-for-byte", () => {
    const pois: PoiRecord[] = [
      {
        osmId: "way/456",
        lon: 16.3738189,
        lat: 48.2081743,
        name: "Cafe Central",
        category: "cafe",
        opening_hours: "Mo-Sa 07:30-21:00",
        website: "https://cafecentral.wien",
        phone: "+43 1 5333763",
        cuisine: "coffee_shop",
        wheelchair: "yes",
        wikidata: "Q694757",
        extra: { operator: "Verkehrsbuero", internet_access: "wlan" },
      },
      {
        osmId: "node/123",
        lon: 15.8055,
        lat: 47.7672,
        name: "Fischerhuette",
        category: "alpine_hut",
        beds: "24",
        capacity: "40",
        drinking_water: "yes",
        fee: "yes",
        ele: "2049",
        wikipedia: "de:Fischerhütte (Schneeberg)",
        wikidata: "Q1420172",
      },
    ];
    const poiEnc = encodePoi1Zstd(pois);
    expect(toHex(poiEnc.raw)).toBe(LOCKED_POI1_RAW);
    expect(toHex(poiEnc.compressed)).toBe(LOCKED_POI1_ZSTD6);

    const poiDec = decodePoi1Zstd(fromHex(LOCKED_POI1_ZSTD6));
    expect(poiDec).toHaveLength(2);
    expect(poiDec[0]!.osmId).toBe("node/123");
    expect(poiDec[0]!.beds).toBe("24");
    expect(poiDec[0]!.wikipedia).toBe("de:Fischerhütte (Schneeberg)");
    expect(poiDec[1]!.osmId).toBe("way/456");
    expect(poiDec[1]!.extra).toEqual({
      internet_access: "wlan",
      operator: "Verkehrsbuero",
    });

    const kno: KnowledgeEntry[] = [
      {
        qid: "Q694757",
        languages: [
          {
            lang: "en",
            label: "Cafe Central",
            summary: "Historic Viennese coffeehouse opened in 1876.",
            wikipediaTitle: "Café Central",
          },
          {
            lang: "de",
            label: "Café Central",
            summary: "Traditionsreiches Wiener Kaffeehaus im Palais Ferstel.",
            wikipediaTitle: "Café Central",
          },
        ],
      },
      {
        qid: "Q1420172",
        languages: [
          {
            lang: "en",
            label: "Fischerhuette",
            summary: "Alpine refuge near the summit of Schneeberg at 2,049 m.",
          },
        ],
      },
    ];
    const knoEnc = encodeKno1Zstd(kno);
    expect(toHex(knoEnc.raw)).toBe(LOCKED_KNO1_RAW);
    expect(toHex(knoEnc.compressed)).toBe(LOCKED_KNO1_ZSTD6);

    const knoDec = decodeKno1Zstd(fromHex(LOCKED_KNO1_ZSTD6));
    expect(knoDec).toHaveLength(2);
    expect(knoDec[0]!.qid).toBe("Q1420172");
    expect(knoDec[1]!.qid).toBe("Q694757");
    expect(knoDec[1]!.languages.map((l) => l.lang)).toEqual(["de", "en"]);
  });

  test("POI1 and KNO1 decoders strictly reject trailing bytes, bad magic, flags, and unknown masks", () => {
    const poiRaw = fromHex(LOCKED_POI1_RAW);
    const poiTrail = new Uint8Array(poiRaw.byteLength + 1);
    poiTrail.set(poiRaw);
    expect(() => decodePoi1(poiTrail)).toThrow("Trailing POI1 bytes");
    expect(() => decodePoi1(poiRaw.subarray(0, 12))).toThrow("Truncated");

    const badPoiMagic = poiRaw.slice();
    badPoiMagic[3] = 0x32;
    expect(() => decodePoi1(badPoiMagic)).toThrow("Invalid POI1 magic");

    const badPoiFlags = poiRaw.slice();
    new DataView(badPoiFlags.buffer).setUint16(6, 1, true);
    expect(() => decodePoi1(badPoiFlags)).toThrow("Unsupported POI1 flags");

    const knoRaw = fromHex(LOCKED_KNO1_RAW);
    const knoTrail = new Uint8Array(knoRaw.byteLength + 1);
    knoTrail.set(knoRaw);
    expect(() => decodeKno1(knoTrail)).toThrow("Trailing KNO1 bytes");
    expect(() => decodeKno1(knoRaw.subarray(0, 8))).toThrow("Truncated");

    const badKnoVersion = knoRaw.slice();
    new DataView(badKnoVersion.buffer).setUint16(4, 2, true);
    expect(() => decodeKno1(badKnoVersion)).toThrow("Unsupported KNO1 version");
  });

  test("builds POI1 + KNO1 from atlas-source-sqlite-v5 (mixed zstd & gzip blobs!) + Wikidata JSONL, verifies offline lookup & determinism", async () => {
    const dir = await mkdtemp("/tmp/atlas-v4-poi-test-");
    const enc = new TextEncoder();
    try {
      const createSourceSqlite = (path: string, reverseOrder: boolean) => {
        const db = new Database(path);
        db.run(`
          CREATE TABLE source_objects(id TEXT PRIMARY KEY, data BLOB, cell INTEGER, bbox TEXT);
          CREATE TABLE features(id TEXT PRIMARY KEY, class INTEGER, data BLOB, cell INTEGER);
          CREATE TABLE locations(id INTEGER PRIMARY KEY, x REAL, y REAL, category TEXT, kind TEXT, json TEXT);
        `);

        const sourceObjs = [
          // Stored with ZSTD (v5 default)
          {
            id: "way/456",
            blob: zstdCompress(
              enc.encode(
                JSON.stringify({
                  id: "way/456",
                  tags: {
                    name: "Cafe Central",
                    amenity: "cafe",
                    opening_hours: "Mo-Sa 07:30-21:00",
                    "contact:website": "https://cafecentral.wien",
                    "contact:phone": "+43 1 5333763",
                    email: "info@cafecentral.wien",
                    cuisine: "coffee_shop",
                    wheelchair: "yes",
                    wikidata: "Q694757",
                    wikipedia: "de:Café Central",
                    operator: "Verkehrsbuero",
                    "payment:cards": "yes",
                    "addr:street": "Herrengasse",
                    "addr:housenumber": "14",
                    "addr:postcode": "1010",
                    "addr:city": "Wien",
                    source: "should_be_filtered_out",
                  },
                  geometry: {
                    type: "Polygon",
                    coordinates: [
                      [
                        [16.3653, 48.2102],
                        [16.3657, 48.2102],
                        [16.3657, 48.2106],
                        [16.3653, 48.2106],
                        [16.3653, 48.2102],
                      ],
                    ],
                  },
                }),
              ),
              DEFAULT_ZSTD_LEVEL,
            ),
          },
          // Stored with legacy GZIP (dual-read requirement!)
          {
            id: "node/123",
            blob: Bun.gzipSync(
              enc.encode(
                JSON.stringify({
                  id: "node/123",
                  tags: {
                    name: "Fischerhuette",
                    tourism: "alpine_hut",
                    beds: "24",
                    capacity: "40",
                    drinking_water: "yes",
                    fee: "yes",
                    ele: "2049",
                    wikipedia: "de:Fischerhütte (Schneeberg)",
                    wikidata: "Q1420172",
                    winter_room: "yes",
                  },
                  geometry: {
                    type: "Point",
                    coordinates: [15.8055, 47.7672],
                  },
                }),
              ),
            ),
          },
        ];
        if (reverseOrder) sourceObjs.reverse();
        const insObj = db.query("INSERT INTO source_objects VALUES(?, ?, 0, NULL)");
        for (const o of sourceObjs) insObj.run(o.id, o.blob);

        // Feature blob stored with gzip (drinking water fountain)
        const featBlob = Bun.gzipSync(
          enc.encode(
            JSON.stringify({
              type: "Feature",
              geometry: { type: "Point", coordinates: [16.366, 48.2105] },
              properties: {
                id: "node/789",
                tags: {
                  amenity: "drinking_water",
                  name: "Herrengasse Fountain",
                  fee: "no",
                  wheelchair: "yes",
                },
              },
            }),
          ),
        );
        db.query("INSERT INTO features VALUES(?, 0, ?, 0)").run("node/789", featBlob);

        // Plain JSON location row (peak with wikidata)
        db.query("INSERT INTO locations VALUES(?, ?, ?, ?, ?, ?)").run(
          999,
          15.8045,
          47.7671,
          "peak",
          "peak",
          JSON.stringify({
            id: "node/999",
            name: "Klosterwappen",
            coordinates: [15.8045, 47.7671],
            tags: {
              natural: "peak",
              name: "Klosterwappen",
              ele: "2076",
              wikidata: "Q697969",
            },
          }),
        );
        db.close();
      };

      const sqliteA = join(dir, "source_a.sqlite");
      const sqliteB = join(dir, "source_b.sqlite");
      createSourceSqlite(sqliteA, false);
      createSourceSqlite(sqliteB, true);

      const extracted = extractPoisFromSourceSqlite(sqliteA);
      expect(extracted.map((p) => p.osmId)).toEqual([
        "node/123",
        "node/789",
        "node/999",
        "way/456",
      ]);
      // Filtered-out noisy tag `source` must not leak into extra
      const cafe = extracted.find((p) => p.osmId === "way/456")!;
      expect(cafe.website).toBe("https://cafecentral.wien");
      expect(cafe.phone).toBe("+43 1 5333763");
      expect(cafe.email).toBe("info@cafecentral.wien");
      expect(cafe.address).toBe("Herrengasse 14, 1010 Wien");
      expect(cafe.extra?.operator).toBe("Verkehrsbuero");
      expect(cafe.extra?.["payment:cards"]).toBe("yes");
      expect(cafe.extra?.source).toBeUndefined();

      // Wikidata JSONL exercising BOTH supported JSONL schemas!
      const jsonlLinesA = [
        JSON.stringify({
          id: "Q694757",
          labels: { en: "Cafe Central", de: "Café Central" },
          summaries: {
            en: "Historic Viennese coffeehouse opened in 1876.",
            de: "Traditionsreiches Wiener Kaffeehaus im Palais Ferstel.",
          },
          sitelinks: { enwiki: "Café Central", dewiki: "Café Central" },
        }),
        JSON.stringify({
          qid: "Q1420172",
          languages: [
            {
              lang: "en",
              label: "Fischerhuette",
              summary: "Alpine refuge near the summit of Schneeberg at 2,049 m.",
            },
          ],
        }),
        JSON.stringify({
          qid: "Q697969",
          languages: [
            {
              lang: "de",
              label: "Klosterwappen",
              summary: "Mit 2076 m der höchste Gipfel des Schneebergs und Niederösterreichs.",
              wikipediaTitle: "Klosterwappen",
            },
            {
              lang: "en",
              label: "Klosterwappen",
              summary: "Highest summit of the Schneeberg massif in Lower Austria (2,076 m).",
            },
          ],
        }),
      ];
      const jsonlPathA = join(dir, "wikidata_a.jsonl");
      const jsonlPathB = join(dir, "wikidata_b.jsonl");
      await Bun.write(jsonlPathA, jsonlLinesA.join("\n"));
      await Bun.write(jsonlPathB, [...jsonlLinesA].reverse().join("\n"));
      expect(parseWikidataJsonl(jsonlLinesA.join("\n"))).toHaveLength(3);

      // Build A (in-memory) vs Build B (disk StreamWriter, reversed SQLite/JSONL order, different name) vs Build C (CLI)
      const buildA = await buildPoiAtlasBytes({
        sourceSqlitePath: sqliteA,
        wikidataJsonlPath: jsonlPathA,
        name: "POI Archive A",
      });
      const outB = join(dir, "poi_b.atlas");
      const buildB = await importPoiToAtlas({
        sourceSqlitePath: sqliteB,
        wikidataJsonlPath: jsonlPathB,
        output: outB,
        name: "Completely Different POI Archive B",
      });
      const outC = join(dir, "poi_c.atlas");
      const cli = Bun.spawn(
        [
          "bun",
          "scripts/import-poi.ts",
          "--source",
          sqliteA,
          "--wikidata",
          jsonlPathA,
          "--output",
          outC,
          "--format",
          "json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await cli.exited).toBe(0);
      const cliRes = JSON.parse(await new Response(cli.stdout).text()) as {
        poiMerkleRoot: string;
        knowledgeMerkleRoot: string;
      };

      // Determinism proof across all 3 independent builds!
      expect(buildA.result.knowledgeMerkleRoot).toBeDefined();
      expect(buildB.poiMerkleRoot).toBe(buildA.result.poiMerkleRoot);
      expect(buildB.poiDirectoryRootHash).toBe(buildA.result.poiDirectoryRootHash);
      expect(buildB.knowledgeMerkleRoot).toBe(buildA.result.knowledgeMerkleRoot);
      expect(buildB.knowledgeDirectoryRootHash).toBe(
        buildA.result.knowledgeDirectoryRootHash,
      );
      expect(cliRes.poiMerkleRoot).toBe(buildA.result.poiMerkleRoot);
      expect(cliRes.knowledgeMerkleRoot).toBe(buildA.result.knowledgeMerkleRoot!);

      // Verify offline reader, FAM1/PAG1 Merkle trees, and lookup APIs
      const reader = await new AtlasReader(new FileSource(Bun.file(outB))).open();
      try {
        expect(reader.family("poi-meta")?.encoding).toBe("poi1");
        expect(reader.family("knowledge")?.encoding).toBe("kno1");
        const poiFamRoot = await reader.readFamilyRoot("poi-meta");
        expect(poiFamRoot.totalBlocks).toBe(buildB.poiCellCount);
        const knoFamRoot = await reader.readFamilyRoot("knowledge");
        expect(knoFamRoot.totalBlocks).toBe(buildB.knowledgeCellCount);

        // 1. O(1) lookup by osmId + near coordinate
        const hut = await lookupPoiById(reader, "node/123", [15.8055, 47.7672]);
        expect(hut).not.toBeNull();
        expect(hut!.name).toBe("Fischerhuette");
        expect(hut!.beds).toBe("24");
        expect(hut!.extra?.winter_room).toBe("yes");

        // 2. Radius search around Cafe Central returns both Cafe Central & nearby fountain sorted by distance
        const nearbyVienna = await lookupPoi(reader, {
          near: [16.3655, 48.2104],
          radiusMeters: 250,
        });
        expect(nearbyVienna.map((h) => h.record.osmId)).toEqual([
          "way/456",
          "node/789",
        ]);
        expect(nearbyVienna[0]!.distanceMeters!).toBeLessThan(20);
        expect(nearbyVienna[1]!.record.drinking_water).toBe("yes");

        // 3. Text & category lookup without coords
        const alpineHuts = await lookupPoi(reader, { category: "alpine_hut" });
        expect(alpineHuts).toHaveLength(1);
        expect(alpineHuts[0]!.record.osmId).toBe("node/123");

        const textMatch = await lookupPoi(reader, { text: "coffee_shop" });
        expect(textMatch).toHaveLength(1);
        expect(textMatch[0]!.record.name).toBe("Cafe Central");

        // 4. Knowledge lookup with preferred language & O(1) near hint + fallback scan
        const knoDe = await lookupKnowledge(reader, "Q694757", {
          near: [16.3655, 48.2104],
          preferredLangs: ["de", "en"],
        });
        expect(knoDe?.best?.lang).toBe("de");
        expect(knoDe?.best?.summary).toContain("Palais Ferstel");

        const knoScan = await lookupKnowledge(reader, "Q697969", {
          preferredLangs: ["en"],
        });
        expect(knoScan?.best?.label).toBe("Klosterwappen");
        expect(knoScan?.best?.summary).toContain("2,076 m");

        // 5. Combined offline detail sheet lookup
        const sheet = await lookupPoiWithKnowledge(reader, "node/123", {
          near: [15.8055, 47.7672],
          preferredLangs: ["en"],
        });
        expect(sheet?.poi.name).toBe("Fischerhuette");
        expect(sheet?.knowledge?.entry.qid).toBe("Q1420172");
        expect(sheet?.knowledge?.best?.summary).toContain("Schneeberg");
      } finally {
        reader.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
