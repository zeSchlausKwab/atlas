import { hostActivity, showHostSection } from "./host-workbench";
import { patchKeyedList, setText } from "./host-dom";
import { onAdminEvent, onAdminEventsFallback } from "./host-events";
import { reportHostError } from "./host-toast";

export async function publishMap(id: string) {
  const status = document.getElementById("discovery-status")!;
  status.textContent = "Starting Hashtree publication…";
  try {
    const r = await fetch("/admin/discovery", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    if (r.status === 401) {
      document.dispatchEvent(new Event("atlas-admin-auth-required"));
      return;
    }
    const data = await r.json();
    if (!r.ok) throw new Error(data.error);
    status.textContent = "Indexing started. Progress appears below.";
    showHostSection("discovery");
  } catch (e) {
    status.textContent = String(e);
    reportHostError(e, "Hashtree publication");
  }
}

export async function startDiscovery() {
  try {
    const identity = await (await fetch("/discovery")).json();
    document.getElementById("discovery-identity")!.textContent =
      `Relay: ${identity.relay} · Publisher: ${identity.pubkey}`;
  } catch (e) {
    reportHostError(e, "Discovery");
  }
  document.getElementById("discovery-base")!.onclick = () =>
    void publishMap("demo");

  async function refresh() {
    try {
      const response = await fetch("/admin/discovery", { cache: "no-store" });
      if (response.status === 401) {
        document.dispatchEvent(new Event("atlas-admin-auth-required"));
        return;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      hostActivity(
        "Publication",
        "discovery",
        data.jobs.map((j: any) => ({
          id: j.id,
          name: j.offer?.manifest.name ?? j.id,
          state: j.state,
          message: j.message,
          completed: j.completed,
          total: j.bytes,
        })),
      );
      const list = document.getElementById("discovery-jobs")!;
      patchKeyedList(list, data.jobs as any[], {
        key: (job) => String(job.id),
        create: () => {
          const card = document.createElement("article");
          card.className = "preparation-card";
          const title = document.createElement("h3");
          const p = document.createElement("p");
          p.className = "discovery-msg";
          const progress = document.createElement("progress");
          progress.setAttribute("aria-label", "Hashtree indexing progress");
          const info = document.createElement("p");
          info.className = "quiet discovery-info";
          card.append(title, p, progress, info);
          return card;
        },
        update: (card, job) => {
          setText(
            card.querySelector("h3"),
            `${job.offer?.manifest.name ?? job.id} · ${job.state}`,
          );
          setText(card.querySelector(".discovery-msg"), job.message);
          const progress = card.querySelector("progress")!;
          progress.max = job.bytes || 1;
          progress.value = job.completed ?? 0;
          const info = card.querySelector<HTMLElement>(".discovery-info")!;
          info.hidden = !job.offer;
          if (job.offer)
            setText(
              info,
              `Root ${job.offer.hashtree.root} · ${(job.offer.hashtree.chunkBytes / 1024).toFixed(0)} KiB blocks`,
            );
        },
      });
    } catch (e) {
      document.getElementById("discovery-status")!.textContent = String(e);
      reportHostError(e, "Discovery");
    }
  }

  await refresh();
  onAdminEvent("discovery", () => void refresh());
  onAdminEventsFallback(() => void refresh());
}
