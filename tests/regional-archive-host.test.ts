import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { regionalArchive } from "../experiments/regional-scene/archive-host";
import { workspaceFixture } from "./helpers/workspace-fixture";

test("a regional map link serves ranges, the browser preflight and a pinned server lookup", async () => {
  const { bytes, reader } = await workspaceFixture();
  const snapshot = reader.index.manifest.snapshot;
  reader.dispose();
  const directory = await mkdtemp(join(tmpdir(), "atlas-regional-host-"));
  const file = join(directory, "demo.atlas");
  const origin = "http://127.0.0.1:5186";
  const base = "http://127.0.0.1:5190/demo";
  try {
    await Bun.write(file, bytes);
    const host = await regionalArchive(file, "/demo.atlas", new Set([origin]));
    try {
      const data = await host.fetch(
        new Request(base + ".atlas", { headers: { Range: "bytes=0-7" } }),
      );
      expect(data?.status).toBe(206);
      expect(data?.headers.get("etag")).toBe('"' + snapshot + '"');
      expect((await data!.arrayBuffer()).byteLength).toBe(8);
      const url = base + "/api/chat_tools";
      const preflight = (requestOrigin: string) =>
        host.fetch(
          new Request(url, {
            method: "OPTIONS",
            headers: {
              Origin: requestOrigin,
              "Access-Control-Request-Method": "POST",
              "Access-Control-Request-Headers": "content-type",
            },
          }),
        );
      const permitted = await preflight(origin);
      expect(permitted?.status).toBe(204);
      expect(permitted?.headers.get("access-control-allow-origin")).toBe(
        origin,
      );
      expect((await preflight("https://unrelated.example"))?.status).toBe(403);
      expect(host.fetch(new Request(base + "/admin"))).toBeUndefined();
      const session = crypto.randomUUID();
      const call = (tool: string, input: unknown, identity = snapshot) =>
        host.fetch(
          new Request(url, {
            method: "POST",
            headers: { Origin: origin, "Content-Type": "application/json" },
            body: JSON.stringify({
              snapshot: identity,
              version: "1.0.0",
              implementation: "atlas-chat-1",
              input: { session, tool, input },
            }),
          }),
        );
      expect((await call("__catalog", {}, "0".repeat(64)))?.ok).toBe(false);
      const catalog = await call("__catalog", {});
      expect(catalog?.status).toBe(200);
      expect(catalog?.headers.get("access-control-expose-headers")).toContain(
        "X-Atlas-Snapshot",
      );
      expect(catalog?.headers.get("x-atlas-snapshot")).toBe(snapshot);
      expect((await catalog!.json()).result.tools).toContain("street_pattern");
      const result = await call("search", { query: "Testgasse 12" });
      const body = await result!.json();
      expect(body.provenance.snapshot).toBe(snapshot);
      expect(
        body.result.matches.some((m: { id: string }) => m.id === "way/10"),
      ).toBe(true);
      expect((await call("__clear", {}))?.status).toBe(200);
    } finally {
      await host.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
