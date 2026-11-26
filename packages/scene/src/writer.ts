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
/** Emit independent, bounded evidence and geometry blocks. Shared water geometry is stored once. */
export class SceneWriter {
  index: SceneIndex = {
    version: 1,
    counts: { bridge: 0, island: 0 },
    pages: [],
  };
  private page: Anchor[] = [];
  private pack: Record<string, Geometry> = {};
  private packSize = 2;
  private packNo = 0;
  private assigned = new Map<string, number>();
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
    const first = this.page[0]!,
      last = this.page.at(-1)!;
    const bounds: Box = [...first.bounds];
    for (const a of this.page) {
      bounds[0] = Math.min(bounds[0], a.bounds[0]);
      bounds[1] = Math.min(bounds[1], a.bounds[1]);
      bounds[2] = Math.max(bounds[2], a.bounds[2]);
      bounds[3] = Math.max(bounds[3], a.bounds[3]);
    }
    await this.add(pageKey(this.index.pages.length), this.page);
    this.index.pages.push({
      role: first.role,
      bounds,
      first: normalized(first.name),
      last: normalized(last.name),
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
    await this.add(ROOT, this.index);
    return this.index;
  }
}
