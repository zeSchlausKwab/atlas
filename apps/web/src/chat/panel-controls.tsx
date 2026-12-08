import { useEffect, useId, useRef, useState } from "react";
import {
  ROUND_PRESETS,
  type RoundPreset,
} from "../../../../packages/chat/src/agent";
import type { ExportFormat } from "../../../../packages/chat/src/export-formats";
import type { AtlasReader } from "../../../../packages/format/src/reader";
import type { ChatLayers } from "./layers";
import { formatBytes } from "./panel-messages";
import type { PinnedScope } from "./tool-context";

type LayerSnapshot = ReturnType<ChatLayers["getSnapshot"]>[number];

export type PickMode = null | "pin" | "bbox" | "polygon";

export const ROUND_BUDGET_PRESETS = [
  { id: "fast", label: "Fast", rounds: ROUND_PRESETS.fast },
  { id: "standard", label: "Standard", rounds: ROUND_PRESETS.standard },
  { id: "deep", label: "Deep", rounds: ROUND_PRESETS.deep },
] as const;

export type RoundPresetId = RoundPreset;

export function ExecutionControls({
  readers,
  servers,
  serverMode,
  serverIndex,
  executionReady,
  changingMode,
  disabled,
  onChangeMode,
}: {
  readers: AtlasReader[];
  servers: Array<unknown>;
  serverMode: boolean;
  serverIndex: number;
  executionReady: boolean;
  changingMode: boolean;
  disabled: boolean;
  onChangeMode: (checked: boolean, index?: number) => void;
}) {
  const hasServer = servers.some(Boolean);
  const checkboxId = useId();
  const selectId = useId();
  const helpId = useId();
  return (
    <div className="chat-execution">
      <label htmlFor={checkboxId} className="chat-execution-toggle">
        <input
          id={checkboxId}
          type="checkbox"
          checked={serverMode}
          disabled={disabled || !hasServer}
          onChange={(e) => onChangeMode(e.currentTarget.checked)}
          aria-describedby={helpId}
        />
        Run tools on server
      </label>
      {serverMode && readers.length > 1 && (
        <div className="chat-server-map">
          <label htmlFor={selectId}>Server map</label>
          <select
            id={selectId}
            value={serverIndex}
            disabled={disabled}
            onChange={(e) => onChangeMode(true, Number(e.currentTarget.value))}
          >
            {readers.map(
              (reader, index) =>
                Boolean(servers[index]) && (
                  <option key={index} value={index}>
                    {reader.index.manifest.name}
                  </option>
                ),
            )}
          </select>
        </div>
      )}
      <small id={helpId} role="status">
        {changingMode
          ? "Connecting to server tools…"
          : !executionReady
            ? "Server tools are unavailable. Retry or uncheck to use this device."
            : !hasServer
              ? "Open a hosted map to use server tools."
              : serverMode
                ? `Queries and preparation run on ${readers[serverIndex]!.index.manifest.name}. Results stay there for follow-ups; server limits apply. Drawing and custom code stay on this device.`
                : "Tools use the selected maps on this device. Check to prepare and query data on a host."}
      </small>
      {!executionReady && !changingMode && (
        <button
          type="button"
          className="chat-retry-button"
          onClick={() => onChangeMode(serverMode)}
        >
          Retry server connection
        </button>
      )}
    </div>
  );
}

export function SettingsPopover({
  readers,
  servers,
  serverMode,
  serverIndex,
  executionReady,
  changingMode,
  disabled,
  roundPreset,
  maxRounds,
  dataBytes,
  rounds,
  tokens,
  elapsedMs,
  status,
  hasMessages,
  showViennaTestArea,
  onChangeMode,
  onChangeRoundPreset,
  onExportJson,
  onTestArea,
}: {
  readers: AtlasReader[];
  servers: Array<unknown>;
  serverMode: boolean;
  serverIndex: number;
  executionReady: boolean;
  changingMode: boolean;
  disabled: boolean;
  roundPreset: RoundPresetId;
  maxRounds: number;
  dataBytes: number;
  rounds: number;
  tokens: number;
  elapsedMs: number;
  status: string;
  hasMessages: boolean;
  showViennaTestArea: boolean;
  onChangeMode: (checked: boolean, index?: number) => void;
  onChangeRoundPreset: (preset: RoundPresetId) => void;
  onExportJson: () => void;
  onTestArea: () => void;
}) {
  const popoverId = useId();
  const titleId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const supportsPopover =
    typeof HTMLElement !== "undefined" &&
    Object.hasOwn(HTMLElement.prototype, "popover");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const node = popoverRef.current;
    if (!node || !supportsPopover) return;
    const onToggle = (event: Event) => {
      const next = (event as ToggleEvent).newState === "open";
      setOpen(next);
    };
    node.addEventListener("toggle", onToggle);
    return () => node.removeEventListener("toggle", onToggle);
  }, [supportsPopover]);

  useEffect(() => {
    if (supportsPopover || !open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        !popoverRef.current?.contains(target) &&
        !triggerRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [supportsPopover, open]);

  const closePopover = () => {
    if (supportsPopover) {
      popoverRef.current?.hidePopover?.();
    } else {
      setOpen(false);
    }
    triggerRef.current?.focus();
  };

  return (
    <div className="chat-settings-anchor">
      <button
        ref={triggerRef}
        type="button"
        className="chat-icon-button chat-settings-trigger"
        aria-label="Chat settings and diagnostics"
        aria-expanded={open}
        title="Chat settings and diagnostics"
        {...(supportsPopover
          ? { popoverTarget: popoverId }
          : { onClick: () => setOpen((v) => !v) })}
      >
        <span aria-hidden="true">⚙</span>
      </button>
      <div
        id={popoverId}
        ref={popoverRef}
        className={
          "chat-settings-popover" +
          (!supportsPopover && open ? " is-fallback-open" : "")
        }
        aria-labelledby={titleId}
        {...(supportsPopover
          ? ({ popover: "auto" } as Record<string, string>)
          : { hidden: !open })}
      >
        <div className="chat-popover-head">
          <h3 id={titleId}>Settings &amp; diagnostics</h3>
          <button
            type="button"
            className="chat-popover-close"
            aria-label="Close chat settings"
            onClick={closePopover}
          >
            ×
          </button>
        </div>

        <ExecutionControls
          readers={readers}
          servers={servers}
          serverMode={serverMode}
          serverIndex={serverIndex}
          executionReady={executionReady}
          changingMode={changingMode}
          disabled={disabled}
          onChangeMode={onChangeMode}
        />

        <fieldset className="chat-round-presets" disabled={disabled}>
          <legend>Round budget</legend>
          <div className="chat-preset-group">
            {ROUND_BUDGET_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="chat-preset-button"
                aria-pressed={roundPreset === preset.id}
                onClick={() => onChangeRoundPreset(preset.id)}
              >
                <span>{preset.label}</span>
                <small>{preset.rounds}</small>
              </button>
            ))}
          </div>
        </fieldset>

        <section className="chat-popover-section" aria-label="Chat measurements">
          <span className="chat-popover-label">Session diagnostics</span>
          <dl className="chat-metrics">
            <div>
              <dt>Device reads</dt>
              <dd>{formatBytes(dataBytes)}</dd>
            </div>
            <div>
              <dt>Model rounds</dt>
              <dd>
                {rounds} / {maxRounds}
              </dd>
            </div>
            <div>
              <dt>Model tokens</dt>
              <dd>{tokens.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Last reply</dt>
              <dd>{(elapsedMs / 1000).toFixed(1)} s</dd>
            </div>
          </dl>
          <p className="chat-popover-note">{status}</p>
          <p className="chat-popover-note">
            {serverMode
              ? "Server results expire after 30 minutes of inactivity; workspaces last up to 30 minutes."
              : "Cached results stay until you start a new chat."}
          </p>
        </section>

        <div className="chat-popover-actions">
          <button
            type="button"
            disabled={!hasMessages}
            onClick={() => {
              onExportJson();
              closePopover();
            }}
            title="Download messages, reasoning, tool traces, timings, map context and drawings"
          >
            Export JSON ↓
          </button>
          {showViennaTestArea && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                onTestArea();
                closePopover();
              }}
            >
              Use Vienna test area ↗
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function SpatialScopeToolbar({
  disabled,
  pickMode,
  onPickPin,
  onPickBbox,
  onPickPolygon,
  onPinVisible,
}: {
  disabled: boolean;
  pickMode: PickMode;
  onPickPin: () => void;
  onPickBbox: () => void;
  onPickPolygon: () => void;
  onPinVisible: () => void;
}) {
  return (
    <div
      className="chat-spatial-toolbar"
      role="group"
      aria-label="Attach map location or area"
    >
      <button
        type="button"
        disabled={disabled}
        aria-pressed={pickMode === "pin"}
        aria-label="Drop pin on map to ask about this spot"
        title="Ask about this spot"
        onClick={onPickPin}
      >
        <span aria-hidden="true">📍</span> Pin
      </button>
      <button
        type="button"
        disabled={disabled}
        aria-pressed={pickMode === "bbox"}
        aria-label="Draw rectangle on map"
        title="Draw rectangle"
        onClick={onPickBbox}
      >
        <span aria-hidden="true">▭</span> Box
      </button>
      <button
        type="button"
        disabled={disabled}
        aria-pressed={pickMode === "polygon"}
        aria-label="Draw polygon on map"
        title="Draw polygon"
        onClick={onPickPolygon}
      >
        <span aria-hidden="true">⬠</span> Polygon
      </button>
      <button
        type="button"
        disabled={disabled}
        aria-label="Pin visible map area"
        title="Pin visible area"
        onClick={onPinVisible}
      >
        <span aria-hidden="true">⊞</span> View
      </button>
    </div>
  );
}

export function SpatialPickBar({
  pickMode,
  pointCount,
  onUndoVertex,
  onFinishPolygon,
  onCancel,
}: {
  pickMode: PickMode;
  pointCount: number;
  onUndoVertex: () => void;
  onFinishPolygon: () => void;
  onCancel: () => void;
}) {
  if (!pickMode) return null;
  return (
    <div className="chat-pick-bar" role="status">
      <span>
        {pickMode === "pin"
          ? "Click anywhere on the map to drop a pin…"
          : pickMode === "bbox"
            ? pointCount === 0
              ? "Click the first corner on the map…"
              : "Click the opposite corner on the map…"
            : pointCount === 0
              ? "Click vertices on the map to draw a polygon…"
              : `${pointCount} ${pointCount === 1 ? "pt" : "pts"} · double-click or Finish`}
      </span>
      <div className="chat-pick-bar-actions">
        {pickMode === "polygon" && (
          <>
            <button
              type="button"
              disabled={pointCount === 0}
              onClick={onUndoVertex}
            >
              Undo
            </button>
            <button
              type="button"
              className="chat-pick-finish"
              disabled={pointCount < 3}
              onClick={onFinishPolygon}
            >
              Finish
            </button>
          </>
        )}
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

export function SpatialScopeChip({
  scope,
  disabled,
  onClear,
}: {
  scope?: PinnedScope;
  disabled: boolean;
  onClear: () => void;
}) {
  if (!scope) return null;
  let icon = "▭";
  let label = "Area";
  let detail = "";
  let removeLabel = "Remove pinned area";

  if (scope.kind === "point") {
    icon = "📍";
    const [lon, lat] = scope.coordinates;
    label = `${lat.toFixed(3)}, ${lon.toFixed(3)}`;
    detail = `Pinned spot (${lat.toFixed(5)}, ${lon.toFixed(5)})`;
    removeLabel = "Remove pinned spot";
  } else if (scope.kind === "bbox") {
    icon = "▭";
    label = "Area";
    detail = scope.bounds.map((v) => v.toFixed(4)).join(", ");
    removeLabel = "Remove pinned area";
  } else {
    icon = "⬠";
    const ring = scope.rings[0] ?? [];
    const pts = ring.length > 1 ? ring.length - 1 : ring.length;
    label = `Polygon (${pts} pts)`;
    detail = `Custom polygon with ${pts} vertices`;
    removeLabel = "Remove pinned polygon";
  }

  return (
    <div className="chat-scope-chip" title={detail}>
      <span aria-hidden="true">{icon}</span>
      <span>{label}</span>
      <button
        type="button"
        disabled={disabled}
        aria-label={removeLabel}
        onClick={onClear}
      >
        ×
      </button>
    </div>
  );
}

function EyeIcon({ visible }: { visible: boolean }) {
  return visible ? (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  ) : (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
      <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
      <path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
      <line x1="2" x2="22" y1="2" y2="22" />
    </svg>
  );
}

export function DrawingsList({
  layers,
  running,
  disabled,
  onUndoLast,
  onToggleVisibility,
  onFitLayer,
  onRemoveLayer,
  onExportLayer,
}: {
  layers: LayerSnapshot[];
  running: boolean;
  disabled: boolean;
  onUndoLast: () => void;
  onToggleVisibility: (id: string) => void;
  onFitLayer: (id: string) => void;
  onRemoveLayer: (id: string) => void;
  onExportLayer: (id: string, format: ExportFormat) => void;
}) {
  if (!layers.length) return null;
  const visibleCount = layers.filter((l) => l.visible).length;
  return (
    <details className="chat-layer-list">
      <summary>
        Drawings{" "}
        <span>
          {visibleCount === layers.length
            ? layers.length
            : `${visibleCount}/${layers.length} visible`}
        </span>
      </summary>
      <div className="chat-row">
        <small className="chat-layer-hint">
          Click any drawn feature on the map to inspect.
        </small>
        <button
          type="button"
          disabled={!layers.length || running}
          onClick={onUndoLast}
        >
          Undo last
        </button>
      </div>
      {layers.map((l) => (
        <div
          className="chat-layer"
          key={l.id}
          data-hidden={l.visible ? "false" : "true"}
        >
          <div className="chat-layer-main">
            <button
              type="button"
              className="chat-layer-eye"
              aria-pressed={l.visible}
              aria-label={(l.visible ? "Hide " : "Show ") + l.title}
              title={l.visible ? "Hide layer" : "Show layer"}
              onClick={() => onToggleVisibility(l.id)}
            >
              <EyeIcon visible={l.visible} />
            </button>
            <i style={{ background: l.color }} aria-hidden="true" />
            <button
              type="button"
              className="chat-layer-fit"
              onClick={() => onFitLayer(l.id)}
            >
              {l.title}
              <small>
                {l.count.toLocaleString()} objects
                {l.visible ? " · fit ↗" : " · hidden"}
              </small>
            </button>
            <button
              type="button"
              className="chat-layer-remove"
              aria-label={"Remove " + l.title}
              disabled={disabled}
              onClick={() => onRemoveLayer(l.id)}
            >
              ×
            </button>
          </div>
          <div
            className="chat-layer-exports"
            role="group"
            aria-label={`Export ${l.title}`}
          >
            <button
              type="button"
              aria-label={`Export ${l.title} as GeoJSON`}
              onClick={() => onExportLayer(l.id, "geojson")}
            >
              GeoJSON ↓
            </button>
            <button
              type="button"
              aria-label={`Export ${l.title} as CSV`}
              onClick={() => onExportLayer(l.id, "csv")}
            >
              CSV ↓
            </button>
            <button
              type="button"
              aria-label={`Export ${l.title} as GPX`}
              onClick={() => onExportLayer(l.id, "gpx")}
            >
              GPX ↓
            </button>
          </div>
        </div>
      ))}
    </details>
  );
}
