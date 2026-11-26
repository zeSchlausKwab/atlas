import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import {
  AtlasAgentSession,
  type ChatMessage,
} from "../../../../packages/chat/src/agent";
import { MAX_CHAT_IMAGES } from "../../../../packages/chat/src/image";
import { project } from "../../../../packages/format/src/index";
import type {
  AtlasReader,
  ReadEvent,
} from "../../../../packages/format/src/reader";
import type { RemoteOperations } from "../../../../packages/operations/src/index";
import {
  worldToScreen,
  type Camera,
} from "../../../../packages/renderer/src/camera";
import type { WorkspaceMap } from "../../../../packages/renderer/src/workspace-map";
import { hasAutoScene } from "../../../../packages/scene/src/automatic";
import { hasRegion } from "../../../../packages/scene/src/regional";
import type { BrowserAcquisition } from "../acquisition-client";
import { AttachmentPicker, type ChatAttachment } from "./attachment-picker";
import { InsightsPanel } from "./insights-panel";
import {
  DrawingsList,
  ExecutionControls,
  ScopeControls,
} from "./panel-controls";
import {
  AssistantMessage,
  convertMessage,
  formatBytes,
  ProviderContext,
  ScreenshotContext,
  UserMessage,
} from "./panel-messages";
import { MapActivityPortal, MapLegendPortal } from "./panel-overlays";
import { WelcomePrompts } from "./panel-prompts";
import { RecipePanel } from "./recipe-panel";
import { sheetInfo } from "./spreadsheet";
import { ChatTools } from "./tools";

function screenPoint(p: number[], camera: Camera) {
  return worldToScreen(project(p[0]!, p[1]!), camera);
}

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
  );
  const agent = new AtlasAgentSession(tools);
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
    const [status, setStatus] = useState("Checking model proxy…");
    const [modelInfo, setModelInfo] = useState({
      provider: "DeepSeek",
      model: "deepseek-flash",
    });
    const [available, setAvailable] = useState(false);
    const [scope, setScope] = useState(
      "Name a place in your request, or explicitly ask about here.",
    );
    const [picking, setPicking] = useState(false);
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
          const s = (await r.json()) as {
            available?: boolean;
            model?: string;
            provider?: string;
          };
          const provider = s.provider || "Model";
          const model = s.model || "deepseek-flash";
          setModelInfo({ provider, model });
          setAvailable(Boolean(s.available));
          setStatus(
            s.available
              ? `${provider} · ${model}`
              : "Set ATLAS_CHAT_API_KEY (or DS_API_KEY) in the client server environment, then restart.",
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
      convertMessage,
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
            const a = points[0]!;
            const b = points[1]!;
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
        id: "chat-area",
        order: 47,
        draw: (frame) => {
          const camera = frame.camera;
          const ctx = frame.ctx;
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
          model: modelInfo,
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

    const controlsBusy = state.running || recipeRunning || changingMode;
    const showViennaTestArea = readers.some(
      (r) =>
        r.index.manifest.bounds[0] < 16.38 && r.index.manifest.bounds[2] > 16.38,
    );

    return (
      <AssistantRuntimeProvider runtime={runtime}>
        <MapActivityPortal
          container={map.canvas.parentElement}
          steps={activity}
          activity={tools.activity}
        />
        <MapLegendPortal container={map.canvas.parentElement} layers={layers} />
        <div className="chat-heading">
          <h2>Ask the map.</h2>
          <div className="chat-status">
            <span className="chat-device">● {executionLabel}</span>
            <span>{status}</span>
          </div>
        </div>
        <ScopeControls
          areaDetails={areaDetails}
          disabled={controlsBusy}
          hasPinnedBounds={Boolean(tools.selectedBounds)}
          picking={picking}
          scope={scope}
          showViennaTestArea={showViennaTestArea}
          onClear={() => {
            tools.selectedBounds = undefined;
            setScope(
              "Name a place in your request, or explicitly ask about here.",
            );
          }}
          onPick={pick}
          onPinVisible={() => select(map.viewBounds())}
          onTestArea={testArea}
        />
        <ThreadPrimitive.Root className="chat-thread">
          <ThreadPrimitive.Viewport className="chat-viewport">
            {!state.messages.length && (
              <WelcomePrompts
                disabled={!available || changingMode || !executionReady}
                showAutomaticPrompt={showAutomaticPrompt}
                showRegionalPrompts={showRegionalPrompts}
                onSelect={(prompt) => void sendMessage(prompt)}
              />
            )}
            <ProviderContext.Provider value={modelInfo.provider}>
              <ScreenshotContext.Provider
                value={(id) => tools.screenshotPixels(id)}
              >
                <ThreadPrimitive.Messages
                  components={{ UserMessage, AssistantMessage }}
                />
              </ScreenshotContext.Provider>
            </ProviderContext.Provider>
            <InsightsPanel insights={tools.insights} />
            <RecipePanel recipes={tools.recipes} disabled={controlsBusy} />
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
          <ExecutionControls
            readers={readers}
            servers={tools.data.servers}
            serverMode={serverMode}
            serverIndex={serverIndex}
            executionReady={executionReady}
            changingMode={changingMode}
            disabled={controlsBusy}
            onChangeMode={(checked, index) => void changeMode(checked, index)}
          />
          <ComposerPrimitive.Root className="chat-composer">
            <AttachmentPicker
              key={pickerKey}
              disabled={controlsBusy}
              changed={setAttachment}
              busy={setReadingFile}
            />
            <ComposerPrimitive.Input
              aria-label="Message Atlas"
              placeholder={
                attachment && "dataUrl" in attachment
                  ? "Ask about this image or trace it onto the map…"
                  : "Ask about a place or this view…"
              }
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
            <b>{formatBytes(dataBytes)}</b> device source reads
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
        <DrawingsList
          layers={layers}
          inspecting={inspecting}
          running={state.running}
          disabled={controlsBusy}
          onToggleInspect={() => {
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
          onUndoLast={() => safely(() => tools.layers.undo())}
          onFitLayer={(id) => safely(() => tools.layers.fit(id))}
          onRemoveLayer={(id) => safely(() => tools.layers.undo(id))}
        />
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
            disabled={controlsBusy}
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
