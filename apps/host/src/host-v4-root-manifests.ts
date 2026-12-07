import { storageSize } from "./host-budget";
import { setText } from "./host-dom";
import { onAdminEvent, onAdminEventsFallback } from "./host-events";
import { reportHostError, reportHostNotice } from "./host-toast";
import {
  createCopyControl,
  formatTilePackBadge,
  formatValidityBadge,
  nextCopyTargetId,
  shortHash,
} from "./host-v4-helpers";
import type { MerkleDeltaSyncPlanResult } from "../../server/discovery";
import type {
  RootManifestContent,
  RootManifestFamilyEntry,
} from "../../../packages/format/src/root-manifest";

interface SignedNostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

interface HostedV4ShardItem {
  id: string;
  name?: string;
  shard?: string;
  snapshot: string;
  bytes?: number;
  directNativeFips?: boolean;
  families: Array<{
    id: string;
    merkleRoot: string;
    directoryRootHash: string;
    bytes: number;
    blockCount: number;
    tilePack?: { minZoom: number; packSize: 4 | 8 };
  }>;
}

interface DiscoveryJobItem {
  id: string;
  state: string;
  v4NativeFips?: boolean;
  offer?: {
    manifest: { name: string; shard?: string };
    bytes: number;
  };
  event?: SignedNostrEvent;
  families?: Array<{
    id: string;
    merkleRoot: string;
    directoryRootHash: string;
    bytes: number;
    blockCount: number;
    tilePack?: { minZoom: number; packSize: 4 | 8 };
  }>;
}

const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T | null;

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  value = "",
  cls?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (value) e.textContent = value;
  if (cls) e.className = cls;
  return e;
}

function defaultRevisionString(): string {
  const d = new Date();
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function parseManifestEventContent(
  event: SignedNostrEvent,
): RootManifestContent | null {
  try {
    const parsed = JSON.parse(event.content) as RootManifestContent;
    if (
      parsed &&
      parsed.version === 4 &&
      typeof parsed.collection === "string" &&
      typeof parsed.revision === "string" &&
      parsed.shards &&
      typeof parsed.shards === "object"
    ) {
      return parsed;
    }
  } catch {
    // Ignore malformed event content.
  }
  return null;
}

export async function startRootManifests() {
  const section = el("root-manifests");
  if (!section) return;

  const refreshBtn = el<HTMLButtonElement>("rm-refresh");
  const publishForm = el<HTMLFormElement>("rm-publish-form");
  const collectionInput = el<HTMLInputElement>("rm-collection");
  const revisionInput = el<HTMLInputElement>("rm-revision");
  const baseWorldInput = el<HTMLInputElement>("rm-base-world");
  const shardChoicesEl = el("rm-shard-choices");
  const publishBtn = el<HTMLButtonElement>("rm-publish-btn");
  const publishStatus = el("rm-publish-status");
  const publishedList = el("rm-published-list");
  const familyAdsEl = el("rm-family-ads");

  const msStatsEl = el("ms-stats");
  const msForm = el<HTMLFormElement>("ms-plan-form");
  const msLocalSelect = el<HTMLSelectElement>("ms-local-map");
  const msManifestSelect = el<HTMLSelectElement>("ms-target-manifest");
  const msRemoteWrap = el("ms-remote-json-wrap");
  const msRemoteJson = el<HTMLTextAreaElement>("ms-remote-json");
  const msShardInput = el<HTMLInputElement>("ms-target-shard");
  const msShardList = el<HTMLDataListElement>("ms-shard-suggestions");
  const msPlanBtn = el<HTMLButtonElement>("ms-plan-btn");
  const msPlanResult = el("ms-plan-result");

  if (revisionInput && !revisionInput.value.trim()) {
    revisionInput.value = defaultRevisionString();
  }

  let publishedEvents: SignedNostrEvent[] = [];
  let hostedV4Shards: HostedV4ShardItem[] = [];
  let selectedMapIds = new Set<string>();
  let initializedSelection = false;
  let loading = false;

  function renderPublishedManifests(
    events: SignedNostrEvent[],
    pubkey: string,
  ) {
    if (!publishedList) return;
    const openDetailsKeys = new Set<string>();
    for (const d of publishedList.querySelectorAll<HTMLDetailsElement>(
      "details[data-rm-details-key]",
    )) {
      if (d.open && d.dataset.rmDetailsKey) {
        openDetailsKeys.add(d.dataset.rmDetailsKey);
      }
    }
    publishedList.replaceChildren();
    if (!events.length) {
      publishedList.append(
        node(
          "p",
          "No signed kind:30065 Snapshot Root Manifests published on this host yet. Publish one on the left once at least one canonical z5 v4 shard is live.",
          "quiet",
        ),
      );
      return;
    }

    const sorted = [...events].sort((a, b) => b.created_at - a.created_at);
    for (const ev of sorted) {
      const content = parseManifestEventContent(ev);
      const dTag = ev.tags.find((t) => t[0] === "d")?.[1] ?? ev.id.slice(0, 16);
      const collection =
        content?.collection ??
        ev.tags.find((t) => t[0] === "collection")?.[1] ??
        "unknown";
      const revision =
        content?.revision ??
        ev.tags.find((t) => t[0] === "revision")?.[1] ??
        "unknown";
      const shards = content?.shards ?? {};
      const shardIds = Object.keys(shards).sort();
      let totalFamilies = 0;
      for (const famMap of Object.values(shards)) {
        totalFamilies += Object.keys(famMap).length;
      }

      const card = node("article", "", "v4-rm-item");
      const head = node("div", "", "v4-rm-item-head");
      const titleGroup = node("div", "", "v4-rm-item-title");
      titleGroup.append(
        node("strong", `${collection} / ${revision}`),
        node("code", dTag, "v4-rm-dtag"),
      );
      const badge = node(
        "span",
        `${shardIds.length} ${shardIds.length === 1 ? "shard" : "shards"} · ${totalFamilies} ${totalFamilies === 1 ? "family" : "families"}`,
        "v4-meta-chip v4-chip-pack",
      );
      head.append(titleGroup, badge);

      const meta = node(
        "p",
        `kind:30065 · Signed ${new Date(ev.created_at * 1000).toLocaleString()} · Pubkey ${shortHash(ev.pubkey || pubkey, 10, 6)}`,
        "quiet v4-rm-meta",
      );

      card.append(head, meta);

      if (content?.baseWorldRoot) {
        const bwRow = node("div", "", "v4-family-root-line");
        const bwId = nextCopyTargetId("rm-base-world");
        const bwCode = node(
          "code",
          shortHash(content.baseWorldRoot, 12, 8),
          "v4-family-hash",
        );
        bwCode.id = bwId;
        bwCode.title = content.baseWorldRoot;
        bwCode.dataset.copyValue = content.baseWorldRoot;
        bwRow.append(
          node("span", "baseWorldRoot", "v4-family-root-label"),
          bwCode,
          createCopyControl(bwId, `Copy baseWorldRoot for ${collection}/${revision}`),
        );
        card.append(bwRow);
      }

      const details = node("details", "", "v4-accordion v4-rm-details");
      details.dataset.rmDetailsKey = `shards:${dTag}`;
      if (openDetailsKeys.has(details.dataset.rmDetailsKey)) details.open = true;
      details.append(
        node(
          "summary",
          `Pinned shard roots (${shardIds.join(", ") || "none"})`,
        ),
      );

      const body = node("div", "", "v4-rm-shards-body");
      for (const sid of shardIds) {
        const shardBox = node("div", "", "v4-rm-shard-box");
        shardBox.append(node("code", sid, "v4-shard-badge"));
        const famEntries = Object.entries(shards[sid] ?? {}).sort(([a], [b]) =>
          a.localeCompare(b),
        );
        const famList = node("div", "", "v4-family-list");
        for (const [famId, entry] of famEntries) {
          famList.append(renderManifestFamilyRow(sid, famId, entry));
        }
        shardBox.append(famList);
        body.append(shardBox);
      }

      const rawDetails = node("details", "", "v4-accordion v4-rm-raw");
      rawDetails.dataset.rmDetailsKey = `raw:${dTag}`;
      if (openDetailsKeys.has(rawDetails.dataset.rmDetailsKey)) {
        rawDetails.open = true;
      }
      const rawId = nextCopyTargetId("rm-event-json");
      const rawPre = node("pre", JSON.stringify(ev, null, 2));
      rawPre.id = rawId;
      const rawActions = node("div", "", "v4-rm-raw-actions");
      rawActions.append(
        createCopyControl(
          rawId,
          `Copy signed kind:30065 JSON for ${collection}/${revision}`,
          "Copy signed event JSON",
        ),
      );
      rawDetails.append(
        node("summary", "Signed Nostr event JSON"),
        rawActions,
        rawPre,
      );
      body.append(rawDetails);
      details.append(body);
      card.append(details);
      publishedList.append(card);
    }
  }

  function renderManifestFamilyRow(
    shardId: string,
    famId: string,
    entry: RootManifestFamilyEntry,
  ): HTMLElement {
    const row = node("div", "", "v4-family-row");
    const head = node("div", "", "v4-family-row-head");
    head.append(
      node("code", famId, "v4-family-id"),
      node(
        "span",
        `${storageSize(entry.bytes)} · ${entry.blockCount.toLocaleString()} blocks`,
        "v4-family-metrics",
      ),
    );
    const rootLine = node("div", "", "v4-family-root-line");
    const hashId = nextCopyTargetId("rm-fam-root");
    const hashEl = node(
      "code",
      shortHash(entry.merkleRoot, 12, 8),
      "v4-family-hash",
    );
    hashEl.id = hashId;
    hashEl.title = entry.merkleRoot;
    hashEl.dataset.copyValue = entry.merkleRoot;
    rootLine.append(
      node("span", "merkleRoot", "v4-family-root-label"),
      hashEl,
      createCopyControl(hashId, `Copy ${shardId} ${famId} Merkle root`),
    );

    const pills = node("div", "", "v4-family-pills");
    const tp = formatTilePackBadge(entry.tilePack);
    if (tp) pills.append(node("span", `TPK1 ${tp}`, "v4-meta-chip v4-chip-pack"));
    const val = formatValidityBadge(entry.validUntil);
    if (val) {
      const vp = node("span", val.text, "v4-meta-chip v4-chip-validity");
      vp.dataset.validity = val.state;
      pills.append(vp);
    }
    row.append(head, rootLine);
    if (pills.childElementCount > 0) row.append(pills);
    return row;
  }

  function renderShardChoices(shards: HostedV4ShardItem[]) {
    if (!shardChoicesEl) return;
    shardChoicesEl.replaceChildren();
    const eligible = shards.filter((s) => Boolean(s.shard));
    const customOnly = shards.filter((s) => !s.shard);

    if (!initializedSelection && eligible.length > 0) {
      selectedMapIds = new Set(eligible.map((s) => s.id));
      initializedSelection = true;
    } else {
      for (const id of [...selectedMapIds]) {
        if (!eligible.some((s) => s.id === id)) selectedMapIds.delete(id);
      }
    }

    if (!eligible.length) {
      const msg = node("p", "", "quiet");
      msg.append(
        document.createTextNode(
          "No published public v4 maps with a canonical z5 shard ID yet. ",
        ),
      );
      const link = node("a", "Prepare a canonical z5 shard →", "inline-accent-link");
      link.href = "#prepare";
      msg.append(link);
      shardChoicesEl.append(msg);
    } else {
      for (const item of eligible) {
        const label = node("label", "", "v4-rm-shard-option");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = item.id;
        cb.checked = selectedMapIds.has(item.id);
        cb.onchange = () => {
          if (cb.checked) selectedMapIds.add(item.id);
          else selectedMapIds.delete(item.id);
          syncPublishButton();
        };
        const info = node("span", "", "v4-rm-shard-option-text");
        const top = node("span", "", "v4-rm-shard-option-top");
        top.append(
          node("strong", item.name ?? item.id),
          node("code", item.shard!, "v4-shard-badge"),
        );
        const sub = node(
          "small",
          `${item.families.length} families${item.bytes ? ` · ${storageSize(item.bytes)}` : ""}${item.directNativeFips ? " · native FIPS SHA-256" : ""}`,
        );
        info.append(top, sub);
        label.append(cb, info);
        shardChoicesEl.append(label);
      }
    }

    if (customOnly.length > 0) {
      const note = node(
        "p",
        `${customOnly.length} custom-polygon v4 ${customOnly.length === 1 ? "map is" : "maps are"} hosted (${customOnly.map((c) => c.name ?? c.id).join(", ")}) — custom polygons emit kind:30064 family-root ads below, while kind:30065 manifests pin canonical z5/x/y shards.`,
        "quiet v4-rm-custom-note",
      );
      shardChoicesEl.append(note);
    }

    syncPublishButton();
  }

  function syncPublishButton() {
    if (!publishBtn) return;
    publishBtn.disabled = selectedMapIds.size === 0;
  }

  function renderActiveFamilyRootAds(jobs: DiscoveryJobItem[]) {
    if (!familyAdsEl) return;
    familyAdsEl.replaceChildren();
    const ads: Array<{
      mapId: string;
      mapName: string;
      shard?: string;
      familyId: string;
      merkleRoot: string;
      directoryRootHash?: string;
      nativeFips: boolean;
    }> = [];

    for (const job of jobs) {
      if (job.state !== "ready" || !job.event || !job.offer) continue;
      const mapName = job.offer.manifest.name;
      const shard = job.offer.manifest.shard;
      for (const tag of job.event.tags ?? []) {
        if (tag[0] === "family-root" && tag[1] && tag[2]) {
          ads.push({
            mapId: job.id,
            mapName,
            shard,
            familyId: tag[1],
            merkleRoot: tag[2],
            directoryRootHash: tag[3],
            nativeFips: Boolean(job.v4NativeFips),
          });
        }
      }
    }

    if (!ads.length) {
      familyAdsEl.append(
        node(
          "p",
          "No active v4 family-root advertisements yet. Published public .atlas v4 maps automatically emit deterministic family-root tags on kind:30064 offers.",
          "quiet",
        ),
      );
      return;
    }

    const summary = node(
      "p",
      `${ads.length} active family-root ${ads.length === 1 ? "advertisement" : "advertisements"} emitted on signed kind:30064 offers for trustless peer striping:`,
      "quiet",
    );
    familyAdsEl.append(summary);

    const list = node("div", "", "v4-family-ads-list");
    for (const ad of ads) {
      const row = node("div", "", "v4-family-row");
      const head = node("div", "", "v4-family-row-head");
      const left = node("div", "", "v4-family-ad-left");
      left.append(node("code", ad.familyId, "v4-family-id"));
      if (ad.shard) left.append(node("code", ad.shard, "v4-shard-badge"));
      const right = node(
        "span",
        `${ad.mapName}${ad.nativeFips ? " · native FIPS" : ""}`,
        "v4-family-metrics",
      );
      head.append(left, right);

      const rootLine = node("div", "", "v4-family-root-line");
      const hashId = nextCopyTargetId("ad-root");
      const hashCode = node(
        "code",
        shortHash(ad.merkleRoot, 12, 8),
        "v4-family-hash",
      );
      hashCode.id = hashId;
      hashCode.title = ad.merkleRoot;
      hashCode.dataset.copyValue = ad.merkleRoot;
      rootLine.append(
        node("span", "family-root", "v4-family-root-label"),
        hashCode,
        createCopyControl(hashId, `Copy ${ad.familyId} advertised Merkle root`),
      );
      row.append(head, rootLine);
      list.append(row);
    }
    familyAdsEl.append(list);
  }

  function syncMerkleSyncControls(
    stats: { indexedMaps: number; totalBlobs: number } | undefined,
  ) {
    if (msStatsEl) {
      const maps = stats?.indexedMaps ?? 0;
      const blobs = stats?.totalBlobs ?? 0;
      setText(
        msStatsEl,
        maps > 0
          ? `${maps} v4 ${maps === 1 ? "archive" : "archives"} indexed directly by SHA-256 · ${blobs.toLocaleString()} local content-addressed blocks ready for zero-copy delta reuse (V4ArchiveBlobIndex)`
          : "No live v4 archives indexed yet. Once a v4 map is published, its FAM1/PAG1 and payload blocks are indexed directly by SHA-256 for zero-copy Merkle delta-sync.",
      );
    }

    if (msLocalSelect) {
      const prevVal = msLocalSelect.value;
      msLocalSelect.replaceChildren();
      msLocalSelect.append(
        new Option("None · plan fresh mirror (0 local reuse)", ""),
      );
      for (const item of hostedV4Shards) {
        msLocalSelect.append(
          new Option(
            `${item.name ?? item.id}${item.shard ? ` (${item.shard})` : ""} · ${item.families.length} families`,
            item.id,
          ),
        );
      }
      if ([...msLocalSelect.options].some((o) => o.value === prevVal)) {
        msLocalSelect.value = prevVal;
      } else if (hostedV4Shards.length > 0) {
        msLocalSelect.value = hostedV4Shards[0]!.id;
      }
    }

    if (msManifestSelect) {
      const prevVal = msManifestSelect.value;
      msManifestSelect.replaceChildren();
      for (const ev of publishedEvents) {
        const content = parseManifestEventContent(ev);
        if (!content) continue;
        const key = `${content.collection}/${content.revision}`;
        msManifestSelect.append(
          new Option(
            `${key} · ${Object.keys(content.shards).length} shards`,
            key,
          ),
        );
      }
      msManifestSelect.append(
        new Option("Paste remote signed kind:30065 event JSON…", "__custom__"),
      );
      if ([...msManifestSelect.options].some((o) => o.value === prevVal)) {
        msManifestSelect.value = prevVal;
      }
      updateShardSuggestions();
    }
  }

  function updateShardSuggestions() {
    if (!msManifestSelect) return;
    const isCustom = msManifestSelect.value === "__custom__";
    if (msRemoteWrap) msRemoteWrap.hidden = !isCustom;

    const shardSet = new Set<string>();
    if (!isCustom) {
      const ev = publishedEvents.find((e) => {
        const c = parseManifestEventContent(e);
        return c && `${c.collection}/${c.revision}` === msManifestSelect.value;
      });
      const content = ev ? parseManifestEventContent(ev) : null;
      for (const s of Object.keys(content?.shards ?? {})) shardSet.add(s);
    } else if (msRemoteJson?.value.trim()) {
      try {
        const parsed = JSON.parse(msRemoteJson.value) as SignedNostrEvent;
        const content = parseManifestEventContent(parsed);
        for (const s of Object.keys(content?.shards ?? {})) shardSet.add(s);
      } catch {
        // User may still be editing JSON.
      }
    }

    if (msShardList) {
      msShardList.replaceChildren(
        ...[...shardSet].sort().map((s) => {
          const opt = document.createElement("option");
          opt.value = s;
          return opt;
        }),
      );
    }
    if (msShardInput && !msShardInput.value.trim() && shardSet.size > 0) {
      msShardInput.value = [...shardSet].sort()[0]!;
    }
  }

  function renderMerkleSyncPlan(plan: MerkleDeltaSyncPlanResult) {
    if (!msPlanResult) return;
    msPlanResult.replaceChildren();
    const s = plan.summary;
    const reusePct =
      s.totalRemoteBytes > 0
        ? Math.round((100 * s.guaranteedZeroTransferBytes) / s.totalRemoteBytes)
        : 0;

    const summaryCard = node("div", "", "v4-ms-summary");
    summaryCard.append(
      node(
        "strong",
        `${plan.collection}/${plan.revision} · ${plan.shard}${plan.previousMapName ? ` vs local "${plan.previousMapName}"` : " (fresh mirror)"}`,
      ),
      node(
        "p",
        `${s.unchangedFamilies} unchanged (0 B network, ${storageSize(s.guaranteedZeroTransferBytes)} / ${reusePct}% guaranteed local copy) · ${s.deltaFamilies} delta-reusable (FAM1/PAG1 block-level SHA-256 reuse across ${plan.localBlobCount.toLocaleString()} indexed local blocks) · ${s.newFamilies} new · Total remote payload ${storageSize(s.totalRemoteBytes)} (${s.totalRemoteBlocks.toLocaleString()} blocks).`,
        "quiet",
      ),
    );
    msPlanResult.append(summaryCard);

    const famList = node("div", "", "v4-family-list");
    for (const fam of plan.families) {
      const row = node("div", "", "v4-family-row");
      const head = node("div", "", "v4-family-row-head");
      const left = node("div", "", "v4-family-ad-left");
      left.append(node("code", fam.familyId, "v4-family-id"));
      const statusBadge = node(
        "span",
        fam.status === "unchanged"
          ? "Unchanged · 0 B fetch"
          : fam.status === "delta"
            ? "Delta · block SHA-256 reuse"
            : "New family · full fetch",
        "v4-meta-chip v4-ms-status",
      );
      statusBadge.dataset.syncStatus = fam.status;
      left.append(statusBadge);
      head.append(
        left,
        node(
          "span",
          `${storageSize(fam.remoteBytes)} · ${fam.remoteBlockCount.toLocaleString()} blocks`,
          "v4-family-metrics",
        ),
      );
      row.append(head);
      famList.append(row);
    }
    msPlanResult.append(famList);
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      const [publicRes, adminRes, discoveryRes] = await Promise.all([
        fetch("/root-manifests", { cache: "no-store" }),
        fetch("/admin/root-manifests", { cache: "no-store" }),
        fetch("/admin/discovery", { cache: "no-store" }),
      ]);
      if (adminRes.status === 401 || discoveryRes.status === 401) {
        document.dispatchEvent(new Event("atlas-admin-auth-required"));
        return;
      }

      const publicData = publicRes.ok
        ? ((await publicRes.json().catch(() => null)) as {
            pubkey?: string;
            manifests?: SignedNostrEvent[];
          } | null)
        : null;
      const adminData = adminRes.ok
        ? ((await adminRes.json().catch(() => null)) as {
            pubkey?: string;
            manifests?: SignedNostrEvent[];
            shards?: HostedV4ShardItem[];
          } | null)
        : null;
      const discoveryData = discoveryRes.ok
        ? ((await discoveryRes.json().catch(() => null)) as {
            v4IndexStats?: { indexedMaps: number; totalBlobs: number };
            jobs?: DiscoveryJobItem[];
          } | null)
        : null;

      publishedEvents =
        adminData?.manifests ?? publicData?.manifests ?? [];
      hostedV4Shards = adminData?.shards ?? [];
      const pubkey = adminData?.pubkey ?? publicData?.pubkey ?? "";

      renderPublishedManifests(publishedEvents, pubkey);
      renderShardChoices(hostedV4Shards);
      renderActiveFamilyRootAds(discoveryData?.jobs ?? []);
      syncMerkleSyncControls(discoveryData?.v4IndexStats);
    } catch (error) {
      if (publishStatus) publishStatus.textContent = String(error);
      reportHostError(error, "Root manifests");
    } finally {
      loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  if (refreshBtn) refreshBtn.onclick = () => void refresh();
  if (msManifestSelect) msManifestSelect.onchange = updateShardSuggestions;
  if (msRemoteJson) msRemoteJson.addEventListener("input", updateShardSuggestions);

  if (publishForm && collectionInput && revisionInput) {
    publishForm.onsubmit = async (event) => {
      event.preventDefault();
      if (!publishForm.reportValidity()) return;
      const collection = collectionInput.value.trim();
      const revision = revisionInput.value.trim();
      const baseWorldRoot = baseWorldInput?.value.trim() || undefined;
      if (!selectedMapIds.size) {
        if (publishStatus) {
          publishStatus.textContent =
            "Select at least one hosted canonical z5 v4 shard to publish.";
        }
        return;
      }
      if (publishBtn) publishBtn.disabled = true;
      if (publishStatus) {
        publishStatus.textContent =
          "Signing kind:30065 Snapshot Root Manifest…";
      }
      try {
        const res = await fetch("/admin/fips/root-manifest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            collection,
            revision,
            mapIds: [...selectedMapIds],
            ...(baseWorldRoot ? { baseWorldRoot } : {}),
          }),
        });
        if (res.status === 401) {
          document.dispatchEvent(new Event("atlas-admin-auth-required"));
          throw new Error("Administrator sign-in required.");
        }
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
        if (publishStatus) {
          publishStatus.textContent = `Published signed kind:30065 manifest atlas-manifest/${collection}/${revision} (${Object.keys(data.manifest?.shards ?? {}).length} shards).`;
        }
        reportHostNotice(
          `Signed and published kind:30065 root manifest ${collection}/${revision}.`,
          "Root Manifests",
        );
        document.dispatchEvent(new Event("atlas-delivery-changed"));
        await refresh();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (publishStatus) publishStatus.textContent = msg;
        reportHostError(msg, "Publish root manifest");
      } finally {
        syncPublishButton();
      }
    };
  }

  if (msForm && msShardInput) {
    msForm.onsubmit = async (event) => {
      event.preventDefault();
      if (!msForm.reportValidity()) return;
      if (msPlanBtn) msPlanBtn.disabled = true;
      if (msPlanResult) {
        msPlanResult.replaceChildren(
          node("p", "Analyzing FAM1/PAG1 Merkle roots against local v4 index…", "quiet"),
        );
      }
      try {
        const isCustom = msManifestSelect?.value === "__custom__";
        const body: Record<string, unknown> = {
          shard: msShardInput.value.trim(),
          ...(msLocalSelect?.value ? { previousMapId: msLocalSelect.value } : {}),
        };
        if (isCustom) {
          const raw = msRemoteJson?.value.trim() ?? "";
          if (!raw) throw new Error("Paste a signed kind:30065 event JSON.");
          body.manifestEvent = JSON.parse(raw);
        } else if (msManifestSelect?.value) {
          body.manifestKey = msManifestSelect.value;
        } else {
          throw new Error("Publish or paste a kind:30065 root manifest first.");
        }

        const res = await fetch("/admin/fips/merkle-sync-plan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (res.status === 401) {
          document.dispatchEvent(new Event("atlas-admin-auth-required"));
          throw new Error("Administrator sign-in required.");
        }
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
        renderMerkleSyncPlan(data as MerkleDeltaSyncPlanResult);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msPlanResult) {
          msPlanResult.replaceChildren(node("p", msg, "host-import-error"));
        }
        reportHostError(msg, "Merkle delta-sync");
      } finally {
        if (msPlanBtn) msPlanBtn.disabled = false;
      }
    };
  }

  await refresh();
  onAdminEvent("discovery", () => void refresh());
  onAdminEvent("preparations", () => void refresh());
  onAdminEventsFallback(() => void refresh());
}
