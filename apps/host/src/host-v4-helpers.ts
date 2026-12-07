import {
  CANONICAL_ROUTING_PADDING_CELLS,
  CANONICAL_SHARD_MAX_ZOOM,
  CANONICAL_SHARD_MIN_ZOOM,
  CANONICAL_TILE_PACK,
  isCanonicalZ5ShardId,
  parseZ5ShardId,
  shardBounds,
  shardIdToNostrTag,
  shardPolygon,
  type Bounds,
} from "../../../packages/provisioning/src/shards";
import type { Manifest, TilePackDescriptor } from "../../../packages/format/src/index";
import type { Polygon } from "../../../packages/offline/src/geometry";
import type { ArchiveV4Metadata } from "../../server/preparations";

export type V4CapabilityProfileId =
  | "geometry-labels"
  | "nav-search"
  | "full-stack";

export interface V4CapabilityProfile {
  id: V4CapabilityProfileId;
  label: string;
  shortLabel: string;
  subtitle: string;
  fields: readonly string[] | "all";
  maxZoom: number;
  paddingCells: number;
  presetFallback: string;
}

const GEOMETRY_FIELDS = [
  "layer-land",
  "layer-water",
  "layer-roads",
  "layer-railways",
  "layer-buildings",
  "layer-peaks",
  "ocean",
] as const;

const LABEL_FIELDS = ["places", "streets", "pois"] as const;

const NAV_SEARCH_FIELDS = [
  ...GEOMETRY_FIELDS,
  ...LABEL_FIELDS,
  "profile-walking",
  "profile-cycling",
  "profile-driving",
  "search",
  "reverse",
  "query-peaks",
] as const;

export const V4_CAPABILITY_PROFILES: readonly V4CapabilityProfile[] = [
  {
    id: "geometry-labels",
    label: "Geometry-only (TIL3 + labels)",
    shortLabel: "Geometry-only",
    subtitle: "TIL3 + TPK1 4×4 display & labels · smallest footprint",
    fields: [...GEOMETRY_FIELDS, ...LABEL_FIELDS],
    maxZoom: 16,
    paddingCells: 1,
    presetFallback: "view",
  },
  {
    id: "nav-search",
    label: "Nav + Search (no raw objects)",
    shortLabel: "Nav + Search",
    subtitle: "TIL3 + labels + walking/cycling/driving MLD + search · skips heavy objects",
    fields: NAV_SEARCH_FIELDS,
    maxZoom: 16,
    paddingCells: 1,
    presetFallback: "custom",
  },
  {
    id: "full-stack",
    label: "Full Stack",
    shortLabel: "Full Stack",
    subtitle: "All display, routing, search, AI scene, boundaries & raw objects",
    fields: "all",
    maxZoom: 16,
    paddingCells: 1,
    presetFallback: "all",
  },
];

export function v4CapabilityProfile(
  id: string,
): V4CapabilityProfile | undefined {
  return V4_CAPABILITY_PROFILES.find((p) => p.id === id);
}

/** Determine which v4 capability profile matches the currently checked & enabled checkboxes. */
export function matchV4CapabilityProfile(
  checkedKeys: ReadonlySet<string>,
  enabledKeys: ReadonlySet<string>,
): V4CapabilityProfileId | null {
  if (!enabledKeys.size) return null;
  for (const profile of V4_CAPABILITY_PROFILES) {
    const expected = new Set<string>(
      profile.fields === "all"
        ? [...enabledKeys]
        : profile.fields.filter((k) => enabledKeys.has(k)),
    );
    if (expected.size !== checkedKeys.size) continue;
    let same = true;
    for (const k of expected) {
      if (!checkedKeys.has(k)) {
        same = false;
        break;
      }
    }
    if (same) return profile.id;
  }
  return null;
}

export interface CanonicalZ5QuickPreset {
  shard: string;
  title: string;
  regionNote: string;
}

export const CANONICAL_Z5_QUICK_PRESETS: readonly CanonicalZ5QuickPreset[] = [
  {
    shard: "z5/17/11",
    title: "Austria & Vienna",
    regionNote: "Eastern Austria, Vienna, Styria, W. Slovakia & W. Hungary",
  },
  {
    shard: "z5/16/11",
    title: "W. Alps & CH / S. DE",
    regionNote: "Switzerland, Tyrol, Bavaria West, Milan & Eastern France",
  },
  {
    shard: "z5/17/10",
    title: "Berlin, Prague & NE DACH",
    regionNote: "Berlin, Dresden, Prague, Bohemia & Western Poland",
  },
  {
    shard: "z5/16/10",
    title: "W. Germany & Benelux",
    regionNote: "Frankfurt, Rhine-Ruhr, Amsterdam, Brussels & SE England",
  },
];

export interface CanonicalZ5ShardPreview {
  shard: string;
  x: number;
  y: number;
  bounds: Bounds;
  polygon: Polygon;
  nostrTag: string;
  preset?: CanonicalZ5QuickPreset;
  paddingCells: typeof CANONICAL_ROUTING_PADDING_CELLS;
  minZoom: typeof CANONICAL_SHARD_MIN_ZOOM;
  maxZoom: typeof CANONICAL_SHARD_MAX_ZOOM;
  tilePack: { minZoom: number; packSize: 4 };
  boundsText: string;
  contractText: string;
}

export function describeCanonicalZ5Shard(
  rawId: string,
): CanonicalZ5ShardPreview | null {
  const trimmed = rawId.trim();
  if (!isCanonicalZ5ShardId(trimmed)) return null;
  const { x, y } = parseZ5ShardId(trimmed);
  const bounds = shardBounds(5, x, y);
  const polygon = shardPolygon(5, x, y);
  const nostrTag = shardIdToNostrTag(trimmed);
  const preset = CANONICAL_Z5_QUICK_PRESETS.find((p) => p.shard === trimmed);
  const fmtLon = (v: number) =>
    `${Math.abs(v).toFixed(2)}°${v < 0 ? "W" : "E"}`;
  const fmtLat = (v: number) =>
    `${Math.abs(v).toFixed(2)}°${v < 0 ? "S" : "N"}`;
  const boundsText = `${fmtLon(bounds[0])} – ${fmtLon(bounds[2])}, ${fmtLat(bounds[1])} – ${fmtLat(bounds[3])}`;
  const contractText = `Deterministic z5 contract · paddingCells: ${CANONICAL_ROUTING_PADDING_CELLS} (RCL4 seam) · z${CANONICAL_SHARD_MIN_ZOOM}–${CANONICAL_SHARD_MAX_ZOOM} · TPK1 ${CANONICAL_TILE_PACK.packSize}×${CANONICAL_TILE_PACK.packSize} @ z${CANONICAL_TILE_PACK.minZoom}+ · #t ${nostrTag}`;
  return {
    shard: trimmed,
    x,
    y,
    bounds,
    polygon,
    nostrTag,
    preset,
    paddingCells: CANONICAL_ROUTING_PADDING_CELLS,
    minZoom: CANONICAL_SHARD_MIN_ZOOM,
    maxZoom: CANONICAL_SHARD_MAX_ZOOM,
    tilePack: { ...CANONICAL_TILE_PACK },
    boundsText,
    contractText,
  };
}

export function shortHash(hash: string, lead = 10, tail = 6): string {
  if (!hash) return "—";
  if (hash.length <= lead + tail + 1) return hash;
  return `${hash.slice(0, lead)}…${hash.slice(-tail)}`;
}

export function formatArchiveBadge(
  meta: ArchiveV4Metadata | undefined,
  manifest?: Manifest,
): { text: string; isV4: boolean; detail: string } {
  const inferredV4 =
    meta?.formatVersion === 4 ||
    Boolean(manifest?.tilePack) ||
    Boolean(manifest?.dem) ||
    Boolean(manifest?.transit) ||
    Boolean(manifest?.knowledge);

  if (!inferredV4) {
    return {
      text: "v3 · legacy",
      isV4: false,
      detail: "ATLAS v3 archive (dual-read compatible)",
    };
  }

  const codec = meta?.indexCodec ?? "zstd";
  const familyIds = new Set((meta?.families ?? []).map((f) => f.id));
  const hasTilePack = Boolean(meta?.hasTilePack || manifest?.tilePack);
  const hasTiles =
    meta?.tileCodec === "til3" ||
    Boolean(manifest?.tileLayers?.length) ||
    [...familyIds].some((id) => id.startsWith("tile:"));

  const parts: string[] = ["v4", codec];
  if (hasTiles) {
    parts.push(hasTilePack ? "TIL3/TPK1" : "TIL3");
  } else if (
    Boolean(manifest?.dem) ||
    [...familyIds].some((id) => id.startsWith("dem:"))
  ) {
    parts.push("DEM1");
  } else if (
    Boolean(manifest?.transit) ||
    [...familyIds].some((id) => id.startsWith("transit:"))
  ) {
    parts.push("GTF1");
  } else if (
    Boolean(manifest?.knowledge) ||
    familyIds.has("poi-meta") ||
    familyIds.has("knowledge")
  ) {
    parts.push(
      familyIds.has("knowledge") && familyIds.has("poi-meta")
        ? "POI1/KNO1"
        : familyIds.has("knowledge")
          ? "KNO1"
          : "POI1",
    );
  } else if (manifest?.rasters?.length) {
    const enc = manifest.rasters[0]!.encoding.toUpperCase();
    parts.push(`${enc} COG`);
  }

  return {
    text: parts.join(" · "),
    isV4: true,
    detail: `ATLAS v4 (${codec}) with deterministic family Merkle roots`,
  };
}

export function formatDirectFipsStatus(
  meta: ArchiveV4Metadata | undefined,
  served: boolean,
): { text: string; tone: "native" | "paused" | "legacy" } {
  if (meta?.formatVersion === 4 && meta.directNativeFips) {
    return served
      ? {
          text: "Native FIPS · direct SHA-256 (no Hashtree DB)",
          tone: "native",
        }
      : {
          text: "Native FIPS paused · retained locally",
          tone: "paused",
        };
  }
  return served
    ? { text: "FIPS via Hashtree DB", tone: "legacy" }
    : { text: "Not served · retained locally", tone: "paused" };
}

export function formatTilePackBadge(
  tilePack?: TilePackDescriptor,
): string | null {
  if (!tilePack) return null;
  return `${tilePack.packSize}x${tilePack.packSize} at z${tilePack.minZoom}+`;
}

export function formatValidityBadge(
  validUntil?: string,
  nowMs = Date.now(),
): { text: string; state: "valid" | "expiring" | "expired" } | null {
  if (!validUntil) return null;
  const ms = Date.parse(
    /^\d{4}-\d{2}-\d{2}$/.test(validUntil)
      ? `${validUntil}T23:59:59Z`
      : validUntil,
  );
  if (!Number.isFinite(ms)) {
    return { text: `Valid until ${validUntil}`, state: "valid" };
  }
  const days = (ms - nowMs) / 86_400_000;
  if (days < 0) {
    return { text: `Expired ${validUntil}`, state: "expired" };
  }
  if (days <= 14) {
    return { text: `Expires ${validUntil}`, state: "expiring" };
  }
  return { text: `Valid until ${validUntil}`, state: "valid" };
}

/** Quote a shell argument cleanly when it contains spaces or shell metacharacters. */
export function shellQuote(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ").trim();
  if (!clean) return "''";
  if (/^[a-zA-Z0-9._/:,@+=-]+$/.test(clean)) return clean;
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

export function buildDemImportCommand(opts: {
  input: string;
  output: string;
  id?: string;
  maxZoom?: string;
  shard?: string;
}): string {
  const args = [
    "bun scripts/import-dem.ts",
    `--input ${shellQuote(opts.input || "data/copernicus-glo30.tif")}`,
    `--output ${shellQuote(opts.output || "data/terrain-glo30.atlas")}`,
  ];
  if (opts.id?.trim()) args.push(`--id ${shellQuote(opts.id.trim())}`);
  if (opts.maxZoom?.trim()) args.push(`--max-zoom ${shellQuote(opts.maxZoom.trim())}`);
  if (opts.shard?.trim() && isCanonicalZ5ShardId(opts.shard.trim())) {
    args.push(`--shard ${shellQuote(opts.shard.trim())}`);
  }
  return args.join(" ");
}

export function buildPoiImportCommand(opts: {
  source: string;
  wikidata?: string;
  output: string;
  shard?: string;
}): string {
  const args = ["bun scripts/import-poi.ts"];
  if (opts.source.trim()) {
    args.push(`--source ${shellQuote(opts.source.trim())}`);
  }
  if (opts.wikidata?.trim()) {
    args.push(`--wikidata ${shellQuote(opts.wikidata.trim())}`);
  }
  args.push(`--output ${shellQuote(opts.output || "data/poi-knowledge.atlas")}`);
  if (opts.shard?.trim() && isCanonicalZ5ShardId(opts.shard.trim())) {
    args.push(`--shard ${shellQuote(opts.shard.trim())}`);
  }
  return args.join(" ");
}

export function buildCogImportCommand(opts: {
  preset?: "sentinel2" | "custom";
  input: string;
  output: string;
  encoding?: "webp" | "png";
  attribution?: string;
  license?: string;
}): string {
  const args = ["bun scripts/import-cog.ts"];
  if (opts.preset === "sentinel2") {
    args.push("--preset sentinel2");
  }
  args.push(
    `--input ${shellQuote(opts.input || "data/sentinel2-cloudless.tif")}`,
    `--output ${shellQuote(opts.output || "data/sentinel2-cloudless.atlas")}`,
  );
  if (opts.encoding && opts.encoding !== "webp") {
    args.push(`--encoding ${shellQuote(opts.encoding)}`);
  }
  if (opts.preset !== "sentinel2") {
    args.push(
      `--attribution ${shellQuote(opts.attribution || "Satellite imagery provider")}`,
      `--license ${shellQuote(opts.license || "CC-BY-4.0")}`,
    );
  }
  return args.join(" ");
}

export function buildGtfsImportCommand(opts: {
  input: string;
  output: string;
  feed: string;
  attribution: string;
  license: string;
  validUntil?: string;
}): string {
  const args = [
    "bun scripts/import-gtfs.ts",
    `--input ${shellQuote(opts.input || "data/wiener-linien-gtfs.zip")}`,
    `--output ${shellQuote(opts.output || "data/transit-vienna.atlas")}`,
    `--feed ${shellQuote(opts.feed || "wiener-linien")}`,
    `--attribution ${shellQuote(opts.attribution || "Wiener Linien")}`,
    `--license ${shellQuote(opts.license || "CC-BY-4.0")}`,
  ];
  if (opts.validUntil?.trim()) {
    args.push(`--valid-until ${shellQuote(opts.validUntil.trim())}`);
  }
  return args.join(" ");
}

// ============================================================================
// Accessible Copy Button (Invoker Commands + CommandEvent fallback + legacyCopy)
// ============================================================================

let copyHandlerInstalled = false;
let copyIdSeq = 0;
let lastCopyMessage = "";
const copyTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

export function nextCopyTargetId(prefix = "copy-target"): string {
  copyIdSeq += 1;
  return `${prefix}-${copyIdSeq}`;
}

function legacyCopy(text: string): boolean {
  if (typeof document === "undefined") return false;
  const previousFocus = document.activeElement as HTMLElement | null;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText =
    "position:fixed;inset-block-start:0;inset-inline-start:0;opacity:0;pointer-events:none";
  document.body.append(field);
  field.select();
  try {
    return typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}

function reportCopyState(button: HTMLElement, ok: boolean) {
  const tip = button.nextElementSibling as HTMLElement | null;
  clearTimeout(copyTimers.get(button));
  button.removeAttribute("data-copied");
  button.removeAttribute("data-failed");
  let message = ok ? "Copied" : "Copy failed";
  if (message === lastCopyMessage) message += "\u00A0";
  lastCopyMessage = message;
  if (tip) tip.textContent = "";
  void button.offsetWidth;
  button.setAttribute(ok ? "data-copied" : "data-failed", "");
  const setTip = () => {
    if (tip) tip.textContent = message;
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(setTip);
  else setTip();
  copyTimers.set(
    button,
    setTimeout(() => {
      button.removeAttribute("data-copied");
      button.removeAttribute("data-failed");
      if (tip) tip.textContent = "";
    }, 2000),
  );
}

async function performCopy(button: HTMLElement, target: HTMLElement) {
  const raw =
    target.dataset.copyValue ??
    (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      ? target.value
      : (target.innerText ?? target.textContent ?? "").trim());
  if (!raw) return;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(raw);
    } else if (!legacyCopy(raw)) {
      throw new Error("Copy failed");
    }
    reportCopyState(button, true);
  } catch {
    if (legacyCopy(raw)) {
      reportCopyState(button, true);
    } else {
      reportCopyState(button, false);
    }
  }
}

/**
 * Install a single page-wide Invoker Command handler for `--copy` buttons
 * (with automatic `CommandEvent` feature-detected click fallback so a click never copies twice).
 */
export function installCopyCommandHandler() {
  if (copyHandlerInstalled || typeof document === "undefined") return;
  copyHandlerInstalled = true;

  if (typeof window !== "undefined" && "CommandEvent" in window) {
    document.addEventListener(
      "command",
      (event: Event) => {
        const ce = event as Event & {
          command?: string;
          source?: HTMLElement | null;
        };
        if (
          typeof ce.command === "string" &&
          ce.command.startsWith("--copy") &&
          ce.source &&
          event.target instanceof HTMLElement
        ) {
          void performCopy(ce.source, event.target);
        }
      },
      true,
    );
  } else {
    document.addEventListener("click", (event) => {
      if (event.defaultPrevented) return;
      const origin = event.target;
      if (!(origin instanceof Element)) return;
      const button = origin.closest<HTMLButtonElement>('button[command^="--copy"]');
      if (!button) return;
      const targetId = button.getAttribute("commandfor");
      if (!targetId) return;
      const target = document.getElementById(targetId);
      if (target) void performCopy(button, target);
    });
  }
}

/** Create an accessible copy control (`<span class="copy-wrap"><button command="--copy" commandfor="...">...</button><span class="copy-tip" role="status"></span></span>`). */
export function createCopyControl(
  targetId: string,
  ariaLabel: string,
  visibleLabel?: string,
): HTMLSpanElement {
  installCopyCommandHandler();
  const wrap = document.createElement("span");
  wrap.className = "copy-wrap";

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = visibleLabel ? "copy-button copy-button-labeled" : "copy-button";
  btn.setAttribute("command", "--copy");
  btn.setAttribute("commandfor", targetId);
  if (visibleLabel) {
    const icon = document.createElement("span");
    icon.className = "copy-icon";
    icon.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.textContent = visibleLabel;
    btn.append(icon, label);
  } else {
    btn.setAttribute("aria-label", ariaLabel);
    const icon = document.createElement("span");
    icon.className = "copy-icon";
    icon.setAttribute("aria-hidden", "true");
    btn.append(icon);
  }

  const tip = document.createElement("span");
  tip.className = "copy-tip";
  tip.setAttribute("role", "status");

  wrap.append(btn, tip);
  return wrap;
}

// ============================================================================
// Post-Interaction Form Validation (:user-invalid + ARIA synchronization)
// ============================================================================

let validationAriaInstalled = false;

export function installValidationAriaSync(root: ParentNode = document) {
  if (validationAriaInstalled || typeof document === "undefined") return;
  validationAriaInstalled = true;

  const supportsUserInvalid =
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("selector(:user-invalid)");

  const announcer = document.createElement("div");
  announcer.setAttribute("aria-live", "polite");
  announcer.className = "visually-hidden";
  document.body?.append(announcer);

  let announceTimer: ReturnType<typeof setTimeout> | undefined;
  let announcedField: Element | undefined;
  const flagged = new WeakSet<Element>();
  const announced = new WeakSet<Element>();
  const dirtyState = new WeakMap<
    Element,
    { hasInteracted: boolean; hasBlurred: boolean }
  >();

  const linkError = (el: HTMLElement, shown: boolean) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute("aria-describedby") || "")
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
    else el.removeAttribute("aria-describedby");
  };

  const announceError = (el: HTMLElement) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const errorEl = document.getElementById(errorId);
    if (!errorEl) return;
    const msg = (errorEl.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!msg) return;
    clearTimeout(announceTimer);
    announcer.textContent = "";
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = msg;
    }, 500);
  };

  const syncControl = (
    el: EventTarget | null,
    announce = false,
    forceInvalid?: boolean,
  ) => {
    if (
      !(
        el instanceof HTMLInputElement ||
        el instanceof HTMLSelectElement ||
        el instanceof HTMLTextAreaElement
      )
    ) {
      return;
    }
    if (!el.dataset.error) return;
    let invalid = false;
    if (supportsUserInvalid) {
      invalid = forceInvalid ?? el.matches(":user-invalid");
    } else {
      const state = dirtyState.get(el);
      const engaged = Boolean(
        forceInvalid || (state?.hasInteracted && state?.hasBlurred),
      );
      invalid = engaged && !el.validity.valid;
      el.classList.toggle("user-invalid-fallback", invalid);
      el.classList.toggle("user-valid-fallback", engaged && el.validity.valid);
    }

    if (invalid) {
      if (announce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute("aria-invalid", "true");
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute("aria-invalid") !== "true") {
      el.setAttribute("aria-invalid", "false");
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        clearTimeout(announceTimer);
        announcer.textContent = "";
      }
    }
  };

  for (const field of root.querySelectorAll<HTMLElement>(
    "input[data-error], select[data-error], textarea[data-error]",
  )) {
    field.setAttribute("aria-invalid", "false");
  }

  root.addEventListener(
    "blur",
    (e) => {
      if (e.target instanceof Element) {
        const state = dirtyState.get(e.target) ?? {
          hasInteracted: false,
          hasBlurred: false,
        };
        state.hasBlurred = true;
        dirtyState.set(e.target, state);
      }
      syncControl(e.target, true);
    },
    true,
  );
  root.addEventListener("input", (e) => {
    if (e.target instanceof Element) {
      const state = dirtyState.get(e.target) ?? {
        hasInteracted: false,
        hasBlurred: false,
      };
      state.hasInteracted = true;
      dirtyState.set(e.target, state);
      if (e.target.hasAttribute("aria-invalid")) syncControl(e.target);
    }
  });
  root.addEventListener(
    "change",
    (e) => {
      if (e.target instanceof Element) {
        const state = dirtyState.get(e.target) ?? {
          hasInteracted: false,
          hasBlurred: false,
        };
        state.hasInteracted = true;
        dirtyState.set(e.target, state);
      }
      syncControl(e.target, true);
    },
    true,
  );
  root.addEventListener(
    "invalid",
    (e) => {
      if (e.target instanceof Element) {
        dirtyState.set(e.target, { hasInteracted: true, hasBlurred: true });
        announced.add(e.target);
      }
      syncControl(e.target, false, true);
    },
    true,
  );
  root.addEventListener(
    "reset",
    (e) => {
      const form = e.target;
      if (!(form instanceof HTMLFormElement)) return;
      setTimeout(() => {
        for (const el of Array.from(form.elements)) {
          dirtyState.delete(el);
          el.classList.remove("user-invalid-fallback", "user-valid-fallback");
          syncControl(el, false, false);
        }
      });
    },
    true,
  );
}
