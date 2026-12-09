import { DecodedCache } from "../../../packages/format/src/cache";
import { MAP_LAYERS, type MapLayer } from "../../../packages/format/src/index";
import {
  CompositionMap,
  type CompositionMapSource,
} from "../../../packages/renderer/src/composition";
import type { RasterLayerViews } from "../../../packages/renderer/src/raster";
import initRenderer from "../../../packages/renderer/pkg/atlas_renderer";
import { initSpatialWasm } from "../../../packages/spatial/src/wasm";
import rendererWasmBase64 from "atlas-renderer-wasm";
import spatialWasmBase64 from "atlas-spatial-wasm";
import { V4CatalogReader, type V4CatalogOffer } from "./v4-reader";

declare const AtlasResources: {
  blob(json: string): boolean;
  report(json: string): void;
};

interface DisplaySettings {
  land?: boolean;
  water?: boolean;
  buildings?: boolean;
  roads?: boolean;
  railways?: boolean;
  peaks?: boolean;
  placeNames?: boolean;
  streetNames?: boolean;
  pois?: boolean;
  boundaries?: boolean;
  coverage?: boolean;
  [key: string]: boolean | undefined;
}

const SOURCE_COLORS = [
  "#2f6f62",
  "#4c6d92",
  "#8a5b3b",
  "#6e558a",
  "#3e7b4f",
  "#9a4f5e",
];

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function defaultSourcePriority(offer: V4CatalogOffer): number {
  const caps = offer.manifest.capabilities ?? [];
  if (caps.includes("ocean-basemap")) return 1;
  if (offer.manifest.maxZoom <= 6) return 2;
  return 0;
}

function sortOffers(offers: readonly V4CatalogOffer[]): V4CatalogOffer[] {
  return [...offers]
    .filter((o) => o && o.formatVersion === 4 && o.manifest?.snapshot)
    .sort((a, b) => {
      const pa = defaultSourcePriority(a);
      const pb = defaultSourcePriority(b);
      if (pa !== pb) return pa - pb;
      return a.manifest.name.localeCompare(b.manifest.name);
    });
}

function globalVectorLayers(settings: DisplaySettings): MapLayer[] {
  return MAP_LAYERS.filter((layer) => settings[layer] !== false);
}

function rasterViewsFor(
  offer: V4CatalogOffer,
  settings: DisplaySettings,
): RasterLayerViews {
  return Object.fromEntries(
    (offer.manifest.rasters ?? []).map((r) => [
      r.id,
      { enabled: settings[`raster:${r.id}`] !== false, opacity: 1 },
    ]),
  );
}

function updateAttribution(offers: readonly V4CatalogOffer[]) {
  const items = new Set<string>(["© OpenStreetMap contributors · ODbL"]);
  for (const offer of offers) {
    if (offer.manifest.source?.attribution)
      items.add(offer.manifest.source.attribution);
    for (const raster of offer.manifest.rasters ?? []) {
      if (raster.source?.attribution) items.add(raster.source.attribution);
    }
  }
  document.querySelector("footer")!.textContent = [...items].join(" · ");
}

const host = window as unknown as Record<string, unknown>;
let sequence = 0;
let generation = 0;
let wasmInitPromise: Promise<void> | undefined;
let map: CompositionMap | undefined;
let savedCamera: { center: [number, number]; zoom: number } | undefined;
let sharedCache: DecodedCache | undefined;
let activeOffers: V4CatalogOffer[] = [];
let activeSettings: DisplaySettings = {};
const readers = new Map<string, V4CatalogReader>();

const waiting = new Map<
  number,
  {
    resolve: (data: Uint8Array) => void;
    reject: (e: Error) => void;
    clean: () => void;
  }
>();

const status = document.getElementById("status")!;

function reportError(message: string) {
  status.textContent = message;
  AtlasResources.report(JSON.stringify({ error: message.slice(0, 2000) }));
}

function ensureWasm(): Promise<void> {
  if (!wasmInitPromise) {
    wasmInitPromise = Promise.all([
      initRenderer({ module_or_path: decodeBase64(rendererWasmBase64) }),
      initSpatialWasm({ module_or_path: decodeBase64(spatialWasmBase64) }),
    ]).then(() => {});
  }
  return wasmInitPromise;
}

function closeSession() {
  generation++;
  map?.destroy();
  map = undefined;
  for (const r of readers.values()) r.dispose();
  readers.clear();
  sharedCache?.clear();
  sharedCache = undefined;
  activeOffers = [];
  for (const p of waiting.values()) {
    p.clean();
    p.reject(new Error("Native session closed"));
  }
  waiting.clear();
}

host.atlasResponse = (event: { id: number; data?: string; error?: string }) => {
  const p = waiting.get(event.id);
  if (!p) return;
  waiting.delete(event.id);
  p.clean();
  if (event.error) p.reject(new Error(event.error));
  else p.resolve(decodeBase64(event.data ?? ""));
};

function requestBlob(
  root: string,
  hash: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const abort = () => {
      waiting.delete(id);
      reject(new DOMException("Read cancelled", "AbortError"));
    };
    waiting.set(id, {
      resolve,
      reject,
      clean: () => signal.removeEventListener("abort", abort),
    });
    signal.addEventListener("abort", abort, { once: true });
    if (!AtlasResources.blob(JSON.stringify({ id, root, hash }))) {
      waiting.delete(id);
      signal.removeEventListener("abort", abort);
      reject(
        new Error("Native resource queue unavailable. Reconnect in Android."),
      );
    }
  });
}

function buildCompositionSources(
  offers: readonly V4CatalogOffer[],
  settings: DisplaySettings,
): CompositionMapSource[] {
  const showBoundaries = settings.boundaries !== false;
  const showLabels =
    settings.placeNames !== false ||
    settings.streetNames !== false ||
    settings.pois !== false;
  return offers.map((offer, idx) => {
    const reader = readers.get(offer.manifest.snapshot)!;
    const available = offer.manifest.tileLayers ?? [...MAP_LAYERS];
    return {
      id: offer.id || offer.manifest.snapshot,
      manifest: reader.index.manifest,
      reader: reader.asAtlasReader(),
      enabled: true,
      layers: available.filter((l) => MAP_LAYERS.includes(l)),
      labels:
        showLabels && reader.index.manifest.capabilities.includes("map-labels"),
      boundaries:
        showBoundaries &&
        reader.index.manifest.capabilities.includes("boundary-rendering"),
      color: SOURCE_COLORS[idx % SOURCE_COLORS.length]!,
      rasterOpacity: 1,
      rasterLayers: rasterViewsFor(offer, settings),
    };
  });
}

function applyDisplaySettings(settings: DisplaySettings) {
  activeSettings = { ...settings };
  if (!map || !activeOffers.length) return;
  map.coverage = Boolean(settings.coverage);
  map.setLayers(globalVectorLayers(settings));
  map.setLabels(
    settings.streetNames !== false,
    settings.pois !== false,
    settings.placeNames !== false,
  );
  map.setSources(buildCompositionSources(activeOffers, settings));
}

host.setAtlasDisplay = (settings: DisplaySettings = {}) => {
  applyDisplaySettings(settings);
};

async function openComposition(
  rawOffers: V4CatalogOffer[],
  settings: DisplaySettings = {},
) {
  const sorted = sortOffers(Array.isArray(rawOffers) ? rawOffers : []);
  if (!sorted.length) {
    closeSession();
    reportError("No ATLAS v4 maps selected.");
    return;
  }

  const restore =
    map !== undefined
      ? { center: [...map.center] as [number, number], zoom: map.zoom }
      : savedCamera;
  savedCamera = undefined;

  closeSession();
  const run = generation;
  activeOffers = sorted;
  activeSettings = { ...settings };
  updateAttribution(sorted);
  status.textContent =
    sorted.length === 1
      ? `Opening ${sorted[0]!.manifest.name}…`
      : `Opening ${sorted.length} verified ATLAS v4 maps…`;

  try {
    await ensureWasm();
    if (run !== generation) return;

    sharedCache = new DecodedCache({
      map: 24 * 1024 * 1024,
      labels: 6 * 1024 * 1024,
      semantic: 4 * 1024 * 1024,
      routing: 0,
      directory: 1024 * 1024,
    });

    for (const offer of sorted) {
      const root = offer.manifest.snapshot;
      const reader = new V4CatalogReader(
        offer,
        (hash, signal) => requestBlob(root, hash, signal),
        {
          purposes: ["map", "labels"],
          decodedCache: sharedCache,
          directoryBudget: 2 * 1024 * 1024,
        },
      );
      readers.set(root, reader);
    }

    const created = await CompositionMap.create(
      document.getElementById("map") as HTMLCanvasElement,
      (s) => {
        if (run !== generation) return;
        const label =
          activeOffers.length === 1
            ? activeOffers[0]!.manifest.name
            : `${activeOffers.length} maps`;
        status.textContent = `${label} · z${s.zoom.toFixed(1)} · ${s.tiles}/${s.wanted} tiles${s.loading ? " · loading…" : " · ready"}`;
        AtlasResources.report(
          JSON.stringify({
            sources: activeOffers.length,
            activeSources: s.sources,
            zoom: s.zoom,
            tiles: s.tiles,
            wanted: s.wanted,
            triangles: s.triangles,
            loading: s.loading,
            center: map?.camera.center,
          }),
        );
      },
      (_id, message) => {
        if (run === generation) reportError(message);
      },
      48 * 1024 * 1024,
    );

    if (run !== generation) {
      created.destroy();
      return;
    }

    map = created;
    created.coverage = Boolean(settings.coverage);
    created.setLayers(globalVectorLayers(settings));
    created.setLabels(
      settings.streetNames !== false,
      settings.pois !== false,
      settings.placeNames !== false,
    );
    created.setSources(buildCompositionSources(sorted, settings));
    if (restore) {
      created.center = restore.center;
      created.zoom = restore.zoom;
      created.invalidate();
    } else {
      created.fit();
    }
  } catch (e) {
    if (run === generation) reportError(String(e));
  }
}

host.prepareComposition = () => {
  if (map) {
    savedCamera = {
      center: [...map.center] as [number, number],
      zoom: map.zoom,
    };
  }
  closeSession();
};
host.openComposition = openComposition;
host.openAtlas = (offer: V4CatalogOffer, settings: DisplaySettings = {}) =>
  openComposition(offer ? [offer] : [], settings);
host.closeAtlas = () => {
  savedCamera = undefined;
  closeSession();
  status.textContent = "Disconnected · reconnect in Android to load map data";
};

document.getElementById("plus")!.onclick = () => map?.zoomBy(1);
document.getElementById("minus")!.onclick = () => map?.zoomBy(-1);
document.getElementById("fit")!.onclick = () => map?.fit();
window.addEventListener("pagehide", closeSession, { once: true });
