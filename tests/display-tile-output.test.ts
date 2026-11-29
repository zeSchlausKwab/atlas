import { expect, test } from "bun:test";
import {
  consumeDisplayTileStream,
  type NativeTileMetadata,
} from "../packages/cli/src/partitioned-tiles";

const text = new TextEncoder();

function frame(key: string, body = new Uint8Array()) {
  const k = text.encode(key);
  const out = new Uint8Array(8 + k.length + body.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, k.length, true);
  v.setUint32(4, body.length, true);
  out.set(k, 8);
  out.set(body, 8 + k.length);
  return out;
}

const protocol = (windowBytes = 4 * 1024 * 1024, credits = 4) =>
  frame(
    "protocol",
    text.encode(JSON.stringify({ version: 1, windowBytes, credits })),
  );

const sampleMeta: NativeTileMetadata = {
  buildingHeights: { tagged: 1, estimated: 2, missing: 3, maxMeters: 24 },
  scanned: 100,
  cursor: 42,
  tiles: 2,
  features: 5,
};

const metadata = () =>
  frame("metadata", text.encode(JSON.stringify(sampleMeta)));

function til2Frame(key: string, featureCount = 1, extraBytes = 16) {
  const body = new Uint8Array(8 + extraBytes);
  body.set(text.encode("TIL2"));
  new DataView(body.buffer).setUint32(4, featureCount, true);
  return frame(key, body);
}

async function* parts(frames: Uint8Array[], split = 0) {
  for (const f of frames) {
    if (split > 0 && split < f.length) {
      yield f.subarray(0, split);
      yield f.subarray(split);
    } else {
      yield f;
    }
  }
}

test("display tile ACK waits for slow async writer across split chunks", async () => {
  let written = 0;
  let acks = 0;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const ac = new AbortController();

  const run = consumeDisplayTileStream({
    chunks: parts(
      [
        protocol(1024 * 1024, 4),
        til2Frame("tile/land/10/556/355", 2),
        frame("ack"),
        til2Frame("tile/roads/10/556/355", 3),
        frame("ack"),
        metadata(),
      ],
      5,
    ),
    signal: ac.signal,
    requireAck: true,
    onTile: async () => {
      if (written === 0) {
        started.resolve();
        await finish.promise;
      }
      written++;
    },
    acknowledge: async () => {
      expect(written).toBe(++acks);
    },
  });

  await started.promise;
  expect(acks).toBe(0);
  finish.resolve();
  expect(await run).toEqual(sampleMeta);
  expect(acks).toBe(2);
});

test("display tile batch checkpoints work cleanly inside ACK window", async () => {
  const batches: Array<{ cursor: number; scanned: number }> = [];
  let acks = 0;
  const result = await consumeDisplayTileStream({
    chunks: parts([
      protocol(1024 * 1024, 4),
      til2Frame("tile/land/12/2225/1420", 4),
      frame("batch", text.encode(JSON.stringify({ cursor: 99, scanned: 50 }))),
      frame("ack"),
      metadata(),
    ]),
    signal: new AbortController().signal,
    requireAck: true,
    onTile: async () => {},
    onBatch: async (b) => {
      batches.push(b);
    },
    acknowledge: async () => {
      acks++;
    },
  });
  expect(result).toEqual(sampleMeta);
  expect(batches).toEqual([{ cursor: 99, scanned: 50 }]);
  expect(acks).toBe(1);
});

test("missing credit boundaries cannot grow an unbounded display output queue", async () => {
  await expect(
    consumeDisplayTileStream({
      chunks: parts([
        protocol(1024, 4),
        til2Frame("tile/land/10/1/1", 1, 600),
        til2Frame("tile/land/10/1/2", 1, 600),
      ]),
      signal: new AbortController().signal,
      requireAck: true,
      onTile: async () => {},
      acknowledge: async () => {},
    }),
  ).rejects.toThrow("output window");
});

test("older native display-tiles binary fails early with rebuild instruction", async () => {
  await expect(
    consumeDisplayTileStream({
      chunks: parts([til2Frame("tile/land/10/1/1", 1)]),
      signal: new AbortController().signal,
      requireAck: true,
      onTile: async () => {},
      acknowledge: async () => {},
    }),
  ).rejects.toThrow("rebuild display-tiles");
});

test("truncation, missing metadata, and unacknowledged trailing tiles fail cleanly", async () => {
  for (const frames of [
    [protocol(), til2Frame("tile/land/10/1/1", 1).slice(0, -1)],
    [protocol(), til2Frame("tile/land/10/1/1", 1), frame("ack")],
    [protocol(), frame("ack")],
    [protocol(), til2Frame("tile/land/10/1/1", 1), metadata()],
  ]) {
    await expect(
      consumeDisplayTileStream({
        chunks: parts(frames),
        signal: new AbortController().signal,
        requireAck: true,
        onTile: async () => {},
        acknowledge: async () => {},
      }),
    ).rejects.toThrow();
  }
});

test("cancellation aborts before sending another ACK", async () => {
  const ac = new AbortController();
  let acked = false;
  await expect(
    consumeDisplayTileStream({
      chunks: parts([
        protocol(),
        til2Frame("tile/land/10/1/1", 1),
        frame("ack"),
      ]),
      signal: ac.signal,
      requireAck: true,
      onTile: async () => {
        ac.abort();
      },
      acknowledge: async () => {
        acked = true;
      },
    }),
  ).rejects.toThrow();
  expect(acked).toBe(false);
});
