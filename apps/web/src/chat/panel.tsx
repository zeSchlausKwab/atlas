import { hasAutoScene } from "../../../../packages/scene/src/automatic";
import { hasRegion } from "../../../../packages/scene/src/regional";
import { project } from "../../../../packages/format/src/index";
import {
  worldToScreen,
  type Camera,
} from "../../../../packages/renderer/src/camera";
import type { RemoteOperations } from "../../../../packages/operations/src/index";
import type { BrowserAcquisition } from "../acquisition-client";
import { RecipePanel } from "./recipe-panel";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  ThreadPrimitive,
  MessagePrimitive,
  ComposerPrimitive,
  type ThreadMessageLike,
  type ToolCallMessagePartProps,
  type ReasoningMessagePartProps,
} from "@assistant-ui/react";
import {
  AtlasAgentSession,
  type ChatMessage,
} from "../../../../packages/chat/src/agent";
import type { WorkspaceMap } from "../../../../packages/renderer/src/workspace-map";
import type {
  AtlasReader,
  ReadEvent,
} from "../../../../packages/format/src/reader";
import { InsightsPanel } from "./insights-panel";
import { MAX_CHAT_IMAGES } from "../../../../packages/chat/src/image";
import { AttachmentPicker, type ChatAttachment } from "./attachment-picker";
import { sheetInfo } from "./spreadsheet";
import { ChatTools } from "./tools";
const duration = (ms: number) =>
  ms < 1000
    ? `${Math.round(ms)} ms`
    : ms < 60000
      ? `${(ms / 1000).toFixed(1)} s`
      : `${Math.floor(ms / 60000)} min ${Math.floor(ms / 1000) % 60} s`;
const bytes = (n: number) =>
  n < 1000
    ? n + " B"
    : n < 1e6
      ? (n / 1000).toFixed(1) + " KB"
      : (n / 1e6).toFixed(2) + " MB";
const convert = (m: ChatMessage): ThreadMessageLike => ({
  id: m.id,
  role: m.role,
  content: [
    ...(m.reasoning ? [{ type: "reasoning" as const, text: m.reasoning }] : []),
    ...(m.text ? [{ type: "text" as const, text: m.text }] : []),
    ...m.tools.map((t) => ({
      type: "tool-call" as const,
      toolCallId: t.id,
      toolName: t.name,
      argsText: t.argumentsText ?? JSON.stringify(t.args),
      args: t.args as never,
      result: t.result,
      isError: t.state === "error",
      artifact: {
        elapsedMs: t.elapsedMs,
        progress: t.progress,
        startedAt: t.startedAt,
      },
    })),
  ],
});
function Thinking({ text }: ReasoningMessagePartProps) {
  const scroll = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useEffect(() => {
    if (scroll.current && following.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [text]);
  return (
    <details className="chat-thinking" open>
      <summary>
        Thinking <small>DeepSeek</small>
      </summary>
      <div
        ref={scroll}
        className="chat-thinking-scroll"
        tabIndex={0}
        onScroll={() => {
          const el = scroll.current!;
          following.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 30;
        }}
      >
        {text}
      </div>
    </details>
  );
}
function TraceData({ title, value }: { title: string; value: unknown }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="chat-trace-data"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>{title}</summary>
      {open && <pre tabIndex={0}>{JSON.stringify(value, null, 2)}</pre>}
    </details>
  );
}
const ScreenshotContext = createContext<
  ((id: string) => string | undefined) | undefined
>(undefined);
function ToolCall({
  toolName,
  args,
  argsText,
  result,
  isError,
  artifact,
}: ToolCallMessagePartProps) {
  const screenshotLookup = useContext(ScreenshotContext);
  let input: unknown = args;
  try {
    if (argsText) input = JSON.parse(argsText);
  } catch {
    input = argsText;
  }
  const r = result as any,
    a = artifact as
      | { elapsedMs?: number; progress?: string; startedAt?: string }
      | undefined;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (result !== undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [result]);
  const elapsed =
    a?.elapsedMs ??
    (a?.startedAt ? Math.max(0, now - new Date(a.startedAt).getTime()) : 0);
  return (
    <details className={"chat-tool" + (isError ? " chat-tool-error" : "")}>
      <summary>
        <span>
          {result === undefined ? "◌" : isError ? "!" : "✓"}{" "}
          <code>{toolName}</code>
        </span>
        <small>
          {result === undefined ? "Working · " : ""}
          {duration(elapsed)}
        </small>
        {result === undefined && (
          <span className="chat-tool-progress" role="status">
            {a?.progress ?? "Preparing operation…"}
          </span>
        )}
      </summary>
      {result !== undefined && a?.progress && <p>{a.progress}</p>}
      {r?.execution && (
        <p className="chat-evidence">
          {r.execution.side === "server" ? "Server" : "This device"} ·{" "}
          {bytes(r.execution.sourceBytes ?? 0)} source reads
          {r.execution.responseBytes > 0 && (
            <> · {bytes(r.execution.responseBytes)} returned</>
          )}
        </p>
      )}
      {r?.count !== undefined && <p>{r.count.toLocaleString()} results</p>}
      {r?.error && <p role="alert">{r.error}</p>}
      {toolName === "map_screenshot" &&
        r?.captureId &&
        screenshotLookup?.(r.captureId) && (
          <img
            className="chat-map-screenshot"
            src={screenshotLookup(r.captureId)}
            alt="Map screenshot sent to Atlas"
          />
        )}
      <TraceData title="Arguments" value={input} />
      {result !== undefined && <TraceData title="Response" value={result} />}
    </details>
  );
}
function UserMessage() {
  return (
    <MessagePrimitive.Root className="chat-message chat-user">
      <span className="eyebrow">You</span>
      <MessagePrimitive.Parts />
    </MessagePrimitive.Root>
  );
}
function MarkdownText() {
  return (
    <MarkdownTextPrimitive
      className="chat-markdown"
      smooth={false}
      defer
      components={{
        img: () => null,
        a: ({ node, ...props }) => (
          <a {...props} target="_blank" rel="noopener noreferrer" />
        ),
      }}
    />
  );
}
function AssistantMessage() {
  return (
    <MessagePrimitive.Root className="chat-message chat-assistant">
      <span className="eyebrow">Atlas</span>
      <MessagePrimitive.Parts
        components={{
          Text: MarkdownText,
          Reasoning: Thinking,
          tools: { Fallback: ToolCall },
        }}
      />
    </MessagePrimitive.Root>
  );
}
const regionalPrompts = [
  [
    "Make a three-panel water postcard",
    "Create a three-panel map postcard called Ways of meeting water. Read the regional scene. Draw the mapped island in Vienna, one bridge in Bratislava and a reedbed on Neusiedler See / Fertő. Give each panel a short caption and cite its OSM ID.",
  ],
  [
    "Draw an imaginary ferry festival",
    "On the Vienna reach, imagine 80 passengers on the west passage and 40 on the east. Draw both prepared passages, use a distinct color for each, and label the scenario counts. Explain which passes under the mapped bridge and which conditions are unknown.",
  ],
  [
    "Find where the map falls silent",
    "Compare what the scene establishes about walking across the Vienna island paving, passing beneath a Bratislava bridge and paddling from a lake marina to a reedbed. Draw one piece of mapped evidence for each and name the first fact you would need to check in the field.",
  ],
] as const;
export function mountChat(
  element: HTMLElement,
  map: WorkspaceMap,
  readers: AtlasReader[],
  enabled: () => Set<string>,
  offline: () => boolean,
  onTransfer?: (event: ReadEvent) => void,
  acquisition?: BrowserAcquisition,
  remotes?: Array<RemoteOperations | undefined>,
) {
  const tools = new ChatTools(
      map,
      readers,
      enabled,
      offline,
      onTransfer,
      acquisition,
      remotes,
    ),
    agent = new AtlasAgentSession(tools);
  let dead = false;
  const root = createRoot(element);
  function Panel() {
    const state = useSyncExternalStore(agent.subscribe, agent.getSnapshot);
    const activity = useSyncExternalStore(
      tools.activity.subscribe,
      tools.activity.getSnapshot,
    );
    const layers = useSyncExternalStore(
      tools.layers.subscribe,
      tools.layers.getSnapshot,
    );
    const recipes = useSyncExternalStore(
      tools.recipes.subscribe,
      tools.recipes.getSnapshot,
    );
    const recipeRunning = recipes.some((r) => r.running);
    const [status, setStatus] = useState("Checking DeepSeek…"),
      [available, setAvailable] = useState(false);
    const [scope, setScope] = useState(
        "Name a place in your request, or explicitly ask about here.",
      ),
      [picking, setPicking] = useState(false);
    const [attachment, setAttachment] = useState<ChatAttachment>();
    const [readingFile, setReadingFile] = useState(false);
    const [pickerKey, setPickerKey] = useState(0);
    const [problem, setProblem] = useState("");
    const [serverMode, setServerMode] = useState(() => {
      try {
        return (
          tools.data.servers.some(Boolean) &&
          localStorage.getItem("atlas.chat.serverTools") === "true"
        );
      } catch {
        return false;
      }
    });
    const showRegionalPrompts =
      !serverMode && readers.some((r) => hasRegion(r.index.manifest));
    const [executionReady, setExecutionReady] = useState(!serverMode);
    const [serverIndex, setServerIndex] = useState(tools.data.serverIndex);
    const showAutomaticPrompt = (
      serverMode ? [readers[serverIndex]!] : readers
    ).some((r) => r && hasAutoScene(r.index.manifest));
    const [changingMode, setChangingMode] = useState(false);
    const modeAbort = useRef<AbortController | null>(null);
    const executionLabel = changingMode
      ? "Connecting map tools…"
      : !executionReady
        ? "Map tools unavailable"
        : serverMode
          ? "Tools on server"
          : "Tools on this device";
    const changeMode = async (checked: boolean, index = serverIndex) => {
      modeAbort.current?.abort();
      const controller = new AbortController();
      modeAbort.current = controller;
      setChangingMode(true);
      setServerMode(checked);
      setExecutionReady(false);
      setProblem("");
      try {
        await tools.configure(
          checked ? "server" : "device",
          index,
          controller.signal,
        );
        setServerMode(checked);
        setServerIndex(index);
        setExecutionReady(true);
        try {
          localStorage.setItem("atlas.chat.serverTools", String(checked));
        } catch {
          /* Storage is optional. */
        }
      } catch (error) {
        if (!controller.signal.aborted) setProblem(String(error));
      } finally {
        if (!controller.signal.aborted) setChangingMode(false);
      }
    };
    useEffect(() => {
      try {
        if (
          localStorage.getItem("atlas.chat.serverTools") === "true" &&
          tools.data.servers.some(Boolean)
        )
          void changeMode(true);
      } catch {
        /* Storage is optional. */
      }
      return () => modeAbort.current?.abort();
    }, []);
    const [inspecting, setInspecting] = useState(false);
    const [dataBytes, setDataBytes] = useState(0);
    const byteBaseline = useRef(tools.sourceBytes);
    const areaDetails = useRef<HTMLDetailsElement>(null);
    useEffect(() => {
      const abort = new AbortController();
      fetch("/api/chat/status", { signal: abort.signal, cache: "no-store" })
        .then(async (r) => {
          if (!r.ok)
            throw new Error(
              "Run the local client server to enable the inference proxy.",
            );
          const s = await r.json();
          setAvailable(s.available);
          setStatus(
            s.available
              ? "DeepSeek Flash"
              : "Set DS_API_KEY in the client server environment, then restart.",
          );
        })
        .catch((e) => {
          if (!abort.signal.aborted) setStatus(e.message);
        });
      return () => abort.abort();
    }, []);
    useEffect(() => {
      setDataBytes(tools.sourceBytes - byteBaseline.current);
    }, [state]);
    const sendMessage = async (text: string) => {
      if (
        !text.trim() ||
        readingFile ||
        state.running ||
        recipeRunning ||
        changingMode ||
        !executionReady
      )
        return;
      if (!attachment) {
        await agent.send(text);
        return;
      }
      if ("dataUrl" in attachment) {
        if (tools.images.size >= MAX_CHAT_IMAGES) {
          setProblem("Start a new chat to attach another image.");
          return;
        }
        const { dataUrl, pixels, ...info } = attachment;
        tools.attachImage(info, pixels);
        setAttachment(undefined);
        setPickerKey((v) => v + 1);
        setProblem("");
        await agent.send(
          text + "\n\nAttached image (data): " + JSON.stringify(info),
          text +
            "\n\n📎 " +
            info.name +
            " · " +
            info.width +
            " × " +
            info.height,
          dataUrl,
        );
        return;
      }
      if (tools.sheets.size >= 8) {
        setProblem("Start a new chat to attach more than eight worksheets.");
        return;
      }
      tools.attach(attachment);
      setAttachment(undefined);
      setPickerKey((v) => v + 1);
      setProblem("");
      await agent.send(
        text +
          "\n\nAttached worksheet (data): " +
          JSON.stringify(sheetInfo(attachment)),
        text +
          "\n\n📎 " +
          attachment.name +
          " · " +
          attachment.sheet +
          " · " +
          attachment.rows.length +
          " rows",
      );
    };
    const runtime = useExternalStoreRuntime<ChatMessage>({
      messages: state.messages,
      convertMessage: convert,
      isRunning: state.running,
      isDisabled:
        readingFile ||
        !available ||
        recipeRunning ||
        changingMode ||
        !executionReady,
      onNew: async (message) => {
        if (recipeRunning || changingMode || !executionReady) return;
        const text = message.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n");
        await sendMessage(text);
      },
      onCancel: async () => agent.cancel(),
    });
    const select = (b: [number, number, number, number]) => {
      tools.selectedBounds = b;
      setScope(b.map((v) => v.toFixed(4)).join(", "));
      setProblem("");
      if (areaDetails.current) areaDetails.current.open = false;
    };
    const pick = () => {
      const points: Array<[number, number]> = [];
      setPicking(true);
      setProblem("");
      map.beginPicking(
        "chat",
        (point) => {
          points.push(point);
          if (points.length === 2) {
            const a = points[0]!,
              b = points[1]!;
            select([
              Math.min(a[0], b[0]),
              Math.min(a[1], b[1]),
              Math.max(a[0], b[0]),
              Math.max(a[1], b[1]),
            ]);
            map.endPicking("chat");
            setPicking(false);
          }
        },
        () => setPicking(false),
        "Chat area: click two opposite corners. Space picks the map center; Escape cancels.",
      );
      map.canvas.focus({ preventScroll: true });
    };
    useEffect(() => {
      const b = tools.selectedBounds;
      const id = "chat-area";
      if (!b) return;
      const ring = [
        [b[0], b[1]],
        [b[2], b[1]],
        [b[2], b[3]],
        [b[0], b[3]],
        [b[0], b[1]],
      ];
      // The selection is a separate removable overlay, never a dataset mutation.
      const remove = map.overlays.add({
        id,
        order: 47,
        draw: (frame) => {
          const camera = frame.camera,
            ctx = frame.ctx;
          // Selection drawing uses the same projection as result layers.
          const points = ring.map((p) => screenPoint(p, camera));
          ctx.beginPath();
          points.forEach(([x, y], i) =>
            i ? ctx.lineTo(x, y) : ctx.moveTo(x, y),
          );
          ctx.closePath();
          ctx.strokeStyle = "#345d48";
          ctx.lineWidth = 2;
          ctx.setLineDash([5, 5]);
          ctx.stroke();
        },
      });
      map.invalidate();
      return () => {
        remove();
        map.invalidate();
      };
    }, [scope]);
    const testArea = () => {
      const b: [number, number, number, number] = [
        16.368, 48.198, 16.392, 48.218,
      ];
      select(b);
      tools.layers.fitBounds(b);
    };
    const safely = (fn: () => void) => {
      try {
        fn();
        setProblem("");
      } catch (e) {
        setProblem(String(e));
      }
    };
    const clear = async () => {
      setInspecting(false);
      setAttachment(undefined);
      setPickerKey((v) => v + 1);
      setReadingFile(false);
      agent.clear();
      await tools.clear(new AbortController().signal);
      byteBaseline.current = tools.sourceBytes;
      setDataBytes(0);
    };
    const exportJson = () =>
      safely(() => {
        const dump = agent.exportConversation({
          model: { provider: "DeepSeek", model: "deepseek-flash" },
          activity,
          camera: map.camera,
          insights: tools.insights.getSnapshot(),
          recipes: tools.recipes.getSnapshot(),
          layers: tools.layers.getSnapshot(),
          sourceBytes: tools.sourceBytes - byteBaseline.current,
        });
        const url = URL.createObjectURL(
          new Blob([JSON.stringify(dump, null, 2)], {
            type: "application/json",
          }),
        );
        const a = document.createElement("a");
        a.href = url;
        a.download = `atlas-chat-${dump.exportedAt.replace(/[:.]/g, "-")}.json`;
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
    return (
      <AssistantRuntimeProvider runtime={runtime}>
        {activity.length > 0 &&
          map.canvas.parentElement &&
          createPortal(
            <details className="chat-map-activity" aria-label="Map activity">
              <summary data-working={activity[0]!.status === "running"}>
                <strong>Map activity</strong>{" "}
                <span role="status">
                  {activity[0]!.title} · {activity[0]!.status}
                  {activity[0]!.status === "running" && activity[0]!.detail && (
                    <small className="chat-live-detail">{activity[0]!.detail}</small>
                  )}
                </span>
              </summary>
              <label>
                <input
                  type="checkbox"
                  checked={tools.activity.visible}
                  onChange={(e) => tools.activity.show(e.target.checked)}
                />{" "}
                Show activity on map
              </label>
              {tools.activity.selected !== undefined && (
                <button onClick={() => tools.activity.select()}>
                  Return to live activity
                </button>
              )}
              <ol>
                {activity.map((step) => (
                  <li key={step.id}>
                    <button
                      type="button"
                      title="Show this step on the map"
                      aria-pressed={tools.activity.selected === step.id}
                      disabled={
                        !step.footprint.bounds && !step.footprint.points?.length
                      }
                      onClick={() => tools.activity.focus(step.id)}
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
            map.canvas.parentElement,
          )}
        {layers.some((l) => l.legend.length) &&
          map.canvas.parentElement &&
          createPortal(
            <details
              className="chat-map-legend"
              open
              aria-label="Map visualization legend"
            >
              <summary>
                Map legend{" "}
                <span>{layers.filter((l) => l.legend.length).length}</span>
              </summary>
              <div>
                {layers
                  .filter((l) => l.legend.length)
                  .map((l) => (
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
            map.canvas.parentElement,
          )}
        <div className="chat-heading">
          <h2>Ask the map.</h2>
          <div className="chat-status">
            <span className="chat-device">● {executionLabel}</span>
            <span>{status}</span>
          </div>
        </div>
        <details className="chat-scope" ref={areaDetails}>
          <summary>
            Reference area{" "}
            <span>
              {tools.selectedBounds ? "Pinned for ‘here’" : "From your request"}
            </span>
          </summary>
          <div className="chat-row">
            <strong>Optional rectangle</strong>
            <button
              disabled={state.running || recipeRunning || changingMode}
              onClick={() => {
                tools.selectedBounds = undefined;
                setScope(
                  "Name a place in your request, or explicitly ask about here.",
                );
              }}
            >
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
            <button
              disabled={state.running || recipeRunning || changingMode}
              onClick={pick}
            >
              Draw rectangle
            </button>
            <button
              disabled={state.running || recipeRunning || changingMode}
              onClick={() => select(map.viewBounds())}
            >
              Pin visible area
            </button>
          </div>
          {readers.some(
            (r) =>
              r.index.manifest.bounds[0] < 16.38 &&
              r.index.manifest.bounds[2] > 16.38,
          ) && (
            <button
              className="chat-example-area"
              disabled={state.running || recipeRunning || changingMode}
              onClick={testArea}
            >
              Use Vienna test area ↗
            </button>
          )}
        </details>
        <ThreadPrimitive.Root className="chat-thread">
          <ThreadPrimitive.Viewport className="chat-viewport">
            {!state.messages.length && showAutomaticPrompt && (
              <div className="chat-welcome">
                <button
                  disabled={!available || changingMode || !executionReady}
                  onClick={() =>
                    void sendMessage(
                      "Find a named island with mapped water evidence anywhere in this archive using scene_find. Choose one, draw the island and the water it touches, cite their OSM IDs, and explain what the geometry establishes.",
                    )
                  }
                >
                  Discover an island and its water ↗
                </button>
              </div>
            )}
            {!state.messages.length && showRegionalPrompts && (
              <div className="chat-welcome">
                <p className="eyebrow">TRY A QUESTION</p>
                {regionalPrompts.map(([title, prompt]) => (
                  <button
                    key={title}
                    disabled={!available || changingMode || !executionReady}
                    onClick={() => void sendMessage(prompt)}
                  >
                    {title} <span>↗</span>
                  </button>
                ))}
              </div>
            )}
            {!state.messages.length && !showRegionalPrompts && (
              <div className="chat-welcome">
                <p className="eyebrow">TRY A QUESTION</p>
                <button
                  disabled={!available || changingMode || !executionReady}
                  onClick={() =>
                    void sendMessage(
                      "Find all mapped park benches inside Stadtpark in Vienna, excluding Stadtpark-Kinderpark, regardless of my current view. Resolve its mapped park boundary first; ask me if the place is ambiguous. Show the park and benches and report coverage.",
                    )
                  }
                >
                  Benches in Stadtpark, from anywhere <span>↗</span>
                </button>
                <button
                  disabled={!available || changingMode || !executionReady}
                  onClick={() =>
                    void sendMessage(
                      "In the analysis area, count buildings with known or estimated height at least 20 metres. Report unknown heights separately and highlight the tall buildings. Use the same cached workspace for the analysis.",
                    )
                  }
                >
                  Count & highlight tall buildings <span>↗</span>
                </button>
                <button
                  disabled={!available || changingMode || !executionReady}
                  onClick={() =>
                    void sendMessage(
                      "Find Handelskai 300 and Kaiserstraße in Vienna. Show the address candidates and draw a walking route between them if both are unambiguous.",
                    )
                  }
                >
                  Walk across the two maps <span>↗</span>
                </button>
                <button
                  disabled={!available || changingMode || !executionReady}
                  onClick={() =>
                    void sendMessage(
                      "Color the buildings in the analysis area by height: under 10 m, 10–20 m, 20–30 m, and 30 m or more; unknown heights in gray. Add a legend with counts and units. Label only the five tallest buildings with their heights and distinguish estimates. Reuse the cached workspace.",
                    )
                  }
                >
                  Paint the skyline <span>↗</span>
                </button>
                <button
                  disabled={!available || changingMode || !executionReady}
                  onClick={() =>
                    void sendMessage(
                      "In this analysis area, prepare water and buildings with geometry. Make a 100-metre water buffer, union it, and select buildings that intersect it. Show the water and selected buildings with a legend. Report retained counts and clarify this is proximity, not flood risk.",
                    )
                  }
                >
                  Buildings near water <span>↗</span>
                </button>
                <button
                  disabled={!available || changingMode || !executionReady}
                  onClick={() =>
                    void sendMessage(
                      "Measure the retained road and railway features in this analysis area after clipping them to its bounds. Compare their length distributions in linked histograms in metres. Explain that OSM ways and parallel tracks are separate features, not necessarily whole named streets or rail lines.",
                    )
                  }
                >
                  Roads & rails, measured <span>↗</span>
                </button>
                <button
                  disabled={!available || changingMode || !executionReady}
                  onClick={() =>
                    void sendMessage(
                      "What kinds of map data can you use here, and which operations can run from cached data on this device?",
                    )
                  }
                >
                  What does this map know? <span>↗</span>
                </button>
              </div>
            )}
            <ScreenshotContext.Provider value={(id) => tools.screenshotPixels(id)}>
              <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }} />
            </ScreenshotContext.Provider>
            <InsightsPanel insights={tools.insights} />
            <RecipePanel
              recipes={tools.recipes}
              disabled={state.running || recipeRunning || changingMode}
            />
            {state.running && (
              <p className="chat-working" role="status">
                {state.messages
                  .flatMap((m) => m.tools)
                  .slice()
                  .reverse()
                  .find((t) => t.state === "running")?.progress ??
                  "Working with your map…"}
              </p>
            )}
          </ThreadPrimitive.Viewport>
          {(state.error || problem) && (
            <p className="chat-error" role="alert">
              {state.error || problem}
            </p>
          )}
          <div className="chat-execution">
            <label>
              <input
                type="checkbox"
                checked={serverMode}
                disabled={
                  state.running ||
                  recipeRunning ||
                  changingMode ||
                  !tools.data.servers.some(Boolean)
                }
                onChange={(e) => void changeMode(e.currentTarget.checked)}
                aria-describedby="chat-execution-help"
              />
              Run tools on server
            </label>
            {serverMode && readers.length > 1 && (
              <label className="chat-server-map">
                Server map
                <select
                  value={serverIndex}
                  disabled={state.running || recipeRunning || changingMode}
                  onChange={(e) =>
                    void changeMode(true, Number(e.currentTarget.value))
                  }
                >
                  {readers.map(
                    (reader, index) =>
                      tools.data.servers[index] && (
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
                  : !tools.data.servers.some(Boolean)
                    ? "Open a hosted map to use server tools."
                    : serverMode
                      ? `Queries and preparation run on ${readers[serverIndex]!.index.manifest.name}. Results stay there for follow-ups; server limits apply. Drawing and custom code stay on this device.`
                      : "Tools use the selected maps on this device. Check to prepare and query data on a host."}
            </small>
            {!executionReady && !changingMode && (
              <button type="button" onClick={() => void changeMode(serverMode)}>
                Retry server connection
              </button>
            )}
          </div>
          <ComposerPrimitive.Root className="chat-composer">
            <AttachmentPicker
              key={pickerKey}
              disabled={state.running || recipeRunning || changingMode}
              changed={setAttachment}
              busy={setReadingFile}
            />
            <ComposerPrimitive.Input
              aria-label="Message Atlas"
              placeholder={attachment && "dataUrl" in attachment ? "Ask about this image or trace it onto the map…" : "Ask about a place or this view…"}
              rows={2}
            />
            <div className="chat-row">
              <small>{executionLabel} · model inference online</small>
              {state.running ? (
                <ComposerPrimitive.Cancel aria-label="Stop reply">
                  Stop
                </ComposerPrimitive.Cancel>
              ) : (
                <ComposerPrimitive.Send aria-label="Send message">
                  Send ↗
                </ComposerPrimitive.Send>
              )}
            </div>
          </ComposerPrimitive.Root>
        </ThreadPrimitive.Root>
        <div className="chat-metrics" aria-label="Chat measurements">
          <span>
            <b>{bytes(dataBytes)}</b> device source reads
          </span>
          <span>
            <b>{state.rounds}</b> model rounds
          </span>
          <span>
            <b>{state.tokens.toLocaleString()}</b> model tokens
          </span>
          <span>
            <b>{(state.elapsedMs / 1000).toFixed(1)} s</b> last reply
          </span>
        </div>
        <details className="chat-layer-list">
          <summary>
            Drawings <span>{layers.length}</span>
          </summary>
          <div className="chat-row">
            <button
              disabled={!layers.length}
              onClick={() => {
                if (inspecting) {
                  map.endPicking("chat-inspect");
                  setInspecting(false);
                  return;
                }
                setInspecting(true);
                map.beginPicking(
                  "chat-inspect",
                  (point) => {
                    const value = tools.layers.inspect(point);
                    tools.insights.inspect(value);
                    if (value) {
                      map.endPicking("chat-inspect");
                      setInspecting(false);
                    }
                  },
                  () => setInspecting(false),
                  "Inspect a colored chat drawing. Click a feature; Escape cancels.",
                );
              }}
            >
              {inspecting ? "Cancel inspection" : "Inspect drawings"}
            </button>
            <strong>
              Drawings <span className="quiet">{layers.length}</span>
            </strong>
            <button
              disabled={!layers.length || state.running}
              onClick={() =>
                safely(() => {
                  tools.layers.undo();
                })
              }
            >
              Undo last
            </button>
          </div>
          {layers.map((l) => (
            <div className="chat-layer" key={l.id}>
              <i style={{ background: l.color }} />
              <button onClick={() => safely(() => tools.layers.fit(l.id))}>
                {l.title}
                <small>
                  {l.count.toLocaleString()} objects · fit to map ↗
                </small>
              </button>
              <button
                aria-label={"Remove " + l.title}
                disabled={state.running || recipeRunning || changingMode}
                onClick={() =>
                  safely(() => {
                    tools.layers.undo(l.id);
                  })
                }
              >
                ×
              </button>
            </div>
          ))}
        </details>
        <div className="chat-footer">
          <span>
            {serverMode
              ? "Server results expire after 30 minutes of inactivity; workspaces last up to 30 minutes."
              : "Cached results stay until you start a new chat."}
          </span>
          <button
            disabled={!state.messages.length}
            onClick={exportJson}
            title="Download messages, reasoning, tool traces, timings, map context and drawings"
          >
            Export JSON ↓
          </button>
          <button
            disabled={state.running || recipeRunning || changingMode}
            onClick={() => void clear().catch((e) => setProblem(String(e)))}
          >
            New chat
          </button>
        </div>
      </AssistantRuntimeProvider>
    );
  }
  root.render(<Panel />);
  return {
    destroy() {
      if (dead) return;
      dead = true;
      agent.destroy();
      root.unmount();
      tools.destroy();
    },
    cancel() {
      agent.cancel();
    },
  };
}
function screenPoint(p: number[], camera: Camera) {
  return worldToScreen(project(p[0]!, p[1]!), camera);
}
