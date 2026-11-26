import { decodePostingChunk, type PostingChunk } from "./posting-spool";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { BlockWriter } from "../../cli/src/stream-writer";
import { parallelMap } from "../../compiler/src/process-pool";
import { measuredProgress } from "../../provisioning/src/compiler-progress";
import {
  RECORDS_PER_PAGE,
  POSTINGS_PER_PAGE,
  encodePostingPage,
  ordinalKey,
  termKey,
  MAX_SEARCH_PAGE,
  type Term,
} from "./paging";
import type { IndexTask, IndexResult } from "./search-index-worker";

type PostingRow = PostingChunk & { bucket: number; term: string };

interface HeapEntry {
  row: PostingRow;
  iter: Iterator<PostingRow>;
}

function compareRows(a: PostingRow, b: PostingRow): number {
  if (a.bucket !== b.bucket) return a.bucket - b.bucket;
  if (a.term !== b.term) return a.term < b.term ? -1 : 1;
  return a.first - b.first;
}

class PostingMinHeap {
  private items: HeapEntry[] = [];
  get size() {
    return this.items.length;
  }
  push(entry: HeapEntry) {
    const items = this.items;
    items.push(entry);
    let i = items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (compareRows(items[i]!.row, items[p]!.row) >= 0) break;
      const tmp = items[p]!;
      items[p] = items[i]!;
      items[i] = tmp;
      i = p;
    }
  }
  pop(): HeapEntry | undefined {
    const items = this.items;
    if (!items.length) return undefined;
    const top = items[0]!;
    const last = items.pop()!;
    if (items.length) {
      items[0] = last;
      let i = 0;
      const n = items.length;
      while (true) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        if (l < n && compareRows(items[l]!.row, items[smallest]!.row) < 0)
          smallest = l;
        if (r < n && compareRows(items[r]!.row, items[smallest]!.row) < 0)
          smallest = r;
        if (smallest === i) break;
        const tmp = items[i]!;
        items[i] = items[smallest]!;
        items[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

/** Build independent ordinal ranges, then perform a k-way streaming merge across any number of shards
 * without hitting SQLite's SQLITE_MAX_ATTACHED (10) limit. */
export async function parallelNameIndex(
  source: Database,
  path: string,
  writer: BlockWriter,
  workers: number,
  signal: AbortSignal | undefined,
  progress: (line: string) => void,
) {
  if (!Number.isInteger(workers) || workers < 1 || workers > 64)
    throw new Error("Search index workers must be an integer from 1 to 64");
  const total = source
    .query<{ n: number }, []>("SELECT count(*) AS n FROM locations")
    .get()!.n;
  if (total >= 2 ** 32) throw new Error("Search record identity overflow");
  const work = await mkdtemp(resolve(path) + ".parallel-");
  const shards: Database[] = [];
  try {
    const stride = Math.max(
      RECORDS_PER_PAGE,
      Math.ceil(total / workers / RECORDS_PER_PAGE) * RECORDS_PER_PAGE,
    );
    const tasks: IndexTask[] = [];
    const planProgress = measuredProgress(
      progress,
      "search-partitions",
      "Partitioning search records",
      total,
      "records",
    );
    let ordinal = 0;
    // One ordered scan for all boundaries; repeated OFFSET queries would rescan large sources.
    for (const { id } of source
      .query<{ id: string }, []>("SELECT id FROM locations ORDER BY id")
      .iterate()) {
      signal?.throwIfAborted();
      if (ordinal % stride === 0)
        tasks.push({
          source: resolve(path),
          path: `${work}/${tasks.length}.sqlite`,
          first: id,
          start: ordinal,
          count: Math.min(stride, total - ordinal),
        });
      if (++ordinal % 10000 === 0) {
        planProgress(ordinal);
        await Bun.sleep(0);
      }
    }
    if (ordinal !== total)
      throw new Error("Search source changed during partition planning");
    planProgress(total);
    const done = tasks.map(() => 0),
      sorted = tasks.map(() => false);
    const report = measuredProgress(
      progress,
      "search-records",
      `Building search name index (${tasks.length} workers)`,
      total,
      "records",
    );
    let sortProgress: ReturnType<typeof measuredProgress> | undefined;
    const concurrency = Math.min(workers, 8);
    const results: Array<{ start: number; result: IndexResult }> = [];
    for await (const { input, result } of parallelMap<IndexTask, IndexResult>(
      new URL("./search-index-worker.ts", import.meta.url),
      tasks,
      concurrency,
      signal,
      (i, value) => {
        done[i] = value.records;
        sorted[i] = value.sorted;
        const completed = done.reduce((a, b) => a + b, 0);
        if (!sortProgress) report(completed);
        if (completed === total) {
          sortProgress ??= measuredProgress(
            progress,
            "search-sort",
            "Sorting search shards",
            tasks.length,
            "blocks",
          );
          sortProgress(sorted.filter(Boolean).length);
        }
      },
      work,
    ))
      results.push({ start: input.start, result });
    signal?.throwIfAborted();
    results.sort((a, b) => a.start - b.start);
    const encode = new TextEncoder();
    const write = async (key: string, value: unknown, features = 0) => {
      signal?.throwIfAborted();
      const bytes = encode.encode(JSON.stringify(value));
      if (bytes.length > MAX_SEARCH_PAGE)
        throw new Error(`${key} exceeds 4 MiB`);
      await writer.add({ key, bytes, features });
    };
    const writeBinary = async (
      key: string,
      bytes: Uint8Array,
      features = 0,
    ) => {
      signal?.throwIfAborted();
      if (bytes.length > MAX_SEARCH_PAGE)
        throw new Error(`${key} exceeds 4 MiB`);
      await writer.add({ key, bytes, features });
    };
    // Open each shard independently (bypasses SQLITE_MAX_ATTACHED=10 completely).
    for (const { result } of results) {
      const db = new Database(result.path, { readonly: true });
      db.run("PRAGMA query_only=ON; PRAGMA cache_size=-4096; PRAGMA mmap_size=0");
      shards.push(db);
    }
    if (shards.length) {
      const recordsReport = measuredProgress(
        progress,
        "search-record-pages",
        "Packing search records",
        total,
        "records",
      );
      let count = 0;
      // Shards partition record pages into strictly increasing contiguous ranges.
      for (const db of shards) {
        for (const row of db
          .query<
            { page: number; json: string; count: number },
            []
          >("SELECT page,json,count FROM records ORDER BY page")
          .iterate()) {
          signal?.throwIfAborted();
          await writer.add({
            key: ordinalKey("records", row.page),
            bytes: encode.encode(row.json),
            features: row.count,
          });
          count += row.count;
          recordsReport(count);
        }
      }
      const postingReport = measuredProgress(
        progress,
        "search-postings",
        "Merging and packing search postings",
        results.reduce((n, r) => n + r.result.postings, 0),
        "records",
      );
      // K-way streaming merge over pre-sorted shard posting tables.
      const heap = new PostingMinHeap();
      for (const db of shards) {
        const iter = db
          .query<
            PostingRow,
            []
          >("SELECT bucket,term,first,count,data FROM postings ORDER BY bucket,term,first")
          .iterate();
        const next = iter.next();
        if (!next.done) heap.push({ row: next.value, iter });
      }
      let posted = 0,
        postingPage = 0,
        bucket = -1,
        catalog: Term[] = [],
        term: Term | undefined,
        ids: number[] = [];
      const page = async () => {
        if (ids.length) {
          await writeBinary(
            ordinalKey("postings", postingPage++),
            encodePostingPage(ids),
          );
          term!.maxIds!.push(ids[ids.length - 1]!);
          term!.pages++;
          ids = [];
        }
      };
      const finishTerm = async () => {
        if (term) {
          await page();
          catalog.push(term);
          if (catalog.length > 10000)
            throw new Error("Search term hash bucket is too large");
        }
      };
      while (heap.size > 0) {
        const entry = heap.pop()!;
        const row = entry.row;
        const next = entry.iter.next();
        if (!next.done) heap.push({ row: next.value, iter: entry.iter });
        if (!term || term.term !== row.term || bucket !== row.bucket) {
          await finishTerm();
          if (bucket !== row.bucket) {
            if (bucket >= 0)
              await write(termKey(bucket), {
                schema: "terms-v3",
                terms: catalog,
              });
            bucket = row.bucket;
            catalog = [];
          }
          term = {
            term: row.term,
            count: 0,
            start: postingPage,
            pages: 0,
            maxIds: [],
          };
        }
        signal?.throwIfAborted();
        for (const rid of decodePostingChunk(row)) {
          term.count++;
          ids.push(rid);
          if (ids.length === POSTINGS_PER_PAGE) await page();
          if (++posted % 10000 === 0) {
            signal?.throwIfAborted();
            postingReport(posted);
          }
        }
      }
      await finishTerm();
      if (bucket >= 0)
        await write(termKey(bucket), { schema: "terms-v3", terms: catalog });
      postingReport(posted);
    }
    return { records: total, pages: Math.ceil(total / RECORDS_PER_PAGE) };
  } finally {
    for (const db of shards) db.close();
    await rm(work, { recursive: true, force: true });
  }
}
