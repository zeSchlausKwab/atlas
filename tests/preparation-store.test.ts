import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  PreparationStore,
  preparationIdentity,
  type PreparationRecipe,
} from "../packages/provisioning/src/preparation-store";
const recipe: PreparationRecipe = {
  stage: "test-source",
  version: 1,
  source: "a".repeat(64),
  implementation: "b".repeat(64),
  inputs: { pbf: "c".repeat(64) },
  parameters: { objects: true, options: { b: 2, a: 1 } },
  retention: { tags: "all", geometry: "whole objects" },
};
test("source, code, retention and options identify shared preparations; property order does not", () => {
  const id = preparationIdentity(recipe);
  expect(
    preparationIdentity({
      ...recipe,
      parameters: { options: { a: 1, b: 2 }, objects: true },
    }),
  ).toBe(id);
  for (const changed of [
    { source: "d".repeat(64) },
    { implementation: "e".repeat(64) },
    { version: 2 },
    { retention: { tags: "names only" } },
    { parameters: { objects: false } },
  ])
    expect(preparationIdentity({ ...recipe, ...changed })).not.toBe(id);
});
test("verified immutable reuse, active-entry eviction protection and corruption refusal", async () => {
  const root = await mkdtemp("/tmp/atlas-preparation-store-");
  const store = new PreparationStore(root);
  let builds = 0;
  let releaseBuild!: () => void;
  let buildStarted!: () => void;
  let gate: Promise<void> | undefined;
  const build = async (path: string) => {
    builds++;
    buildStarted?.();
    if (gate) await gate;
    await Bun.write(path, "same source bytes");
  };
  try {
    // While an exclusive write build is in progress, a concurrent caller must wait.
    const started = new Promise<void>((r) => (buildStarted = r));
    gate = new Promise<void>((r) => (releaseBuild = r));
    const buildingFirst = store.acquire(recipe, build);
    await started;
    let waiting!: () => void;
    const blocked = new Promise<void>((r) => (waiting = r));
    const stop = new AbortController();
    const next = store.acquire(recipe, build, stop.signal, (m) => {
      if (m.startsWith("Waiting")) waiting();
    });
    await blocked;
    stop.abort();
    await expect(next).rejects.toThrow();
    releaseBuild();
    gate = undefined;
    const first = await buildingFirst;
    expect(first.reused).toBe(false);
    // Shared read leases allow concurrent readers while blocking eviction.
    await expect(store.remove(first.receipt.id)).rejects.toThrow("in use");
    const concurrent = await store.acquire(recipe, build);
    expect(concurrent.reused).toBe(true);
    expect(builds).toBe(1);
    await expect(store.remove(first.receipt.id)).rejects.toThrow("in use");
    first.release();
    await expect(store.remove(first.receipt.id)).rejects.toThrow("in use");
    concurrent.release();
    const second = await store.acquire(recipe, build);
    expect(second.reused).toBe(true);
    expect(builds).toBe(1);
    second.release();
    await Bun.write(second.path, "changed contents");
    await expect(store.acquire(recipe, build)).rejects.toThrow(
      "changed on disk",
    );
    expect(builds).toBe(1);
    await store.remove(second.receipt.id);
    const third = await store.acquire(recipe, build);
    expect(third.reused).toBe(false);
    expect(builds).toBe(2);
    third.release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("failed preparations preserve resumable work but cannot be advertised as ready", async () => {
  const root = await mkdtemp("/tmp/atlas-preparation-retry-");
  const store = new PreparationStore(root);
  try {
    await expect(
      store.acquire(recipe, async (path, work) => {
        await Bun.write(join(work, "checkpoint"), "committed batch");
        await Bun.write(path, "unfinished");
        throw new Error("interrupted");
      }),
    ).rejects.toThrow("interrupted");
    expect((await store.list())[0]?.receipt).toBeUndefined();
    const result = await store.acquire(recipe, async (path, work) => {
      expect(await Bun.file(join(work, "checkpoint")).text()).toBe(
        "committed batch",
      );
      await Bun.write(path, "finished");
    });
    expect(result.reused).toBe(false);
    result.release();
    expect((await store.list())[0]?.receipt?.bytes).toBe(8);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("crashed processes release their preparation lease without stale PID cleanup", async () => {
  const root = await mkdtemp("/tmp/atlas-preparation-crash-");
  const modulePath = new URL(
    "../packages/provisioning/src/preparation-store.ts",
    import.meta.url,
  ).pathname;
  const script = join(root, "child.ts");
  await Bun.write(
    script,
    `import { PreparationStore } from ${JSON.stringify(modulePath)};
    await new PreparationStore(${JSON.stringify(root)}).acquire(${JSON.stringify(recipe)}, async (path) => {
      await Bun.write(path, 'incomplete'); console.log('locked'); await new Promise(() => {});
    });`,
  );
  const child = Bun.spawn([process.execPath, script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const output = child.stdout.getReader();
    expect(new TextDecoder().decode((await output.read()).value)).toContain(
      "locked",
    );
    child.kill("SIGKILL");
    await child.exited;
    const result = await new PreparationStore(root).acquire(
      recipe,
      async (path) => {
        await Bun.write(path, "recovered");
      },
    );
    result.release();
    expect(result.receipt.bytes).toBe(9);
  } finally {
    child.kill();
    await rm(root, { recursive: true, force: true });
  }
});
test("cancellation before publication preserves completed work without publishing a receipt", async () => {
  const root = await mkdtemp("/tmp/atlas-preparation-cancel-");
  const store = new PreparationStore(root),
    stop = new AbortController();
  try {
    await expect(
      store.acquire(
        recipe,
        async (path, work) => {
          await Bun.write(path, "finished stage");
          await Bun.write(join(work, "checkpoint"), "complete");
          stop.abort(new Error("cancelled before publication"));
        },
        stop.signal,
      ),
    ).rejects.toThrow("cancelled before publication");
    expect((await store.list())[0]?.receipt).toBeUndefined();
    const resumed = await store.acquire(recipe, async (path, work) => {
      expect(await Bun.file(path).text()).toBe("finished stage");
      expect(await Bun.file(join(work, "checkpoint")).text()).toBe("complete");
    });
    expect(resumed.reused).toBe(false);
    resumed.release();
    expect((await store.list())[0]?.receipt?.sha256).toBe(
      resumed.receipt.sha256,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
