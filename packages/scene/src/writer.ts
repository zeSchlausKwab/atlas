import type { Geometry } from "geojson";
import type { BlockWriter } from "../../cli/src/stream-writer";
import {
  ROOT,
  pageKey,
  packKey,
  normalized,
  type Box,
  type Anchor,
  type SceneIndex,
} from "./automatic";
const encoder = new TextEncoder();
/** Emit independent, spatially-ordered evidence pages with a compact name-prefix index.
 * Shared water geometry is stored once. */
export class SceneWriter {
  index: SceneIndex = {
    version: 3,
    counts: { bridge: 0, island: 0 },
    pages: [],
    prefixes: [],
  };
  private page: Anchor[] = [];
  private pack: Record<string, Geometry> = {};
  private packSize = 2;
  private packNo = 0;
  private assigned = new Map<string, number>();
  private prefixPages = new Map<string, number[]>();
  constructor(readonly writer: BlockWriter) {}
  private async add(key: string, data: unknown) {
    await this.writer.add({ key, bytes: encoder.encode(JSON.stringify(data)) });
  }
  async shape(id: string, load: () => Geometry | Promise<Geometry>) {
    const existing = this.assigned.get(id);
    if (existing !== undefined) return existing;
    const g = await load(),
      size = encoder.encode(JSON.stringify(g)).length + id.length + 5;
    if (size > 15 * 1024 ** 2)
      throw Error("AI scene shape exceeds its 15 MiB limit: " + id);
    if (this.packSize > 2 && this.packSize + size > 256 * 1024) {
      await this.add(packKey(this.packNo++), this.pack);
      this.pack = {};
      this.packSize = 2;
    }
    this.pack[id] = g;
    this.packSize += size;
    this.assigned.set(id, this.packNo);
    return this.packNo;
  }
  private async flush() {
    if (!this.page.length) return;
    const first = this.page[0]!;
    const pageNo = this.index.pages.length;
    const bounds: Box = [...first.bounds];
    let named = 0;
    let water = 0;
    const pagePrefixes = new Set<string>();
    for (const a of this.page) {
      bounds[0] = Math.min(bounds[0], a.bounds[0]);
      bounds[1] = Math.min(bounds[1], a.bounds[1]);
      bounds[2] = Math.max(bounds[2], a.bounds[2]);
      bounds[3] = Math.max(bounds[3], a.bounds[3]);
      if (a.name) {
        named++;
        const n = normalized(a.name);
        if (n.length >= 1) {
          pagePrefixes.add(n.slice(0, Math.min(3, n.length)));
        }
      }
      if (a.matches > 0) water++;
    }
    for (const prefix of pagePrefixes) {
      let list = this.prefixPages.get(prefix);
      if (!list) this.prefixPages.set(prefix, (list = []));
      list.push(pageNo);
    }
    await this.add(pageKey(pageNo), this.page);
    this.index.pages.push({
      role: first.role,
      bounds,
      named,
      water,
    });
    this.page = [];
  }
  async anchor(a: Anchor) {
    if (
      this.page.length === 32 ||
      (this.page[0] && this.page[0].role !== a.role)
    )
      await this.flush();
    this.page.push(a);
    this.index.counts[a.role]++;
  }
  async finish() {
    await this.flush();
    if (this.packSize > 2) await this.add(packKey(this.packNo), this.pack);
    this.index.prefixes = [...this.prefixPages.entries()].sort((a, b) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
    );
    await this.add(ROOT, this.index);
    return this.index;
  }
}
