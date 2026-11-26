import type { AdminEventTopic } from "../../server/admin-events";

type Listener = (detail: { topic: AdminEventTopic; reason?: string; id?: string }) => void;

const listeners = new Map<AdminEventTopic, Set<Listener>>();
const fallbackHandlers = new Set<() => void>();
const authErrorHandlers = new Set<() => void>();

let source: EventSource | undefined;
let connected = false;
let needsCatchup = false;
let fallbackTimer: ReturnType<typeof setInterval> | undefined;
let started = false;
let authProbeInFlight = false;

const ALL_TOPICS: readonly AdminEventTopic[] = [
  "preparations",
  "sources",
  "uploads",
  "discovery",
  "federation",
  "policy",
];

function startFallbackPolling() {
  if (fallbackTimer) return;
  fallbackTimer = setInterval(() => {
    if (document.hidden || connected) return;
    for (const fn of fallbackHandlers) fn();
  }, 3000);
}

function stopFallbackPolling() {
  if (!fallbackTimer) return;
  clearInterval(fallbackTimer);
  fallbackTimer = undefined;
}

async function probeAuthOnDisconnect() {
  if (authProbeInFlight) return;
  authProbeInFlight = true;
  try {
    const r = await fetch("/admin/auth/status", { cache: "no-store" });
    if (r.ok) {
      const status = (await r.json()) as {
        authRequired?: boolean;
        authenticated?: boolean;
      };
      if (status.authRequired && !status.authenticated) {
        stopAdminEvents();
        for (const fn of authErrorHandlers) fn();
      }
    }
  } catch {
    // Transient network drop; EventSource will auto-reconnect while fallback polling runs.
  } finally {
    authProbeInFlight = false;
  }
}

export function isAdminEventsConnected(): boolean {
  return connected;
}

export function onAdminEvent(topic: AdminEventTopic, listener: Listener): () => void {
  let set = listeners.get(topic);
  if (!set) {
    set = new Set();
    listeners.set(topic, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

/** Register a fallback refresher called ONLY while the SSE stream is disconnected. */
export function onAdminEventsFallback(refresh: () => void): () => void {
  fallbackHandlers.add(refresh);
  return () => {
    fallbackHandlers.delete(refresh);
  };
}

export function onAdminAuthExpired(listener: () => void): () => void {
  authErrorHandlers.add(listener);
  return () => {
    authErrorHandlers.delete(listener);
  };
}

export function startAdminEvents() {
  if (started) return;
  started = true;
  if (typeof EventSource === "undefined") {
    startFallbackPolling();
    return;
  }
  source = new EventSource("/admin/events");
  const markConnected = () => {
    const shouldCatchUp = needsCatchup;
    connected = true;
    needsCatchup = false;
    stopFallbackPolling();
    // Catch up once after a network drop or sign-out/sign-in reconnect.
    if (shouldCatchUp) {
      for (const fn of fallbackHandlers) fn();
    }
  };
  source.addEventListener("connected", markConnected);
  source.onopen = markConnected;
  source.onerror = () => {
    connected = false;
    needsCatchup = true;
    startFallbackPolling();
    void probeAuthOnDisconnect();
  };
  for (const topic of ALL_TOPICS) {
    source.addEventListener(topic, (event) => {
      let detail: { topic: AdminEventTopic; reason?: string; id?: string } = {
        topic,
      };
      try {
        const parsed = JSON.parse((event as MessageEvent).data);
        detail = { topic, reason: parsed.reason, id: parsed.id };
      } catch {}
      const set = listeners.get(topic);
      if (set) {
        for (const fn of set) fn(detail);
      }
    });
  }
  window.addEventListener(
    "pagehide",
    () => {
      stopAdminEvents();
    },
    { once: true },
  );
}

export function stopAdminEvents() {
  started = false;
  connected = false;
  needsCatchup = true;
  stopFallbackPolling();
  source?.close();
  source = undefined;
}
