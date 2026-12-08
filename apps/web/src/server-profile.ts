export interface ServerProfile {
  npub?: string;
  pubkeyHex?: string;
  name: string;
  description?: string;
  image?: string;
  website?: string;
  region?: string;
  publicBaseUrl?: string;
}

const NPUB_RE = /^npub1[0-9a-z]{10,120}$/i;
const HEX_PUBKEY_RE = /^[a-f0-9]{64}$/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;

/** Validate an untrusted URL string, allowing strictly `http:` or `https:` URLs without credentials. */
export function sanitizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHARS_RE.test(trimmed)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password
  ) {
    return undefined;
  }
  return parsed.href;
}

function cleanText(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw
    .replace(CONTROL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return undefined;
  return normalized.length > maxLength
    ? normalized.slice(0, maxLength).trimEnd()
    : normalized;
}

/** Parse and sanitize server profile metadata from `/catalog`, `/discovery`, or signed announcements. */
export function parseServerProfile(
  raw: unknown,
  fallbackPublicBaseUrl?: unknown,
): ServerProfile | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const container = raw as Record<string, unknown>;
  const nested =
    container.serverProfile &&
    typeof container.serverProfile === "object" &&
    !Array.isArray(container.serverProfile)
      ? (container.serverProfile as Record<string, unknown>)
      : container.server &&
          typeof container.server === "object" &&
          !Array.isArray(container.server)
        ? (container.server as Record<string, unknown>)
        : container;

  const name = cleanText(nested.name, 120);
  if (!name) return undefined;

  const description = cleanText(nested.description ?? nested.about, 360);
  const region = cleanText(nested.region, 80);
  const image = sanitizeHttpUrl(nested.image ?? nested.picture);
  const website = sanitizeHttpUrl(nested.website);
  const publicBaseUrl = sanitizeHttpUrl(
    container.publicBaseUrl ?? nested.publicBaseUrl ?? fallbackPublicBaseUrl,
  );

  const rawNpub = typeof nested.npub === "string" ? nested.npub.trim() : "";
  const npub = NPUB_RE.test(rawNpub) ? rawNpub : undefined;

  const rawHex =
    typeof nested.pubkeyHex === "string"
      ? nested.pubkeyHex.trim().toLowerCase()
      : "";
  const pubkeyHex = HEX_PUBKEY_RE.test(rawHex) ? rawHex : undefined;

  return {
    name,
    ...(description ? { description } : {}),
    ...(image ? { image } : {}),
    ...(website ? { website } : {}),
    ...(region ? { region } : {}),
    ...(npub ? { npub } : {}),
    ...(pubkeyHex ? { pubkeyHex } : {}),
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
  };
}

/** Extract optional `server` branding from a signed Nostr map announcement's JSON content. */
export function extractAnnouncementServerProfile(
  content: unknown,
  pubkeyHex?: string,
): ServerProfile | undefined {
  if (typeof content !== "string" || !content.trim().startsWith("{")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || !parsed.server) {
      return undefined;
    }
    const profile = parseServerProfile({ server: parsed.server });
    if (!profile) return undefined;
    if (!profile.pubkeyHex && pubkeyHex && HEX_PUBKEY_RE.test(pubkeyHex)) {
      profile.pubkeyHex = pubkeyHex.toLowerCase();
    }
    return profile;
  } catch {
    return undefined;
  }
}

/** Build a 1–2 character monogram for avatar fallback badges. */
export function profileMonogram(name: string): string {
  const words = name
    .trim()
    .split(/[\s·\-_/]+/)
    .map((part) => [...part].filter((ch) => /[\p{L}\p{N}]/u.test(ch)).join(""))
    .filter(Boolean);
  if (words.length >= 2) {
    const first = [...words[0]!][0] ?? "";
    const second = [...words[1]!][0] ?? "";
    const pair = (first + second).toUpperCase();
    if (pair) return pair;
  }
  if (words.length === 1) {
    const chars = [...words[0]!].slice(0, 2).join("").toUpperCase();
    if (chars) return chars;
  }
  return "A";
}

export function formatShortNpub(npub: string): string {
  if (npub.length <= 18) return npub;
  return `${npub.slice(0, 11)}…${npub.slice(-6)}`;
}

/** Safely render connected server branding using only DOM node construction (`textContent` / `createElement`). */
export function renderServerProfile(
  container: HTMLElement,
  profile: ServerProfile | undefined,
): void {
  if (!profile) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }

  container.hidden = false;
  const card = document.createElement("div");
  card.className = "server-brand-card";

  const avatar = document.createElement("div");
  avatar.className = "server-brand-avatar";

  const monogram = document.createElement("span");
  monogram.className = "server-brand-monogram";
  monogram.setAttribute("aria-hidden", "true");
  monogram.textContent = profileMonogram(profile.name);
  avatar.append(monogram);

  if (profile.image) {
    const img = document.createElement("img");
    img.className = "server-brand-img";
    img.src = profile.image;
    img.alt = "";
    img.width = 40;
    img.height = 40;
    img.loading = "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    monogram.hidden = true;
    img.onerror = () => {
      img.remove();
      monogram.hidden = false;
    };
    avatar.append(img);
  }

  const body = document.createElement("div");
  body.className = "server-brand-body";

  const titleRow = document.createElement("div");
  titleRow.className = "server-brand-title-row";

  const nameEl = document.createElement("strong");
  nameEl.className = "server-brand-name";
  nameEl.textContent = profile.name;
  titleRow.append(nameEl);

  if (profile.region) {
    const regionEl = document.createElement("span");
    regionEl.className = "server-brand-region";
    regionEl.textContent = profile.region;
    titleRow.append(regionEl);
  }
  body.append(titleRow);

  if (profile.description) {
    const descEl = document.createElement("p");
    descEl.className = "server-brand-desc";
    descEl.textContent = profile.description;
    body.append(descEl);
  }

  if (profile.website || profile.npub) {
    const metaRow = document.createElement("div");
    metaRow.className = "server-brand-meta";

    if (profile.website) {
      const link = document.createElement("a");
      link.className = "server-brand-link";
      link.href = profile.website;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      try {
        link.textContent = new URL(profile.website).hostname.replace(/^www\./, "");
      } catch {
        link.textContent = "Website";
      }
      metaRow.append(link);
    }

    if (profile.npub) {
      const npubEl = document.createElement("code");
      npubEl.className = "server-brand-npub";
      npubEl.title = profile.npub;
      npubEl.textContent = formatShortNpub(profile.npub);
      metaRow.append(npubEl);
    }

    body.append(metaRow);
  }

  card.append(avatar, body);
  container.replaceChildren(card);
}

/** Fetch `/catalog` and extract optional `serverProfile`, falling back cleanly on older or offline servers. */
export async function fetchServerProfile(
  catalogUrl: string,
  options: {
    signal?: AbortSignal;
    headers?: Record<string, string>;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<ServerProfile | undefined> {
  const safeUrl = sanitizeHttpUrl(catalogUrl);
  if (!safeUrl) return undefined;
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(safeUrl, {
      ...(options.headers ? { headers: options.headers } : {}),
      cache: "no-store",
      signal: options.signal,
    });
    if (!response.ok) return undefined;
    const data: unknown = await response.json();
    return parseServerProfile(data);
  } catch {
    return undefined;
  }
}
