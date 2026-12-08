import { useEffect } from "react";
import { createPortal } from "react-dom";
import type { ActivityStep, ChatActivity } from "./activity";
import type { ChatLayers, InspectedFeature } from "./layers";

type LayerSnapshot = ReturnType<ChatLayers["getSnapshot"]>[number];

export function MapActivityPortal({
  container,
  steps,
  activity,
}: {
  container: HTMLElement | null;
  steps: ActivityStep[];
  activity: ChatActivity;
}) {
  if (!steps.length || !container) return null;
  return createPortal(
    <details className="chat-map-activity" aria-label="Map activity">
      <summary data-working={steps[0]!.status === "running"}>
        <strong>Map activity</strong>{" "}
        <span role="status">
          {steps[0]!.title} · {steps[0]!.status}
          {steps[0]!.status === "running" && steps[0]!.detail && (
            <small className="chat-live-detail">{steps[0]!.detail}</small>
          )}
        </span>
      </summary>
      <label>
        <input
          type="checkbox"
          checked={activity.visible}
          onChange={(e) => activity.show(e.target.checked)}
        />{" "}
        Show activity on map
      </label>
      {activity.selected !== undefined && (
        <button onClick={() => activity.select()}>
          Return to live activity
        </button>
      )}
      <ol>
        {steps.map((step) => (
          <li key={step.id}>
            <button
              type="button"
              title="Show this step on the map"
              aria-pressed={activity.selected === step.id}
              disabled={
                !step.footprint.bounds && !step.footprint.points?.length
              }
              onClick={() => activity.focus(step.id)}
            >
              {step.title} · {step.status}
            </button>
            <small>
              {[
                step.detail,
                step.footprint.meaning,
                step.side,
                step.duration === undefined
                  ? ""
                  : (step.duration / 1000).toFixed(1) + " s",
                step.bytes === undefined
                  ? ""
                  : Math.round(step.bytes / 1024) + " KiB read",
              ]
                .filter(Boolean)
                .join(" · ")}
            </small>
          </li>
        ))}
      </ol>
    </details>,
    container,
  );
}

export function MapLegendPortal({
  container,
  layers,
}: {
  container: HTMLElement | null;
  layers: LayerSnapshot[];
}) {
  const withLegends = layers.filter((l) => l.visible && l.legend.length);
  if (!withLegends.length || !container) return null;
  return createPortal(
    <details
      className="chat-map-legend"
      open
      aria-label="Map visualization legend"
    >
      <summary>
        Map legend <span>{withLegends.length}</span>
      </summary>
      <div>
        {withLegends.map((l) => (
          <section key={l.id}>
            <strong>{l.title}</strong>
            <ul>
              {l.legend.map((entry, i) => (
                <li key={i}>
                  <i style={{ background: entry.color }} />
                  <span>{entry.label}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </details>,
    container,
  );
}

function formatPropertyValue(value: unknown): string {
  if (value == null) return "Unknown";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function MapInspectorPortal({
  container,
  feature,
  onClose,
  onPinSpot,
}: {
  container: HTMLElement | null;
  feature: InspectedFeature | null;
  onClose: () => void;
  onPinSpot?: (coordinates: [number, number]) => void;
}) {
  useEffect(() => {
    if (!feature) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [feature, onClose]);

  if (!feature || !container) return null;

  const props = (feature.properties ?? {}) as Record<string, unknown>;
  const title = String(
    props.name || props.title || props.label || feature.id || "Drawn feature",
  );
  const rawTags =
    props.tags && typeof props.tags === "object" && !Array.isArray(props.tags)
      ? (props.tags as Record<string, unknown>)
      : null;
  const primaryEntries = Object.entries(props).filter(
    ([key]) => !key.startsWith("_") && key !== "tags",
  );
  const tagEntries = rawTags ? Object.entries(rawTags) : [];

  return createPortal(
    <section
      className="chat-map-inspector"
      aria-label="Inspected map feature"
    >
      <header className="chat-map-inspector-head">
        <div className="chat-map-inspector-title">
          {feature.color && (
            <i
              className="chat-map-inspector-swatch"
              style={{ background: feature.color }}
              aria-hidden="true"
            />
          )}
          <div>
            <strong>{title}</strong>
            <small>
              {feature.geometryType} · {feature.layer}
            </small>
          </div>
        </div>
        <button
          type="button"
          className="chat-map-inspector-close"
          aria-label="Close feature inspector"
          onClick={onClose}
        >
          ×
        </button>
      </header>
      <div className="chat-map-inspector-body">
        {feature.coordinates && onPinSpot && (
          <div className="chat-map-inspector-actions">
            <span className="chat-coordinates">
              {feature.coordinates[1].toFixed(5)},{" "}
              {feature.coordinates[0].toFixed(5)}
            </span>
            <button
              type="button"
              onClick={() => onPinSpot(feature.coordinates!)}
            >
              Pin to chat
            </button>
          </div>
        )}
        {primaryEntries.length > 0 && (
          <dl className="chat-map-inspector-dl">
            {primaryEntries.map(([key, value]) => (
              <div key={key}>
                <dt>{key}</dt>
                <dd>{formatPropertyValue(value)}</dd>
              </div>
            ))}
          </dl>
        )}
        {tagEntries.length > 0 && (
          <details className="chat-map-inspector-section" open>
            <summary>
              OSM tags <span>{tagEntries.length}</span>
            </summary>
            <dl className="chat-map-inspector-dl">
              {tagEntries.map(([key, value]) => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>{formatPropertyValue(value)}</dd>
                </div>
              ))}
            </dl>
          </details>
        )}
        <details className="chat-map-inspector-section">
          <summary>Provenance &amp; source evidence</summary>
          <pre tabIndex={0}>
            {JSON.stringify(
              {
                id: feature.id,
                layer: feature.layer,
                result: feature.result,
                provenance: feature.provenance,
              },
              null,
              2,
            )}
          </pre>
        </details>
      </div>
    </section>,
    container,
  );
}
