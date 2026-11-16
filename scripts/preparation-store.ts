import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { PreparationStore } from "../packages/provisioning/src/preparation-store";
const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: { store: { type: "string" }, help: { type: "boolean" } },
});
const [command, id] = positionals;
if (
  values.help ||
  !values.store ||
  !["list", "verify", "remove"].includes(command ?? "") ||
  (command !== "list" && !id) ||
  positionals.length > (command === "list" ? 1 : 2)
) {
  console.log(
    "Usage: bun run preparation:store <list | verify ID | remove ID> --store PATH\n" +
      "PATH is ATLAS_PREPARATION_STORE, or .osm-preparation beside the build workspaces.\n" +
      "Removal deletes only this derived entry and refuses active builds. Original PBFs and finished maps remain intact.",
  );
  process.exit(values.help ? 0 : 1);
}
const store = new PreparationStore(resolve(values.store));
if (command === "list") {
  const entries = await store.list();
  console.log(
    JSON.stringify(
      {
        store: store.root,
        readyBytes: entries.reduce((n, e) => n + (e.receipt?.bytes ?? 0), 0),
        entries: entries.map((e) => ({
          ...e,
          state: e.error
            ? "invalid"
            : e.receipt
              ? "ready"
              : "unfinished-or-removed",
        })),
      },
      null,
      2,
    ),
  );
} else if (command === "verify") {
  const entry = (await store.list()).find((e) => e.id === id);
  if (!entry?.receipt)
    throw new Error(
      entry?.error ?? "No completed preparation with that identity",
    );
  const lease = await store.acquire(
    entry.receipt.recipe,
    async () => {
      throw new Error("Preparation is no longer complete");
    },
    undefined,
    (message) => console.error(message),
  );
  try {
    console.log(JSON.stringify({ verified: true, ...lease.receipt }, null, 2));
  } finally {
    lease.release();
  }
} else {
  if (!(await store.list()).some((e) => e.id === id))
    throw new Error("Unknown preparation identity");
  await store.remove(id!);
  console.log(JSON.stringify({ removed: id, originalSourcesPreserved: true }));
}
