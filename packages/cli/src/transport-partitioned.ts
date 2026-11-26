import {
  validateRoutingFederation,
  type RoutingFederation,
} from "../../format/src/routing-contract";
import { consumeRoutingOutput } from "./routing-output";
import { spawn } from "node:child_process";
import { nativeDiagnostics } from "./native-diagnostics";
import { fileURLToPath } from "node:url";
import { ensureNativeBinary } from "../../provisioning/src/native-binary";
import type { BlockWriter } from "./stream-writer";
import {
  TRANSPORT_MODES,
  type RoutingCellZoom,
  type TransportMetadata,
  type TransportMode,
} from "../../format/src/index";
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
/** Consume a native framed stream with backpressure; neither side buffers the full graph. */
export async function addPartitionedTransport(
  writer: BlockWriter,
  input: string,
  work: string,
  modes: readonly TransportMode[] = TRANSPORT_MODES,
  signal = new AbortController().signal,
  progress: (message: string) => void = console.log,
  sourceHash = "",
  federation?: RoutingFederation,
  options: { codec?: "rcl2" | "rcl3" | "rcl4"; mld?: boolean } = {},
): Promise<TransportMetadata> {
  signal.throwIfAborted();
  if (federation) validateRoutingFederation(federation);
  const codec = options.codec ?? (federation ? "rcl3" : "rcl2");
  const binary = await ensureNativeBinary("transport-partitioned", {
    signal,
    progress,
  });
  const child = spawn(binary, [input, work], {
      cwd: ROOT,
      env: {
        ...process.env,
        TMPDIR: work,
        ATLAS_GRAPH_SOURCE_HASH: sourceHash,
        ATLAS_GRAPH_OUTPUT_ACK: "1",
        ATLAS_ROUTING_IDS:
          codec === "rcl4"
            ? "osm-way-segment-v1"
            : (federation?.segmentIdentity ?? "legacy"),
        ...(codec === "rcl4" ? { ATLAS_ROUTING_CODEC: "rcl4" } : {}),
        ...(options.mld ? { ATLAS_ROUTING_MLD: "1" } : {}),
      },
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const kill = () => {
    try {
      if (child.pid && process.platform !== "win32")
        process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {}
  };
  signal.addEventListener("abort", kill, { once: true });
  if (signal.aborted) kill();
  const diagnostics = nativeDiagnostics(child, progress);
  const { exited, stderr } = diagnostics;
  // Pipe errors are reported by the awaited write callback, including cancellation.
  child.stdin!.on("error", () => {});
  try {
    const metadata = await consumeRoutingOutput(
      writer,
      child.stdout!,
      modes,
      !!federation,
      () =>
        new Promise<void>((resolve, reject) => {
          child.stdin!.write(Uint8Array.of(1), (error) =>
            error ? reject(error) : resolve(),
          );
        }),
      signal,
      async () => {
        const exit = await exited;
        signal.throwIfAborted();
        return exit.code !== 0
          ? await diagnostics.failure("Partitioned graph compiler")
          : new Error("Truncated native compiler frame");
      },
      { codec },
    );
    const [{ code }] = await Promise.all([exited, stderr]);
    signal.throwIfAborted();
    if (code !== 0 || !metadata)
      throw await diagnostics.failure("Partitioned graph compiler");
    if (federation && modes.some((mode) => metadata[mode].skippedWays))
      throw new Error(
        "Incomplete routing source: missing way coordinates prevent federation",
      );
    return {
      version: 1,
      statistics: "cell-records",
      ...(federation ? { federation } : {}),
      profiles: Object.fromEntries(
        modes.map((mode) => {
          const { zooms, overlayCodec, ...rest } = metadata[mode];
          return [
            mode,
            {
              ...rest,
              prefix: `routing/${mode}/cells`,
              zoom: 14 as const,
              ...(Array.isArray(zooms) && zooms.length
                ? { zooms: zooms as RoutingCellZoom[] }
                : {}),
              codec,
              ...(overlayCodec === "mld1" ? { overlayCodec: "mld1" as const } : {}),
            },
          ];
        }),
      ),
    };
  } finally {
    signal.removeEventListener("abort", kill);
    kill();
    await stderr.catch(() => {});
  }
}
