import type { BlockWriter } from "./stream-writer";
import type { TransportMode } from "../../format/src/index";

const LEGACY_WINDOW_BYTES = 1024 * 1024;
const MAX_WINDOW_BYTES = 16 * 1024 * 1024;
const MAX_CREDITS = 16;
const CELL_BYTES = 32 * 1024 * 1024;

/** Acknowledge only after every preceding archive write has completed.
 * Supports v1 (1 MiB stop-and-wait) and v2 (pipelined sliding credit window up to 16 MiB). */
export async function consumeRoutingOutput(
  writer: BlockWriter,
  chunks: AsyncIterable<Uint8Array>,
  modes: readonly TransportMode[],
  federated: boolean,
  acknowledge: () => Promise<void>,
  signal = new AbortController().signal,
  truncated = async () => new Error("Truncated native compiler frame"),
  options: { codec?: "rcl2" | "rcl3" | "rcl4" } = {},
) {
  const iterator = chunks[Symbol.asyncIterator]();
  let buffer: Uint8Array = new Uint8Array(0);
  let offset = 0,
    position = 0,
    lastKey = "start";
  async function take(n: number, eof = false): Promise<Uint8Array | null> {
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      signal.throwIfAborted();
      if (offset === buffer.length) {
        const v = await iterator.next();
        if (v.done) {
          if (eof && at === 0) return null;
          throw await truncated();
        }
        buffer = v.value;
        offset = 0;
      }
      const len = Math.min(n - at, buffer.length - offset);
      out.set(buffer.subarray(offset, offset + len), at);
      offset += len;
      at += len;
      position += len;
    }
    return out;
  }
  async function peekAvailable(n: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      if (signal.aborted) break;
      if (offset === buffer.length) {
        const v = await iterator.next();
        if (v.done) break;
        buffer = v.value;
        offset = 0;
      }
      const len = Math.min(n - at, buffer.length - offset);
      out.set(buffer.subarray(offset, offset + len), at);
      offset += len;
      at += len;
      position += len;
    }
    return out.subarray(0, at);
  }
  let protocol = false,
    windowBytes = LEGACY_WINDOW_BYTES,
    pending = 0,
    metadata: any;
  const decoder = new TextDecoder();
  while (true) {
    const header = await take(8, true);
    if (!header) break;
    const v = new DataView(header.buffer),
      kl = v.getUint32(0, true),
      len = v.getUint32(4, true);
    if (!kl || kl > 256 || len > CELL_BYTES) {
      const framePos = position - 8;
      let keyHint = "";
      if (kl > 0 && kl <= 256 && len > CELL_BYTES) {
        try {
          const raw = await peekAvailable(kl);
          if (raw.length > 0) {
            const safe = decoder.decode(raw).replace(/[^\x20-\x7e]/g, "?");
            keyHint = ` for "${safe}"`;
          }
        } catch {
          // Best-effort diagnostic only; preserve the frame length error.
        }
      }
      throw new Error(
        `Invalid routing output frame at byte ${framePos} after ${lastKey}: key ${kl} bytes, payload ${len} bytes (maximum ${CELL_BYTES})${keyHint}`,
      );
    }
    const key = decoder.decode((await take(kl))!);
    lastKey = key;
    if (!protocol && key !== "protocol")
      throw new Error(
        "Native routing compiler lacks acknowledged output; rebuild transport-partitioned",
      );
    if (
      (key === "protocol" && len > 1024) ||
      (key === "metadata" && len > 64 * 1024)
    )
      throw new Error(`Oversized routing ${key} frame`);
    const bytes = (await take(len))!;
    if (key === "protocol") {
      const p = JSON.parse(decoder.decode(bytes));
      const validV1 = p.version === 1 && p.windowBytes === LEGACY_WINDOW_BYTES;
      const validV2 =
        p.version === 2 &&
        Number.isInteger(p.windowBytes) &&
        p.windowBytes >= 1 &&
        p.windowBytes <= MAX_WINDOW_BYTES &&
        Number.isInteger(p.credits) &&
        p.credits >= 1 &&
        p.credits <= MAX_CREDITS;
      if (protocol || (!validV1 && !validV2))
        throw new Error("Unsupported routing output protocol");
      windowBytes = p.windowBytes;
      protocol = true;
      continue;
    }
    if (key === "ack") {
      if (len || !pending || metadata)
        throw new Error("Invalid routing output acknowledgment request");
      signal.throwIfAborted();
      await acknowledge();
      pending = 0;
      continue;
    }
    if (key === "metadata") {
      if (metadata || pending)
        throw new Error("Invalid routing output metadata order");
      metadata = JSON.parse(decoder.decode(bytes));
      continue;
    }
    const match =
      /^routing\/(walking|cycling|driving)\/cells\/(14|11|8)\/(\d+)\/(\d+)$/.exec(
        key,
      );
    if (!match || metadata) throw new Error("Invalid native compiler frame");
    const size = 8 + kl + len;
    if (pending && pending + size > windowBytes)
      throw new Error(
        "Native routing compiler exceeded its acknowledged output window",
      );
    const z = Number(match[2]);
    const magic = decoder.decode(bytes.subarray(0, 4));
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let features = 0;
    if (z === 11 || z === 8) {
      if (len < 44 || magic !== "MLD1" || dv.getUint32(4, true) !== z)
        throw new Error(
          "Native routing codec does not match the requested contract",
        );
      features = dv.getUint32(28, true);
    } else {
      const expectedCodec = (
        options.codec ?? (federated ? "rcl3" : "rcl2")
      ).toUpperCase();
      if (len < 28 || magic !== expectedCodec)
        throw new Error(
          "Native routing codec does not match the requested contract",
        );
      features = dv.getUint32(24, true);
    }
    pending += size;
    if (modes.includes(match[1] as TransportMode))
      await writer.add({
        key,
        bytes,
        features,
      });
  }
  if (!protocol || !metadata || pending) throw await truncated();
  return metadata;
}
