import { hostActivity } from "./host-workbench";
import { storageRequest } from "./host-storage";
import { storageSize } from "./host-budget";
import { patchKeyedList, setText } from "./host-dom";
import { onAdminEvent, onAdminEventsFallback } from "./host-events";
import { reportHostError } from "./host-toast";
import type {
  CachedSource,
  SourceJob,
} from "../../../packages/provisioning/src/source-cache";

const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(`source-${id}`) as T;
const post = (action: string, body: unknown) =>
  storageRequest(`/admin/sources/${action}`, body);

export async function startSources() {
  let plan: CachedSource | undefined,
    available = 0,
    reserve = 0,
    loading = false,
    action = false,
    activeTimer: ReturnType<typeof setTimeout> | undefined;

  function canStart() {
    el<HTMLButtonElement>("start").disabled = action || !plan;
  }

  function createSourceCard(): HTMLElement {
    const card = document.createElement("article");
    card.className = "preparation-card source-job-card";
    const h = document.createElement("h3");
    const description = document.createElement("p");
    description.className = "source-description";
    const progress = document.createElement("progress");
    const size = document.createElement("p");
    size.className = "quiet source-size";
    const source = document.createElement("a");
    source.className = "source-link";
    source.textContent = "Dated source ↗";
    source.target = "_blank";
    source.rel = "noopener";
    const hash = document.createElement("p");
    hash.className = "quiet source-hash";
    const actions = document.createElement("div");
    actions.className = "host-actions source-actions";
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "source-toggle-btn";
    const useBtn = document.createElement("button");
    useBtn.type = "button";
    useBtn.className = "source-use-btn";
    useBtn.textContent = "Use this source";
    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "source-remove-btn";
    removeBtn.textContent = "Delete source…";
    actions.append(toggleBtn, useBtn, removeBtn);
    card.append(h, description, progress, size, source, hash, actions);
    return card;
  }

  function updateSourceCard(card: HTMLElement, job: SourceJob) {
    if (card.dataset.state !== job.state) card.dataset.state = job.state;
    setText(card.querySelector("h3"), `${job.name} · ${job.state}`);

    const description = card.querySelector<HTMLElement>(".source-description")!;
    const progress = card.querySelector<HTMLProgressElement>("progress")!;
    const size = card.querySelector<HTMLElement>(".source-size")!;
    const sourceLink = card.querySelector<HTMLAnchorElement>(".source-link")!;
    const hash = card.querySelector<HTMLElement>(".source-hash")!;
    const toggleBtn = card.querySelector<HTMLButtonElement>(".source-toggle-btn")!;
    const useBtn = card.querySelector<HTMLButtonElement>(".source-use-btn")!;
    const removeBtn = card.querySelector<HTMLButtonElement>(".source-remove-btn")!;

    if (sourceLink.href !== job.url) sourceLink.href = job.url;

    const isReady = job.state === "ready";
    description.hidden = isReady;
    progress.hidden = isReady;
    if (isReady) {
      setText(
        size,
        `${storageSize(job.bytes)} · verified PBF · reusable for multiple builds`,
      );
    } else {
      setText(description, job.error ?? job.message);
      progress.max = job.bytes || 1;
      progress.value = job.completed;
      progress.setAttribute("aria-label", `${job.name} ${job.state}`);
      const pct = job.bytes ? ((100 * job.completed) / job.bytes).toFixed(1) : "0.0";
      setText(
        size,
        `${storageSize(job.completed)} / ${storageSize(job.bytes)} · ${pct}%${job.state === "verifying" ? " verified" : ""}`,
      );
    }

    hash.hidden = !job.sha256;
    if (job.sha256)
      setText(
        hash,
        `${job.md5 ? "Published MD5 verified · " : "Retained import · "}SHA-256 ${job.sha256.slice(0, 20)}…`,
      );

    toggleBtn.hidden = isReady;
    if (!isReady) {
      const paused = ["paused", "failed"].includes(job.state);
      setText(
        toggleBtn,
        paused
          ? "Resume download"
          : job.state === "waiting"
            ? "Remove from queue"
            : "Pause download",
      );
      toggleBtn.disabled = action;
      toggleBtn.onclick = async () => {
        action = true;
        toggleBtn.disabled = true;
        canStart();
        try {
          await post(paused ? "resume" : "pause", { id: job.id });
        } catch (e) {
          el("plan").textContent = String(e);
          reportHostError(e, "Source download");
        } finally {
          action = false;
          await refresh();
        }
      };
    }

    useBtn.hidden = !isReady;
    if (isReady) {
      useBtn.onclick = () =>
        document.dispatchEvent(
          new CustomEvent("atlas-source-prepare", { detail: { id: job.id } }),
        );
    }

    const canRemove = ["ready", "paused", "failed"].includes(job.state);
    removeBtn.hidden = !canRemove;
    if (canRemove) {
      removeBtn.onclick = () => {
        const dialog = document.createElement("dialog"),
          title = document.createElement("h3"),
          note = document.createElement("p"),
          confirm = document.createElement("button"),
          cancel = document.createElement("button"),
          error = document.createElement("p");
        dialog.className = "amend-dialog";
        title.textContent = `Delete ${job.name} PBF?`;
        note.textContent =
          "Deletes this cached source and its partial download. Finished Atlas maps remain usable. Future amendments may need to download the pinned PBF again. External NAS files are never deleted.";
        confirm.textContent = "Delete source";
        cancel.textContent = "Keep source";
        confirm.type = cancel.type = "button";
        error.setAttribute("role", "alert");
        cancel.onclick = () => dialog.close();
        dialog.onclose = () => dialog.remove();
        confirm.onclick = async () => {
          confirm.disabled = true;
          try {
            await post("delete", { id: job.id });
            dialog.close();
            await refresh();
          } catch (e) {
            error.textContent = String(e);
            reportHostError(e, "Delete source");
            confirm.disabled = false;
          }
        };
        dialog.append(title, note, error, cancel, confirm);
        document.body.append(dialog);
        dialog.showModal();
      };
    }
  }

  function render(jobs: SourceJob[]) {
    hostActivity(
      "Source download",
      "sources",
      jobs.map((j) => ({
        id: j.id,
        name: j.name,
        state: j.state,
        message: j.error ?? j.message,
        completed: j.completed,
        total: j.bytes,
      })),
    );
    const list = el("jobs");
    patchKeyedList(list, jobs, {
      key: (job) => job.id,
      create: createSourceCard,
      update: updateSourceCard,
      empty: () => {
        const p = document.createElement("p");
        p.className = "quiet";
        p.textContent = "No cached PBF files yet.";
        return p;
      },
    });
  }

  function scheduleWhileActive(jobs: SourceJob[], locations: any[]) {
    clearTimeout(activeTimer);
    const hasLiveTransfer =
      jobs.some((j) =>
        ["queued", "downloading", "retrying", "verifying"].includes(j.state),
      ) || locations.some((l) => l.state === "verifying");
    if (hasLiveTransfer) {
      activeTimer = setTimeout(() => {
        if (!document.hidden) void refresh();
        else scheduleWhileActive(jobs, locations);
      }, 2000);
    }
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    try {
      const r = await fetch("/admin/sources", { cache: "no-store" });
      if (r.status === 401) {
        document.dispatchEvent(new Event("atlas-admin-auth-required"));
        return;
      }
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      available = data.storage.availableBytes;
      reserve = data.reserveBytes;
      setText(
        el("space"),
        `${storageSize(available)} free · source downloads preserve ${storageSize(reserve)} for other work. Compilation requires additional workspace.`,
      );
      render(data.jobs);
      const readyNonRegional = (data.jobs as SourceJob[]).filter(
        (j) => j.state === "ready" && j.kind !== "regional",
      );
      const locations = el<HTMLSelectElement>("location-id");
      const optionsKey = JSON.stringify(
        readyNonRegional.map((j) => [j.id, j.name]),
      );
      if (locations.dataset.optionsKey !== optionsKey) {
        const selected = locations.value;
        locations.dataset.optionsKey = optionsKey;
        locations.replaceChildren(
          ...readyNonRegional.map((j) => new Option(j.name, j.id)),
        );
        if ([...locations.options].some((o) => o.value === selected))
          locations.value = selected;
      }
      if (data.locations?.length)
        setText(
          el("location-status"),
          data.locations
            .map(
              (l: any) =>
                `${l.state}: ${l.path} · ${l.bytes ? ((100 * l.completed) / l.bytes).toFixed(1) : 0}% · ${l.message}`,
            )
            .join("\n"),
        );
      scheduleWhileActive(data.jobs, data.locations ?? []);
    } catch (e) {
      el("space").textContent = String(e);
      reportHostError(e, "Source files");
    } finally {
      loading = false;
      canStart();
    }
  }

  el("kind").onchange = () => {
    plan = undefined;
    canStart();
    el("plan").textContent = "Check this source before downloading.";
  };
  el("inspect").onclick = async () => {
    const kind = el<HTMLSelectElement>("kind").value;
    el<HTMLButtonElement>("inspect").disabled = true;
    plan = undefined;
    canStart();
    el("plan").textContent =
      "Checking the dated source and published checksum…";
    try {
      const result = (await post("inspect", { kind })) as CachedSource;
      if (kind !== el<HTMLSelectElement>("kind").value) return;
      plan = result;
      el("plan").textContent =
        `${plan.name} · ${storageSize(plan.bytes)} (${plan.bytes.toLocaleString()} bytes) · published ${new Date(plan.lastModified).toLocaleDateString()}. ${available < plan.bytes + reserve ? "This download might exceed available space. You can review the warning and start anyway." : "Ready to download; the final file is published only after checksum verification."}`;
    } catch (e) {
      el("plan").textContent = String(e);
      reportHostError(e, "Check source");
    } finally {
      el<HTMLButtonElement>("inspect").disabled = false;
      canStart();
    }
  };
  el("start").onclick = async () => {
    if (!plan) return;
    action = true;
    canStart();
    try {
      await post("start", { id: plan.id });
      el("plan").textContent =
        "Download started on the server. Progress appears below.";
    } catch (e) {
      el("plan").textContent = String(e);
      reportHostError(e, "Start source download");
    } finally {
      action = false;
      await refresh();
    }
  };
  el("location-register").onclick = async () => {
    try {
      const r = await post("location", {
        id: el<HTMLSelectElement>("location-id").value,
        path: el<HTMLInputElement>("location-path").value,
      });
      el("location-status").textContent = r.message;
      await refresh();
    } catch (e) {
      el("location-status").textContent = String(e);
      reportHostError(e, "Mounted source location");
    }
  };

  await refresh();
  onAdminEvent("sources", () => void refresh());
  onAdminEventsFallback(() => void refresh());
}
