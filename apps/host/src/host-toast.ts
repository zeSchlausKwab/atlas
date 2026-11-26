/** Global dismissible notification banner/toast region for Host Console errors and notices. */
export type ToastKind = "error" | "notice";

const MAX_TOASTS = 5;

function ensureRegion(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  let region = document.getElementById("host-toast-region");
  if (!region) {
    region = document.createElement("div");
    region.id = "host-toast-region";
    region.className = "host-toast-region";
    region.setAttribute("role", "region");
    region.setAttribute("aria-label", "Host console notifications");
    document.body.append(region);
  }
  return region;
}

function cleanMessage(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  const raw = String(error ?? "Unknown error").trim();
  return raw.replace(/^Error:\s*/, "") || "Unknown error";
}

export function showHostToast(
  message: unknown,
  options: { kind?: ToastKind; source?: string; autoHideMs?: number } = {},
): HTMLElement | null {
  const region = ensureRegion();
  if (!region) return null;
  const kind = options.kind ?? "error";
  const text = cleanMessage(message);
  const key = `${kind}:${options.source ?? ""}:${text}`;

  const existing = region.querySelector<HTMLElement>(
    `[data-toast-key="${CSS?.escape ? CSS.escape(key) : key.replace(/"/g, '\\"')}"]`,
  );
  if (existing) {
    const count = Number(existing.dataset.count ?? "1") + 1;
    existing.dataset.count = String(count);
    const badge = existing.querySelector<HTMLElement>(".host-toast-count");
    if (badge) {
      badge.textContent = `×${count}`;
      badge.hidden = false;
    }
    return existing;
  }

  while (region.children.length >= MAX_TOASTS) {
    region.firstElementChild?.remove();
  }

  const toast = document.createElement("div");
  toast.className = `host-toast host-toast-${kind}`;
  toast.setAttribute("role", kind === "error" ? "alert" : "status");
  toast.dataset.toastKey = key;
  toast.dataset.count = "1";

  const body = document.createElement("div");
  body.className = "host-toast-body";
  if (options.source) {
    const label = document.createElement("strong");
    label.className = "host-toast-source";
    label.textContent = options.source;
    body.append(label);
  }
  const msg = document.createElement("span");
  msg.className = "host-toast-message";
  msg.textContent = text;
  const countBadge = document.createElement("span");
  countBadge.className = "host-toast-count";
  countBadge.hidden = true;
  body.append(msg, countBadge);

  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "host-toast-dismiss";
  dismiss.setAttribute("aria-label", "Dismiss notification");
  dismiss.textContent = "×";
  dismiss.onclick = () => toast.remove();

  toast.append(body, dismiss);
  region.append(toast);

  const autoHideMs =
    options.autoHideMs ?? (kind === "notice" ? 6000 : undefined);
  if (autoHideMs && autoHideMs > 0) {
    const timer = setTimeout(() => toast.remove(), autoHideMs);
    dismiss.addEventListener("click", () => clearTimeout(timer), { once: true });
  }
  return toast;
}

export function reportHostError(error: unknown, source?: string) {
  return showHostToast(error, { kind: "error", source });
}

export function reportHostNotice(message: string, source?: string) {
  return showHostToast(message, { kind: "notice", source });
}
