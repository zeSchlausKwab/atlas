import { project, unproject } from "../../format/src/index";

export type ContributionPreset = "full" | "navigation" | "display" | "routing";

const N = 64; // Web Mercator z6 (2^6)
const Y0 = 12; // +74.0°N
const Y1 = 43; // -55.8°S
const R2 = 6371.0088 * 6371.0088;
const DEG = Math.PI / 180;

/**
 * RLE-encoded Web Mercator z6 (64x32, y=12..43, 74°N..-55.8°S) landmass & OSM density grid.
 * 0=ocean/polar, 1=sparse desert/tundra/steppe, 2=rural, 3=moderate, 4=dense, 5=ultra-dense metros.
 */
const RLE =
  "0b1p01g0l1q0f1p01g0e12a1w0c1q0a1f0d2c1x0b1q0a1e2a0c2c1y0a1o01a01d02a0b23b2a1x0a1a2a1j0a1a0a1b0a2a0b3d2c1t0c12a1b2b1c0b1b01a0e303b43b2c1m0a1a0c1b0b12f0a1c0g3404c343b2d1j0a1a0a1b0d123b2i0f4b5a4a343b2e1a2a1e0a10k343f2d0f45c4a3b2g1a212d10n343e4c30h45c43b2a1b2b1c23b240o43d4a5a40h4e3a03a012c1c24b3050o43d4a5a0e2a0a4a3a43a43b2d1c234b05a0o43d4b020h3c0c3c2b321a234c5a0q2a3a43430i321e3a2d3a432a3a4a3a0s23a0a4320h1g2b3a023d23a4a0l3a0g3c23a20g21g2c0b3b023b030v23a20b20d202f12c0c3a02a3b030x3d2a0e2b32g0c3a0a2302a30y3a21c0h2f0h242c0y321c2b0f2f0i2i0t2a1b2a3a0g2e0i3432f0u32d30h2g0k1212a0c20r2c3a0h12c02a0i1d2a0a2020r2b34a0h1a232020j1e230v2a3b0i123a0m31b2a3a0v3a430k3b0m310a3a4a0b30r2b0H430b3a0q2a10J30a3a0r1b0M20s1c0Z0g1a0P";

const CELLS = (() => {
  const out = new Uint8Array(N * (Y1 - Y0 + 1));
  for (let i = 0, p = 0; i < RLE.length; i++) {
    const v = RLE.charCodeAt(i) - 48;
    const c = RLE.charCodeAt(i + 1);
    const n = c >= 97 && c <= 122 ? (i++, c - 95) : c >= 65 && c <= 90 ? (i++, c - 37) : 1;
    out.fill(v, p, p + n);
    p += n;
  }
  return out;
})();

/** Empirical Atlas v3 full-cap bytes/km² (Eastern Austria ~2.1 GiB, DACH 9.5°×4° ~52 GiB). */
const TIER_BYTES = [0, 12288, 32768, 73728, 124928, 180224] as const;

export const PRESET_MULTIPLIERS: Readonly<Record<ContributionPreset, number>> = {
  full: 1.0,
  navigation: 0.55,
  display: 0.35,
  routing: 0.25,
};

const FAMILY_W: Readonly<Record<string, number>> = {
  "tile:buildings": 0.09,
  "tile:roads": 0.07,
  "tile:land": 0.06,
  "tile:water": 0.05,
  "tile:railways": 0.02,
  "tile:peaks": 0.01,
  labels: 0.05,
  "boundary-display": 0.02,
  "routing:driving": 0.09,
  "routing:cycling": 0.08,
  "routing:walking": 0.08,
  search: 0.07,
  addresses: 0.07,
  reverse: 0.03,
  objects: 0.2,
  features: 0.07,
  boundaries: 0.04,
  "ai-scene": 0.02,
  query: 0.01,
  peaks: 0.01,
};

const tierAt = (x: number, y: number) =>
  y < Y0 || y > Y1 || x < 0 || x >= N ? 0 : CELLS[(y - Y0) * N + x]!;

export function sphericalAreaKm2(b: [number, number, number, number]): number {
  const [w, s, e, n] = b;
  if (!(e > w) || !(n > s)) return 0;
  const s1 = Math.max(-90, Math.min(90, s));
  const n1 = Math.max(-90, Math.min(90, n));
  return R2 * ((e - w) * DEG) * (Math.sin(n1 * DEG) - Math.sin(s1 * DEG));
}

export function densityWeightAt(lon: number, lat: number): number {
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 85.05112878) return 0;
  const [u, v] = project(lon, lat);
  return tierAt(Math.min(N - 1, Math.max(0, Math.floor(u * N))), Math.min(N - 1, Math.max(0, Math.floor(v * N)))) / 5;
}

export function capabilityScale(capabilities: ContributionPreset | string[]): number {
  if (typeof capabilities === "string") return PRESET_MULTIPLIERS[capabilities] ?? 1.0;
  if (!capabilities.length) return 0;
  let w = 0;
  for (const id of new Set(capabilities)) {
    w +=
      FAMILY_W[id] ??
      (id.startsWith("tile:") ? 0.04 : id.startsWith("routing:") ? 0.08 : id.startsWith("features:") ? 0.07 : id.startsWith("raster:") ? 0.15 : 0.02);
  }
  return Math.max(0.02, Math.min(1.25, w));
}

function integrate(b: [number, number, number, number]) {
  const [w, s, e, n] = b;
  if (!b.every(Number.isFinite) || !(e > w) || !(n > s)) return { land: false, weighted: 0, bytes: 0 };
  const nw = project(Math.max(-180, w), Math.min(85, n));
  const se = project(Math.min(180, e), Math.max(-85, s));
  const x0 = Math.max(0, Math.min(N - 1, Math.floor(nw[0] * N + 1e-9)));
  const x1 = Math.max(0, Math.min(N - 1, Math.ceil(se[0] * N - 1e-9) - 1));
  const y0 = Math.max(Y0, Math.floor(nw[1] * N + 1e-9));
  const y1 = Math.min(Y1, Math.ceil(se[1] * N - 1e-9) - 1);
  let land = false, weighted = 0, bytes = 0;
  for (let y = y0; y <= y1; y++) {
    const is = Math.max(s, unproject(0, (y + 1) / N)[1]);
    const in_ = Math.min(n, unproject(0, y / N)[1]);
    if (!(in_ > is)) continue;
    for (let x = x0; x <= x1; x++) {
      const t = tierAt(x, y);
      if (!t) continue;
      const iw = Math.max(w, (x / N) * 360 - 180);
      const ie = Math.min(e, ((x + 1) / N) * 360 - 180);
      if (!(ie > iw)) continue;
      land = true;
      const km2 = sphericalAreaKm2([iw, is, ie, in_]);
      weighted += (t / 5) * km2;
      bytes += km2 * TIER_BYTES[t]!;
    }
  }
  return { land, weighted, bytes };
}

export function isLandCell(bounds: [number, number, number, number]): boolean {
  return integrate(bounds).land;
}

export function densityWeightForBounds(bounds: [number, number, number, number]): number {
  const area = sphericalAreaKm2(bounds);
  return area > 0 ? integrate(bounds).weighted / area : 0;
}

export function estimateChunkBytes(
  bounds: [number, number, number, number],
  capabilities: ContributionPreset | string[],
): number {
  const scale = capabilityScale(capabilities);
  return scale > 0 ? Math.round(integrate(bounds).bytes * scale) : 0;
}
