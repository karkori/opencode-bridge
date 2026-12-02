import { handleCancelJob, openSessionDetail } from "../api";
import { el } from "../dom";
import type { SessionStatusData } from "../types";

export function buildSubagentInspector(detail: SessionStatusData): HTMLElement | null {
  const jobs = detail.active_background_jobs;
  if (!jobs || jobs.length === 0) return null;

  const wrapper = document.createElement("details");
  wrapper.className = "card card-highlight";
  wrapper.open = true;

  const summary = document.createElement("summary");
  summary.className = "workspace-summary";
  const left = el("div", "inline-bar");
  const titlePill = el("span", "pill pill-running");
  titlePill.append(el("span", "status-dot"), document.createTextNode(`${jobs.length} active`));
  left.append(el("span", "title-text", "Live Subagents & Background Jobs"), titlePill);
  summary.append(left);
  wrapper.append(summary);

  const list = el("div", "workspace-cards");
  for (const job of jobs) {
    const item = el("div", "msg-item");
    const header = el("div", "row");
    const badge = el("span", "pill pill-running");
    const elapsed = job.elapsed_seconds !== undefined ? ` (${job.elapsed_seconds}s)` : "";
    badge.append(
      el("span", "status-dot"),
      document.createTextNode(`${job.kind}: ${job.label}${elapsed}`),
    );

    const btns = el("div", "inline-bar");
    if (job.child_session_id) {
      const childId = job.child_session_id;
      const inspectBtn = el("button", "btn btn-sm", "Inspect");
      inspectBtn.title = `Open child session ${childId}`;
      inspectBtn.addEventListener("click", () => void openSessionDetail(childId));
      btns.append(inspectBtn);
    }
    const stopBtn = el("button", "btn btn-sm btn-danger", "Stop");
    stopBtn.addEventListener(
      "click",
      () => void handleCancelJob(detail.session_id, job.id, job.child_session_id),
    );
    btns.append(stopBtn);

    header.append(badge, btns);
    item.append(header);
    if (job.current_activity) {
      item.append(el("div", "muted mono", `Activity: ${job.current_activity}`));
    }
    list.append(item);
  }
  wrapper.append(list);
  return wrapper;
}
