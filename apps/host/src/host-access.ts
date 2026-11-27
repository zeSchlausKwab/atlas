import type {
  MapVisibility,
  PrivateMapInviteDescriptor,
  SanitizedMapAccessPolicy,
  SanitizedMapAccessToken,
} from "../../server/map-access";
import { onAdminEvent, onAdminEventsFallback } from "./host-events";
import { reportHostError, reportHostNotice } from "./host-toast";

const STYLE_ID = "host-access-styles";
const HEX_64 = /^[a-f0-9]{64}$/;
const COMPRESSED_PUBKEY_HEX = /^(?:02|03)[a-f0-9]{64}$/;

const DEFAULT_POLICY: SanitizedMapAccessPolicy = {
  visibility: "public",
  allowedPubkeys: [],
  tokens: [],
};

const policies = new Map<string, SanitizedMapAccessPolicy>();
const listeners = new Set<() => void>();

let started = false;
let activeMapId: string | null = null;
let activeMapName = "";
let latestPlaintextToken: string | null = null;
let latestInviteJson: string | null = null;
let statusMessage = "";
let statusTone: "info" | "warn" | "error" = "info";
let busy = false;

function ensureStyles() {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID))
    return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
.card-badge-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.access-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: var(--radius-pill);
  font: 700 11px / 1.2 var(--mono);
  white-space: nowrap;
  border: 1px solid var(--emerald-border);
  background: var(--emerald-tint);
  color: var(--emerald-deep);
}
.access-badge[data-visibility="private"] {
  background: var(--violet-tint);
  border-color: var(--violet-border);
  color: var(--violet-deep);
}
.access-drawer-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  margin-bottom: 16px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--line);
}
.access-drawer-header h3 {
  margin: 4px 0 0;
  font: 800 20px / 1.2 var(--sans);
  color: var(--ink);
}
.access-drawer-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 18px;
}
.access-drawer-panel {
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.access-drawer-panel h4 {
  margin: 0;
  font: 700 15px / 1.3 var(--sans);
  color: var(--ink);
}
.access-visibility-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.host-page .access-vis-btn {
  flex: 1 1 180px;
  text-align: left;
  padding: 10px 14px;
  border-radius: 10px;
  background: #ffffff;
  border: 1.5px solid var(--line-strong);
  color: var(--ink-secondary);
}
.host-page .access-vis-btn[data-vis="public"][aria-pressed="true"] {
  background: var(--emerald-tint);
  border-color: var(--emerald);
  color: var(--emerald-deep);
  font-weight: 700;
}
.host-page .access-vis-btn[data-vis="private"][aria-pressed="true"] {
  background: var(--violet-tint);
  border-color: var(--violet);
  color: var(--violet-deep);
  font-weight: 700;
}
.access-withdrawal-note {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 12.5px;
  line-height: 1.5;
  background: var(--violet-tint);
  border: 1px solid var(--violet-border);
  color: var(--violet-deep);
}
.access-drawer-panel textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 10px 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: #ffffff;
  color: var(--ink);
  font: 12px / 1.5 var(--mono);
  resize: vertical;
}
.access-token-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.access-token-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 10px;
  background: #ffffff;
  border: 1px solid var(--line);
}
.access-token-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.access-token-info strong {
  font-size: 13.5px;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.access-token-info small {
  font: 500 11.5px / 1.35 var(--mono);
  color: var(--muted);
}
.access-mint-form {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(130px, 0.9fr) auto;
  gap: 8px;
  align-items: end;
}
.access-mint-form .host-field {
  margin: 0;
}
.access-secret-box {
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--amber-tint);
  border: 1px solid var(--amber-border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.access-secret-box strong {
  font-size: 12.5px;
  color: var(--amber-deep);
}
.access-secret-box code,
.access-invite-box pre {
  display: block;
  padding: 9px 11px;
  border-radius: 8px;
  background: #ffffff;
  border: 1px solid var(--line);
  font: 12px / 1.45 var(--mono);
  color: var(--ink);
  overflow-wrap: anywhere;
  max-height: 180px;
  overflow: auto;
  margin: 0;
}
.access-invite-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}
.access-invite-opts {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}
.access-invite-opts label {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}
.access-drawer-status {
  margin: 14px 0 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--cobalt-deep);
}
.access-drawer-status[data-tone="error"] {
  color: var(--coral-deep);
}
.access-drawer-status[data-tone="warn"] {
  color: var(--amber-deep);
}
@media (max-width: 960px) {
  .access-drawer-grid {
    grid-template-columns: 1fr;
  }
  .access-mint-form {
    grid-template-columns: 1fr;
  }
}
`;
  document.head.append(style);
}

function notify() {
  for (const listener of listeners) listener();
}

function clonePolicy(p?: SanitizedMapAccessPolicy): SanitizedMapAccessPolicy {
  if (!p) {
    return {
      visibility: DEFAULT_POLICY.visibility,
      allowedPubkeys: [],
      tokens: [],
    };
  }
  return {
    visibility: p.visibility === "private" ? "private" : "public",
    allowedPubkeys: Array.isArray(p.allowedPubkeys) ? [...p.allowedPubkeys] : [],
    tokens: Array.isArray(p.tokens) ? p.tokens.map((t) => ({ ...t })) : [],
  };
}

export function getMapAccessPolicy(mapId: string): SanitizedMapAccessPolicy {
  return clonePolicy(policies.get(mapId));
}

export function listPrivateMapCount(): number {
  let count = 0;
  for (const policy of policies.values()) {
    if (policy.visibility === "private") count++;
  }
  return count;
}

export function formatAccessBadge(policy: SanitizedMapAccessPolicy): {
  visibility: MapVisibility;
  text: string;
} {
  if (policy.visibility === "private") {
    const peers = policy.allowedPubkeys.length;
    const tokens = policy.tokens.length;
    const peerLabel = `${peers} ${peers === 1 ? "peer" : "peers"}`;
    const tokenLabel = `${tokens} ${tokens === 1 ? "token" : "tokens"}`;
    return {
      visibility: "private",
      text: `Private · ${peerLabel} · ${tokenLabel}`,
    };
  }
  return { visibility: "public", text: "Public" };
}

export function parsePubkeyLines(raw: string): {
  pubkeys: string[];
  error?: string;
} {
  const lines = raw
    .split(/[\n,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const key of lines) {
    if (!HEX_64.test(key) && !COMPRESSED_PUBKEY_HEX.test(key)) {
      return {
        pubkeys: [],
        error: `Invalid pubkey "${key.slice(0, 24)}${key.length > 24 ? "…" : ""}": expected 64-hex Nostr pubkey or 66-hex compressed FIPS pubkey (02/03 prefix).`,
      };
    }
    if (!seen.has(key)) {
      seen.add(key);
      valid.push(key);
    }
  }
  return { pubkeys: valid };
}

export function onMapAccessChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function refreshAccessPolicies(): Promise<void> {
  try {
    const res = await fetch("/admin/maps/access", { cache: "no-store" });
    if (res.status === 401) {
      document.dispatchEvent(new Event("atlas-admin-auth-required"));
      return;
    }
    if (!res.ok) return;
    const data = (await res.json().catch(() => null)) as {
      policies?: Record<string, SanitizedMapAccessPolicy>;
    } | null;
    if (!data?.policies || typeof data.policies !== "object") return;
    policies.clear();
    for (const [id, policy] of Object.entries(data.policies)) {
      policies.set(id, clonePolicy(policy));
    }
    notify();
    if (activeMapId) renderDrawer();
  } catch {
    // Gracefully default to Public when older servers or offline checks omit /admin/maps/access.
  }
}

async function fetchSinglePolicy(mapId: string): Promise<void> {
  try {
    const res = await fetch(`/admin/maps/${encodeURIComponent(mapId)}/access`, {
      cache: "no-store",
    });
    if (res.status === 401) {
      document.dispatchEvent(new Event("atlas-admin-auth-required"));
      return;
    }
    if (!res.ok) return;
    const data = (await res.json().catch(() => null)) as
      | (SanitizedMapAccessPolicy & { mapId?: string })
      | null;
    if (!data) return;
    policies.set(mapId, clonePolicy(data));
    notify();
  } catch {
    // Keep cached/default policy cleanly.
  }
}

async function postAccessJson(
  path: string,
  method: "POST" | "DELETE",
  body?: unknown,
): Promise<any> {
  const res = await fetch(path, {
    method,
    ...(body !== undefined
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  if (res.status === 401) {
    document.dispatchEvent(new Event("atlas-admin-auth-required"));
    throw new Error("Administrator sign-in required.");
  }
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text || `HTTP ${res.status}` };
  }
  if (!res.ok) {
    throw new Error(data.error ?? `Access update failed (HTTP ${res.status})`);
  }
  return data;
}

function expiryIsoFromChoice(choice: string): string | undefined {
  const days = Number(choice);
  if (!Number.isFinite(days) || days <= 0) return undefined;
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

function formatDateLabel(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function el(tag: string, text?: string, cls?: string): HTMLElement {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

function setDrawerStatus(
  message: string,
  tone: "info" | "warn" | "error" = "info",
) {
  statusMessage = message;
  statusTone = tone;
  const line = document.getElementById("access-drawer-status");
  if (line) {
    line.textContent = message;
    line.dataset.tone = tone;
  }
}

export function closeAccessDrawer() {
  activeMapId = null;
  activeMapName = "";
  latestPlaintextToken = null;
  latestInviteJson = null;
  statusMessage = "";
  const drawer = document.getElementById("host-access-drawer");
  if (drawer) {
    drawer.hidden = true;
    drawer.replaceChildren();
  }
}

function renderTokenRow(
  mapId: string,
  token: SanitizedMapAccessToken,
): HTMLElement {
  const row = el("div", undefined, "access-token-row");
  const info = el("div", undefined, "access-token-info");
  info.append(el("strong", token.label));

  const expired =
    token.expiresAt !== undefined && Date.parse(token.expiresAt) <= Date.now();
  const metaParts = [`Created ${formatDateLabel(token.createdAt)}`];
  if (token.expiresAt) {
    metaParts.push(
      expired
        ? `Expired ${formatDateLabel(token.expiresAt)}`
        : `Expires ${formatDateLabel(token.expiresAt)}`,
    );
  } else {
    metaParts.push("No expiry");
  }
  info.append(el("small", metaParts.join(" · ")));

  const revokeBtn = el(
    "button",
    "Revoke",
    "host-danger",
  ) as HTMLButtonElement;
  revokeBtn.type = "button";
  revokeBtn.disabled = busy;
  revokeBtn.onclick = async () => {
    busy = true;
    revokeBtn.disabled = true;
    setDrawerStatus(`Revoking token "${token.label}"…`);
    try {
      const updated = (await postAccessJson(
        `/admin/maps/${encodeURIComponent(mapId)}/access/tokens/${encodeURIComponent(token.id)}`,
        "DELETE",
      )) as SanitizedMapAccessPolicy;
      policies.set(mapId, clonePolicy(updated));
      setDrawerStatus(`Revoked "${token.label}". Access is removed immediately.`);
      reportHostNotice(`Revoked token "${token.label}".`, "Map access");
      notify();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setDrawerStatus(msg, "error");
      reportHostError(msg, "Map access");
    } finally {
      busy = false;
      renderDrawer();
    }
  };

  row.append(info, revokeBtn);
  return row;
}

function renderDrawer() {
  const drawer = document.getElementById("host-access-drawer");
  if (!drawer) return;
  if (!activeMapId) {
    drawer.hidden = true;
    drawer.replaceChildren();
    return;
  }

  ensureStyles();
  const mapId = activeMapId;
  const mapName = activeMapName || mapId;
  const policy = getMapAccessPolicy(mapId);
  const badgeInfo = formatAccessBadge(policy);

  drawer.hidden = false;
  drawer.setAttribute("role", "region");
  drawer.setAttribute("aria-label", `Access controls for ${mapName}`);

  // Header
  const header = el("div", undefined, "access-drawer-header");
  const titleWrap = el("div");
  titleWrap.append(
    el("p", "PER-MAP PRIVATE & COMMERCIAL ACCESS", "eyebrow"),
    el("h3", `Access controls · ${mapName}`),
  );
  const headerRight = el("div", undefined, "card-badge-group");
  const pill = el("span", badgeInfo.text, "access-badge");
  pill.dataset.visibility = badgeInfo.visibility;
  const closeBtn = el("button", "Close ×") as HTMLButtonElement;
  closeBtn.type = "button";
  closeBtn.onclick = closeAccessDrawer;
  headerRight.append(pill, closeBtn);
  header.append(titleWrap, headerRight);

  // Grid: Left = Visibility + Allowlist, Right = Tokens + Invite
  const grid = el("div", undefined, "access-drawer-grid");

  // --- LEFT PANEL: Visibility + Pubkey Allowlist ---
  const leftPanel = el("div", undefined, "access-drawer-panel");
  leftPanel.append(el("h4", "Visibility & peer allowlist"));

  const visRow = el("div", undefined, "access-visibility-row");
  const publicBtn = el("button", "Public · Open discovery & serving", "access-vis-btn") as HTMLButtonElement;
  publicBtn.type = "button";
  publicBtn.dataset.vis = "public";
  publicBtn.setAttribute("aria-pressed", String(policy.visibility === "public"));
  publicBtn.disabled = busy;

  const privateBtn = el("button", "Private · Allowlist & tokens only", "access-vis-btn") as HTMLButtonElement;
  privateBtn.type = "button";
  privateBtn.dataset.vis = "private";
  privateBtn.setAttribute("aria-pressed", String(policy.visibility === "private"));
  privateBtn.disabled = busy;

  const updateVisibility = async (visibility: MapVisibility) => {
    if (visibility === policy.visibility || busy) return;
    const switchingToPrivate =
      policy.visibility === "public" && visibility === "private";
    busy = true;
    setDrawerStatus(
      switchingToPrivate
        ? "Switching to Private and sending Nostr withdrawal (kind 5) to public relays…"
        : "Switching map to Public and refreshing announcements…",
    );
    renderDrawer();
    try {
      const updated = (await postAccessJson(
        `/admin/maps/${encodeURIComponent(mapId)}/access`,
        "POST",
        { visibility },
      )) as SanitizedMapAccessPolicy;
      policies.set(mapId, clonePolicy(updated));
      setDrawerStatus(
        visibility === "private"
          ? "Map is now Private. Public Nostr relays receive a signed withdrawal (kind 5); only allowlisted peers and valid tokens can read it."
          : "Map is now Public and eligible for public Nostr discovery.",
        visibility === "private" ? "warn" : "info",
      );
      reportHostNotice(
        `${mapName} is now ${visibility === "private" ? "Private" : "Public"}.`,
        "Map access",
      );
      notify();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setDrawerStatus(msg, "error");
      reportHostError(msg, "Map access");
    } finally {
      busy = false;
      renderDrawer();
    }
  };
  publicBtn.onclick = () => void updateVisibility("public");
  privateBtn.onclick = () => void updateVisibility("private");
  visRow.append(publicBtn, privateBtn);
  leftPanel.append(visRow);

  const visNote = el(
    "p",
    policy.visibility === "private"
      ? "Private mode active: public Nostr relays receive a kind-5 withdrawal event and /maps, /hashtree, /api, and FIPS peer delivery require authorization. The .atlas v3 file remains unencrypted."
      : "Switching Public → Private sends a signed withdrawal (kind 5) to public Nostr relays immediately and enforces transport-layer access control without encrypting .atlas v3.",
    policy.visibility === "private" ? "access-withdrawal-note" : "quiet",
  );
  leftPanel.append(visNote);

  const allowLabel = el("label", undefined, "host-field") as HTMLLabelElement;
  allowLabel.htmlFor = "access-pubkeys-input";
  allowLabel.append(
    el("span", "FIPS / Nostr pubkey allowlist (one 64-hex or 66-hex key per line)"),
  );
  const pubkeysTextarea = document.createElement("textarea");
  pubkeysTextarea.id = "access-pubkeys-input";
  pubkeysTextarea.rows = 5;
  pubkeysTextarea.spellcheck = false;
  pubkeysTextarea.placeholder =
    "64-hex Nostr pubkey (e.g. a1b2…)\n02… / 03… 66-hex compressed FIPS peer pubkey";
  pubkeysTextarea.value = policy.allowedPubkeys.join("\n");
  allowLabel.append(pubkeysTextarea);
  leftPanel.append(allowLabel);

  const allowActions = el("div", undefined, "host-actions");
  const saveAllowBtn = el(
    "button",
    "Save allowlist",
    "host-primary-inline",
  ) as HTMLButtonElement;
  saveAllowBtn.type = "button";
  saveAllowBtn.disabled = busy;
  saveAllowBtn.onclick = async () => {
    const parsed = parsePubkeyLines(pubkeysTextarea.value);
    if (parsed.error) {
      setDrawerStatus(parsed.error, "error");
      reportHostError(parsed.error, "Pubkey allowlist");
      return;
    }
    busy = true;
    setDrawerStatus("Saving FIPS / Nostr pubkey allowlist…");
    renderDrawer();
    try {
      const updated = (await postAccessJson(
        `/admin/maps/${encodeURIComponent(mapId)}/access`,
        "POST",
        { allowedPubkeys: parsed.pubkeys },
      )) as SanitizedMapAccessPolicy;
      policies.set(mapId, clonePolicy(updated));
      setDrawerStatus(
        `Saved ${updated.allowedPubkeys.length} allowlisted ${updated.allowedPubkeys.length === 1 ? "pubkey" : "pubkeys"}.`,
      );
      reportHostNotice("Pubkey allowlist updated.", "Map access");
      notify();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setDrawerStatus(msg, "error");
      reportHostError(msg, "Map access");
    } finally {
      busy = false;
      renderDrawer();
    }
  };
  allowActions.append(saveAllowBtn);
  leftPanel.append(allowActions);

  // --- RIGHT PANEL: Scoped HTTPS Bearer Tokens + Private Invite Descriptor ---
  const rightPanel = el("div", undefined, "access-drawer-panel");
  rightPanel.append(el("h4", "Scoped HTTPS bearer tokens & client invites"));

  if (latestPlaintextToken) {
    const tokenValue = latestPlaintextToken;
    const secretBox = el("div", undefined, "access-secret-box");
    secretBox.append(
      el(
        "strong",
        "New bearer token — shown once only. Copy and store it now:",
      ),
      el("code", tokenValue),
    );
    const secretBtns = el("div", undefined, "host-actions");
    const copyTok = el("button", "Copy token", "host-primary-inline") as HTMLButtonElement;
    copyTok.type = "button";
    copyTok.onclick = async () => {
      try {
        await navigator.clipboard.writeText(tokenValue);
        copyTok.textContent = "Copied ✓";
        reportHostNotice("Bearer token copied to clipboard.", "Map access");
      } catch {
        setDrawerStatus("Clipboard unavailable — copy the token text directly above.", "warn");
      }
    };
    const clearTok = el("button", "Dismiss") as HTMLButtonElement;
    clearTok.type = "button";
    clearTok.onclick = () => {
      latestPlaintextToken = null;
      renderDrawer();
    };
    secretBtns.append(copyTok, clearTok);
    secretBox.append(secretBtns);
    rightPanel.append(secretBox);
  }

  const tokenList = el("div", undefined, "access-token-list");
  if (policy.tokens.length) {
    for (const tok of policy.tokens) {
      tokenList.append(renderTokenRow(mapId, tok));
    }
  } else {
    tokenList.append(
      el(
        "p",
        "No HTTPS bearer tokens minted for this map yet.",
        "quiet",
      ),
    );
  }
  rightPanel.append(tokenList);

  const mintForm = document.createElement("form");
  mintForm.className = "access-mint-form";

  const labelField = el("label", undefined, "host-field") as HTMLLabelElement;
  labelField.htmlFor = "access-token-label";
  labelField.append(el("span", "Token label"));
  const labelInput = document.createElement("input");
  labelInput.id = "access-token-label";
  labelInput.type = "text";
  labelInput.maxLength = 128;
  labelInput.required = true;
  labelInput.placeholder = "e.g. Field tablet · Q4";
  labelField.append(labelInput);

  const expiryField = el("label", undefined, "host-field") as HTMLLabelElement;
  expiryField.htmlFor = "access-token-expiry";
  expiryField.append(el("span", "Expires"));
  const expirySelect = document.createElement("select");
  expirySelect.id = "access-token-expiry";
  for (const [val, lbl] of [
    ["", "Never"],
    ["7", "7 days"],
    ["30", "30 days"],
    ["90", "90 days"],
    ["365", "1 year"],
  ]) {
    expirySelect.append(new Option(lbl, val));
  }
  expiryField.append(expirySelect);

  const mintBtn = el(
    "button",
    "Mint token",
    "host-primary-inline",
  ) as HTMLButtonElement;
  mintBtn.type = "submit";
  mintBtn.disabled = busy;

  mintForm.onsubmit = async (event) => {
    event.preventDefault();
    const label = labelInput.value.trim();
    if (!label || busy) return;
    const expiresAt = expiryIsoFromChoice(expirySelect.value);
    busy = true;
    setDrawerStatus(`Minting scoped token "${label}"…`);
    renderDrawer();
    try {
      const minted = (await postAccessJson(
        `/admin/maps/${encodeURIComponent(mapId)}/access/tokens`,
        "POST",
        {
          label,
          ...(expiresAt ? { expiresAt } : {}),
        },
      )) as { token: string; record: SanitizedMapAccessToken };
      latestPlaintextToken = minted.token;
      await fetchSinglePolicy(mapId);
      setDrawerStatus(
        `Minted token "${minted.record.label}". Copy it now — it cannot be revealed again.`,
        "warn",
      );
      reportHostNotice(`Minted bearer token "${minted.record.label}".`, "Map access");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setDrawerStatus(msg, "error");
      reportHostError(msg, "Mint token");
    } finally {
      busy = false;
      renderDrawer();
    }
  };
  mintForm.append(labelField, expiryField, mintBtn);
  rightPanel.append(mintForm);

  // Private Invite Descriptor section
  const inviteBox = el("div", undefined, "access-invite-box");
  inviteBox.append(
    el(
      "p",
      "Generate a Private Invite Descriptor JSON to paste directly into the Web Client’s Private Map box.",
      "quiet",
    ),
  );

  const inviteOpts = el("div", undefined, "access-invite-opts");
  const mintWithInviteLabel = document.createElement("label");
  const mintWithInviteCheck = document.createElement("input");
  mintWithInviteCheck.id = "access-invite-mint-check";
  mintWithInviteCheck.type = "checkbox";
  mintWithInviteCheck.checked = true;
  mintWithInviteLabel.append(
    mintWithInviteCheck,
    document.createTextNode("Include a new HTTPS bearer token"),
  );

  const inviteLabelInput = document.createElement("input");
  inviteLabelInput.id = "access-invite-token-label";
  inviteLabelInput.type = "text";
  inviteLabelInput.maxLength = 128;
  inviteLabelInput.value = "Web client invite";
  inviteLabelInput.placeholder = "Token label for invite";
  inviteLabelInput.setAttribute("aria-label", "Invite token label");

  mintWithInviteCheck.onchange = () => {
    inviteLabelInput.disabled = !mintWithInviteCheck.checked;
  };
  inviteOpts.append(mintWithInviteLabel, inviteLabelInput);
  inviteBox.append(inviteOpts);

  const inviteBtn = el(
    "button",
    "Copy Private Invite Descriptor",
    "host-primary-inline",
  ) as HTMLButtonElement;
  inviteBtn.type = "button";
  inviteBtn.disabled = busy;
  inviteBtn.onclick = async () => {
    if (busy) return;
    const includeToken = mintWithInviteCheck.checked;
    const mintTokenLabel = includeToken
      ? inviteLabelInput.value.trim() || "Web client invite"
      : undefined;
    busy = true;
    setDrawerStatus("Building Private Invite Descriptor…");
    renderDrawer();
    try {
      const descriptor = (await postAccessJson(
        `/admin/maps/${encodeURIComponent(mapId)}/access/invite`,
        "POST",
        mintTokenLabel ? { mintTokenLabel } : {},
      )) as PrivateMapInviteDescriptor;
      const serialized = JSON.stringify(descriptor, null, 2);
      latestInviteJson = serialized;
      if (mintTokenLabel) {
        await fetchSinglePolicy(mapId);
      }
      let copied = false;
      try {
        await navigator.clipboard.writeText(serialized);
        copied = true;
      } catch {
        copied = false;
      }
      setDrawerStatus(
        copied
          ? "Private Invite Descriptor copied to clipboard. Paste it into the Web Client."
          : "Private Invite Descriptor generated below (clipboard unavailable in this context — copy manually).",
        copied ? "info" : "warn",
      );
      reportHostNotice(
        copied
          ? "Private Invite Descriptor copied to clipboard."
          : "Private Invite Descriptor ready to copy.",
        "Map invite",
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setDrawerStatus(msg, "error");
      reportHostError(msg, "Private invite");
    } finally {
      busy = false;
      renderDrawer();
    }
  };
  inviteBox.append(inviteBtn);

  if (latestInviteJson) {
    const inviteText = latestInviteJson;
    inviteBox.append(el("pre", inviteText));
    const inviteCopyRow = el("div", undefined, "host-actions");
    const copyAgain = el("button", "Copy JSON again") as HTMLButtonElement;
    copyAgain.type = "button";
    copyAgain.onclick = async () => {
      try {
        await navigator.clipboard.writeText(inviteText);
        copyAgain.textContent = "Copied ✓";
      } catch {
        setDrawerStatus("Select and copy the JSON above manually.", "warn");
      }
    };
    const clearInvite = el("button", "Hide JSON") as HTMLButtonElement;
    clearInvite.type = "button";
    clearInvite.onclick = () => {
      latestInviteJson = null;
      renderDrawer();
    };
    inviteCopyRow.append(copyAgain, clearInvite);
    inviteBox.append(inviteCopyRow);
  }

  rightPanel.append(inviteBox);

  grid.append(leftPanel, rightPanel);

  const statusLine = el("p", statusMessage, "access-drawer-status");
  statusLine.id = "access-drawer-status";
  statusLine.setAttribute("role", "status");
  statusLine.dataset.tone = statusTone;

  drawer.replaceChildren(header, grid, statusLine);
}

export async function openAccessDrawer(
  mapId: string,
  mapName: string,
): Promise<void> {
  ensureStyles();
  if (activeMapId !== mapId) {
    latestPlaintextToken = null;
    latestInviteJson = null;
    statusMessage = "";
    statusTone = "info";
  }
  activeMapId = mapId;
  activeMapName = mapName;
  renderDrawer();
  document
    .getElementById("host-access-drawer")
    ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  await fetchSinglePolicy(mapId);
  if (activeMapId === mapId) renderDrawer();
}

export async function startAccess(): Promise<void> {
  ensureStyles();
  if (!started) {
    started = true;
    onAdminEvent("policy", () => void refreshAccessPolicies());
    onAdminEvent("preparations", () => void refreshAccessPolicies());
    onAdminEventsFallback(() => void refreshAccessPolicies());
    document.addEventListener(
      "atlas-jobs-changed",
      () => void refreshAccessPolicies(),
    );
  }
  await refreshAccessPolicies();
}
