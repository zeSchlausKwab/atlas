export type UuidV4 = `${string}-${string}-${string}-${string}-${string}`;

/**
 * RFC 4122 v4 UUID generator that works in both secure contexts (`https://`, `localhost`)
 * and non-secure LAN HTTP contexts (`http://192.168.x.x`), including dedicated Web Workers
 * where `crypto.randomUUID` is unavailable.
 */
function fallbackRandomUuid(): UuidV4 {
  const bytes = new Uint8Array(16);
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join(
    "",
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function randomUuid(): UuidV4 {
  const c = globalThis.crypto;
  if (
    c &&
    typeof c.randomUUID === "function" &&
    c.randomUUID !== fallbackRandomUuid
  ) {
    return c.randomUUID() as UuidV4;
  }
  return fallbackRandomUuid();
}

export function installRandomUuidPolyfill(): void {
  const c = globalThis.crypto;
  if (!c || typeof c.randomUUID === "function") return;
  try {
    Object.defineProperty(c, "randomUUID", {
      value: fallbackRandomUuid,
      configurable: true,
      writable: true,
    });
  } catch {
    try {
      (c as Crypto & { randomUUID: () => UuidV4 }).randomUUID =
        fallbackRandomUuid;
    } catch {
      // Non-extensible crypto object; callers using randomUuid() still succeed.
    }
  }
}

installRandomUuidPolyfill();
