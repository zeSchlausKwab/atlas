import init from "../../../packages/renderer/pkg/atlas_renderer";
import { ensureSpatialWasm } from "../../../packages/spatial/src/wasm";
import {
  CompositionMap,
  type CompositionMapSource,
  type CompositionStats,
} from "../../../packages/renderer/src/composition";
import {
  FLAT_SCENE,
  MIDNIGHT,
  PAPER,
  type MapScene,
} from "../../../packages/renderer/src/style";
import { MAP_LAYERS, project } from "../../../packages/format/src/index";
import {
  AtlasReader,
  FileSource,
  HttpSource,
  type ByteSource,
  type ReadEvent,
} from "../../../packages/format/src/reader";
import { HashtreeSource } from "../../../packages/hashtree/src/source";
import {
  buildGatheredSlots,
  originHost,
  planViewportGathering,
  type GatheredOfferInput,
  type GatheredShardSlot,
  type GathererMountState,
  type GeoBounds,
  type MergedShardCandidate,
  type OriginTelemetry,
} from "../../../packages/hashtree/src/shard-gatherer";
import { defaultSourcePriority } from "../../web/src/client-composer";
import {
  formatBytesCompact,
  type CoverageCellState,
} from "./coverage-data";

export interface DemoCityPreset {
  id: string;
  label: string;
  lon: number;
  lat: number;
  zoom: number;
  pitch?: number;
  bearing?: number;
  extrude?: boolean;
  hint: string;
}

export const DEMO_CITY_PRESETS: readonly DemoCityPreset[] = [
  {
    id: "world",
    label: "World",
    lon: 14,
    lat: 26,
    zoom: 2.1,
    pitch: 0,
    bearing: 0,
    extrude: false,
    hint: "Global orientation base + discovered ocean & world overviews",
  },
  {
    id: "london",
    label: "London 3D",
    lon: -0.118,
    lat: 51.509,
    zoom: 14.2,
    pitch: 48,
    bearing: -18,
    extrude: true,
    hint: "z5/15/10 Britain & Ireland + z14 ocean coastlines",
  },
  {
    id: "dublin",
    label: "Dublin",
    lon: -6.2603,
    lat: 53.3498,
    zoom: 13.6,
    pitch: 32,
    bearing: 0,
    extrude: true,
    hint: "z5/15/10 Britain & Ireland",
  },
  {
    id: "melbourne",
    label: "Melbourne",
    lon: 144.9631,
    lat: -37.8136,
    zoom: 13.5,
    pitch: 38,
    bearing: 12,
    extrude: true,
    hint: "z5/28/19 SE Australia",
  },
  {
    id: "capetown",
    label: "Cape Town",
    lon: 18.4241,
    lat: -33.9249,
    zoom: 13.0,
    pitch: 30,
    bearing: -10,
    extrude: true,
    hint: "z5/17/19 Western Cape",
  },
  {
    id: "auckland",
    label: "Auckland",
    lon: 174.7633,
    lat: -36.8485,
    zoom: 13.2,
    pitch: 34,
    bearing: 15,
    extrude: true,
    hint: "z5/31/19 North Island NZ",
  },
  {
    id: "cairo",
    label: "Cairo",
    lon: 31.2357,
    lat: 30.0444,
    zoom: 13.2,
    pitch: 28,
    bearing: 0,
    extrude: true,
    hint: "z5/18/13 Egypt & Lower Nile",
  },
] as const;

export interface LiveMapTelemetry {
  bytesFetched: number;
  verifiedBlocks: number;
  cacheHits: number;
  mountedSources: number;
  availableNetworkSlots: number;
  availableWebSlots: number;
  totalHostedNetworkBytes: number;
  activeOrigins: OriginTelemetry[];
  discoveredOrigins: string[];
  zoom: number;
  triangles: number;
  tilesVisible: number;
  tilesLoading: number;
  lastKey: string;
  lastBytes: number;
  statusText: string;
  allowFipsWs: boolean;
}

const SOURCE_COLORS = [
  "#0f766e",
  "#2563eb",
  "#7c3aed",
  "#c2410c",
  "#15803d",
  "#b45309",
];

const BUNDLED_BASE_ID = "bundled:symbolic-world-overview";
const MAX_ACTIVE_REMOTE_SLOTS = 16;
const MAX_CONCURRENT_OPENS = 2;

let loadedFipsClient:
  | Promise<typeof import("../../../packages/fips/src/client")>
  | undefined;

export class HeroStitchedMap {
  private map: CompositionMap | null = null;
  private pendingTheme: "light" | "dark" = "light";
  private currentScene: MapScene = { ...FLAT_SCENE };

  /** All mounted CompositionMap sources (bundled Tier 0 + active remote slots). */
  private sources = new Map<string, CompositionMapSource>();
  /** Remote slot mount metadata for viewport-driven LRU eviction & candidate replacement. */
  private remoteMounts = new Map<string, GathererMountState>();
  /** Active slot IDs currently opening over the network. */
  private openingSlots = new Set<string>();
  /** Per-candidate exponential failure backoff (`candidateId -> { failures, untilMs }`). */
  private candidateBackoff = new Map<
    string,
    { failures: number; untilMs: number }
  >();
  /** Spatial index of all Nostr-discovered slots across ALL contributors. */
  private slots: GatheredShardSlot[] = [];
  /** Publishers explicitly muted by the user in Sources & Relays. */
  private mutedPublishers = new Set<string>();
  /** Optional opt-in to try browser WebSocket FIPS for NAT-only shards. */
  private allowFipsWs = false;

  /** Per-origin live telemetry (populated purely dynamically from observed traffic). */
  private originStats = new Map<string, OriginTelemetry>();
  private discoveredOrigins = new Set<string>();

  private viewportTimer = 0;
  private wasmReady = false;
  private bundledBaseReady = false;
  private disposed = false;
  private lastMapError = "";

  private telemetry: LiveMapTelemetry = {
    bytesFetched: 0,
    verifiedBlocks: 0,
    cacheHits: 0,
    mountedSources: 0,
    availableNetworkSlots: 0,
    availableWebSlots: 0,
    totalHostedNetworkBytes: 0,
    activeOrigins: [],
    discoveredOrigins: [],
    zoom: 3.4,
    triangles: 0,
    tilesVisible: 0,
    tilesLoading: 0,
    lastKey: "symbolic-world-overview.atlas",
    lastBytes: 0,
    statusText: "Initializing WASM WebGL renderer…",
    allowFipsWs: false,
  };

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly callbacks: {
      onTelemetry: (t: LiveMapTelemetry) => void;
      onError?: (msg: string) => void;
    },
  ) {}

  async init(initialTheme: "light" | "dark"): Promise<void> {
    try {
      await Promise.all([
        init({
          module_or_path: new URL(
            "./wasm/atlas_renderer_bg.wasm",
            import.meta.url,
          ).href,
        }),
        ensureSpatialWasm(),
      ]);
      this.wasmReady = true;
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to initialize WebGL WASM";
      this.telemetry.statusText = `WebGL unavailable: ${msg}`;
      this.emitTelemetry();
      this.callbacks.onError?.(msg);
      return;
    }

    if (this.disposed) return;

    try {
      this.map = await CompositionMap.create(
        this.canvas,
        (stats: CompositionStats) => {
          this.telemetry.zoom = stats.zoom;
          this.telemetry.triangles = stats.triangles;
          this.telemetry.tilesVisible = stats.tiles;
          this.telemetry.tilesLoading = stats.loading;
          if (stats.tiles > 0 && stats.loading === 0) {
            this.lastMapError = "";
          }
          const triStr =
            stats.triangles >= 1000
              ? `${(stats.triangles / 1000).toFixed(1)}k tris`
              : `${stats.triangles} tris`;
          const remoteCount = this.remoteMounts.size;
          const originCount = this.telemetry.activeOrigins.filter(
            (o) => o.transport !== "bundled",
          ).length;
          this.telemetry.statusText = this.lastMapError
            ? `Federated map · ${stats.tiles} tiles (${this.lastMapError})`
            : remoteCount > 0
              ? `Stitching ${remoteCount} network shard${remoteCount === 1 ? "" : "s"} from ${Math.max(1, originCount)} origin${originCount === 1 ? "" : "s"} · ${stats.tiles} tiles · ${triStr}${stats.loading > 0 ? ` (${stats.loading} loading)` : ""}`
              : `World overview ready · ${stats.tiles} tiles · ${triStr} · discovering network shards…`;
          this.emitTelemetry();
          this.scheduleViewportGather();
        },
        (id: string, err: string) => {
          console.warn(`[demo-map] source ${id}:`, err);
          this.lastMapError = `${id}: ${err}`;
        },
        96 * 1024 * 1024,
      );
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : "Failed to initialize WebGL context";
      this.telemetry.statusText = `WebGL unavailable: ${msg}`;
      this.emitTelemetry();
      this.callbacks.onError?.(msg);
      return;
    }

    this.map.coverage = false;
    this.pendingTheme = initialTheme;
    this.setTheme(this.pendingTheme);
    this.map.center = project(10, 42);
    this.map.zoom = 3.4;
    this.map.invalidate();

    this.telemetry.statusText = "Loading 0.88 MiB orientation base…";
    this.emitTelemetry();

    await this.mountBundledOverview();
    this.bundledBaseReady = true;
    this.runViewportGather();
  }

  setTheme(theme: "light" | "dark") {
    this.pendingTheme = theme;
    if (!this.map) return;
    this.map.setStyle(theme === "dark" ? MIDNIGHT : PAPER);
  }

  setCoverageOutlines(show: boolean) {
    if (!this.map) return;
    this.map.coverage = show;
    this.map.invalidate();
  }

  setExtrude(extrude: boolean) {
    if (!this.map) return;
    const pitch = extrude ? Math.max(this.map.pitch, 42) : 0;
    this.currentScene = {
      ...this.currentScene,
      extrude,
      pitch,
    };
    this.map.setScene(this.currentScene);
  }

  setAllowFipsWs(enabled: boolean) {
    this.allowFipsWs = enabled;
    this.telemetry.allowFipsWs = enabled;
    this.emitTelemetry();
    this.runViewportGather();
  }

  setContributorMuted(pubkeyHex: string, muted: boolean) {
    const key = pubkeyHex.toLowerCase();
    if (muted) this.mutedPublishers.add(key);
    else this.mutedPublishers.delete(key);
    this.runViewportGather();
  }

  isContributorMuted(pubkeyHex: string): boolean {
    return this.mutedPublishers.has(pubkeyHex.toLowerCase());
  }

  zoomIn() {
    this.map?.smoothZoom(1);
  }

  zoomOut() {
    this.map?.smoothZoom(-1);
  }

  resetBearing() {
    this.currentScene = { ...this.currentScene, pitch: 0, bearing: 0 };
    this.map?.resetViewSmooth(false);
  }

  flyToPreset(preset: DemoCityPreset) {
    if (!this.map) return;
    this.map.center = project(preset.lon, preset.lat);
    this.map.zoom = preset.zoom;
    this.currentScene = {
      ...this.currentScene,
      pitch: preset.pitch ?? 0,
      bearing: preset.bearing ?? 0,
      extrude: preset.extrude ?? false,
    };
    this.map.setScene(this.currentScene);
    this.map.invalidate();
    this.runViewportGather();
  }

  flyToCell(cellState: CoverageCellState) {
    if (!this.map) return;
    const [w, s, e, n] = cellState.cell.bounds;
    const lon = (w + e) / 2;
    const lat = (s + n) / 2;
    const zoom = cellState.hasHttps || this.allowFipsWs ? 9.4 : 5.4;
    this.map.center = project(lon, lat);
    this.map.zoom = zoom;
    this.currentScene = {
      ...this.currentScene,
      pitch: cellState.hasHttps ? 24 : 0,
      bearing: 0,
      extrude: cellState.hasHttps,
    };
    this.map.setScene(this.currentScene);
    this.map.invalidate();
    this.runViewportGather();
  }

  /**
   * Ingest ALL offers discovered from Nostr relays (and any optional user-added catalogs)
   * into the spatial GlobalShardGatherer index.
   */
  setDiscoveredOffers(inputs: readonly GatheredOfferInput[]) {
    this.slots = buildGatheredSlots(inputs);
    this.discoveredOrigins.clear();
    let webSlots = 0;
    let totalBytes = 0;
    for (const slot of this.slots) {
      const hasWeb = slot.candidates.some(
        (c) => c.httpsProviders.length > 0 || c.blossomUrls.length > 0,
      );
      if (hasWeb) webSlots++;
      const top = slot.candidates[0];
      if (top) totalBytes += top.offer.bytes;
      for (const c of slot.candidates) {
        for (const host of c.httpsOrigins) this.discoveredOrigins.add(host);
      }
    }
    this.telemetry.availableNetworkSlots = this.slots.length;
    this.telemetry.availableWebSlots = webSlots;
    this.telemetry.totalHostedNetworkBytes = totalBytes;
    this.telemetry.discoveredOrigins = [...this.discoveredOrigins].sort();
    this.emitTelemetry();
    this.runViewportGather();
  }

  private async mountBundledOverview() {
    if (!this.map || !this.wasmReady) return;
    if (this.sources.has(BUNDLED_BASE_ID)) return;
    try {
      const overviewUrl = new URL(
        "./symbolic-world-overview.atlas",
        location.href,
      ).href;
      const res = await fetch(overviewUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      const source = new FileSource(new Blob([buf]));
      const reader = new AtlasReader(source, (ev) =>
        this.recordOriginRead(ev, "Tier 0 Base (0.88 MiB)", "bundled", [
          "Bundled Overview",
        ], false),
      );
      await reader.open();

      this.sources.set(BUNDLED_BASE_ID, {
        id: BUNDLED_BASE_ID,
        reader,
        manifest: reader.index.manifest,
        enabled: true,
        layers: [...MAP_LAYERS],
        labels: true,
        boundaries: true,
        color: "#475569",
      });
      this.touchOrigin("Tier 0 Base (0.88 MiB)", "bundled", [
        "Bundled Overview",
      ]);
      this.syncSources();
    } catch (err) {
      console.warn("[demo-map] bundled overview failed:", err);
    }
  }

  private scheduleViewportGather() {
    if (this.viewportTimer) return;
    this.viewportTimer = window.setTimeout(() => {
      this.viewportTimer = 0;
      this.runViewportGather();
    }, 260);
  }

  private runViewportGather() {
    if (
      !this.map ||
      !this.wasmReady ||
      !this.bundledBaseReady ||
      this.disposed ||
      this.slots.length === 0
    ) {
      return;
    }

    const bounds = this.map.viewBounds() as GeoBounds;
    const zoom = this.map.zoom;
    const nowMs = Date.now();

    // Update LRU timestamps for currently visible mounted remote slots
    for (const [slotId, mount] of this.remoteMounts) {
      const slot = this.slots.find((s) => s.slotId === slotId);
      if (
        slot &&
        bounds[0] <= slot.bounds[2] &&
        bounds[2] >= slot.bounds[0] &&
        bounds[1] <= slot.bounds[3] &&
        bounds[3] >= slot.bounds[1]
      ) {
        mount.lastVisibleAt = nowMs;
      }
    }

    const cooldownUntil = new Map<string, number>();
    for (const [cid, info] of this.candidateBackoff) {
      if (info.untilMs > nowMs) cooldownUntil.set(cid, info.untilMs);
    }

    // Filter out redundant heavy low-zoom Compact World Overview when our 0.88 MiB Tier 0 base is mounted
    const gatherSlots = this.sources.has(BUNDLED_BASE_ID)
      ? this.slots.filter((s) => s.role !== "overview")
      : this.slots;

    const plan = planViewportGathering(
      gatherSlots,
      this.remoteMounts,
      this.openingSlots,
      { bounds, zoom },
      {
        maxActiveRemote: MAX_ACTIVE_REMOTE_SLOTS,
        maxConcurrentOpens: MAX_CONCURRENT_OPENS,
        allowFipsWs: this.allowFipsWs,
        mutedPublishers: this.mutedPublishers,
        cooldownUntil,
        nowMs,
      },
    );

    // 1. Evict replaced or LRU-evicted remote slots
    let changed = false;
    for (const slotId of [...plan.toReplace, ...plan.toEvict]) {
      if (this.unmountRemoteSlot(slotId)) changed = true;
    }
    if (changed) this.syncSources();

    // 2. Open center-first intersecting slots with multi-origin failover
    for (const { slot, candidate } of plan.toOpen) {
      void this.openSlotCandidate(slot, candidate);
    }
  }

  private unmountRemoteSlot(slotId: string): boolean {
    const existing = this.sources.get(slotId);
    this.remoteMounts.delete(slotId);
    if (!existing) return false;
    this.sources.delete(slotId);
    existing.reader.dispose();
    return true;
  }

  private async openSlotCandidate(
    slot: GatheredShardSlot,
    candidate: MergedShardCandidate,
  ) {
    if (!this.map || !this.wasmReady || this.disposed) return;
    if (this.openingSlots.has(slot.slotId) || this.remoteMounts.has(slot.slotId)) {
      return;
    }
    this.openingSlots.add(slot.slotId);

    const hasHttps = candidate.httpsProviders.length > 0;
    const hasBlossom = candidate.blossomUrls.length > 0;
    const useFipsOnly = !hasHttps && !hasBlossom && candidate.fipsProviders.length > 0;
    const primaryOrigin =
      candidate.httpsOrigins[0] ??
      (useFipsOnly
        ? `FIPS-WS (${candidate.publishers[0]?.name ?? "Mesh Peer"})`
        : originHost(candidate.offer.url));
    const originTransport: OriginTelemetry["transport"] = hasHttps
      ? "https"
      : hasBlossom
        ? "blossom"
        : "fips-ws";
    const pubNames = candidate.publishers.map((p) => p.name);

    try {
      let byteSource: ByteSource;
      const tree = candidate.offer.hashtree;
      if (tree && (hasHttps || hasBlossom || (useFipsOnly && this.allowFipsWs))) {
        let fetchFipsBlob:
          | ((
              hash: string,
              providers: typeof candidate.fipsProviders,
              signal: AbortSignal,
            ) => Promise<Uint8Array | null>)
          | undefined;
        if (useFipsOnly && this.allowFipsWs) {
          const mod = await (loadedFipsClient ??= import(
            "../../../packages/fips/src/client"
          ));
          fetchFipsBlob = (hash, providers, signal) =>
            mod.getFipsClient().fetchBlob(hash, providers, signal);
        }
        byteSource = new HashtreeSource(
          candidate.offer.url,
          tree,
          candidate.offer.api,
          {
            transport: useFipsOnly ? "fips" : "http",
            allowHttpFallback: !useFipsOnly,
            readConcurrency: 3,
            requestTimeoutMs: 35_000,
            ...(fetchFipsBlob ? { fetchFipsBlob } : {}),
          },
        );
      } else if (candidate.httpsProviders[0]) {
        byteSource = new HttpSource(candidate.httpsProviders[0]);
      } else {
        throw new Error("No browser-reachable transport available for candidate");
      }

      const reader = new AtlasReader(byteSource, (ev) =>
        this.recordOriginRead(ev, primaryOrigin, originTransport, pubNames, true),
      );
      await reader.open();

      if (this.disposed) {
        reader.dispose();
        return;
      }

      // Success! Clear any prior backoff on this candidate
      this.candidateBackoff.delete(candidate.id);

      const colorIdx = this.sources.size % SOURCE_COLORS.length;
      this.sources.set(slot.slotId, {
        id: slot.slotId,
        reader,
        manifest: reader.index.manifest,
        enabled: true,
        layers: [...MAP_LAYERS],
        labels: true,
        boundaries: true,
        color: SOURCE_COLORS[colorIdx]!,
      });
      this.remoteMounts.set(slot.slotId, {
        slotId: slot.slotId,
        candidateId: candidate.id,
        lastVisibleAt: Date.now(),
        role: slot.role,
      });

      // Record all contributing origins for this mounted multi-mirror archive
      for (const host of candidate.httpsOrigins) {
        this.touchOrigin(host, originTransport, pubNames);
      }
      if (candidate.httpsOrigins.length === 0) {
        this.touchOrigin(primaryOrigin, originTransport, pubNames);
      }
      this.syncSources();
    } catch (err) {
      const prev = this.candidateBackoff.get(candidate.id);
      const failures = (prev?.failures ?? 0) + 1;
      const delayMs = Math.min(45_000, 5_000 * 2 ** (failures - 1));
      this.candidateBackoff.set(candidate.id, {
        failures,
        untilMs: Date.now() + delayMs,
      });
      console.warn(
        `[demo-map] candidate ${candidate.id} failed (${failures}x, retry in ${delayMs / 1000}s):`,
        err,
      );
      // Immediately re-plan for alternate candidates, and auto-retry once backoff expires
      this.scheduleViewportGather();
      if (!this.disposed) {
        window.setTimeout(() => {
          if (!this.disposed) this.scheduleViewportGather();
        }, delayMs + 250);
      }
    } finally {
      this.openingSlots.delete(slot.slotId);
    }
  }

  private syncSources() {
    if (!this.map) return;
    const ordered = [...this.sources.values()].sort((a, b) => {
      const pa = defaultSourcePriority(a.manifest);
      const pb = defaultSourcePriority(b.manifest);
      return pa - pb || a.id.localeCompare(b.id);
    });
    this.map.setSources(ordered);

    // Recompute active shard counts per origin from currently mounted slots
    for (const stat of this.originStats.values()) {
      stat.activeShards = 0;
    }
    if (this.sources.has(BUNDLED_BASE_ID)) {
      const base = this.originStats.get("Tier 0 Base (0.88 MiB)");
      if (base) base.activeShards = 1;
    }
    for (const mount of this.remoteMounts.values()) {
      const slot = this.slots.find((s) => s.slotId === mount.slotId);
      const cand = slot?.candidates.find((c) => c.id === mount.candidateId);
      if (!cand) continue;
      const hosts =
        cand.httpsOrigins.length > 0
          ? cand.httpsOrigins
          : [`FIPS-WS (${cand.publishers[0]?.name ?? "Mesh Peer"})`];
      for (const h of hosts) {
        const entry = this.originStats.get(h);
        if (entry) entry.activeShards++;
      }
    }

    this.telemetry.mountedSources = ordered.length;
    this.emitTelemetry();
  }

  private touchOrigin(
    origin: string,
    transport: OriginTelemetry["transport"],
    publishers: readonly string[],
  ) {
    const existing = this.originStats.get(origin);
    if (!existing) {
      this.originStats.set(origin, {
        origin,
        bytes: 0,
        reads: 0,
        activeShards: 0,
        publishers: [...new Set(publishers)],
        transport,
        lastReadAt: Date.now(),
      });
    } else {
      for (const p of publishers) {
        if (!existing.publishers.includes(p)) existing.publishers.push(p);
      }
    }
  }

  private recordOriginRead(
    ev: ReadEvent,
    origin: string,
    transport: OriginTelemetry["transport"],
    publishers: readonly string[],
    remote: boolean,
  ) {
    this.touchOrigin(origin, transport, publishers);
    const stat = this.originStats.get(origin)!;
    if (ev.cached) {
      this.telemetry.cacheHits++;
    } else if (remote) {
      this.telemetry.bytesFetched += ev.bytes;
      this.telemetry.verifiedBlocks++;
      this.telemetry.lastKey = ev.key;
      this.telemetry.lastBytes = ev.bytes;
      stat.bytes += ev.bytes;
      stat.reads++;
      stat.lastReadAt = Date.now();
    }
    this.emitTelemetry();
  }

  private emitTelemetry() {
    this.telemetry.activeOrigins = [...this.originStats.values()].sort(
      (a, b) =>
        (a.transport === "bundled" ? 1 : 0) -
          (b.transport === "bundled" ? 1 : 0) || b.bytes - a.bytes,
    );
    this.callbacks.onTelemetry({
      ...this.telemetry,
      activeOrigins: this.telemetry.activeOrigins.map((o) => ({ ...o })),
      discoveredOrigins: [...this.telemetry.discoveredOrigins],
    });
  }

  dispose() {
    this.disposed = true;
    if (this.viewportTimer) clearTimeout(this.viewportTimer);
    this.map?.destroy();
    for (const s of this.sources.values()) {
      s.reader.dispose();
    }
    this.sources.clear();
    this.remoteMounts.clear();
  }
}

export { formatBytesCompact };
