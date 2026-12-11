import { storageSize } from "./host-budget";
import type { StorageWarningInfo } from "../../../packages/provisioning/src/capacity";

export type StorageWarningPayload = StorageWarningInfo & {
  outputBytes?: number;
  scratchBytes?: number;
  reserveBytes?: number;
  shardCount?: number;
};

export function formatStorageWarningBreakdown(
  warning: StorageWarningPayload,
): string | null {
  const positive = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
  const outputBytes = positive(warning.outputBytes);
  if (outputBytes === null) return null;

  const parts: string[] = [`~${storageSize(outputBytes)} output`];
  const scratchBytes = positive(warning.scratchBytes);
  if (scratchBytes !== null) {
    const scratchLabel =
      typeof warning.shardCount === "number" && warning.shardCount > 1
        ? "peak scratch"
        : "scratch";
    parts.push(`~${storageSize(scratchBytes)} ${scratchLabel}`);
  }
  const reserveBytes = positive(warning.reserveBytes);
  if (reserveBytes !== null) {
    parts.push(`${storageSize(reserveBytes)} disk reserve`);
  }
  return parts.join(" + ");
}

export function confirmStorage(
  warning: StorageWarningPayload,
): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "amend-dialog hc-storage-dialog";
    const title = document.createElement("h3"),
      note = document.createElement("p"),
      detail = document.createElement("p"),
      actions = document.createElement("div"),
      cancel = document.createElement("button"),
      start = document.createElement("button");
    title.id = "storage-warning-title";
    title.textContent = "This job might be too big";
    note.id = "storage-warning-note";
    note.className = "hc-dialog-summary";
    dialog.setAttribute("aria-labelledby", title.id);
    dialog.setAttribute("aria-describedby", note.id);
    const shardSuffix =
      typeof warning.shardCount === "number" && warning.shardCount > 1
        ? ` (${warning.shardCount} shards)`
        : "";
    note.textContent = `${storageSize(warning.estimatedBytes)} planning allowance${shardSuffix} · ${storageSize(warning.availableBytes)} available.`;
    detail.className = "hc-muted hc-text-sm";
    detail.textContent =
      "This is an estimate, not the final file size. Start anyway to bypass this estimate; the job can still pause if the server actually runs low on disk space.";
    actions.className = "hc-row hc-dialog-actions";
    cancel.className = "hc-btn hc-btn-secondary";
    start.className = "hc-btn hc-btn-primary";
    cancel.textContent = "Go back";
    start.textContent = "Start anyway";
    cancel.type = start.type = "button";
    cancel.autofocus = true;
    cancel.onclick = () => dialog.close("cancel");
    start.onclick = () => dialog.close("start");
    dialog.onclose = () => {
      const yes = dialog.returnValue === "start";
      dialog.returnValue = "";
      dialog.remove();
      resolve(yes);
    };
    actions.append(cancel, start);
    const breakdownText = formatStorageWarningBreakdown(warning);
    if (breakdownText) {
      const breakdown = document.createElement("p");
      breakdown.className = "hc-dialog-breakdown";
      breakdown.textContent = breakdownText;
      dialog.append(title, note, breakdown, detail, actions);
    } else {
      dialog.append(title, note, detail, actions);
    }
    document.body.append(dialog);
    dialog.showModal();
    cancel.focus();
  });
}
/** The retry carries consent for this exact request through the persistent queue. */
export async function storageRequest(
  path: string,
  body: unknown,
): Promise<any> {
  const payload = structuredClone(body) as Record<string, unknown>;
  async function send(value: unknown) {
    const r = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(value),
    });
    const text = await r.text();
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text || `HTTP ${r.status}` };
    }
    return { r, data };
  }
  let { r, data } = await send(payload);
  if (r.status === 409 && data.storageWarning) {
    if (!(await confirmStorage(data.storageWarning)))
      throw new Error(
        "Not started. Change the selection or free disk space, then try again.",
      );
    ({ r, data } = await send({ ...payload, allowStorageRisk: true }));
  }
  if (r.status === 401) {
    document.dispatchEvent(new Event("atlas-admin-auth-required"));
  }
  if (!r.ok) throw new Error(data.error ?? `Request failed (HTTP ${r.status})`);
  return data;
}
