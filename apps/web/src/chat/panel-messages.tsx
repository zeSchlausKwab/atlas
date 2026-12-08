import {
  MessagePrimitive,
  type ReasoningMessagePartProps,
  type ThreadMessageLike,
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ChatMessage } from "../../../../packages/chat/src/agent";
import type { ExportArtifact } from "./tool-handlers";

export const formatDuration = (ms: number) =>
  ms < 1000
    ? `${Math.round(ms)} ms`
    : ms < 60000
      ? `${(ms / 1000).toFixed(1)} s`
      : `${Math.floor(ms / 60000)} min ${Math.floor(ms / 1000) % 60} s`;

export const formatBytes = (n: number) =>
  n < 1000
    ? n + " B"
    : n < 1e6
      ? (n / 1000).toFixed(1) + " KB"
      : (n / 1e6).toFixed(2) + " MB";

export const convertMessage = (m: ChatMessage): ThreadMessageLike => ({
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

export const ScreenshotContext = createContext<
  ((id: string) => string | undefined) | undefined
>(undefined);

export const ExportContext = createContext<
  ((id: string) => ExportArtifact | undefined) | undefined
>(undefined);

export const ProviderContext = createContext<string>("Model");

function Thinking({ text }: ReasoningMessagePartProps) {
  const provider = useContext(ProviderContext);
  const scroll = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useEffect(() => {
    if (scroll.current && following.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [text]);
  return (
    <details className="chat-thinking" open>
      <summary>
        Thinking <small>{provider}</small>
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

function ToolCall({
  toolName,
  args,
  argsText,
  result,
  isError,
  artifact,
}: ToolCallMessagePartProps) {
  const screenshotLookup = useContext(ScreenshotContext);
  const exportLookup = useContext(ExportContext);
  let input: unknown = args;
  try {
    if (argsText) input = JSON.parse(argsText);
  } catch {
    input = argsText;
  }
  const r = result as any;
  const exportItem =
    toolName === "map_export" && !isError && r?.exportId
      ? exportLookup?.(String(r.exportId))
      : undefined;
  const a = artifact as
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
    <>
      <details className={"chat-tool" + (isError ? " chat-tool-error" : "")}>
        <summary>
          <span>
            {result === undefined ? "◌" : isError ? "!" : "✓"}{" "}
            <code>{toolName}</code>
          </span>
          <small>
            {result === undefined ? "Working · " : ""}
            {formatDuration(elapsed)}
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
            {formatBytes(r.execution.sourceBytes ?? 0)} source reads
            {r.execution.responseBytes > 0 && (
              <> · {formatBytes(r.execution.responseBytes)} returned</>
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
      {toolName === "map_export" && !isError && r?.filename && (
        <div className="chat-export-card" role="region" aria-label="Map export download">
          <div className="chat-export-meta">
            <span className="chat-export-badge">
              {String(r.format ?? "file").toUpperCase()}
            </span>
            <div className="chat-export-text">
              <strong>{String(r.filename)}</strong>
              <small>
                {Number(r.featureCount ?? 0).toLocaleString()} features ·{" "}
                {formatBytes(Number(r.bytes ?? 0))}
              </small>
            </div>
          </div>
          {exportItem?.url ? (
            <a
              className="chat-export-download"
              href={exportItem.url}
              download={exportItem.filename}
            >
              Download ↓
            </a>
          ) : (
            <span className="chat-export-expired">Session export expired</span>
          )}
        </div>
      )}
    </>
  );
}

export function UserMessage() {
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

export function AssistantMessage() {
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
