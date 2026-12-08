import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createRoot } from "react-dom/client";
import {
  AtlasAgentSession,
  type ChatMessage,
  type ChatState,
} from "../../../../packages/chat/src/agent";
import { MAX_CHAT_IMAGES } from "../../../../packages/chat/src/image";
import { project, unproject } from "../../../../packages/format/src/index";
import type {
  AtlasReader,
  ReadEvent,
} from "../../../../packages/format/src/reader";
import type { RemoteOperations } from "../../../../packages/operations/src/index";
import {
  screenToWorld,
  worldToScreen,
  type Camera,
} from "../../../../packages/renderer/src/camera";
import type { WorkspaceMap } from "../../../../packages/renderer/src/workspace-map";
import { hasAutoScene } from "../../../../packages/scene/src/automatic";
import { hasRegion } from "../../../../packages/scene/src/regional";
import type { BrowserAcquisition } from "../acquisition-client";
import { AttachmentPicker, type ChatAttachment } from "./attachment-picker";
import { InsightsPanel } from "./insights-panel";
import type { InspectedFeature } from "./layers";
import {
  DrawingsList,
  ROUND_BUDGET_PRESETS,
  SettingsPopover,
  SpatialPickBar,
  SpatialScopeChip,
  SpatialScopeToolbar,
  type PickMode,
  type RoundPresetId,
} from "./panel-controls";
import {
  AssistantMessage,
  convertMessage,
  ExportContext,
  ProviderContext,
  ScreenshotContext,
  UserMessage,
} from "./panel-messages";
import {
  MapActivityPortal,
  MapInspectorPortal,
  MapLegendPortal,
} from "./panel-overlays";
import { WelcomePrompts } from "./panel-prompts";
import { RecipePanel } from "./recipe-panel";
import { sheetInfo } from "./spreadsheet";
import type { PinnedScope } from "./tool-context";
import {
  serializeFeaturesForExport,
  triggerBrowserDownload,
  type ExportFormat,
  type MapAppearanceController,
} from "./tool-handlers";
import { ChatTools } from "./tools";

const ROUND_PRESET_STORAGE_KEY = "atlas.chat.roundPreset";

type ExtendedChatState = ChatState & {
  pausedAtLimit?: { roundsUsed: number; maxRounds: number };
};

type ExtendedAgentSession = AtlasAgentSession & {
  setMaxRounds?: (n: number) => void;
  continueTurn?: (extraRounds?: number) => Promise<void>;
};

function screenPoint(p: [number, number], camera: Camera) {
  return worldToScreen(project(p[0], p[1]), camera);
}

function readStoredRoundPreset(): RoundPresetId {
  try {
    const raw = localStorage.getItem(ROUND_PRESET_STORAGE_KEY);
    if (raw === "fast" || raw === "standard" || raw === "deep") return raw;
  } catch {
    /* Storage is optional. */
  }
  return "standard";
}

function roundsForPreset(preset: RoundPresetId): number {
  return (
    ROUND_BUDGET_PRESETS.find((p) => p.id === preset)?.rounds ?? 32
  );
}

function applyAgentMaxRounds(agent: ExtendedAgentSession, rounds: number) {
  if (typeof agent.setMaxRounds === "function") {
    agent.setMaxRounds(rounds);
  } else {
    (agent as unknown as { maxRounds: number }).maxRounds = rounds;
  }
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
  appearance?: MapAppearanceController,
) {
  const initialPreset = readStoredRoundPreset();
  const initialMaxRounds = roundsForPreset(initialPreset);
  const tools = new ChatTools(
    map,
    readers,
    enabled,
    offline,
    onTransfer,
    acquisition,
    remotes,
    appearance,
  );
  const agent: ExtendedAgentSession = new AtlasAgentSession(tools, undefined, {
    maxRounds: initialMaxRounds,
  });
  let dead = false;
  const root = createRoot(element);

  function Panel() {
    const state = useSyncExternalStore(
      agent.subscribe,
      agent.getSnapshot,
    ) as ExtendedChatState;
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
    const [roundPreset, setRoundPreset] =
      useState<RoundPresetId>(initialPreset);
    const maxRounds = roundsForPreset(roundPreset);
    const [pinnedScope, setPinnedScope] = useState<PinnedScope | undefined>(
      undefined,
    );
    const [pickMode, setPickMode] = useState<PickMode>(null);
    const [draftPoints, setDraftPoints] = useState<Array<[number, number]>>([]);
    const draftRef = useRef<Array<[number, number]>>([]);
    const [inspected, setInspected] = useState<InspectedFeature | null>(null);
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

    const changeRoundPreset = (next: RoundPresetId) => {
      setRoundPreset(next);
      const nextRounds = roundsForPreset(next);
      applyAgentMaxRounds(agent, nextRounds);
      try {
        localStorage.setItem(ROUND_PRESET_STORAGE_KEY, next);
      } catch {
        /* Storage is optional. */
      }
    };

    const [dataBytes, setDataBytes] = useState(0);
    const byteBaseline = useRef(tools.sourceBytes);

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

    // Clear inspected feature card automatically if its layer is removed or hidden.
    useEffect(() => {
      setInspected((prev) => {
        if (!prev?.layerId) return prev;
        const match = layers.find((l) => l.id === prev.layerId && l.visible);
        return match ? prev : null;
      });
    }, [layers]);

    // Direct click-to-inspect on any visible AI-drawn feature without blocking pan/drag or active picking.
    useEffect(() => {
      const canvas = map.canvas;
      let track:
        | { id: number; startX: number; startY: number; moved: boolean }
        | undefined;

      const onDown = (event: PointerEvent) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          canvas.classList.contains("picking")
        ) {
          track = undefined;
          return;
        }
        track = {
          id: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          moved: false,
        };
      };

      const onMove = (event: PointerEvent) => {
        if (!track || track.id !== event.pointerId) return;
        if (
          Math.hypot(
            event.clientX - track.startX,
            event.clientY - track.startY,
          ) > 5
        ) {
          track.moved = true;
        }
      };

      const onUp = (event: PointerEvent) => {
        const current = track;
        track = undefined;
        if (!current || current.id !== event.pointerId || current.moved) return;
        if (canvas.classList.contains("picking")) return;
        if (!tools.layers.getSnapshot().some((l) => l.visible)) return;
        const rect = canvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        const lonLat = unproject(...screenToWorld([x, y], map.camera)) as [
          number,
          number,
        ];
        const hit = tools.layers.inspectScreen(x, y, lonLat);
        if (hit) setInspected(hit);
      };

      const onCancel = () => {
        track = undefined;
      };

      canvas.addEventListener("pointerdown", onDown);
      canvas.addEventListener("pointermove", onMove);
      canvas.addEventListener("pointerup", onUp);
      canvas.addEventListener("pointercancel", onCancel);
      return () => {
        canvas.removeEventListener("pointerdown", onDown);
        canvas.removeEventListener("pointermove", onMove);
        canvas.removeEventListener("pointerup", onUp);
        canvas.removeEventListener("pointercancel", onCancel);
      };
    }, []);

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

    const applyScope = useCallback((next?: PinnedScope) => {
      tools.setPinnedScope(next);
      setPinnedScope(next);
      setProblem("");
    }, []);

    const stopSpatialPicking = useCallback(() => {
      map.endPicking("chat");
      draftRef.current = [];
      setDraftPoints([]);
      setPickMode(null);
    }, []);

    const finishPolygon = useCallback(() => {
      const pts = draftRef.current;
      if (pts.length < 3) {
        setProblem("Click at least 3 points to finish a polygon.");
        return;
      }
      const ring: Array<[number, number]> = [...pts, pts[0]!];
      map.endPicking("chat");
      draftRef.current = [];
      setDraftPoints([]);
      setPickMode(null);
      applyScope({ kind: "polygon", rings: [ring] });
    }, [applyScope]);

    // Double-click completes polygon drawing without triggering map zoom.
    useEffect(() => {
      if (pickMode !== "polygon") return;
      const canvas = map.canvas;
      const onDblClick = (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        if (draftRef.current.length >= 3) {
          finishPolygon();
        }
      };
      canvas.addEventListener("dblclick", onDblClick, { capture: true });
      return () => {
        canvas.removeEventListener("dblclick", onDblClick, { capture: true });
      };
    }, [pickMode, finishPolygon]);

    const startPickPin = () => {
      if (pickMode === "pin") {
        stopSpatialPicking();
        return;
      }
      draftRef.current = [];
      setDraftPoints([]);
      setPickMode("pin");
      setProblem("");
      map.beginPicking(
        "chat",
        (point) => {
          applyScope({ kind: "point", coordinates: point });
          map.endPicking("chat");
          draftRef.current = [];
          setDraftPoints([]);
          setPickMode(null);
        },
        () => {
          draftRef.current = [];
          setDraftPoints([]);
          setPickMode(null);
        },
        "Ask about a spot: click anywhere on the map to drop a pin. Space picks center; Escape cancels.",
      );
      map.canvas.focus({ preventScroll: true });
    };

    const startPickBbox = () => {
      if (pickMode === "bbox") {
        stopSpatialPicking();
        return;
      }
      draftRef.current = [];
      setDraftPoints([]);
      setPickMode("bbox");
      setProblem("");
      map.beginPicking(
        "chat",
        (point) => {
          const pts = [...draftRef.current, point];
          draftRef.current = pts;
          setDraftPoints(pts);
          if (pts.length >= 2) {
            const a = pts[0]!;
            const b = pts[1]!;
            applyScope({
              kind: "bbox",
              bounds: [
                Math.min(a[0], b[0]),
                Math.min(a[1], b[1]),
                Math.max(a[0], b[0]),
                Math.max(a[1], b[1]),
              ],
            });
            map.endPicking("chat");
            draftRef.current = [];
            setDraftPoints([]);
            setPickMode(null);
          }
        },
        () => {
          draftRef.current = [];
          setDraftPoints([]);
          setPickMode(null);
        },
        "Chat rectangle: click two opposite corners. Space picks center; Escape cancels.",
      );
      map.canvas.focus({ preventScroll: true });
    };

    const startPickPolygon = () => {
      if (pickMode === "polygon") {
        stopSpatialPicking();
        return;
      }
      draftRef.current = [];
      setDraftPoints([]);
      setPickMode("polygon");
      setProblem("");
      map.beginPicking(
        "chat",
        (point) => {
          const prev = draftRef.current.at(-1);
          // Avoid adding duplicate vertex on the second click of a double-click finish.
          if (prev) {
            const a = screenPoint(prev, map.camera);
            const b = screenPoint(point, map.camera);
            if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 4) return;
          }
          const next = [...draftRef.current, point];
          draftRef.current = next;
          setDraftPoints(next);
          setProblem("");
        },
        () => {
          draftRef.current = [];
          setDraftPoints([]);
          setPickMode(null);
        },
        "Draw polygon: click vertices, then double-click or press Enter/Finish. Escape cancels.",
        () => finishPolygon(),
      );
      map.canvas.focus({ preventScroll: true });
    };

    const undoDraftVertex = () => {
      if (!draftRef.current.length) return;
      const next = draftRef.current.slice(0, -1);
      draftRef.current = next;
      setDraftPoints(next);
    };

    // Draw the active spatial attachment and in-progress picking vertices on the map canvas.
    useEffect(() => {
      if (!pinnedScope && !draftPoints.length) return;
      const remove = map.overlays.add({
        id: "chat-area",
        order: 47,
        draw: (frame) => {
          const { camera, ctx } = frame;
          ctx.save();
          if (pinnedScope) {
            if (pinnedScope.kind === "point") {
              const [x, y] = screenPoint(pinnedScope.coordinates, camera);
              ctx.beginPath();
              ctx.arc(x, y, 13, 0, Math.PI * 2);
              ctx.fillStyle = "rgba(116, 71, 230, 0.2)";
              ctx.fill();
              ctx.beginPath();
              ctx.arc(x, y, 7, 0, Math.PI * 2);
              ctx.fillStyle = "#7447e6";
              ctx.fill();
              ctx.strokeStyle = "#ffffff";
              ctx.lineWidth = 2.5;
              ctx.stroke();
              ctx.beginPath();
              ctx.arc(x, y, 2.2, 0, Math.PI * 2);
              ctx.fillStyle = "#ffffff";
              ctx.fill();
            } else {
              const ring: Array<[number, number]> =
                pinnedScope.kind === "bbox"
                  ? [
                      [pinnedScope.bounds[0], pinnedScope.bounds[1]],
                      [pinnedScope.bounds[2], pinnedScope.bounds[1]],
                      [pinnedScope.bounds[2], pinnedScope.bounds[3]],
                      [pinnedScope.bounds[0], pinnedScope.bounds[3]],
                      [pinnedScope.bounds[0], pinnedScope.bounds[1]],
                    ]
                  : (pinnedScope.rings[0] ?? []);
              if (ring.length >= 3) {
                const pts = ring.map((p) => screenPoint(p, camera));
                ctx.beginPath();
                pts.forEach(([x, y], i) =>
                  i ? ctx.lineTo(x, y) : ctx.moveTo(x, y),
                );
                ctx.closePath();
                ctx.fillStyle = "rgba(52, 93, 72, 0.11)";
                ctx.fill();
                ctx.strokeStyle = "#345d48";
                ctx.lineWidth = 2;
                ctx.setLineDash([5, 5]);
                ctx.stroke();
                ctx.setLineDash([]);
                if (pinnedScope.kind === "polygon") {
                  for (let i = 0; i < pts.length - 1; i++) {
                    const [vx, vy] = pts[i]!;
                    ctx.beginPath();
                    ctx.arc(vx, vy, 3.5, 0, Math.PI * 2);
                    ctx.fillStyle = "#345d48";
                    ctx.fill();
                    ctx.strokeStyle = "#ffffff";
                    ctx.lineWidth = 1.5;
                    ctx.stroke();
                  }
                }
              }
            }
          }
          if (draftPoints.length) {
            const pts = draftPoints.map((p) => screenPoint(p, camera));
            if (pts.length >= 2) {
              ctx.beginPath();
              pts.forEach(([x, y], i) =>
                i ? ctx.lineTo(x, y) : ctx.moveTo(x, y),
              );
              if (pickMode === "polygon" && pts.length >= 3) {
                ctx.closePath();
                ctx.fillStyle = "rgba(116, 71, 230, 0.12)";
                ctx.fill();
              }
              ctx.strokeStyle = "#7447e6";
              ctx.lineWidth = 2;
              ctx.setLineDash([6, 4]);
              ctx.stroke();
              ctx.setLineDash([]);
            }
            for (const [vx, vy] of pts) {
              ctx.beginPath();
              ctx.arc(vx, vy, 5, 0, Math.PI * 2);
              ctx.fillStyle = "#7447e6";
              ctx.fill();
              ctx.strokeStyle = "#ffffff";
              ctx.lineWidth = 2;
              ctx.stroke();
            }
          }
          ctx.restore();
        },
      });
      map.invalidate();
      return () => {
        remove();
        map.invalidate();
      };
    }, [pinnedScope, draftPoints, pickMode]);

    const testArea = () => {
      const b: [number, number, number, number] = [
        16.368, 48.198, 16.392, 48.218,
      ];
      applyScope({ kind: "bbox", bounds: b });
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
      stopSpatialPicking();
      setInspected(null);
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

    const exportLayer = (id: string, format: ExportFormat) =>
      safely(() => {
        const layer = tools.layers.getLayer(id);
        if (!layer) throw new Error("Unknown drawing layer");
        const payload = serializeFeaturesForExport(
          layer.collection,
          format,
          layer.title,
        );
        triggerBrowserDownload(payload);
      });

    const controlsBusy = state.running || recipeRunning || changingMode;
    const showViennaTestArea = readers.some(
      (r) =>
        r.index.manifest.bounds[0] < 16.38 && r.index.manifest.bounds[2] > 16.38,
    );

    const legacyRoundLimitHit =
      !state.running &&
      !state.pausedAtLimit &&
      Boolean(
        state.error &&
          /maximum agent rounds|round limit/i.test(state.error),
      );
    const showContinueCheckpoint =
      !state.running && (Boolean(state.pausedAtLimit) || legacyRoundLimitHit);

    const handleContinue = async () => {
      if (controlsBusy || !executionReady || !available) return;
      setProblem("");
      if (typeof agent.continueTurn === "function") {
        await agent.continueTurn(16);
      } else {
        await sendMessage(
          "Continue from the cached workspaces and results and complete the remaining steps.",
        );
      }
    };

    return (
      <AssistantRuntimeProvider runtime={runtime}>
        <MapActivityPortal
          container={map.canvas.parentElement}
          steps={activity}
          activity={tools.activity}
        />
        <MapLegendPortal container={map.canvas.parentElement} layers={layers} />
        <MapInspectorPortal
          container={map.canvas.parentElement}
          feature={inspected}
          onClose={() => setInspected(null)}
          onPinSpot={(coords) => {
            applyScope({ kind: "point", coordinates: coords });
            setInspected(null);
          }}
        />
        <div className="chat-heading">
          <div className="chat-heading-row">
            <h2>Ask the map.</h2>
            <div className="chat-heading-actions">
              <button
                type="button"
                className="chat-header-button"
                disabled={controlsBusy}
                onClick={() =>
                  void clear().catch((e) => setProblem(String(e)))
                }
              >
                New chat
              </button>
              <SettingsPopover
                readers={readers}
                servers={tools.data.servers}
                serverMode={serverMode}
                serverIndex={serverIndex}
                executionReady={executionReady}
                changingMode={changingMode}
                disabled={controlsBusy}
                roundPreset={roundPreset}
                maxRounds={maxRounds}
                dataBytes={dataBytes}
                rounds={state.rounds}
                tokens={state.tokens}
                elapsedMs={state.elapsedMs}
                status={status}
                hasMessages={state.messages.length > 0}
                showViennaTestArea={showViennaTestArea}
                onChangeMode={(checked, index) =>
                  void changeMode(checked, index)
                }
                onChangeRoundPreset={changeRoundPreset}
                onExportJson={exportJson}
                onTestArea={testArea}
              />
            </div>
          </div>
          <div className="chat-status">
            <span className="chat-device">● {executionLabel}</span>
            <span>{status}</span>
          </div>
        </div>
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
                <ExportContext.Provider
                  value={(id) => tools.exportArtifact(id)}
                >
                  <ThreadPrimitive.Messages
                    components={{ UserMessage, AssistantMessage }}
                  />
                </ExportContext.Provider>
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
          {showContinueCheckpoint && (
            <div className="chat-checkpoint" role="status">
              <span>
                {state.pausedAtLimit
                  ? `Paused at ${state.pausedAtLimit.roundsUsed}/${state.pausedAtLimit.maxRounds} rounds. Cached results and drawings are ready.`
                  : "Reached the round budget. Cached results and drawings are ready."}
              </span>
              <button
                type="button"
                className="chat-continue-button"
                disabled={controlsBusy || !executionReady || !available}
                onClick={() => void handleContinue()}
              >
                Continue (+16 rounds)
              </button>
            </div>
          )}
          {((state.error && !state.pausedAtLimit && !legacyRoundLimitHit) ||
            problem) && (
            <p className="chat-error" role="alert">
              {problem || state.error}
            </p>
          )}
          <ComposerPrimitive.Root className="chat-composer">
            <div className="chat-composer-tools">
              <AttachmentPicker
                key={pickerKey}
                disabled={controlsBusy}
                changed={setAttachment}
                busy={setReadingFile}
              />
              <SpatialScopeToolbar
                disabled={controlsBusy}
                pickMode={pickMode}
                onPickPin={startPickPin}
                onPickBbox={startPickBbox}
                onPickPolygon={startPickPolygon}
                onPinVisible={() => {
                  stopSpatialPicking();
                  applyScope({ kind: "bbox", bounds: map.viewBounds() });
                }}
              />
            </div>
            <SpatialPickBar
              pickMode={pickMode}
              pointCount={draftPoints.length}
              onUndoVertex={undoDraftVertex}
              onFinishPolygon={finishPolygon}
              onCancel={stopSpatialPicking}
            />
            {pinnedScope && (
              <div className="chat-composer-chips">
                <SpatialScopeChip
                  scope={pinnedScope}
                  disabled={controlsBusy}
                  onClear={() => applyScope(undefined)}
                />
              </div>
            )}
            <ComposerPrimitive.Input
              aria-label="Message Atlas"
              placeholder={
                attachment && "dataUrl" in attachment
                  ? "Ask about this image or trace it onto the map…"
                  : pinnedScope?.kind === "point"
                    ? "Ask about this pinned spot…"
                    : pinnedScope
                      ? "Ask about this pinned area…"
                      : "Ask about a place or this view…"
              }
              rows={2}
            />
            <div className="chat-row">
              <small>
                {executionLabel} · {maxRounds} rounds
              </small>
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
        <DrawingsList
          layers={layers}
          running={state.running}
          disabled={controlsBusy}
          onUndoLast={() => safely(() => tools.layers.undo())}
          onToggleVisibility={(id) =>
            safely(() => tools.layers.toggleVisible(id))
          }
          onFitLayer={(id) => safely(() => tools.layers.fit(id))}
          onRemoveLayer={(id) => safely(() => tools.layers.undo(id))}
          onExportLayer={exportLayer}
        />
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
