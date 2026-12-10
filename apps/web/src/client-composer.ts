import {
  initialPublishedView,
  requestedMapIds,
  resolveViewSources,
} from "./composition-selection";
import {
  openMapSource,
  deliveryLabel,
  WEB_DEFAULT,
  getLocalBlossomUrls,
  setLocalBlossomUrls,
  setPrivateAuthToken,
  getPrivateAuthHeaders,
  type DeliveryChoice,
} from "./transport";
import type { DiscoveryConnection } from "./connection";
import {
  parsePresentation,
  type Presentation,
} from "../../../packages/views/src/index";
import { parseViewAnnouncement } from "../../../packages/views/src/announcement";
import type { Event as NostrEvent } from "nostr-tools/pure";
import {
  coverageFamilies,
  planCoverage,
} from "../../../packages/coverage/src/index";
import { verifyPublishedMap } from "../../../packages/hashtree/src/published-map";
import { routingCompatibility } from "../../../packages/routing/src/composition";
import { openMembers } from "../../../packages/format/src/composition";
import type { ByteSource } from "../../../packages/format/src/reader";
import type { RasterLayerViews } from "../../../packages/renderer/src/raster";
import { HashtreeSource } from "../../../packages/hashtree/src/source";
import { BlossomRangeSource } from "../../../packages/hashtree/src/blossom";
import {
  watchMaps,
  watchMapsFiltered,
  parseAnnouncement,
  relayUrl,
  type DiscoveryWatchHandle,
} from "../../../packages/hashtree/src/discovery";
import {
  boundsOverlap,
  isPublicHttpsEndpoint,
  type GeoBounds,
} from "../../../packages/hashtree/src/shard-gatherer";
import { sourceLink } from "./connection";
import {
  CompositionMap,
  type CompositionMapSource,
} from "../../../packages/renderer/src/composition";
import { AtlasReader, FileSource } from "../../../packages/format/src/reader";
import { type BlockStore } from "../../../packages/format/src/store";
import {
  LAYER_MASKS,
  MAP_LAYERS,
  type MapLayer,
} from "../../../packages/format/src/index";
import {
  httpUrl,
  parseCatalog,
  type MapOffer,
} from "../../../packages/format/src/catalog";
import type { ReadEvent } from "../../../packages/format/src/reader";
import {
  extractAnnouncementServerProfile,
  parseServerProfile,
  type ServerProfile,
} from "./server-profile";
const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(`composition-${id}`) as T;
const text = (tag: string, value: string, cls?: string) => {
  const e = document.createElement(tag);
  e.textContent = value;
  if (cls) e.className = cls;
  return e;
};
const size = (n: number) =>
  n < 1048576
    ? `${(n / 1024).toFixed(1)} KiB`
    : `${(n / 1048576).toFixed(2)} MiB`;
const colors = [
  "#cc603d",
  "#327e94",
  "#76569b",
  "#397650",
  "#af7a2f",
  "#a25178",
  "#426db0",
  "#628738",
];
export const STARTUP_RELAY_TIMEOUT_MS = 4_000;
export const STARTUP_RELAY_GRACE_MS = 350;

/** Default composer startup priority tier when no recipe specifies explicit ordering:
 *  0 = detailed regional/z5 shards (`maxZoom > 6`, not `ocean-basemap`)
 *  1 = standalone `ocean-basemap` archives
 *  2 = low-zoom world overviews (`maxZoom <= 6`)
 *  3 = bundled symbolic overview fallback (`bundled-overview`) */
export function defaultSourcePriority(manifest: {
  maxZoom: number;
  capabilities: readonly string[];
}): number {
  if (manifest.capabilities.includes("ocean-basemap")) return 1;
  if (manifest.capabilities.includes("bundled-overview")) return 3;
  if (manifest.maxZoom <= 6) return 2;
  return 0;
}
const SAVE_DEBOUNCE_MS = 250;
const COMMUNITY_BOUNDS_DEBOUNCE_MS = 600;
const COMMUNITY_MAX_EVENTS = 100;
type SourceTrust = "trusted" | "community" | "private";

/** Run relay startup tasks in parallel with a short grace window after the first
 * relay reaches EOSE so slow or unreachable relays never block startup for 15 s. */
export async function awaitParallelRelays<T>(
  tasks: Array<() => Promise<T>>,
  options: { graceMs?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ fulfilled: T[]; errors: string[]; timedOut: boolean }> {
  if (!tasks.length) return { fulfilled: [], errors: [], timedOut: false };
  const graceMs = options.graceMs ?? STARTUP_RELAY_GRACE_MS;
  const timeoutMs = options.timeoutMs ?? STARTUP_RELAY_TIMEOUT_MS;
  const fulfilled: T[] = [];
  const errors: string[] = [];
  let remaining = tasks.length;
  let settled = false;
  let timedOut = false;

  await new Promise<void>((resolve) => {
    let overallTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (viaTimeout = false) => {
      if (settled) return;
      settled = true;
      if (viaTimeout && remaining > 0) timedOut = true;
      clearTimeout(overallTimer);
      clearTimeout(graceTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => finish(false);
    if (options.signal?.aborted) {
      finish(false);
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    overallTimer = setTimeout(() => finish(true), timeoutMs);
    for (const task of tasks) {
      Promise.resolve()
        .then(task)
        .then(
          (value) => {
            fulfilled.push(value);
            remaining--;
            if (remaining === 0) finish(false);
            else if (!graceTimer)
              graceTimer = setTimeout(() => finish(false), graceMs);
          },
          (err) => {
            errors.push(String(err));
            remaining--;
            if (remaining === 0) finish(false);
          },
        );
    }
  });
  return { fulfilled, errors, timedOut };
}

interface CardRefs {
  signature: string;
  check: HTMLInputElement;
  up: HTMLButtonElement;
  down: HTMLButtonElement;
  layers: Map<MapLayer, HTMLInputElement>;
  layerNotes: Map<MapLayer, HTMLElement>;
  globalOffNotice: HTMLElement;
  globalOffText: HTMLElement;
  globalOffButton: HTMLButtonElement;
  boundaries?: HTMLInputElement;
  labels?: HTMLInputElement;
  rasters: Map<string, { toggle: HTMLInputElement; dial: HTMLInputElement }>;
}

interface Entry {
  offer: MapOffer;
  trust?: SourceTrust;
  enabled: boolean;
  layers: MapLayer[];
  labels: boolean;
  boundaries?: boolean;
  rasterOpacity?: number;
  rasterLayers?: RasterLayerViews;
  root?: string;
  color: string;
  reader?: AtlasReader;
  members?: Awaited<ReturnType<typeof openMembers>>;
  local?: ByteSource;
  opening?: Promise<void>;
  error?: string;
  errorCount?: number;
  errorRetryAt?: number;
  card?: HTMLElement;
  status?: HTMLElement;
  cardRefs?: CardRefs;
}
interface SavedSource {
  root?: string;
  url: string;
  enabled: boolean;
  layers: MapLayer[];
  labels: boolean;
  boundaries?: boolean;
  rasterOpacity?: number;
  rasterLayers?: RasterLayerViews;
}
interface Recipe {
  version: 1;
  toolSource?: string;
  catalogs: string[];
  discovery?: Array<{ relay: string; author: string }>;
  sources: SavedSource[];
  camera?: {
    center: [number, number];
    zoom: number;
    pitch: number;
    bearing: number;
  };
  presentation?: Presentation;
  publisher?: NostrEvent;
  coverage?: boolean;
}

export async function createComposer(
  map: CompositionMap,
  options: {
    catalog?: string;
    discovery?: DiscoveryConnection;
    communityRelays?: string[];
    bundledOverview?: string;
    delivery?: DeliveryChoice;
    presentation: {
      get: () => Presentation;
      apply: (value: Presentation) => void;
    };
    local?: ByteSource;
    store?: BlockStore;
    signal: AbortSignal;
    telemetry: (event: ReadEvent) => void;
    offline: () => boolean;
    changed: (sources: CompositionMapSource[], focused?: AtlasReader) => void;
    onServerProfile?: (profile: ServerProfile) => void;
  },
) {
  const entries: Entry[] = [],
    catalogs = new Set<string>(),
    store = options.store;
  const pinnedWarnings: string[] = [];
  const requestedMaps = requestedMapIds(new URLSearchParams(location.search));
  let missingPinnedView = false;
  const delivery = options.delivery ?? WEB_DEFAULT;
  const knownRelays = new Set<string>();
  const knownTrustedAuthors = new Set<string>();
  const federatedMode = Boolean(
    options.communityRelays?.length &&
      !options.catalog &&
      !options.discovery &&
      !options.local,
  );
  if (options.discovery) {
    knownTrustedAuthors.add(options.discovery.publisher);
    for (const relay of options.discovery.relays) knownRelays.add(relay);
  }
  for (const relay of options.communityRelays ?? []) knownRelays.add(relay);
  let communityEnabled = false;
  let communityAbort: AbortController | undefined;
  const communityHandles: DiscoveryWatchHandle[] = [];
  let communityBoundsTimer: ReturnType<typeof setTimeout> | undefined;
  let lastCommunityBounds: [number, number, number, number] | undefined;
  const announcements = new Map<
    string,
    { offer: MapOffer; event: NostrEvent }
  >();
  const withdrawnAt = new Map<string, number>();
  const matchesSource = (
    saved: { url: string; root?: string },
    offer: MapOffer,
  ) =>
    saved.root ? saved.root === offer.hashtree?.root : saved.url === offer.url;
  let recipe: Recipe | undefined,
    starting = true,
    paused = false;
  let focusId: string | undefined;
  let publisher: ReturnType<typeof parseViewAnnouncement> | undefined;
  const published = new Map<string, ReturnType<typeof parseViewAnnouncement>>();
  let applying = false;
  const currentSources = () =>
    entries.map((e) => ({
      url: e.offer.url,
      root: e.offer.hashtree?.root,
      enabled: e.enabled,
      layers: e.layers,
      labels: e.labels,
      rasterLayers: e.rasterLayers ?? {},
    }));
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);
  function refreshViewState() {
    const origin = document.getElementById("view-origin")!;
    let modified = false;
    if (publisher) {
      const baseline = publisher.recipe;
      // Unselected discovered maps do not change a publisher's composition.
      const relevant = currentSources().filter(
        (s) => s.enabled || baseline.sources.some((b) => b.root === s.root),
      );
      modified =
        !same(options.presentation.get(), baseline.presentation) ||
        !same(relevant, baseline.sources) ||
        map.coverage !== baseline.coverage;
    }
    origin.textContent = publisher
      ? `${publisher.recipe.name} · ${modified ? "Modified" : "Publisher defaults"}`
      : "Your own view · client settings";
    (document.getElementById("view-reset") as HTMLButtonElement).disabled =
      !publisher || applying;
    document.dispatchEvent(new Event("atlas-sources-change"));
  }
  const globalLayerCheck = (layer: MapLayer) =>
    document.querySelector<HTMLInputElement>(
      `[data-mask="${LAYER_MASKS[layer]}"]`,
    );
  function syncEntryLayerNotes(entry: Entry) {
    const refs = entry.cardRefs;
    if (!refs) return;
    const hiddenGlobally: MapLayer[] = [];
    for (const [layer, note] of refs.layerNotes) {
      const globalInput = globalLayerCheck(layer);
      const isOff = Boolean(
        entry.layers.includes(layer) && globalInput && !globalInput.checked,
      );
      note.textContent = isOff ? "(off)" : "";
      note.hidden = !isOff;
      const labelEl = note.parentElement;
      if (labelEl) {
        labelEl.title = isOff
          ? `${layer[0]!.toUpperCase() + layer.slice(1)} is turned off globally in Map → Layers & data`
          : "";
      }
      if (isOff) hiddenGlobally.push(layer);
    }
    if (hiddenGlobally.length) {
      const names = hiddenGlobally
        .map((l) => l[0]!.toUpperCase() + l.slice(1))
        .join(", ");
      refs.globalOffText.textContent = `Off globally in Map → Layers & data: ${names}. `;
      refs.globalOffNotice.hidden = false;
    } else {
      refs.globalOffNotice.hidden = true;
    }
  }
  const onGlobalLayersChange = () => {
    entries.forEach(syncEntryLayerNotes);
  };
  document.addEventListener("atlas-layers-change", onGlobalLayersChange);
  const onPresentationChange = () => {
    if (!starting && !applying) {
      save();
      refreshViewState();
    }
  };
  document.addEventListener("atlas-view-change", onPresentationChange);
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingCamera = false;
  const watches: Array<{ relay: string; author: string; close: () => void }> =
    [];
  const stopCommunityWatches = () => {
    clearTimeout(communityBoundsTimer);
    communityBoundsTimer = undefined;
    lastCommunityBounds = undefined;
    communityAbort?.abort();
    communityAbort = undefined;
    while (communityHandles.length) {
      const handle = communityHandles.pop();
      try {
        handle?.close();
      } catch {
        /* Ignore socket close race during teardown. */
      }
    }
  };
  const stop = () => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    pendingCamera = false;
    communityEnabled = false;
    stopCommunityWatches();
    document.removeEventListener("atlas-view-change", onPresentationChange);
    document.removeEventListener("atlas-layers-change", onGlobalLayersChange);
    for (const w of watches) w.close();
    for (const e of entries)
      if (e.reader?.source instanceof HashtreeSource) e.reader.source.clear();
    paused = true;
    entries.forEach((e) => {
      e.members?.forEach((m) => m.reader.dispose());
      e.reader?.dispose();
    });
  };
  options.signal.addEventListener("abort", stop, { once: true });
  const active = (): CompositionMapSource[] =>
    entries
      .filter((e) => e.enabled && e.reader && !e.opening)
      .flatMap((e) =>
        (e.members?.length
          ? e.members
          : [{ id: "", reader: e.reader!, manifest: e.reader!.index.manifest }]
        ).map((m) => ({
          id: e.offer.url + (m.id ? `#member=${m.id}` : ""),
          manifest: m.manifest,
          reader: m.reader,
          enabled: true,
          layers: e.layers.filter((l) => m.manifest.tileLayers?.includes(l)),
          labels: e.labels,
          boundaries: e.boundaries,
          rasterOpacity: e.rasterOpacity,
          rasterLayers: Object.fromEntries(
            (m.manifest.rasters ?? []).map((r) => [
              r.id,
              e.rasterLayers?.[m.id ? `${m.id}:${r.id}` : r.id] ?? {
                enabled: true,
                opacity: 0.6,
              },
            ]),
          ),
          color: e.color,
        })),
      );
  function displayManifest(e: Entry) {
    if (!e.members?.length) return e.offer.manifest;
    return {
      ...e.offer.manifest,
      tileLayers: [
        ...new Set(e.members.flatMap((m) => m.manifest.tileLayers ?? [])),
      ],
      capabilities: [
        ...new Set(e.members.flatMap((m) => m.manifest.capabilities)),
      ],
      rasters: e.members.flatMap((m) =>
        (m.manifest.rasters ?? []).map((r) => ({
          ...r,
          id: `${m.id}:${r.id}`,
          name: `${m.manifest.name} · ${r.name}`,
        })),
      ),
    };
  }
  const focused = () => active().find((s) => s.id === focusId)?.reader;
  el("check-coverage").onclick = () => {
    try {
      const [w, s, e, n] = map.viewBounds();
      const report = planCoverage(
        {
          polygon: [
            [w, s],
            [e, s],
            [e, n],
            [w, n],
          ],
          family: el<HTMLSelectElement>("family").value,
          zoom: Math.floor(map.zoom),
          reference: focusId,
        },
        active().map((s) => ({
          id: s.id,
          manifest: s.manifest,
          location: "remote" as const,
          verified: true,
          bytes: s.reader.index.header.fileLength,
        })),
      );
      el("coverage-report").textContent =
        Object.entries(report.totals)
          .filter(([, area]) => area > 0)
          .map(
            ([state, area]) =>
              `${state}: ${((area / report.areaM2) * 100).toFixed(1)}%`,
          )
          .join(" · ") +
        ". Verified archive scope only; empty routing cells and conflicts require directory checks in the host console.";
    } catch (error) {
      el("coverage-report").textContent = String(error);
    }
  };
  function refreshScope() {
    const sources = active();
    const family = el<HTMLSelectElement>("family"),
      previous = family.value;
    family.replaceChildren(
      ...[
        ...new Set(
          sources.flatMap((s) => coverageFamilies(s.manifest).map((f) => f.id)),
        ),
      ].map((id) => new Option(id, id)),
    );
    if ([...family.options].some((o) => o.value === previous))
      family.value = previous;
    el("coverage-report").textContent =
      "Check current view to inspect these selected sources. Archive scope does not prove route connectivity.";
    if (!sources.some((s) => s.id === focusId)) focusId = sources[0]?.id;
    const select = document.getElementById("tool-source") as HTMLSelectElement;
    select.replaceChildren(
      ...sources.map((s) => new Option(s.manifest.name, s.id)),
    );
    select.value = focusId ?? "";
    select.disabled = !sources.length;
    document.getElementById("source-scope-hint")!.textContent = sources.length
      ? "Search, queries, extraction, offline exports and server tools use this source. Client routes and isochrones use all compatible selected maps."
      : "Select a map in Map → Sources to enable tools.";
    document.getElementById("tool-panels")!.inert = !sources.length;
    if (focused()) map.reader = focused()!;
  }
  function message(value: string) {
    el("message").textContent = value;
  }
  function writeSavedUrl(withCamera: boolean) {
    if (options.local || applying || paused) return;
    const value: Recipe = {
      version: 1,
      toolSource: focusId,
      catalogs: [...catalogs],
      discovery: watches.map(({ relay, author }) => ({ relay, author })),
      sources: entries.map((e) => ({
        url: e.offer.url,
        enabled: e.enabled,
        layers: e.layers,
        labels: e.labels,
        boundaries: e.boundaries,
        rasterOpacity: e.rasterOpacity,
        rasterLayers: e.rasterLayers,
        root: e.offer.hashtree?.root,
      })),
      coverage: map.coverage,
      presentation: parsePresentation(options.presentation.get()),
      publisher: publisher?.event,
    };
    if (withCamera)
      value.camera = {
        center: map.center,
        zoom: map.zoom,
        pitch: map.pitch,
        bearing: map.bearing,
      };
    const link = new URL(location.href);
    link.pathname = "/";
    for (const key of ["map", "maps", "source", "api"])
      link.searchParams.delete(key);
    const fragment = new URLSearchParams(location.hash.slice(1));
    fragment.set("view", JSON.stringify(value));
    link.hash = fragment.toString();
    history.replaceState(null, "", link.href);
  }
  function save(withCamera = false, immediate = false) {
    if (options.local || applying) return;
    refreshViewState();
    if (immediate) {
      clearTimeout(saveTimer);
      saveTimer = undefined;
      const includeCamera = withCamera || pendingCamera;
      pendingCamera = false;
      writeSavedUrl(includeCamera);
      return;
    }
    pendingCamera = pendingCamera || withCamera;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      const includeCamera = pendingCamera;
      pendingCamera = false;
      writeSavedUrl(includeCamera);
    }, SAVE_DEBOUNCE_MS);
  }
  function status(entry: Entry) {
    if (!entry.status) return;
    entry.card!.dataset.enabled = String(entry.enabled);
    entry.card!.dataset.error = String(!!entry.error);
    const src = entry.reader?.source;
    const activeSrc =
      src instanceof HashtreeSource || src instanceof BlossomRangeSource
        ? src
        : undefined;
    entry.status.textContent =
      entry.error ??
      (!entry.enabled
        ? "Not subscribed"
        : entry.opening
          ? `Opening snapshot · ${entry.offer.hashtree ? deliveryLabel(entry.offer.hashtree, delivery) : "Local file"}…`
          : entry.reader
            ? `Ready · ${entry.offer.hashtree ? deliveryLabel(entry.offer.hashtree, delivery, activeSrc) : "Local file"} · ${size(entry.reader.bytesRead)} logical bytes · ${entry.reader.cacheHits} cache hits${activeSrc ? ` · ${size(activeSrc.networkBytes)} transferred / ${activeSrc.requests} ${src instanceof BlossomRangeSource ? "range" : "blob"} requests` : ""}`
            : "Waiting…");
    syncEntryLayerNotes(entry);
  }
  function sync() {
    if (paused || applying) return;
    map.setSources(active());
    const compatibility = routingCompatibility(active().map((s) => s.manifest));
    el("routing").textContent = compatibility.message;
    refreshScope();
    if (!starting) options.changed(active(), focused());
    const attributions = [
      ...new Set(
        entries
          .filter((e) => e.enabled)
          .flatMap((e) => {
            const m = e.reader?.index?.manifest ?? e.offer.manifest;
            return [
              ...(m.capabilities.includes("vector-rendering") ||
              !m.rasters?.length
                ? [m.source.attribution]
                : []),
              ...(m.rasters ?? []).map(
                (r) => `${r.source.attribution} · ${r.source.license}`,
              ),
            ];
          }),
      ),
    ];
    const credit = document.querySelector<HTMLElement>(".map-attribution");
    if (credit) {
      credit.replaceChildren();
      attributions.forEach((text, index) => {
        if (index) credit.append(document.createTextNode(" · "));
        if (text.includes("OpenStreetMap")) {
          const link = document.createElement("a");
          link.href = "https://www.openstreetmap.org/copyright";
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = text;
          credit.append(link);
        } else credit.append(document.createTextNode(text));
      });
      credit.title = attributions.join(" · ");
    }
    entries.forEach(status);
    refreshViewState();
  }
  async function subscribe(entry: Entry) {
    if (paused) return;
    if (entry.reader || entry.opening) return entry.opening;
    entry.error = undefined;
    entry.errorRetryAt = undefined;
    let opening!: Promise<void>;
    opening = (async () => {
      let reader: AtlasReader | undefined;
      try {
        const source =
          entry.local ??
          (await openMapSource(entry.offer, delivery, {
            store,
            offline: options.offline,
            signal: options.signal,
            probeTimeoutMs: 1500,
          }));
        if (paused || !entry.enabled || entry.opening !== opening) {
          if (source instanceof HashtreeSource) source.clear();
          return;
        }
        reader = new AtlasReader(source, options.telemetry, {
          purposes: entry.offer.manifest.composition
            ? undefined
            : ["map", "labels"],
          store,
          sourceId: entry.offer.url,
          cacheBudgets: {
            map: 8 * 1048576,
            labels: 2 * 1048576,
            routing: 8 * 1048576,
          },
          directoryBudget: 2 * 1048576,
        });
        entry.reader = reader;
        await reader.open();
        reader.offline = options.offline();
        if (reader.index.manifest.snapshot !== entry.offer.manifest.snapshot)
          throw new Error("Published snapshot changed. Reopen discovery.");
        if (!entry.local) verifyPublishedMap(entry.offer, reader);
        entry.errorCount = 0;
        entry.errorRetryAt = undefined;
        entry.offer = { ...entry.offer, manifest: reader.index.manifest };
        entry.members = await openMembers(reader);
        if (entry.members.length) {
          const m = displayManifest(entry);
          const saved = recipe?.sources.find((s) =>
            matchesSource(s, entry.offer),
          );
          entry.layers =
            saved?.layers?.filter((l) => m.tileLayers?.includes(l)) ??
            m.tileLayers ??
            [];
          entry.labels = saved?.labels ?? entry.labels;
          for (const raster of m.rasters ?? []) {
            const view = saved?.rasterLayers?.[raster.id];
            entry.rasterLayers![raster.id] ??= {
              enabled: view?.enabled !== false,
              opacity: Number.isFinite(view?.opacity)
                ? Math.max(0, Math.min(1, view!.opacity))
                : (entry.rasterOpacity ?? 0.6),
            };
          }
          buildCards();
        }
        if (!reader.index.manifest.tileLayers)
          throw new Error(
            "This legacy map needs layer-separated tiles to compose.",
          );
      } catch (e) {
        entry.members?.forEach((m) => m.reader.dispose());
        entry.members = undefined;
        reader?.dispose();
        if (entry.opening === opening) {
          if (!reader || entry.reader === reader) entry.reader = undefined;
          entry.error = String(e);
          const count = (entry.errorCount ?? 0) + 1;
          entry.errorCount = count;
          entry.errorRetryAt = Date.now() + Math.min(60_000, 8_000 * 2 ** (count - 1));
        }
      } finally {
        if (entry.opening === opening) {
          entry.opening = undefined;
          sync();
        }
      }
    })();
    entry.opening = opening;
    status(entry);
    return opening;
  }
  const SUBSCRIBE_CONCURRENCY = 8;
  async function subscribeMany(list: Entry[]) {
    for (let i = 0; i < list.length; i += SUBSCRIBE_CONCURRENCY) {
      if (paused) return;
      await Promise.all(list.slice(i, i + SUBSCRIBE_CONCURRENCY).map(subscribe));
    }
  }
  const MAX_ACTIVE_SOURCES = 128;
  async function enable(entry: Entry, on: boolean) {
    if (paused) return false;
    if (
      on &&
      entries.filter((e) => e.enabled).length >= MAX_ACTIVE_SOURCES &&
      !entry.enabled
    ) {
      message(
        `Up to ${MAX_ACTIVE_SOURCES} maps can be active at once. Switch one off before adding another.`,
      );
      return false;
    }
    entry.enabled = on;
    if (!on) {
      if (entry.reader?.source instanceof HashtreeSource)
        entry.reader.source.clear();
      entry.members?.forEach((m) => m.reader.dispose());
      entry.members = undefined;
      entry.reader?.dispose();
      entry.reader = undefined;
      entry.opening = undefined;
      entry.error = undefined;
    }
    sync();
    save();
    if (on) await subscribe(entry);
    return true;
  }
  function cardSignature(entry: Entry, m: ReturnType<typeof displayManifest>) {
    return [
      m.name,
      entry.trust ?? "trusted",
      entry.offer.url,
      entry.offer.bytes,
      m.snapshot,
      m.minZoom,
      m.maxZoom,
      (m.tileLayers ?? []).join(","),
      m.capabilities.join(","),
      (m.rasters ?? []).map((r) => `${r.id}:${r.name}`).join(","),
    ].join("|");
  }
  function createCard(entry: Entry, m: ReturnType<typeof displayManifest>, sig: string) {
    const wasDetailsOpen =
      entry.card?.querySelector<HTMLDetailsElement>("details")?.open ?? false;
    const trust: SourceTrust = entry.trust ?? "trusted";
    const card = text("article", "", "composition-card"),
      heading = text("div", "", "composition-card-heading"),
      label = document.createElement("label"),
      check = document.createElement("input"),
      controls = text("div", "", "composition-priority-buttons"),
      up = text("button", "↑") as HTMLButtonElement,
      down = text("button", "↓") as HTMLButtonElement;
    card.style.setProperty("--source-color", entry.color);
    card.dataset.trust = trust;
    card.setAttribute("aria-label", m.name);
    check.type = "checkbox";
    check.checked = entry.enabled;
    check.setAttribute("aria-label", `Use ${m.name}`);
    check.onchange = async () => {
      if (!(await enable(entry, check.checked))) check.checked = entry.enabled;
    };
    label.append(check, text("span", m.name));
    const trustBadge = text(
      "span",
      trust === "private"
        ? "Private"
        : trust === "community"
          ? "Community"
          : "Trusted",
      `composer-hook-badge ${
        trust === "private"
          ? "badge-violet"
          : trust === "community"
            ? "badge-coral"
            : "badge-cyan"
      }`,
    );
    trustBadge.dataset.trust = trust;
    if (trust === "community") {
      trustBadge.title =
        "Community-announced map from nearby Nostr relays — click to enable";
    } else if (trust === "private") {
      trustBadge.title = "Authorized private map (in-memory session access)";
    } else {
      trustBadge.title = "Configured or trusted publisher source";
    }
    up.type = "button";
    up.setAttribute("aria-label", `Raise priority of ${m.name}`);
    up.onclick = () => {
      const i = entries.indexOf(entry);
      if (i <= 0) return;
      entries.splice(i, 1);
      entries.splice(i - 1, 0, entry);
      sync();
      save();
      buildCards();
      (up.disabled ? down : up).focus();
    };
    down.type = "button";
    down.setAttribute("aria-label", `Lower priority of ${m.name}`);
    down.onclick = () => {
      const i = entries.indexOf(entry);
      if (i < 0 || i >= entries.length - 1) return;
      entries.splice(i, 1);
      entries.splice(i + 1, 0, entry);
      sync();
      save();
      buildCards();
      (down.disabled ? up : down).focus();
    };
    controls.append(up, down);
    heading.append(label, trustBadge, controls);
    entry.status = text("p", "", "source-status");
    card.append(
      heading,
      text(
        "p",
        `${entry.offer.url.startsWith("htree:") ? "Content root " + entry.offer.hashtree!.root.slice(0, 12) + "…" : new URL(entry.offer.url).host} · z${m.minZoom}–${m.maxZoom} · ${size(entry.offer.bytes)} file`,
        "quiet",
      ),
      entry.status,
    );
    card.append(
      text(
        "p",
        entry.local
          ? "Local file · self-contained"
          : `Verified root · ${entry.offer.hashtree!.root.slice(0, 16)}…`,
        "quiet",
      ),
    );
    const layers = document.createElement("fieldset");
    layers.className = "composition-layers";
    layers.append(text("legend", "Display layers from this source"));
    const layerInputs = new Map<MapLayer, HTMLInputElement>();
    const layerNotes = new Map<MapLayer, HTMLElement>();
    for (const layer of MAP_LAYERS) {
      if (!m.tileLayers?.includes(layer)) continue;
      const row = document.createElement("label"),
        input = document.createElement("input"),
        note = text("small", "", "quiet");
      note.hidden = true;
      input.type = "checkbox";
      input.checked = entry.layers.includes(layer);
      input.onchange = () => {
        entry.layers = input.checked
          ? [...new Set([...entry.layers, layer])]
          : entry.layers.filter((l) => l !== layer);
        // If the user explicitly turns a layer ON on a source card while that
        // global layer switch is OFF in Map -> Layers & data, re-enable it so
        // the layer renders immediately instead of staying silently hidden.
        if (input.checked) {
          const globalInput = globalLayerCheck(layer);
          if (globalInput && !globalInput.disabled && !globalInput.checked) {
            globalInput.checked = true;
            globalInput.dispatchEvent(new Event("change"));
          }
        }
        sync();
        save();
      };
      layerInputs.set(layer, input);
      layerNotes.set(layer, note);
      row.append(
        input,
        text("span", layer[0]!.toUpperCase() + layer.slice(1)),
        note,
      );
      layers.append(row);
    }
    const globalOffNotice = text("small", "", "quiet");
    globalOffNotice.hidden = true;
    const globalOffText = document.createElement("span");
    const globalOffButton = text("button", "Turn back on") as HTMLButtonElement;
    globalOffButton.type = "button";
    globalOffButton.style.marginLeft = "4px";
    globalOffButton.style.padding = "1px 6px";
    globalOffButton.style.fontSize = "11px";
    globalOffButton.onclick = () => {
      for (const layer of entry.layers) {
        const globalInput = globalLayerCheck(layer);
        if (globalInput && !globalInput.disabled && !globalInput.checked) {
          globalInput.checked = true;
          globalInput.dispatchEvent(new Event("change"));
        }
      }
    };
    globalOffNotice.append(globalOffText, globalOffButton);
    layers.append(globalOffNotice);
    let boundariesInput: HTMLInputElement | undefined;
    if (m.capabilities.includes("boundary-rendering")) {
      const row = document.createElement("label"),
        input = document.createElement("input");
      input.type = "checkbox";
      input.checked = entry.boundaries !== false;
      input.onchange = () => {
        entry.boundaries = input.checked;
        sync();
        save();
      };
      boundariesInput = input;
      row.append(input, text("span", "Administrative borders"));
      layers.append(row);
      layers.append(
        text(
          "small",
          "Countries first; regions and local areas appear as you zoom in. Dashed lines show smaller administrative areas.",
          "quiet",
        ),
      );
    } else if (m.capabilities.includes("administrative-boundaries")) {
      layers.append(
        text(
          "small",
          "Administrative polygons are available to analysis tools. This archive needs a border display amendment to draw them automatically.",
          "quiet",
        ),
      );
    }
    let labelsInput: HTMLInputElement | undefined;
    if (m.capabilities.includes("map-labels")) {
      const row = document.createElement("label"),
        input = document.createElement("input");
      input.type = "checkbox";
      input.checked = entry.labels;
      input.onchange = () => {
        entry.labels = input.checked;
        sync();
        save();
      };
      labelsInput = input;
      row.append(input, text("span", "Labels"));
      layers.append(row);
    }
    const rasterRefs = new Map<
      string,
      { toggle: HTMLInputElement; dial: HTMLInputElement }
    >();
    for (const raster of m.rasters ?? []) {
      const state = (entry.rasterLayers![raster.id] ??= {
          enabled: true,
          opacity: entry.rasterOpacity ?? 0.6,
        }),
        row = text("div", "", "composer-raster"),
        toggle = document.createElement("input"),
        rasterLabel = text("label", ""),
        dialLabel = text("label", "Opacity", "composer-raster-opacity"),
        dial = document.createElement("input");
      toggle.type = "checkbox";
      toggle.checked = state.enabled;
      rasterLabel.append(toggle, document.createTextNode(raster.name));
      dial.setAttribute("aria-label", `${raster.name} opacity`);
      dial.type = "range";
      dial.min = "0";
      dial.max = "1";
      dial.step = "0.05";
      dial.value = String(state.opacity);
      dial.disabled = !state.enabled;
      toggle.onchange = () => {
        const current = (entry.rasterLayers![raster.id] ??= {
          enabled: toggle.checked,
          opacity: Number(dial.value),
        });
        current.enabled = toggle.checked;
        dial.disabled = !current.enabled;
        sync();
        save();
      };
      dial.oninput = () => {
        const current = (entry.rasterLayers![raster.id] ??= {
          enabled: toggle.checked,
          opacity: Number(dial.value),
        });
        current.opacity = Number(dial.value);
        sync();
        save();
      };
      dialLabel.append(dial);
      row.append(rasterLabel, dialLabel);
      layers.append(row);
      rasterRefs.set(raster.id, { toggle, dial });
    }
    card.append(
      layers,
      text(
        "p",
        "These switches control display reads. Search, routing and analysis use the independent on-demand choices in Map → Layers & data.",
        "quiet",
      ),
    );
    const links = text("div", "", "host-actions"),
      fit = text("button", "Go to map") as HTMLButtonElement;
    fit.type = "button";
    fit.onclick = async () => {
      if (!entry.enabled) {
        if (!(await enable(entry, true))) return;
        check.checked = true;
      }
      await subscribe(entry);
      map.fit(
        active()
          .filter(
            (s) =>
              s.id === entry.offer.url ||
              s.id.startsWith(`${entry.offer.url}#member=`),
          )
          .map((s) => s.id),
      );
    };
    links.append(fit);
    for (const [linkLabel, path] of entry.local
      ? []
      : [
          [
            "Open this map only ↗",
            sourceLink(entry.offer.url, entry.offer.api, entry.offer.id),
          ],
          ...(/^https?:/.test(entry.offer.url)
            ? [["Atlas file ↗", entry.offer.url]]
            : []),
          ...(entry.offer.api && delivery.transport === "http"
            ? [["Capabilities ↗", `${entry.offer.api}/capabilities`]]
            : []),
        ]) {
      const a = document.createElement("a");
      a.textContent = linkLabel!;
      a.href = path!;
      a.target = "_blank";
      a.rel = "noopener";
      links.append(a);
    }
    const details = document.createElement("details");
    details.open = wasDetailsOpen;
    details.append(
      text("summary", "Capabilities & identity"),
      text("p", m.capabilities.join(" · "), "quiet"),
      text("p", `Snapshot ${m.snapshot}`, "quiet"),
    );
    if (m.transport) {
      const f = m.transport.federation;
      details.append(
        text(
          "p",
          f
            ? `OSM revision ${f.sourceRevision} · ${f.contract} · ${Object.keys(m.transport.profiles).join(", ")}`
            : "Legacy routing · requires the same compiled graph",
          "quiet",
        ),
      );
    }
    if (m.selection)
      details.append(
        text("p", `Derived from ${m.selection.parentSnapshot}`, "quiet"),
      );
    card.append(details, links);
    entry.card = card;
    entry.cardRefs = {
      signature: sig,
      check,
      up,
      down,
      layers: layerInputs,
      layerNotes,
      globalOffNotice,
      globalOffText,
      globalOffButton,
      boundaries: boundariesInput,
      labels: labelsInput,
      rasters: rasterRefs,
    };
  }
  function buildCards() {
    const container = el("sources");
    const activeEl = document.activeElement as HTMLElement | null;
    const activeSet = new Set<HTMLElement>();
    entries.forEach((entry, index) => {
      const m = displayManifest(entry);
      const sig = cardSignature(entry, m);
      if (!entry.card || entry.cardRefs?.signature !== sig) {
        const previous = entry.card;
        createCard(entry, m, sig);
        if (previous && previous.parentElement === container) {
          container.replaceChild(entry.card!, previous);
        }
      }
      const card = entry.card!;
      const refs = entry.cardRefs!;
      card.style.setProperty("--source-color", entry.color);
      refs.check.checked = entry.enabled;
      refs.up.disabled = index === 0;
      refs.down.disabled = index === entries.length - 1;
      for (const [layer, input] of refs.layers)
        input.checked = entry.layers.includes(layer);
      if (refs.boundaries) refs.boundaries.checked = entry.boundaries !== false;
      if (refs.labels) refs.labels.checked = entry.labels;
      for (const [rasterId, ctrl] of refs.rasters) {
        const state = entry.rasterLayers?.[rasterId];
        if (!state) continue;
        ctrl.toggle.checked = state.enabled;
        ctrl.dial.disabled = !state.enabled;
        if (Number(ctrl.dial.value) !== state.opacity)
          ctrl.dial.value = String(state.opacity);
      }
      activeSet.add(card);
      const currentAtIndex = container.children[index];
      if (currentAtIndex !== card)
        container.insertBefore(card, currentAtIndex ?? null);
      status(entry);
    });
    for (const child of [...container.children]) {
      if (!activeSet.has(child as HTMLElement)) child.remove();
    }
    if (
      activeEl &&
      container.contains(activeEl) &&
      document.activeElement !== activeEl
    ) {
      activeEl.focus();
    }
  }
  function addOffer(
    offer: MapOffer,
    initial = false,
    trust: SourceTrust = "trusted",
  ): Entry | undefined {
    if (!offer.hashtree) return undefined;
    const pinned = recipe?.sources.find((s) => matchesSource(s, offer));
    if (pinned?.root && pinned.root !== offer.hashtree.root) {
      const warning = `Pinned revision of ${offer.manifest.name} is unavailable. Start a new composition to use its replacement.`;
      pinnedWarnings.push(warning);
      message(warning);
      return undefined;
    }
    const mirror =
      offer.hashtree &&
      entries.find(
        (e) =>
          e.offer.hashtree?.root === offer.hashtree!.root &&
          e.offer.manifest.snapshot === offer.manifest.snapshot,
      );
    if (mirror) {
      if (trust === "private") mirror.trust = "private";
      else if (trust === "trusted" && mirror.trust === "community")
        mirror.trust = "trusted";
      // Never merge untrusted community endpoints into an authorized private map.
      if (mirror.trust === "private" && trust === "community") return mirror;
      mirror.offer.hashtree!.providers = [
        ...new Set([
          ...mirror.offer.hashtree!.providers,
          ...offer.hashtree!.providers,
        ]),
      ].slice(0, 8);
      mirror.offer.hashtree!.fips = [
        ...new Map(
          [
            ...(mirror.offer.hashtree!.fips ?? []),
            ...(offer.hashtree!.fips ?? []),
          ].map((p) => [`${p.peerId}:${p.servicePort ?? 39018}`, p]),
        ).values(),
      ].slice(0, 8);
      if (offer.hashtree!.blossom?.length) {
        mirror.offer.hashtree!.blossom = [
          ...new Set([
            ...(mirror.offer.hashtree!.blossom ?? []),
            ...offer.hashtree!.blossom,
          ]),
        ].slice(0, 8);
      }
      if (!mirror.offer.hashtree!.fileHash && offer.hashtree!.fileHash) {
        mirror.offer.hashtree!.fileHash = offer.hashtree!.fileHash;
      }
      if (!mirror.offer.api && offer.api) mirror.offer.api = offer.api;
      if (mirror.reader?.source instanceof HashtreeSource) {
        mirror.reader.source.addProviders(offer.hashtree!.providers);
        if (offer.hashtree!.blossom?.length) {
          mirror.reader.source.addBlossomProviders(offer.hashtree!.blossom);
        }
        mirror.reader.source.tree.fips = mirror.offer.hashtree!.fips;
      }
      return mirror;
    }
    const existing = entries.find((e) => e.offer.url === offer.url);
    if (existing) {
      if (trust === "private") existing.trust = "private";
      else if (trust === "trusted" && existing.trust === "community")
        existing.trust = "trusted";
      if (
        existing.offer.manifest.snapshot === offer.manifest.snapshot &&
        offer.hashtree
      ) {
        existing.offer.hashtree = offer.hashtree;
      } else if (existing.offer.manifest.snapshot !== offer.manifest.snapshot)
        message(
          "A new map revision is available. Reload to select it; this session stays pinned.",
        );
      return existing;
    }
    const saved = recipe?.sources.find((s) => matchesSource(s, offer));
    const requested = requestedMaps;
    // Untrusted community offers are never auto-enabled alongside a trusted server,
    // except in explicit zero-server Federated Mode where only public HTTPS/Blossom
    // browser-reachable offers are enabled and lazily opened by viewport.
    const hasPublicWeb = Boolean(
      offer.hashtree?.providers?.some(isPublicHttpsEndpoint) ||
        offer.hashtree?.blossom?.some(isPublicHttpsEndpoint),
    );
    const federatedAutoEnable =
      federatedMode &&
      initial &&
      !recipe &&
      (delivery.transport === "http"
        ? hasPublicWeb
        : Boolean(offer.hashtree?.fips?.length || hasPublicWeb));
    const enabled =
      trust === "community" && !federatedAutoEnable
        ? Boolean(saved?.enabled)
        : (saved?.enabled ??
          (!recipe &&
            initial &&
            (requested
              ? requested.includes(offer.id) ||
                requested.includes(offer.hashtree.root)
              : offer.id !== "demo") &&
            entries.filter((e) => e.enabled).length < MAX_ACTIVE_SOURCES));
    const entry: Entry = {
      offer,
      trust,
      enabled:
        enabled && entries.filter((e) => e.enabled).length < MAX_ACTIVE_SOURCES,
      layers: saved?.layers?.filter((l) =>
        offer.manifest.tileLayers?.includes(l),
      ) ?? [...(offer.manifest.tileLayers ?? [])],
      boundaries:
        saved?.boundaries ??
        offer.manifest.capabilities.includes("boundary-rendering"),
      labels:
        saved?.labels ?? offer.manifest.capabilities.includes("map-labels"),
      rasterOpacity: Number.isFinite(saved?.rasterOpacity)
        ? Math.max(0, Math.min(1, saved!.rasterOpacity!))
        : 0.6,
      rasterLayers: Object.fromEntries(
        (offer.manifest.rasters ?? []).map((r) => {
          const v = saved?.rasterLayers?.[r.id];
          return [
            r.id,
            {
              enabled: v?.enabled !== false,
              opacity: Number.isFinite(v?.opacity)
                ? Math.max(0, Math.min(1, v!.opacity))
                : Number.isFinite(saved?.rasterOpacity)
                  ? Math.max(0, Math.min(1, saved!.rasterOpacity!))
                  : 0.6,
            },
          ];
        }),
      ),
      root: offer.hashtree.root,
      color: colors[entries.length % colors.length]!,
    };
    entries.push(entry);
    return entry;
  }
  async function listen(
    relay: string,
    author: string,
    timeoutMs = 15_000,
  ) {
    const previous = watches.findIndex(
      (w) => w.relay === relay && w.author === author,
    );
    if (previous >= 0) {
      watches[previous]!.close();
      watches.splice(previous, 1);
    }
    if (watches.length >= 8)
      throw new Error("At most eight discovery subscriptions");
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const close = await watchMaps(
      relay,
      [author],
      (offer, event) => {
        if (paused) return;
        const identity = `${event.pubkey}:${offer.id}`;
        if ((withdrawnAt.get(identity) ?? -1) >= event.created_at) return;
        const previous = announcements.get(identity)?.event;
        if (
          previous &&
          (previous.created_at > event.created_at ||
            (previous.created_at === event.created_at &&
              previous.id <= event.id))
        )
          return;
        announcements.set(identity, { offer, event });
        const announcedProfile = extractAnnouncementServerProfile(
          event.content,
          event.pubkey,
        );
        if (announcedProfile) options.onServerProfile?.(announcedProfile);
        addOffer(offer, true);
        const refreshed = entries.find(
          (e) => e.offer.hashtree?.root === offer.hashtree?.root,
        );
        if (refreshed) {
          const publications = [...announcements.values()].filter(
            (a) => a.offer.hashtree?.root === offer.hashtree?.root,
          );
          refreshed.offer.hashtree!.providers = [
            ...new Set(
              publications.flatMap((a) => a.offer.hashtree!.providers),
            ),
          ].slice(0, 8);
          refreshed.offer.hashtree!.fips = [
            ...new Map(
              publications
                .flatMap((a) => a.offer.hashtree!.fips ?? [])
                .map((p) => [
                  `${p.peerId}:${p.servicePort ?? 39018}:${p.rpcPort ?? "none"}`,
                  p,
                ]),
            ).values(),
          ].slice(0, 8);
          if (refreshed.reader?.source instanceof HashtreeSource) {
            Object.assign(refreshed.reader.source.tree, {
              providers: refreshed.offer.hashtree!.providers,
              fips: refreshed.offer.hashtree!.fips,
              ...(refreshed.offer.hashtree!.blossom?.length
                ? { blossom: refreshed.offer.hashtree!.blossom }
                : {}),
            });
          }
        }
        buildCards();
        if (!starting)
          void subscribeMany(entries.filter((e) => e.enabled && !e.reader));
      },
      options.signal,
      message,
      (view) => {
        if (paused || published.has(view.event.id)) return;
        const revisions = [...published.values()].filter(
          (p) =>
            p.event.pubkey === view.event.pubkey &&
            p.recipe.id === view.recipe.id,
        );
        if (
          revisions.some(
            (p) =>
              p.event.created_at > view.event.created_at ||
              (p.event.created_at === view.event.created_at &&
                p.event.id < view.event.id),
          )
        )
          return;
        for (const old of revisions) {
          published.delete(old.event.id);
          if (picker.value !== old.event.id)
            [...picker.options]
              .find((option) => option.value === old.event.id)
              ?.remove();
        }
        published.set(view.event.id, view);
        picker.add(
          new Option(
            `${view.recipe.name} · ${view.event.pubkey.slice(0, 8)}`,
            view.event.id,
          ),
        );
        // Live updates offer a choice; an already active pinned view is never replaced.
      },
      {
        ready: markReady,
        withdrawn: (id, publisher, deletion) => {
          const identity = `${publisher}:${id}`;
          const old = announcements.get(identity);
          if ((old?.event.created_at ?? -1) > deletion.created_at) return;
          withdrawnAt.set(
            identity,
            Math.max(withdrawnAt.get(identity) ?? -1, deletion.created_at),
          );
          announcements.delete(identity);
          if (!old) return;
          const remaining = [...announcements.values()].filter(
            (a) => a.offer.hashtree?.root === old.offer.hashtree?.root,
          );
          const entry = entries.find(
            (e) => e.offer.hashtree?.root === old.offer.hashtree?.root,
          );
          if (!entry) return;
          if (!remaining.length) {
            void enable(entry, false).then(() => {
              entry.error =
                "Publisher withdrew this map. Choose another published revision.";
              buildCards();
              sync();
            });
          } else {
            entry.offer.hashtree!.providers = [
              ...new Set(remaining.flatMap((a) => a.offer.hashtree!.providers)),
            ];
            entry.offer.hashtree!.fips = [
              ...new Map(
                remaining
                  .flatMap((a) => a.offer.hashtree!.fips ?? [])
                  .map((p) => [`${p.peerId}:${p.servicePort ?? 39018}`, p]),
              ).values(),
            ];
            if (entry.reader?.source instanceof HashtreeSource)
              Object.assign(entry.reader.source.tree, {
                providers: entry.offer.hashtree!.providers,
                fips: entry.offer.hashtree!.fips,
              });
          }
        },
      },
    );
    watches.push({ relay, author, close });
    knownRelays.add(relay);
    knownTrustedAuthors.add(author);
    // EOSE establishes an initial catalog, not global absence. The subscription stays live.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        ready,
        new Promise<void>((_, reject) => {
          deadline = setTimeout(
            () =>
              reject(
                new Error(
                  "Discovery is taking longer than expected; the relay remains connected for late offers.",
                ),
              ),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  }
  async function discover(
    url: string,
    initial = false,
    collectRelays?: Array<{ relay: string; author: string }>,
  ) {
    url = new URL("/discovery", httpUrl(url, location.href)).href;
    const authHeaders = getPrivateAuthHeaders(url);
    const response = await fetch(url, {
      ...(authHeaders ? { headers: authHeaders, redirect: "error" as const } : {}),
      cache: "no-store",
      signal: options.signal,
    });
    if (!response.ok)
      throw new Error(`Discovery returned HTTP ${response.status}`);
    const info = await response.json();
    if (
      !/^[a-f0-9]{64}$/.test(info.pubkey) ||
      !Array.isArray(info.publications)
    )
      throw new Error("Invalid discovery identity");
    options.signal.throwIfAborted();
    catalogs.add(url);
    knownTrustedAuthors.add(info.pubkey);
    const discoveryProfile = parseServerProfile(info);
    if (discoveryProfile) options.onServerProfile?.(discoveryProfile);
    if (typeof info.relay === "string" && info.relay.trim()) {
      try {
        knownRelays.add(relayUrl(info.relay));
      } catch {
        /* Ignore invalid relay hint from discovery bootstrap. */
      }
    }
    if (Array.isArray(info.relays)) {
      for (const candidate of info.relays) {
        if (typeof candidate !== "string") continue;
        try {
          knownRelays.add(relayUrl(candidate));
        } catch {
          /* Ignore invalid relay hint. */
        }
      }
    }
    for (const event of info.publications) {
      const parsed = parseAnnouncement(event);
      if (parsed.event.pubkey !== info.pubkey)
        throw new Error("Publisher identity mismatch");
      announcements.set(`${parsed.event.pubkey}:${parsed.offer.id}`, parsed);
      const announcedProfile = extractAnnouncementServerProfile(
        parsed.event.content,
        parsed.event.pubkey,
      );
      if (announcedProfile) options.onServerProfile?.(announcedProfile);
      addOffer(parsed.offer, initial, "trusted");
    }
    el<HTMLInputElement>("relay").value = info.relay ?? "";
    el<HTMLInputElement>("publisher").value = info.pubkey;
    // The HTTP response already contains signed offers. Direct inspection must
    // not wait for a WebSocket relay; peer discovery remains a FIPS concern.
    if (delivery.transport === "fips") {
      if (collectRelays) {
        if (info.relay) collectRelays.push({ relay: info.relay, author: info.pubkey });
      } else {
        await listen(info.relay, info.pubkey, STARTUP_RELAY_TIMEOUT_MS);
      }
    }
  }

  const hash = new URLSearchParams(location.hash.slice(1)).get("view");
  if (hash && !options.local) {
    const saved = JSON.parse(hash);
    if (
      saved.version !== 1 ||
      !Array.isArray(saved.catalogs) ||
      saved.catalogs.length > 16 ||
      !saved.catalogs.every((s: unknown) => typeof s === "string") ||
      !Array.isArray(saved.sources) ||
      !saved.sources.every(
        (s: SavedSource) =>
          s &&
          typeof s.url === "string" &&
          typeof s.enabled === "boolean" &&
          Array.isArray(s.layers) &&
          typeof s.labels === "boolean" &&
          (s.boundaries === undefined || typeof s.boundaries === "boolean"),
      )
    )
      throw new Error("Invalid composition link");
    if (saved.presentation)
      saved.presentation = parsePresentation(saved.presentation);
    if (saved.publisher) publisher = parseViewAnnouncement(saved.publisher);
    recipe = saved;
  }
  const failures: string[] = [];
  const picker = document.getElementById("publisher-view") as HTMLSelectElement;
  picker.replaceChildren(new Option("Your own composition", ""));
  if (!options.local && options.catalog) {
    try {
      const base = new URL(options.catalog);
      const response = await fetch(new URL("/views", base), {
        signal: options.signal,
        cache: "no-store",
      });
      if (response.ok) {
        const info = await response.json();
        if (
          !/^[a-f0-9]{64}$/.test(info.pubkey) ||
          !Array.isArray(info.views) ||
          info.views.length > 100
        )
          throw new Error("Invalid published views");
        for (const event of info.views) {
          const parsed = parseViewAnnouncement(event, info.pubkey);
          published.set(event.id, parsed);
          picker.add(new Option(parsed.recipe.name, event.id));
        }
        const requested = recipe
          ? null
          : new URLSearchParams(location.search).get("viewRecipe");
        let chosen = requested
          ? published.get(requested)
          : [...published.values()].find(
              (p) => p.recipe.id === info.defaultView,
            );
        if (requested && !chosen) {
          if (!/^[a-f0-9]{64}$/.test(requested))
            throw new Error("Invalid view revision");
          const r = await fetch(new URL(`/views/${requested}`, base), {
            signal: options.signal,
          });
          if (!r.ok) throw new Error("Pinned view revision is unavailable");
          chosen = parseViewAnnouncement(await r.json(), info.pubkey);
          if (chosen.event.id !== requested)
            throw new Error("Pinned view revision mismatch");
          published.set(chosen.event.id, chosen);
          picker.add(
            new Option(
              chosen.recipe.name + " · pinned revision",
              chosen.event.id,
            ),
          );
        }
        if (!recipe && chosen && (requested || !requestedMaps)) {
          publisher = chosen;
          recipe = {
            ...chosen.recipe,
            catalogs: [options.catalog],
            publisher: chosen.event,
          };
        }
      } else if (new URLSearchParams(location.search).has("viewRecipe"))
        throw new Error("Published view service unavailable");
    } catch (error) {
      if (new URLSearchParams(location.search).has("viewRecipe")) throw error;
      failures.push(`Publisher defaults unavailable: ${String(error)}`);
    }
  }
  if (publisher && !published.has(publisher.event.id)) {
    published.set(publisher.event.id, publisher);
    picker.add(
      new Option(
        publisher.recipe.name + " · shared revision",
        publisher.event.id,
      ),
    );
  }
  picker.value = publisher?.event.id ?? "";
  // Apply before opening readers: a publisher's hidden layer must never be fetched first.
  if (recipe?.presentation) options.presentation.apply(recipe.presentation);

  if (options.local) {
    recipe = undefined;
    const reader = await new AtlasReader(
      options.local,
      options.telemetry,
    ).open();
    const manifest = reader.index.manifest;
    reader.dispose();
    entries.push({
      offer: {
        id: "local",
        url: new URL("local.atlas", location.href).href,
        api: "",
        bytes: 0,
        manifest,
      },
      enabled: true,
      layers: manifest.tileLayers ?? [],
      labels: true,
      rasterLayers: {},
      color: colors[0]!,
      local: options.local,
    });
  }

  if (options.bundledOverview && !options.local) {
    try {
      const res = await fetch(options.bundledOverview, {
        signal: options.signal,
      });
      if (res.ok) {
        const buf = await res.arrayBuffer();
        const bundledSource = new FileSource(new Blob([buf]));
        const probe = await new AtlasReader(
          bundledSource,
          options.telemetry,
        ).open();
        const manifest = probe.index.manifest;
        probe.dispose();
        entries.push({
          offer: {
            id: "bundled-overview",
            url: options.bundledOverview,
            api: "",
            bytes: buf.byteLength,
            manifest,
          },
          trust: "trusted",
          enabled: true,
          layers: [...(manifest.tileLayers ?? MAP_LAYERS)],
          labels: true,
          boundaries: manifest.capabilities.includes("boundary-rendering"),
          rasterLayers: {},
          color: "#475569",
          local: bundledSource,
        });
      }
    } catch {
      /* Bundled overview is an optional instant fallback. */
    }
  }

  const discoveredRelays: Array<{ relay: string; author: string }> = [];
  const startupCatalogs = [
    ...new Set(
      options.local
        ? []
        : [
            ...(options.catalog ? [options.catalog] : []),
            ...(recipe?.catalogs ?? []),
          ],
    ),
  ];
  const catalogResults = await Promise.allSettled(
    startupCatalogs.map((url) => discover(url, true, discoveredRelays)),
  );
  for (const result of catalogResults) {
    if (result.status === "rejected") failures.push(String(result.reason));
  }
  const startupRelays = [
    ...(options.discovery?.relays.map((relay) => ({
      relay,
      author: options.discovery!.publisher,
    })) ?? []),
    ...(recipe?.discovery ?? []),
    ...discoveredRelays,
  ]
    .filter(
      (d, i, all) =>
        all.findIndex((x) => x.relay === d.relay && x.author === d.author) ===
        i,
    )
    .slice(0, 8);
  const relayStartup = await awaitParallelRelays(
    startupRelays.map(
      (d) => () => listen(d.relay, d.author, STARTUP_RELAY_TIMEOUT_MS),
    ),
    {
      graceMs: STARTUP_RELAY_GRACE_MS,
      timeoutMs: STARTUP_RELAY_TIMEOUT_MS,
      signal: options.signal,
    },
  );
  if (relayStartup.timedOut && !relayStartup.fulfilled.length) {
    failures.push(
      "Discovery is taking longer than expected; the relay remains connected for late offers.",
    );
  }
  failures.push(...relayStartup.errors);
  if (federatedMode && options.communityRelays?.length) {
    const federatedStartup = await awaitParallelRelays(
      options.communityRelays.slice(0, 8).map(
        (relay) => () =>
          new Promise<void>((resolve, reject) => {
            let settled = false;
            const finish = (err?: unknown) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              err ? reject(err) : resolve();
            };
            const timer = setTimeout(() => finish(), STARTUP_RELAY_TIMEOUT_MS);
            watchMapsFiltered(
              relay,
              {
                mode: "community",
                limit: 200,
                maxEvents: COMMUNITY_MAX_EVENTS,
              },
              (offer, event) => {
                if (paused || options.signal.aborted) return;
                // Keep only public browser-safe HTTPS/Blossom endpoints in federated web mode
                const cleanProviders = (offer.hashtree?.providers ?? []).filter(
                  isPublicHttpsEndpoint,
                );
                const cleanBlossom = (offer.hashtree?.blossom ?? []).filter(
                  isPublicHttpsEndpoint,
                );
                const cleanOffer: MapOffer = offer.hashtree
                  ? {
                      ...offer,
                      hashtree: {
                        ...offer.hashtree,
                        providers: cleanProviders,
                        ...(cleanBlossom.length ? { blossom: cleanBlossom } : {}),
                      },
                    }
                  : offer;
                const identity = `${event.pubkey}:${cleanOffer.id}`;
                if ((withdrawnAt.get(identity) ?? -1) >= event.created_at) return;
                const previous = announcements.get(identity)?.event;
                if (
                  previous &&
                  (previous.created_at > event.created_at ||
                    (previous.created_at === event.created_at &&
                      previous.id <= event.id))
                )
                  return;
                announcements.set(identity, { offer: cleanOffer, event });
                addOffer(cleanOffer, true, "community");
                if (!starting) {
                  buildCards();
                  scheduleLazyViewportOpen();
                }
              },
              options.signal,
              () => {},
              undefined,
              { ready: () => finish() },
            )
              .then((handle) => {
                watches.push({ relay, author: "*", close: () => handle.close() });
              })
              .catch((err) => finish(err));
          }),
      ),
      {
        graceMs: STARTUP_RELAY_GRACE_MS,
        timeoutMs: STARTUP_RELAY_TIMEOUT_MS,
        signal: options.signal,
      },
    );
    failures.push(...federatedStartup.errors);
  }
  options.signal.throwIfAborted();
  if (
    !recipe &&
    options.discovery &&
    (new URLSearchParams(location.search).has("viewRecipe") || !requestedMaps)
  ) {
    const requested = new URLSearchParams(location.search).get("viewRecipe");
    try {
      const selected = initialPublishedView(
        [...published.values()],
        options.discovery.publisher,
        requested,
      );
      if (selected) {
        publisher = selected;
        recipe = {
          ...selected.recipe,
          catalogs: [],
          publisher: selected.event,
        };
        options.presentation.apply(selected.recipe.presentation);
        picker.value = selected.event.id;
        const selection = resolveViewSources(
          selected.recipe,
          entries.map((e) => e.offer),
        );
        for (const e of entries) {
          const state = selection.available.get(e.offer);
          e.enabled = state?.enabled ?? false;
          if (state) {
            e.layers = [...state.layers];
            e.labels = state.labels;
            e.rasterLayers = structuredClone(state.rasterLayers ?? {});
          }
        }
        if (selection.missing.length)
          failures.push(
            `Publisher view partially available: ${selection.missing.length} pinned source${selection.missing.length === 1 ? " is" : "s are"} missing. Only available selected sources are opened.`,
          );
      }
    } catch (error) {
      missingPinnedView = true;
      for (const entry of entries) entry.enabled = false;
      failures.push(String(error));
    }
  }

  if (recipe)
    entries.sort((a, b) => {
      const pos = (offer: MapOffer) => {
        const n = recipe!.sources.findIndex((s) => matchesSource(s, offer));
        return n < 0 ? 1e6 : n;
      };
      return pos(a.offer) - pos(b.offer);
    });
  else {
    if (
      !entries.some((e) => e.enabled) &&
      !missingPinnedView &&
      !requestedMaps &&
      entries[0]
    )
      entries[0].enabled = true;
    // Place detailed regional/z5 shards first (preserving focused tool scope),
    // standalone ocean-basemap archives second (supplying blue ocean beneath
    // ocean-less shards), and low-zoom world overview basemaps (maxZoom <= 6) last.
    entries.sort(
      (a, b) =>
        Number(b.enabled) - Number(a.enabled) ||
        defaultSourcePriority(a.offer.manifest) -
          defaultSourcePriority(b.offer.manifest),
    );
  }
  if (recipe)
    for (const source of recipe.sources.filter((s) => s.enabled)) {
      if (!entries.some((e) => matchesSource(source, e.offer)))
        failures.push(
          `Pinned source unavailable: ${source.url}. It has not been replaced.`,
        );
    }
  let lazyOpenTimer: ReturnType<typeof setTimeout> | undefined;
  const openIntersectingEnabled = () => {
    if (paused || options.signal.aborted) return;
    const view = map.viewBounds() as GeoBounds;
    const zoom = map.zoom;
    const now = Date.now();
    const pending = entries
      .filter((e) => {
        if (!e.enabled || e.reader || e.opening) return false;
        if (e.error && (e.errorRetryAt ?? Infinity) > now) return false;
        if (
          delivery.transport === "http" &&
          !e.local &&
          e.offer.hashtree &&
          !e.offer.hashtree.providers.length &&
          !e.offer.hashtree.blossom?.length
        ) {
          return false;
        }
        return (
          e.offer.manifest.capabilities.includes("ocean-basemap") ||
          e.offer.manifest.maxZoom <= 6 ||
          (zoom >= Math.max(0, e.offer.manifest.minZoom - 0.8) &&
            boundsOverlap(view, e.offer.manifest.bounds as GeoBounds))
        );
      })
      .sort(
        (a, b) =>
          defaultSourcePriority(a.offer.manifest) -
          defaultSourcePriority(b.offer.manifest),
      );
    if (!pending.length) return;
    void subscribeMany(pending.slice(0, 3)).then(() => {
      if (!paused && !options.signal.aborted) {
        buildCards();
        sync();
      }
    });
  };
  const scheduleLazyViewportOpen = () => {
    if (lazyOpenTimer) clearTimeout(lazyOpenTimer);
    lazyOpenTimer = setTimeout(() => {
      lazyOpenTimer = undefined;
      openIntersectingEnabled();
    }, 280);
  };
  options.signal.addEventListener(
    "abort",
    () => {
      if (lazyOpenTimer) clearTimeout(lazyOpenTimer);
    },
    { once: true },
  );

  buildCards();
  const initialEnabled = entries.filter((e) => e.enabled);
  const startupBatch =
    initialEnabled.length <= 6
      ? initialEnabled
      : [
          ...initialEnabled.filter(
            (e) =>
              e.offer.manifest.maxZoom <= 6 ||
              e.offer.manifest.capabilities.includes("ocean-basemap"),
          ),
        ].filter((e, i, a) => a.indexOf(e) === i);
  await subscribeMany(startupBatch);
  options.signal.throwIfAborted();
  starting = false;
  // Prefer display priority for the initial tool scope, independent of response timing.
  focusId = active().some((s) => s.id === recipe?.toolSource)
    ? recipe!.toolSource
    : active()[0]?.id;
  sync();
  if (startupBatch.length < initialEnabled.length) {
    // Large multi-shard swarm: open remaining enabled shards lazily as the user pans/zooms.
    map.center = [0.525, 0.365];
    map.zoom = 3.2;
    map.invalidate();
    scheduleLazyViewportOpen();
    const mapCanvas = map.canvas;
    const onMove = () => scheduleLazyViewportOpen();
    mapCanvas.addEventListener("pointerup", onMove, {
      passive: true,
      signal: options.signal,
    });
    mapCanvas.addEventListener("wheel", onMove, {
      passive: true,
      signal: options.signal,
    });
    mapCanvas.addEventListener("dblclick", onMove, {
      passive: true,
      signal: options.signal,
    });
    window.addEventListener("keyup", onMove, {
      passive: true,
      signal: options.signal,
    });
    document.querySelector(".map-controls")?.addEventListener("click", onMove, {
      passive: true,
      signal: options.signal,
    });
    // Also auto-retry failed viewport shards after transient server backoff expires
    let lastSig = "";
    const viewportPoll = setInterval(() => {
      if (paused || options.signal.aborted) return;
      const b = map.viewBounds();
      const sig = `${Math.round(map.zoom * 2)}:${b.map((n) => n.toFixed(1)).join(",")}`;
      const hasRetryable = entries.some(
        (e) =>
          e.enabled &&
          !e.reader &&
          !e.opening &&
          e.error &&
          (e.errorRetryAt ?? Infinity) <= Date.now(),
      );
      if (sig !== lastSig || hasRetryable) {
        lastSig = sig;
        openIntersectingEnabled();
      }
    }, 1500);
    options.signal.addEventListener(
      "abort",
      () => clearInterval(viewportPoll),
      { once: true },
    );
  } else {
    map.fit();
  }
  const c = recipe?.camera;
  if (
    c &&
    Array.isArray(c.center) &&
    c.center.length === 2 &&
    c.center.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) &&
    [c.zoom, c.pitch, c.bearing].every(Number.isFinite) &&
    c.zoom >= 0 &&
    c.zoom <= 20 &&
    c.pitch >= 0 &&
    c.pitch <= 65
  ) {
    map.center = c.center;
    map.zoom = c.zoom;
    map.setScene({
      ...options.presentation.get().scene,
      pitch: c.pitch,
      bearing: c.bearing,
    });
  }
  map.coverage = recipe?.coverage ?? true;
  el<HTMLInputElement>("coverage").checked = map.coverage;
  map.invalidate();
  refreshViewState();
  message(
    failures.length || pinnedWarnings.length
      ? [...failures, ...pinnedWarnings].join(" · ")
      : `${entries.length} maps discovered. Choose sources, then use the normal Route and Explore tabs.`,
  );
  if (options.discovery) {
    el<HTMLInputElement>("relay").value = options.discovery.relays[0]!;
    el<HTMLInputElement>("publisher").value = options.discovery.publisher;
  }
  el<HTMLFormElement>("nostr-form").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await listen(
        el<HTMLInputElement>("relay").value,
        el<HTMLInputElement>("publisher").value,
      );
      save();
    } catch (e) {
      message(String(e));
    }
  };
  el("fit").onclick = () => map.fit();
  el<HTMLInputElement>("coverage").onchange = (e) => {
    map.coverage = (e.target as HTMLInputElement).checked;
    map.invalidate();
    save();
  };
  el("share").onclick = async () => {
    if (options.local) {
      message("Share the .atlas file to reopen this local composition.");
      return;
    }
    save(true, true);
    try {
      await navigator.clipboard.writeText(location.href);
      message(
        "View link copied: pinned sources, appearance, data choices and camera.",
      );
    } catch {
      message("Copy the address bar to share this composition.");
    }
  };
  async function applyPublished(id: string) {
    if (!id) {
      publisher = undefined;
      recipe = undefined;
      const url = new URL(location.href);
      url.searchParams.delete("viewRecipe");
      history.replaceState(null, "", url);
      save();
      return;
    }
    // A newer announcement must not invalidate Reset for the active pinned revision.
    const selected =
      published.get(id) ?? (publisher?.event.id === id ? publisher : undefined);
    if (!selected) return;
    const missing = selected.recipe.sources.filter(
      (s) =>
        s.enabled && !entries.some((e) => e.offer.hashtree?.root === s.root),
    );
    if (missing.length) {
      message(
        "Cannot apply this view: one or more pinned source revisions are unavailable. Your current view is unchanged.",
      );
      picker.value = publisher?.event.id ?? "";
      return;
    }
    applying = true;
    refreshViewState();
    try {
      // Remove old renderer subscriptions before applying settings to avoid transient reads.
      map.setSources([]);
      options.changed([]);
      for (const entry of entries) await enable(entry, false);
      publisher = selected;
      recipe = {
        ...selected.recipe,
        catalogs: [...catalogs],
        publisher: selected.event,
      };
      options.presentation.apply(selected.recipe.presentation);
      entries.sort((a, b) => {
        const pos = (e: Entry) => {
          const i = selected.recipe.sources.findIndex(
            (s) => s.root === e.offer.hashtree?.root,
          );
          return i < 0 ? 1e6 : i;
        };
        return pos(a) - pos(b);
      });
      for (const entry of entries) {
        const state = selected.recipe.sources.find(
          (s) => s.root === entry.offer.hashtree?.root,
        );
        if (state) {
          entry.layers = [...state.layers];
          entry.labels = state.labels;
          entry.rasterLayers = structuredClone(state.rasterLayers ?? {});
          entry.enabled = state.enabled;
        }
      }
      await subscribeMany(entries.filter((e) => e.enabled));
      map.coverage = selected.recipe.coverage;
      el<HTMLInputElement>("coverage").checked = map.coverage;
      applying = false;
      sync();
      map.fit();
      if (selected.recipe.camera) {
        map.center = selected.recipe.camera.center;
        map.zoom = selected.recipe.camera.zoom;
        map.setScene({
          ...selected.recipe.presentation.scene,
          pitch: selected.recipe.camera.pitch,
          bearing: selected.recipe.camera.bearing,
        });
      }
      picker.value = id;
      buildCards();
      applying = false;
      save(true, true);
      message(
        "Publisher view applied. Tools remain on demand; nothing is bulk-downloaded.",
      );
    } finally {
      applying = false;
      refreshViewState();
    }
  }
  picker.onchange = () =>
    void applyPublished(picker.value).catch((e) => message(String(e)));
  document.getElementById("view-reset")!.onclick = () =>
    void applyPublished(publisher?.event.id ?? "").catch((e) =>
      message(String(e)),
    );
  document.getElementById("tool-source")!.onchange = (e) => {
    focusId = (e.target as HTMLSelectElement).value;
    sync();
    save();
  };

  // Wave 2 Hook 1: Local Blossom mirror persistence & live source update
  const blossomInput = document.getElementById(
    "composer-blossom-url",
  ) as HTMLInputElement | null;
  const blossomSave = document.getElementById(
    "composer-blossom-save",
  ) as HTMLButtonElement | null;
  const blossomStatus = document.getElementById("composer-blossom-status");
  if (blossomInput && blossomSave && blossomStatus) {
    const initialBlossom = getLocalBlossomUrls();
    blossomInput.value = initialBlossom.join(", ");
    if (initialBlossom.length) {
      blossomStatus.textContent = `Active · ${initialBlossom.length} local Blossom mirror${initialBlossom.length === 1 ? "" : "s"} (${initialBlossom.join(", ")}) tried before remote peers.`;
    }
    const saveBlossom = () => {
      try {
        const raw = blossomInput.value.trim();
        const parts = raw ? raw.split(/[\s,]+/).filter(Boolean) : [];
        const saved = setLocalBlossomUrls(parts);
        blossomInput.value = saved.join(", ");
        let updatedActive = 0;
        if (saved.length) {
          for (const entry of entries) {
            if (entry.reader?.source instanceof HashtreeSource) {
              entry.reader.source.addBlossomProviders(saved);
              updatedActive++;
            }
          }
          blossomStatus.textContent = `Saved ${saved.length} local Blossom mirror${saved.length === 1 ? "" : "s"} (${saved.join(", ")})${updatedActive ? ` · updated ${updatedActive} active map${updatedActive === 1 ? "" : "s"}` : ""}. Tried before remote peers.`;
        } else {
          blossomStatus.textContent =
            "Cleared local Blossom mirrors · using advertised Blossom/HTTPS/FIPS peers.";
        }
        entries.forEach(status);
      } catch (err) {
        blossomStatus.textContent =
          err instanceof Error ? err.message : String(err);
      }
    };
    blossomSave.onclick = saveBlossom;
    blossomInput.onkeydown = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        saveBlossom();
      }
    };
  }

  // Wave 2 Hook 2: Opt-in nearby community map discovery (#g / z5 spatial filter)
  function currentMapBounds(): [number, number, number, number] {
    try {
      const b = map.viewBounds();
      if (
        Array.isArray(b) &&
        b.length === 4 &&
        b.every(Number.isFinite) &&
        b[1] <= b[3]
      ) {
        return [
          Math.max(-180, Math.min(180, b[0])),
          Math.max(-85, Math.min(85, b[1])),
          Math.max(-180, Math.min(180, b[2])),
          Math.max(-85, Math.min(85, b[3])),
        ];
      }
    } catch {
      /* Canvas not laid out yet; fall back to global bounds. */
    }
    return [-180, -85, 180, 85];
  }
  function boundsChangedEnough(
    a: [number, number, number, number] | undefined,
    b: [number, number, number, number],
  ): boolean {
    if (!a) return true;
    return (
      Math.abs(a[0] - b[0]) > 1e-4 ||
      Math.abs(a[1] - b[1]) > 1e-4 ||
      Math.abs(a[2] - b[2]) > 1e-4 ||
      Math.abs(a[3] - b[3]) > 1e-4
    );
  }
  const discoverToggle = document.getElementById(
    "composer-discover-nearby",
  ) as HTMLInputElement | null;
  const discoverStatus = document.getElementById("composer-discover-status");
  const refreshDiscoverStatus = (note?: string) => {
    if (!discoverStatus) return;
    if (!communityEnabled) {
      discoverStatus.textContent =
        note ?? "Off · showing trusted & configured sources only.";
      return;
    }
    if (note) {
      discoverStatus.textContent = note;
      return;
    }
    const communityCount = entries.filter(
      (e) => e.trust === "community",
    ).length;
    const relayCount = communityHandles.length;
    discoverStatus.textContent =
      communityCount > 0
        ? `Active · ${communityCount} community map${communityCount === 1 ? "" : "s"} in view across ${relayCount} relay${relayCount === 1 ? "" : "s"} (click a card to enable).`
        : `Active · listening on ${relayCount} relay${relayCount === 1 ? "" : "s"} for nearby maps; pan or zoom to refresh.`;
  };
  const configuredRelaysForCommunity = (): string[] => {
    const set = new Set<string>();
    const tryAdd = (raw?: string | null) => {
      if (!raw?.trim()) return;
      try {
        set.add(relayUrl(raw));
      } catch {
        /* Ignore invalid relay hint. */
      }
    };
    for (const relay of knownRelays) tryAdd(relay);
    for (const w of watches) tryAdd(w.relay);
    tryAdd(el<HTMLInputElement>("relay")?.value);
    return [...set].slice(0, 8);
  };
  const trustedAuthorsForCommunity = (): string[] => {
    const set = new Set<string>(knownTrustedAuthors);
    const pubInput = el<HTMLInputElement>("publisher")?.value.trim();
    if (pubInput && /^[a-f0-9]{64}$/.test(pubInput)) set.add(pubInput);
    return [...set].slice(0, 16);
  };
  async function startCommunityDiscovery() {
    stopCommunityWatches();
    const relays = configuredRelaysForCommunity();
    if (!relays.length) {
      communityEnabled = false;
      if (discoverToggle) discoverToggle.checked = false;
      refreshDiscoverStatus(
        "No Nostr relay configured yet. Connect to a server or enter a relay URL above.",
      );
      return;
    }
    communityEnabled = true;
    const abort = new AbortController();
    communityAbort = abort;
    const combinedSignal = AbortSignal.any([options.signal, abort.signal]);
    const bounds = currentMapBounds();
    lastCommunityBounds = bounds;
    const authors = trustedAuthorsForCommunity();
    refreshDiscoverStatus(
      `Subscribing to ${relays.length} relay${relays.length === 1 ? "" : "s"} for nearby community maps…`,
    );
    const results = await Promise.allSettled(
      relays.map((relay) =>
        watchMapsFiltered(
          relay,
          {
            mode: "community",
            ...(authors.length ? { authors } : {}),
            bounds,
            includeGlobal: true,
            maxEvents: COMMUNITY_MAX_EVENTS,
          },
          (offer, event, meta) => {
            if (paused || !communityEnabled || combinedSignal.aborted) return;
            const identity = `${event.pubkey}:${offer.id}`;
            if ((withdrawnAt.get(identity) ?? -1) >= event.created_at) return;
            const previous = announcements.get(identity)?.event;
            if (
              previous &&
              (previous.created_at > event.created_at ||
                (previous.created_at === event.created_at &&
                  previous.id <= event.id))
            )
              return;
            announcements.set(identity, { offer, event });
            addOffer(offer, false, meta.trust);
            buildCards();
            refreshDiscoverStatus();
          },
          combinedSignal,
          (report) => {
            if (!communityEnabled || combinedSignal.aborted) return;
            if (report.includes("cap") || report.includes("disconnected")) {
              refreshDiscoverStatus(report);
            }
          },
          undefined,
          {
            ready: () => {
              if (!communityEnabled || combinedSignal.aborted) return;
              refreshDiscoverStatus();
            },
            withdrawn: (id, pubkey, deletion) => {
              if (paused || combinedSignal.aborted) return;
              const identity = `${pubkey}:${id}`;
              const old = announcements.get(identity);
              if ((old?.event.created_at ?? -1) > deletion.created_at) return;
              withdrawnAt.set(
                identity,
                Math.max(withdrawnAt.get(identity) ?? -1, deletion.created_at),
              );
              announcements.delete(identity);
              if (!old) return;
              const remaining = [...announcements.values()].filter(
                (a) => a.offer.hashtree?.root === old.offer.hashtree?.root,
              );
              const entry = entries.find(
                (e) => e.offer.hashtree?.root === old.offer.hashtree?.root,
              );
              if (!entry || remaining.length) return;
              if (entry.trust === "community" && !entry.enabled) {
                const idx = entries.indexOf(entry);
                if (idx >= 0) entries.splice(idx, 1);
                buildCards();
                refreshDiscoverStatus();
              }
            },
          },
        ),
      ),
    );
    if (abort.signal.aborted || !communityEnabled || paused) {
      for (const r of results) {
        if (r.status === "fulfilled") r.value.close();
      }
      return;
    }
    const errors: string[] = [];
    for (const r of results) {
      if (r.status === "fulfilled") communityHandles.push(r.value);
      else errors.push(String(r.reason));
    }
    if (!communityHandles.length) {
      communityEnabled = false;
      if (discoverToggle) discoverToggle.checked = false;
      refreshDiscoverStatus(
        `Could not reach community relays: ${errors[0] ?? "connection failed"}.`,
      );
      return;
    }
    refreshDiscoverStatus();
  }
  function onViewportChange() {
    if (!communityEnabled || !communityHandles.length || paused) return;
    const bounds = currentMapBounds();
    if (!boundsChangedEnough(lastCommunityBounds, bounds)) return;
    clearTimeout(communityBoundsTimer);
    communityBoundsTimer = setTimeout(() => {
      communityBoundsTimer = undefined;
      if (!communityEnabled || !communityHandles.length || paused) return;
      const nextBounds = currentMapBounds();
      if (!boundsChangedEnough(lastCommunityBounds, nextBounds)) return;
      lastCommunityBounds = nextBounds;
      for (const handle of communityHandles) {
        try {
          handle.updateBounds(nextBounds);
        } catch {
          /* Ignore disconnected relay handle. */
        }
      }
      refreshDiscoverStatus();
    }, COMMUNITY_BOUNDS_DEBOUNCE_MS);
  }
  if (discoverToggle) {
    discoverToggle.checked = false;
    discoverToggle.onchange = () => {
      if (discoverToggle.checked) {
        void startCommunityDiscovery();
      } else {
        communityEnabled = false;
        stopCommunityWatches();
        for (let i = entries.length - 1; i >= 0; i--) {
          if (entries[i]!.trust === "community" && !entries[i]!.enabled) {
            entries.splice(i, 1);
          }
        }
        buildCards();
        refreshDiscoverStatus();
      }
    };
  }

  // Wave 2 Hook 3: Private map invite descriptor JSON or atlas_tok_... Bearer token
  const privateInput = document.getElementById(
    "composer-private-invite",
  ) as HTMLInputElement | null;
  const privateAdd = document.getElementById(
    "composer-private-add",
  ) as HTMLButtonElement | null;
  const privateStatus = document.getElementById("composer-private-status");
  if (privateInput && privateAdd && privateStatus) {
    const resolveServerCatalogUrl = (): string | undefined => {
      if (options.catalog) {
        return new URL("/catalog", httpUrl(options.catalog, location.href)).href;
      }
      const serverInput = document.getElementById(
        "server-address",
      ) as HTMLInputElement | null;
      if (serverInput?.value.trim()) {
        try {
          return new URL(
            "/catalog",
            httpUrl(serverInput.value.trim(), location.href),
          ).href;
        } catch {
          /* Fall through to other catalog hints. */
        }
      }
      for (const cat of catalogs) {
        try {
          return new URL("/catalog", httpUrl(cat, location.href)).href;
        } catch {
          /* Continue searching. */
        }
      }
      if (location.protocol === "http:" || location.protocol === "https:") {
        return new URL("/catalog", location.origin).href;
      }
      return undefined;
    };

    const inferInviteBaseUrl = (rawOffer: Record<string, unknown>): string => {
      const hashtree = rawOffer.hashtree as
        | { providers?: unknown[] }
        | undefined;
      const candidates: unknown[] = [
        rawOffer.url,
        rawOffer.api,
        ...(Array.isArray(hashtree?.providers) ? hashtree.providers : []),
        options.catalog,
      ];
      for (const candidate of candidates) {
        if (
          typeof candidate === "string" &&
          /^https?:\/\//i.test(candidate.trim())
        ) {
          try {
            return new URL(candidate.trim()).origin;
          } catch {
            /* Try next candidate. */
          }
        }
      }
      return location.origin;
    };

    const addPrivateAccess = async () => {
      const raw = privateInput.value.trim();
      if (!raw) {
        privateStatus.textContent =
          "Paste a Private Map Invite JSON or an atlas_tok_… access token.";
        return;
      }
      privateAdd.disabled = true;
      try {
        if (raw.startsWith("{")) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            throw new Error("Invalid JSON in Private Map Invite descriptor.");
          }
          const invite = parsed as {
            version?: unknown;
            kind?: unknown;
            offer?: unknown;
            token?: unknown;
          };
          if (
            !invite ||
            typeof invite !== "object" ||
            invite.version !== 1 ||
            invite.kind !== "atlas-private-invite" ||
            !invite.offer ||
            typeof invite.offer !== "object"
          ) {
            throw new Error(
              'Invalid invite descriptor: expected { version: 1, kind: "atlas-private-invite", offer, token? }.',
            );
          }
          if (
            invite.token !== undefined &&
            (typeof invite.token !== "string" || !invite.token.trim())
          ) {
            throw new Error(
              "Invite descriptor token must be a non-empty string.",
            );
          }
          const baseUrl = inferInviteBaseUrl(
            invite.offer as Record<string, unknown>,
          );
          const [offer] = parseCatalog({ maps: [invite.offer] }, baseUrl);
          if (!offer || !offer.hashtree) {
            throw new Error(
              "Private map invite must include a verified Hashtree descriptor.",
            );
          }
          const token =
            typeof invite.token === "string" ? invite.token.trim() : undefined;
          if (token) {
            const originScopes = new Map<string, Set<string>>();
            const registerUrl = (candidate?: string) => {
              if (!candidate || !/^https?:\/\//i.test(candidate)) return;
              try {
                const u = new URL(candidate);
                let prefixes = originScopes.get(u.origin);
                if (!prefixes) {
                  prefixes = new Set();
                  originScopes.set(u.origin, prefixes);
                }
                const prefix = u.pathname.replace(/\.atlas$/, "");
                if (prefix && prefix !== "/") prefixes.add(prefix);
              } catch {
                /* Ignore non-HTTP URLs (e.g. htree://). */
              }
            };
            registerUrl(offer.url);
            registerUrl(offer.api);
            for (const provider of offer.hashtree.providers) {
              registerUrl(provider);
            }
            if (!originScopes.size && /^https?:\/\//i.test(baseUrl)) {
              originScopes.set(new URL(baseUrl).origin, new Set());
            }
            for (const [origin, prefixes] of originScopes) {
              setPrivateAuthToken(origin, token, [...prefixes]);
            }
          }
          // Clear secret from input immediately; token stays in memory only.
          privateInput.value = "";
          const entry = addOffer(offer, false, "private");
          if (!entry) {
            throw new Error("Could not add private map offer to composer.");
          }
          entry.trust = "private";
          buildCards();
          privateStatus.textContent = `Opening private map "${offer.manifest.name}"…`;
          const enabledOk = await enable(entry, true);
          if (!enabledOk) {
            privateStatus.textContent = `Added "${offer.manifest.name}" (Private). Switch off another map to open it.`;
            return;
          }
          if (entry.error) {
            privateStatus.textContent = `Could not open private map: ${entry.error}`;
            return;
          }
          map.fit(
            active()
              .filter(
                (s) =>
                  s.id === entry.offer.url ||
                  s.id.startsWith(`${entry.offer.url}#member=`),
              )
              .map((s) => s.id),
          );
          privateStatus.textContent = `Opened private map "${offer.manifest.name}"${token ? " · token kept in memory only" : ""}.`;
          return;
        }

        if (raw.startsWith("atlas_tok_")) {
          const catalogUrl = resolveServerCatalogUrl();
          if (!catalogUrl) {
            throw new Error(
              "Connect to a map server first, or paste a full Private Map Invite JSON.",
            );
          }
          const origin = new URL(catalogUrl).origin;
          setPrivateAuthToken(origin, raw);
          // Clear secret from input immediately; token stays in memory only.
          privateInput.value = "";
          privateStatus.textContent = `Fetching authorized maps from ${new URL(catalogUrl).host}…`;
          const authHeaders = getPrivateAuthHeaders(catalogUrl);
          const response = await fetch(catalogUrl, {
            headers: authHeaders,
            cache: "no-store",
            redirect: "error",
            signal: options.signal,
          });
          if (!response.ok) {
            throw new Error(
              `Catalog request failed (HTTP ${response.status}). Check that the token is valid for ${new URL(catalogUrl).host}.`,
            );
          }
          const offers = parseCatalog(await response.json(), catalogUrl);
          const addedPrivate: Entry[] = [];
          for (const offer of offers) {
            if (!offer.hashtree) continue;
            const alreadyPresent = entries.some(
              (e) =>
                e.offer.url === offer.url ||
                (offer.hashtree &&
                  e.offer.hashtree?.root === offer.hashtree.root),
            );
            const entry = addOffer(
              offer,
              false,
              alreadyPresent ? "trusted" : "private",
            );
            if (entry && !alreadyPresent) {
              // Scope this map's paths to its token so multiple private maps on one host coexist.
              const prefixes = new Set<string>();
              for (const candidate of [
                offer.url,
                offer.api,
                ...offer.hashtree.providers,
              ]) {
                if (!candidate || !/^https?:\/\//i.test(candidate)) continue;
                try {
                  const u = new URL(candidate);
                  if (u.origin !== origin) continue;
                  const prefix = u.pathname.replace(/\.atlas$/, "");
                  if (prefix && prefix !== "/") prefixes.add(prefix);
                } catch {
                  /* Ignore non-HTTP URLs. */
                }
              }
              if (prefixes.size) {
                setPrivateAuthToken(origin, raw, [...prefixes]);
              }
              addedPrivate.push(entry);
            }
          }
          buildCards();
          privateStatus.textContent = addedPrivate.length
            ? `Unlocked ${addedPrivate.length} private map${addedPrivate.length === 1 ? "" : "s"} from ${new URL(catalogUrl).host} (token kept in memory only).`
            : `Token registered for ${new URL(catalogUrl).host} · ${offers.length} map${offers.length === 1 ? "" : "s"} in catalog.`;
          return;
        }

        throw new Error(
          'Paste a Private Map Invite JSON ({ version: 1, kind: "atlas-private-invite", ... }) or an atlas_tok_… access token.',
        );
      } catch (err) {
        privateStatus.textContent =
          err instanceof Error ? err.message : String(err);
      } finally {
        privateAdd.disabled = false;
      }
    };

    privateAdd.onclick = () => void addPrivateAccess();
    privateInput.onkeydown = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void addPrivateAccess();
      }
    };
  }

  return {
    active,
    focused,
    updateStatus: () => entries.forEach(status),
    onViewportChange,
    save: () => save(true, true),
    destroy() {
      options.signal.removeEventListener("abort", stop);
      stop();
    },
  };
}
export type ClientComposer = Awaited<ReturnType<typeof createComposer>>;
