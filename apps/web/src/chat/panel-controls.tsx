import type { RefObject } from "react";
import type { AtlasReader } from "../../../../packages/format/src/reader";
import type { ChatLayers } from "./layers";

type LayerSnapshot = ReturnType<ChatLayers["getSnapshot"]>[number];

export function ScopeControls({
  areaDetails,
  disabled,
  hasPinnedBounds,
  picking,
  scope,
  showViennaTestArea,
  onClear,
  onPick,
  onPinVisible,
  onTestArea,
}: {
  areaDetails: RefObject<HTMLDetailsElement | null>;
  disabled: boolean;
  hasPinnedBounds: boolean;
  picking: boolean;
  scope: string;
  showViennaTestArea: boolean;
  onClear: () => void;
  onPick: () => void;
  onPinVisible: () => void;
  onTestArea: () => void;
}) {
  return (
    <details className="chat-scope" ref={areaDetails}>
      <summary>
        Reference area{" "}
        <span>{hasPinnedBounds ? "Pinned for ‘here’" : "From your request"}</span>
      </summary>
      <div className="chat-row">
        <strong>Optional rectangle</strong>
        <button disabled={disabled} onClick={onClear}>
          Clear reference
        </button>
      </div>
      <p>
        Named places can be anywhere in the selected maps. This rectangle is
        used only when you ask about “here” or the “analysis area”.
      </p>
      <p className="chat-coordinates">
        {picking ? "Click two corners on the map…" : scope}
      </p>
      <div className="chat-row">
        <button disabled={disabled} onClick={onPick}>
          Draw rectangle
        </button>
        <button disabled={disabled} onClick={onPinVisible}>
          Pin visible area
        </button>
      </div>
      {showViennaTestArea && (
        <button
          className="chat-example-area"
          disabled={disabled}
          onClick={onTestArea}
        >
          Use Vienna test area ↗
        </button>
      )}
    </details>
  );
}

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
  return (
    <div className="chat-execution">
      <label>
        <input
          type="checkbox"
          checked={serverMode}
          disabled={disabled || !hasServer}
          onChange={(e) => onChangeMode(e.currentTarget.checked)}
          aria-describedby="chat-execution-help"
        />
        Run tools on server
      </label>
      {serverMode && readers.length > 1 && (
        <label className="chat-server-map">
          Server map
          <select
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
        </label>
      )}
      <small id="chat-execution-help" role="status">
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
        <button type="button" onClick={() => onChangeMode(serverMode)}>
          Retry server connection
        </button>
      )}
    </div>
  );
}

export function DrawingsList({
  layers,
  inspecting,
  running,
  disabled,
  onToggleInspect,
  onUndoLast,
  onFitLayer,
  onRemoveLayer,
}: {
  layers: LayerSnapshot[];
  inspecting: boolean;
  running: boolean;
  disabled: boolean;
  onToggleInspect: () => void;
  onUndoLast: () => void;
  onFitLayer: (id: string) => void;
  onRemoveLayer: (id: string) => void;
}) {
  return (
    <details className="chat-layer-list">
      <summary>
        Drawings <span>{layers.length}</span>
      </summary>
      <div className="chat-row">
        <button disabled={!layers.length} onClick={onToggleInspect}>
          {inspecting ? "Cancel inspection" : "Inspect drawings"}
        </button>
        <strong>
          Drawings <span className="quiet">{layers.length}</span>
        </strong>
        <button disabled={!layers.length || running} onClick={onUndoLast}>
          Undo last
        </button>
      </div>
      {layers.map((l) => (
        <div className="chat-layer" key={l.id}>
          <i style={{ background: l.color }} />
          <button onClick={() => onFitLayer(l.id)}>
            {l.title}
            <small>{l.count.toLocaleString()} objects · fit to map ↗</small>
          </button>
          <button
            aria-label={"Remove " + l.title}
            disabled={disabled}
            onClick={() => onRemoveLayer(l.id)}
          >
            ×
          </button>
        </div>
      ))}
    </details>
  );
}
