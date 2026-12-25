/** Presents what is happening to the selected run now, using only recorded run data. */
import type { OperatorRun } from "./types.js";
import { humanize, isActiveRun, notRunning, phaseLabel, statusLabel, tone } from "./format.js";

type Checkpoint = NonNullable<OperatorRun["checkpoints"]>[number];
export type NowState = "hold" | "run" | "resume" | "done" | "fail" | "ended";

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  content = "",
  className = "",
): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag);
  result.textContent = content;
  if (className) result.className = className;
  return result;
}
export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function text(value: unknown, fallback = "Not recorded"): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : fallback;
}
function reference(value: string, label: string): HTMLElement {
  const row = element("div", "", "reference-row");
  const copy = element("button", label, "btn btn--sm");
  copy.type = "button";
  // A bare "Copy" does not say what; the name keeps the visible word first.
  if (label === "Copy") copy.setAttribute("aria-label", "Copy run directory");
  copy.dataset.copyReference = value;
  row.append(element("code", value), copy);
  return row;
}
export function pendingCheckpoint(run: OperatorRun | null | undefined): Checkpoint | undefined {
  return run?.checkpoints?.find((item) => item.status === "pending");
}
export function taskCompleted(run: OperatorRun): boolean {
  return run.status === "completed" && !run.controls?.resume && !run.runtime_active;
}
function deniedCheckpoint(run: OperatorRun): Checkpoint | undefined {
  return run.checkpoints?.find((item) => ["rejected", "escalated"].includes(item.status ?? ""));
}

export function nowState(run: OperatorRun): NowState {
  if (pendingCheckpoint(run) || run.needs_human_decision === true) return "hold";
  if (taskCompleted(run)) return "done";
  if (deniedCheckpoint(run)) return "ended";
  if (run.status === "unreadable") return "fail";
  if (tone(run.status) === "error" && run.status !== "interrupted") return "fail";
  if (run.controls?.resume) return "resume";
  if (notRunning(run)) return "ended";
  if (isActiveRun(run)) return "run";
  return tone(run.status) === "error" || run.status === "interrupted" ? "fail" : "ended";
}

/** One sentence on the recorded gates, naming those without a pass. */
export function gateSummary(run: OperatorRun): string {
  if (run.gates === null) return "Gates cannot be read during a write phase.";
  const gates = run.gates ?? [];
  if (!gates.length) return "No gate has been recorded yet.";
  const open = gates.filter((gate) => tone(gate.status) !== "pass");
  const passed = `${gates.length - open.length} of ${gates.length} gates passed.`;
  if (!open.length) return passed;
  const names = open.map(
    (gate) =>
      `${phaseLabel(gate.phase ?? gate.gate_id)} is ${humanize(gate.status ?? "not recorded").toLowerCase()}`,
  );
  return `${passed} ${names.join(", ")}.`;
}

function nowCopy(run: OperatorRun, state: NowState): [string, string] {
  const phase = phaseLabel(run.current_phase);
  const status = statusLabel(run);
  // Graph-native and guarded runs may record no phase at all.
  const inPhase = phase ? ` in ${phase}` : "";
  const of = phase ? ` ${phase}` : "";
  if (state === "done") return ["Completed. Review it in your own tools", gateSummary(run)];
  if (state === "ended") {
    const denied = deniedCheckpoint(run);
    return denied
      ? [`${humanize(denied.status)}: this run has ended`, "The console cannot resume it."]
      : [
          status,
          notRunning(run) ? "Its process has ended without a result." : "This run is not active.",
        ];
  }
  if (state === "resume") {
    // The engine sets an approved run to running; any other status came after the approval.
    const approved =
      run.status === "running" && run.checkpoints?.some((item) => item.status === "approved");
    return [
      approved ? "Approved. Resume when you are ready" : `${status}${inPhase}`,
      "The run continues only after you resume it.",
    ];
  }
  if (run.status === "unreadable")
    return ["This run cannot be read", "Check its run directory on this machine."];
  if (state === "fail")
    return [
      `${status}${inPhase}`,
      `${run.blocked_reason ? `Reason: ${run.blocked_reason.replace(/[.\s]+$/, "")}.` : "The event log below shows the last recorded result."}${run.controls?.resume ? " You can resume the run after you have looked at it." : ""}`,
    ];
  if (run.status === "stop-requested")
    return [
      "Stopping at the next safe boundary",
      phase ? `${phase} finishes first.` : "The current step finishes first.",
    ];
  if (run.status === "waiting")
    return [`Waiting${inPhase}`, "The workflow waits for a signal or a timer, not for you."];
  if (run.status === "phase-active")
    return [`Writing${inPhase}`, "Details and events return when the write phase ends."];
  return [`Running${of}`, gateSummary(run)];
}

function renderHandoff(run: OperatorRun): void {
  const target = document.getElementById("completion-handoff");
  if (!target) return;
  target.hidden = !taskCompleted(run);
  if (target.hidden) return;
  const step = (title: string, content: Node): HTMLElement => {
    const item = element("li");
    item.append(element("strong", title), content);
    return item;
  };
  const list = element("ol", "", "handoff-list");
  list.append(
    step(
      "Read the report",
      reference(`.pipeline/runs/${run.id}/run-report.md`, "Copy report reference"),
    ),
    step(
      "Review the diff on the branch",
      run.branch ? reference(run.branch, "Copy branch") : element("p", "No branch recorded."),
    ),
  );
  target.replaceChildren(list);
}

function renderNow(run: OperatorRun): void {
  const state = nowState(run);
  const now = document.getElementById("now");
  if (now) now.dataset.state = state;
  if (state !== "hold") {
    const [title, copy] = nowCopy(run, state);
    const heading = document.getElementById("now-title");
    if (heading) heading.textContent = title;
    const line = document.getElementById("checkpoint-empty-copy");
    if (line) line.textContent = copy;
  } else {
    const line = document.getElementById("checkpoint-gates");
    if (line) line.textContent = gateSummary(run);
  }
  renderHandoff(run);
}

function pendingDetailCopy(
  run: OperatorRun,
  loading: boolean,
  error: string | null,
): [string, string] {
  if (run.status === "unreadable")
    return ["This run cannot be read", "Check its run directory on this machine."];
  if (loading) return ["Loading run details…", ""];
  return ["Run details unavailable", error ?? ""];
}

/** Fills the block above the controls from the summary row alone. */
export function renderPendingDetail(
  run: OperatorRun,
  loading: boolean,
  error: string | null,
): void {
  resetTaskView();
  const [title, copy] = pendingDetailCopy(run, loading, error);
  const heading = document.getElementById("now-title");
  if (heading) heading.textContent = title;
  const line = document.getElementById("checkpoint-empty-copy");
  if (line) line.textContent = copy;
  const now = document.getElementById("now");
  if (now) now.dataset.state = loading ? "run" : "fail";
  const handoff = document.getElementById("completion-handoff");
  if (handoff) handoff.hidden = true;
  document.getElementById("phase-list")?.replaceChildren();
}

let lastTaskView = "";

/** Draws the block again after something else wrote over it. */
export function resetTaskView(): void {
  lastTaskView = "";
}

/** Returns true when recorded data changed and the history below must be drawn again. */
export function renderTaskView(run: OperatorRun): boolean {
  const signature = JSON.stringify([
    run.id,
    run.project_id,
    run.status,
    run.current_phase,
    run.blocked_reason,
    run.runtime_active,
    run.controls,
    run.workflow,
    run.gates,
    run.checkpoints,
    run.branch,
    run.workspace_mode,
    run.workspace_label,
  ]);
  if (signature === lastTaskView) return false;
  lastTaskView = signature;
  renderNow(run);
  const workflow = record(run.workflow);
  const revision = workflow.revision === undefined ? "" : `, revision ${text(workflow.revision)}`;
  const workflowLine = document.getElementById("run-workflow");
  if (workflowLine) workflowLine.textContent = `${text(workflow.workflow_id)}${revision}`;
  const files = document.getElementById("run-files");
  files?.replaceChildren(reference(`.pipeline/runs/${run.id}/`, "Copy"));
  return true;
}
