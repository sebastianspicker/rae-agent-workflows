/** Draws the run's history, newest first: recorded steps and the human decisions between them. */
import type { OperatorRun } from "./types.js";
import { formatDateTime, humanize, phaseLabel, tone } from "./format.js";
import { element, pendingCheckpoint, record, taskCompleted, text } from "./task-view.js";

type EntryState = "pass" | "fail" | "open";
interface StepEntry {
  kind: "step";
  id: string;
  name: string;
  reference: string;
  state: EntryState;
  word: string;
}
interface DecisionEntry {
  kind: "decision";
  phase: string;
  sentence: string;
  rationale: string;
  time: string;
}
export type RecordEntry = StepEntry | DecisionEntry;

function entryState(status: unknown): EntryState {
  const value = tone(status);
  return value === "pass" ? "pass" : value === "error" ? "fail" : "open";
}

function stateWord(status: unknown): string {
  const value = tone(status);
  if (value === "pass") return "passed";
  return status ? humanize(status).toLowerCase() : "no gate recorded";
}

/** Graph runs record node instances; legacy runs record one gate per phase. */
function steps(run: OperatorRun): StepEntry[] {
  const instances = record(run.workflow).instances;
  if (Array.isArray(instances) && instances.length)
    return instances.map((value) => {
      const instance = record(value);
      const id = text(instance.node_id ?? instance.instance_id);
      const iteration = Number(instance.loop_iteration ?? 1);
      const attempt = Number(instance.attempt ?? 1);
      const detail = [
        instance.item_key ? String(instance.item_key) : null,
        iteration > 1 ? `round ${iteration}` : null,
        attempt > 1 ? `attempt ${attempt}` : null,
      ].filter(Boolean);
      return {
        kind: "step",
        id,
        name: id,
        reference: detail.join(", "),
        state: entryState(instance.status),
        word: stateWord(instance.status),
      };
    });
  const phases = run.phase_order ?? [];
  const current = phases.indexOf(run.current_phase ?? "");
  // The step in progress, or the one a decision holds up, is what the block above describes.
  const live = Boolean(run.runtime_active) || Boolean(pendingCheckpoint(run));
  return phases.flatMap((phase, index) => {
    const gate = run.gates?.find(
      (item) => item.phase === phase || item.gate_id === `${phase}-gate`,
    );
    const passed = run.completed_gates?.includes(`${phase}-gate`);
    const reached = taskCompleted(run) || passed || index <= current;
    if ((!gate && !reached) || (live && index === current)) return [];
    const status = gate?.status ?? (passed ? "pass" : "");
    return {
      kind: "step",
      id: phase,
      name: phaseLabel(phase),
      reference: gate?.artifact_ref ?? "",
      state: entryState(status),
      word: stateWord(status),
    };
  });
}

function decisions(run: OperatorRun): DecisionEntry[] {
  return (run.checkpoints ?? [])
    .filter((item) => item.status && item.status !== "pending")
    .map((item) => {
      const decision = record(item.decision);
      const subject =
        item.purpose === "ship"
          ? "the release"
          : item.purpose === "mutation"
            ? "the code changes"
            : `the ${phaseLabel(item.phase).toLowerCase()} checkpoint`;
      return {
        kind: "decision",
        phase: String(item.phase ?? ""),
        sentence: `${text(decision.actor, "Someone")} ${String(item.status)} ${subject}`,
        rationale: text(decision.rationale, "No rationale recorded"),
        time: typeof item.resolved_at === "string" ? item.resolved_at : "",
      };
    });
}

/** A decision precedes the step it let through; one without a recorded step is the latest entry. */
export function recordEntries(run: OperatorRun): RecordEntry[] {
  const entries: RecordEntry[] = [];
  const open = decisions(run).sort((left, right) => left.time.localeCompare(right.time));
  for (const step of steps(run)) {
    for (let index = 0; index < open.length; ) {
      const decision = open[index];
      if (decision?.phase === step.id) entries.push(...open.splice(index, 1));
      else index += 1;
    }
    entries.push(step);
  }
  return [...entries, ...open].reverse();
}

function knot(): HTMLElement {
  const mark = element("span", "", "knot");
  mark.setAttribute("aria-hidden", "true");
  return mark;
}

function entryRow(entry: RecordEntry): HTMLLIElement {
  const row = element("li", "", `entry entry--${entry.kind}`);
  row.append(knot());
  if (entry.kind === "decision") {
    row.dataset.state = "said";
    const quote = element("blockquote", entry.rationale);
    row.append(element("strong", entry.sentence), quote);
    if (entry.time) row.append(element("small", formatDateTime(entry.time)));
    return row;
  }
  row.dataset.state = entry.state;
  row.append(
    element("strong", entry.name),
    element("code", entry.reference),
    element("span", entry.word, "entry__state"),
  );
  return row;
}

export function renderRecord(run: OperatorRun): void {
  const list = document.getElementById("phase-list");
  if (!list) return;
  const start = element("li", "", "entry entry--step");
  start.dataset.state = "start";
  const place =
    run.workspace_mode === "git-worktree" ? "in an isolated worktree" : "in the main checkout";
  // A guarded summary cannot tell where the run works.
  const where = run.workspace_mode && run.workspace_mode !== "guarded" ? ` ${place}` : "";
  start.append(
    knot(),
    element("strong", "Task"),
    element(
      "span",
      run.started_at
        ? `Started ${formatDateTime(run.started_at)}${where}`
        : `Start time not recorded${where ? `, ${where.trim()}` : ""}`,
    ),
  );
  list.replaceChildren(...recordEntries(run).map(entryRow), start);
}
