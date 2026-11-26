import { useEffect, useRef, useState } from "react";
import { readAttachment, type ChatSheet } from "./spreadsheet";
import { readChatImage, type ChatImage } from "./image";

export type ChatAttachment = ChatSheet | ChatImage;

export function AttachmentPicker({
  disabled,
  changed,
  busy,
}: {
  disabled: boolean;
  changed: (attachment?: ChatAttachment) => void;
  busy: (value: boolean) => void;
}) {
  const [file, setFile] = useState<File>();
  const [names, setNames] = useState<string[]>([]);
  const [table, setTable] = useState<ChatSheet>();
  const [image, setImage] = useState<ChatImage>();
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => () => pending.current?.abort(), []);
  function remove() {
    pending.current?.abort();
    if (input.current) input.current.value = "";
    setFile(undefined);
    setImage(undefined);
    setNames([]);
    setTable(undefined);
    setReading(false);
    setError("");
    changed();
    busy(false);
  }
  async function select(next: File, sheet?: string) {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setFile(next);
    setImage(undefined);
    setTable(undefined);
    changed();
    setError("");
    setReading(true);
    busy(true);
    if (!sheet) setNames([]);
    try {
      if (
        next.type.startsWith("image/") ||
        /\.(png|jpe?g|webp)$/i.test(next.name)
      ) {
        const picture = await readChatImage(next, controller.signal);
        if (controller.signal.aborted) return;
        setImage(picture);
        changed(picture);
        return;
      }
      const loaded = await readAttachment(next, controller.signal, sheet);
      if (controller.signal.aborted) return;
      setNames(loaded.sheets);
      if (!loaded.table)
        throw Error(loaded.error ?? "Choose another worksheet.");
      setTable(loaded.table);
      changed(loaded.table);
    } catch (e) {
      if (!controller.signal.aborted)
        setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!controller.signal.aborted) {
        setReading(false);
        busy(false);
      }
    }
  }
  return (
    <div className="chat-attachment">
      <input
        ref={input}
        type="file"
        aria-label="Choose image or spreadsheet"
        accept=".csv,.tsv,.xls,.xlsx,.ods,image/png,image/jpeg,image/webp"
        disabled={disabled}
        hidden
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          if (f) void select(f);
        }}
      />
      {file ? (
        <>
          {image && (
            <img
              className="chat-file-preview"
              src={image.dataUrl}
              alt="Selected image preview"
            />
          )}
          <span>{file.name}</span>{" "}
          {names.length > 1 && (
            <select
              aria-label="Worksheet"
              disabled={disabled || reading}
              value={table?.sheet}
              onChange={(e) => void select(file, e.target.value)}
            >
              {names.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          )}
          <span role="status">
            {reading
              ? "Reading…"
              : table
                ? table.rows.length + " rows"
                : image
                  ? image.width +
                    " × " +
                    image.height +
                    " · Sent to DeepSeek with your message"
                  : ""}
          </span>{" "}
          <button type="button" disabled={disabled} onClick={remove}>
            Remove file
          </button>
          {error && <span role="alert">{error}</span>}
        </>
      ) : (
        <button
          type="button"
          disabled={disabled}
          title="Attach an image or spreadsheet"
          onClick={() => input.current?.click()}
        >
          <svg
            aria-hidden="true"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          >
            <path d="m8 14 7-7a2.1 2.1 0 0 1 3 3l-8 8a4.2 4.2 0 0 1-6-6l9-9a5.7 5.7 0 0 1 8 8l-9 9" />
          </svg>
          Attach file
        </button>
      )}
    </div>
  );
}
