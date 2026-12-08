/**
 * Post-interaction form validation & ARIA sync (Modern Web Guidance: validate-input-after-interaction).
 * - Never flashes required inputs red on load.
 * - Uses native :user-invalid when supported and a WeakMap fallback otherwise.
 * - Starts controls at aria-invalid="false".
 * - Dynamically adds/removes data-error ID in aria-describedby ONLY while invalid.
 * - Uses a single polite live region announcer for the document.
 */

export type FormControl =
  | HTMLInputElement
  | HTMLSelectElement
  | HTMLTextAreaElement;

export function linkErrorDescription(el: HTMLElement, shown: boolean): void {
  const errorId = el.dataset.error;
  if (!errorId) return;
  const ids = (el.getAttribute("aria-describedby") || "")
    .split(/\s+/)
    .filter((id) => id && id !== errorId);
  if (shown) ids.push(errorId);
  if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
  else el.removeAttribute("aria-describedby");
}

export function extractSpokenText(node: Element): string {
  const copy = node.cloneNode(true) as Element;
  copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
  copy.querySelectorAll('[role="img"][aria-label]').forEach((n) => {
    const label = n.getAttribute("aria-label") ?? "";
    n.replaceWith(`${label}: `);
  });
  return (copy.textContent ?? "").replace(/\s+/g, " ").trim();
}

export interface ValidationController {
  syncControl: (
    control: EventTarget | null,
    announce?: boolean,
    forceInvalid?: boolean,
  ) => boolean;
  validateForm: (form: HTMLFormElement) => boolean;
  destroy: () => void;
}

export function installPostInteractionValidation(
  root: ParentNode = document,
  options: { supportsUserInvalid?: boolean } = {},
): ValidationController {
  const supportsUserInvalid =
    options.supportsUserInvalid ??
    (typeof CSS !== "undefined" &&
      typeof CSS.supports === "function" &&
      CSS.supports("selector(:user-invalid)"));

  const doc =
    typeof Document !== "undefined" && root instanceof Document
      ? root
      : (root.ownerDocument ?? document);
  let announcer = doc.getElementById("hc-validation-announcer");
  if (!announcer) {
    announcer = doc.createElement("div");
    announcer.id = "hc-validation-announcer";
    announcer.setAttribute("aria-live", "polite");
    announcer.className = "visually-hidden";
    doc.body?.append(announcer);
  }

  let announceTimer: ReturnType<typeof setTimeout> | undefined;
  let announcedField: Element | undefined;
  const flagged = new WeakSet<Element>();
  const announced = new WeakSet<Element>();
  const dirtyState = new WeakMap<
    Element,
    { hasInteracted: boolean; hasBlurred: boolean }
  >();

  const isControl = (target: EventTarget | null): target is FormControl =>
    Boolean(
      target &&
        typeof (target as Element).matches === "function" &&
        (target as Element).matches("input, select, textarea"),
    );

  const announceError = (el: FormControl) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const errorEl = doc.getElementById(errorId);
    if (!errorEl) return;
    const labelEl =
      "labels" in el && el.labels?.[0] ? el.labels[0] : null;
    const labelPrefix = labelEl ? `${extractSpokenText(labelEl)}: ` : "";
    const msg = extractSpokenText(errorEl);
    if (!msg) return;
    clearTimeout(announceTimer);
    if (announcer) announcer.textContent = "";
    announcedField = el;
    announceTimer = setTimeout(() => {
      if (announcer) announcer.textContent = `${labelPrefix}${msg}`;
    }, 500);
  };

  const syncControl = (
    target: EventTarget | null,
    announce = false,
    forceInvalid?: boolean,
  ): boolean => {
    if (!isControl(target)) return true;
    const el = target;
    let invalid = false;

    if (supportsUserInvalid) {
      if (typeof forceInvalid === "boolean") {
        invalid = forceInvalid;
        el.classList.toggle("user-invalid-fallback", invalid);
      } else {
        try {
          invalid = el.matches(":user-invalid");
        } catch {
          invalid = false;
        }
        if (!invalid) el.classList.remove("user-invalid-fallback");
      }
    } else {
      const state = dirtyState.get(el);
      const engaged = Boolean(
        forceInvalid === true || (state?.hasInteracted && state?.hasBlurred),
      );
      const valid = el.validity ? el.validity.valid : true;
      invalid = forceInvalid === false ? false : engaged && !valid;
      el.classList.toggle("user-invalid-fallback", invalid);
      el.classList.toggle("user-valid-fallback", engaged && valid);
    }

    if (invalid) {
      if (announce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute("aria-invalid", "true");
      linkErrorDescription(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute("aria-invalid") !== "true") {
      el.setAttribute("aria-invalid", "false");
      linkErrorDescription(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        clearTimeout(announceTimer);
        if (announcer) announcer.textContent = "";
      }
    }
    return !invalid;
  };

  // Initialize every form field to aria-invalid="false"
  root.querySelectorAll("input, select, textarea").forEach((el) => {
    if (!el.hasAttribute("aria-invalid")) {
      el.setAttribute("aria-invalid", "false");
    }
    if ((el as HTMLElement).dataset?.error) {
      linkErrorDescription(el as HTMLElement, false);
    }
  });

  const onBlur = (e: Event) => {
    if (isControl(e.target)) {
      const state = dirtyState.get(e.target) ?? {
        hasInteracted: false,
        hasBlurred: false,
      };
      state.hasBlurred = true;
      dirtyState.set(e.target, state);
      syncControl(e.target, true);
    }
  };

  const onInput = (e: Event) => {
    if (isControl(e.target)) {
      const state = dirtyState.get(e.target) ?? {
        hasInteracted: false,
        hasBlurred: false,
      };
      state.hasInteracted = true;
      dirtyState.set(e.target, state);
      if (e.target.hasAttribute("aria-invalid")) {
        syncControl(e.target, false);
      }
    }
  };

  const onChange = (e: Event) => {
    if (isControl(e.target)) {
      const state = dirtyState.get(e.target) ?? {
        hasInteracted: false,
        hasBlurred: false,
      };
      state.hasInteracted = true;
      dirtyState.set(e.target, state);
      syncControl(e.target, true);
    }
  };

  const onInvalid = (e: Event) => {
    if (isControl(e.target)) {
      dirtyState.set(e.target, { hasInteracted: true, hasBlurred: true });
      announced.add(e.target);
      syncControl(e.target, false, true);
    }
  };

  const onReset = (e: Event) => {
    const form = e.target;
    if (!form || !(form as HTMLFormElement).elements) return;
    setTimeout(() => {
      for (const el of Array.from((form as HTMLFormElement).elements)) {
        dirtyState.delete(el);
        el.classList.remove("user-invalid-fallback", "user-valid-fallback");
        syncControl(el, false, false);
      }
    });
  };

  root.addEventListener("blur", onBlur, true);
  root.addEventListener("input", onInput);
  root.addEventListener("change", onChange, true);
  root.addEventListener("invalid", onInvalid, true);
  root.addEventListener("reset", onReset, true);

  const isHiddenInTree = (node: Element): boolean => {
    if (typeof node.closest === "function" && node.closest("[hidden]")) {
      return true;
    }
    let cur: any = node;
    while (cur) {
      if (cur.hidden === true || cur.hasAttribute?.("hidden")) return true;
      cur = cur.parentElement ?? cur.parentNode ?? null;
    }
    return false;
  };

  const validateForm = (form: HTMLFormElement): boolean => {
    let firstInvalid: FormControl | null = null;
    for (const raw of Array.from(form.elements)) {
      if (!isControl(raw) || raw.disabled || isHiddenInTree(raw)) continue;
      const ok = raw.checkValidity ? raw.checkValidity() : true;
      if (!ok) {
        dirtyState.set(raw, { hasInteracted: true, hasBlurred: true });
        announced.add(raw);
        syncControl(raw, false, true);
        if (!firstInvalid) firstInvalid = raw;
      } else {
        syncControl(raw, false, false);
      }
    }
    if (firstInvalid) {
      firstInvalid.focus?.();
      return false;
    }
    return true;
  };

  const destroy = () => {
    clearTimeout(announceTimer);
    root.removeEventListener("blur", onBlur, true);
    root.removeEventListener("input", onInput);
    root.removeEventListener("change", onChange, true);
    root.removeEventListener("invalid", onInvalid, true);
    root.removeEventListener("reset", onReset, true);
  };

  return { syncControl, validateForm, destroy };
}
