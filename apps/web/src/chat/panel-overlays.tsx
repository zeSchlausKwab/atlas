import { createPortal } from "react-dom";
import type { ActivityStep, ChatActivity } from "./activity";
import type { ChatLayers } from "./layers";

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
  const withLegends = layers.filter((l) => l.legend.length);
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
