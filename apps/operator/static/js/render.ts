/** DOM renderers for runs, docket ledger, checkpoint, and evidence. */

import { renderRecord } from "./record.js";
import { pendingCheckpoint, renderPendingDetail, renderTaskView } from "./task-view.js";
import { currentRun, elements, selectedSummary, state } from "./state.js";
import {
  formatCost,
  formatDateTime,
  formatNumber,
  formatTime,
  humanize,
  icon,
  middleCut,
  needsDecision,
  notRunning,
  phaseLabel,
  relativeTime,
  runTone,
  spansMultipleDays,
  statusLabel,
  tone,
} from "./format.js";
import { renderRunInstances } from "./workflows.js";
import type { OperatorEvent, OperatorRun } from "./types.js";

/** Shown in place of the event log while the engine holds the run's state. */
export const EVENTS_PAUSED = "Events are unavailable during a write phase.";

/** The one polite status region for changes the operator did not cause. */
export function announce(message: string): void {
  elements["run-announcer"].textContent = message;
}

interface NodeOptions {
  className?: string;
  text?: string;
  attrs?: Record<string, string>;
  dataset?: Record<string, string>;
}

function node<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  { className, text, attrs = {}, dataset = {} }: NodeOptions = {},
  children: Array<Node | string> = [],
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
  setDatasetAttributes(element, dataset);
  element.append(...children);
  return element;
}

const DATA_ATTRIBUTES = new Map([
  ["checkpointId", "data-checkpoint-id"],
  ["runId", "data-run-id"],
  ["stage", "data-stage"],
  ["tone", "data-tone"],
]);

function setDatasetAttributes(element: Element, dataset: Record<string, string>): void {
  for (const [name, value] of Object.entries(dataset)) {
    const attribute = DATA_ATTRIBUTES.get(name);
    if (attribute) element.setAttribute(attribute, value);
  }
}

function tableCell(
  content: Node | string | Array<Node | string>,
  options: NodeOptions = {},
): HTMLTableCellElement {
  return node("td", options, Array.isArray(content) ? content : [content]);
}

export function visibleRuns(): OperatorRun[] {
  const query = state.runQuery.trim().toLowerCase();
  return state.runs.filter((run) => {
    const matchesFilter = state.runFilter === "all" || runTone(run) === state.runFilter;
    const searchable =
      `${run.task ?? ""} ${run.id} ${run.branch ?? ""} ${statusLabel(run)} ${run.status} ${phaseLabel(run.current_phase)}`.toLowerCase();
    return matchesFilter && (!query || searchable.includes(query));
  });
}

function runRowState(run: OperatorRun): { state: string; word: string } {
  if (needsDecision(run)) return { state: "hold", word: "Needs your decision" };
  const phase = run.current_phase ? ` ${phaseLabel(run.current_phase)}` : "";
  if (notRunning(run)) return { state: "open", word: statusLabel(run) };
  if (run.status === "unreadable") return { state: "fail", word: statusLabel(run) };
  if (run.status === "waiting")
    return { state: "run", word: phase ? `Waiting in${phase}` : "Waiting" };
  if (run.status === "running") return { state: "run", word: `Running${phase}` };
  if (run.status === "phase-active") return { state: "run", word: `Writing${phase}` };
  if (run.status === "stop-requested") return { state: "run", word: statusLabel(run) };
  const value = tone(run.status);
  return {
    state: value === "pass" ? "pass" : value === "error" ? "fail" : "open",
    word: humanize(run.status || "unknown"),
  };
}

function runRow(run: OperatorRun): HTMLLIElement {
  const { state: rowState, word } = runRowState(run);
  const time = relativeTime(run.updated_at || run.started_at);
  const button = node(
    "button",
    {
      className: "run-row",
      attrs: {
        type: "button",
        ...(run.id === state.runId ? { "aria-current": "true" } : {}),
      },
      dataset: { runId: run.id, tone: runTone(run) },
    },
    [
      node("span", { className: "run-row__task", text: run.task || run.id }),
      node("span", { className: "run-row__state", attrs: { "data-state": rowState } }, [
        node("span", { className: "knot", attrs: { "aria-hidden": "true" } }),
        `${word}, ${time}`,
      ]),
      node("code", {
        className: "run-row__id",
        text: middleCut(run.id, 28),
        attrs: { title: run.id },
      }),
    ],
  );
  return node("li", {}, [button]);
}

/** Returns the run id of a focused catalogue row so a re-render can restore focus to it. */
function focusedRunRow(): string | undefined {
  const active = document.activeElement as HTMLElement | null;
  if (!active?.closest?.("#runs-list")) return undefined;
  return active.dataset.runId;
}

function restoreRunRowFocus(runId: string | undefined): void {
  if (!runId) return;
  for (const row of elements["runs-list"].querySelectorAll<HTMLElement>(".run-row")) {
    if (row.dataset.runId === runId) {
      row.focus({ preventScroll: true });
      return;
    }
  }
}

const NO_PROJECT_TITLE = "No repository is open";
const NO_PROJECT_COPY = "Restart the operator server with\n--project <path to a repository>.";

let baseTitle: string | null = null;
let announcedPending = 0;

/** Shows how many runs wait on a human decision in the top bar, title and tab icon. */
export function renderDecisionIndicator(): void {
  const waiting = state.runs.filter(needsDecision);
  const pending = waiting.length;
  baseTitle ??= String(document.title ?? "").replace(/^\(\d+\)\s*/, "");
  document.title = pending > 0 ? `(${pending}) ${baseTitle}` : baseTitle;
  if (pending > announcedPending)
    announce(`${pending} ${pending === 1 ? "decision" : "decisions"} waiting.`);
  announcedPending = pending;
  const tabIcon = document.querySelector?.('link[rel="icon"]');
  tabIcon?.setAttribute(
    "href",
    (tabIcon.getAttribute("href") ?? "").replace(
      /favicon(?:-hold)?\.svg$/,
      pending > 0 ? "favicon-hold.svg" : "favicon.svg",
    ),
  );
  // The open run already shows its own decision; the bar only points at the others.
  const open = document.body?.dataset.runView === "selected" ? state.runId : null;
  const others = waiting.filter((run) => run.id !== open).length;
  elements["decisions-pending"].hidden = others === 0;
  const label = `${open ? "other " : ""}${others === 1 ? "decision" : "decisions"} waiting`;
  elements["decisions-pending-count"].textContent = String(others);
  elements["decisions-pending-label"].textContent = label;
  // Narrow windows show only the count; the name keeps the full meaning.
  elements["decisions-pending"].setAttribute("aria-label", `${others} ${label}`);
}

/** Says why the list is empty and offers only the actions that can work. */
function renderEmptyList(): void {
  const [title, text] = state.runsError
    ? ["Runs unavailable", state.runsError]
    : !state.projectId
      ? [NO_PROJECT_TITLE, NO_PROJECT_COPY]
      : state.runs.length
        ? ["No matching runs", "Clear the search or change the state filter."]
        : ["No runs yet", "Start a bounded run for this project."];
  const heading = elements["runs-empty"].querySelector("strong");
  const copy = elements["runs-empty"].querySelector("span");
  const action = elements["runs-empty"].querySelector<HTMLButtonElement>("[data-new-run]");
  if (heading) heading.textContent = title;
  if (copy) copy.textContent = text;
  if (action) action.hidden = Boolean(state.runsError) || !state.projectId || state.runs.length > 0;
  elements["runs-retry"].hidden = !state.runsError;
}

export function announceMatches(): void {
  const count = visibleRuns().length;
  announce(`${count} ${count === 1 ? "run" : "runs"} shown.`);
}

export function renderRuns(): void {
  elements["runs-loading"].hidden = true;
  const visible = visibleRuns();
  elements["runs-empty"].hidden = visible.length !== 0;
  if (!visible.length) renderEmptyList();
  const focused = focusedRunRow();
  elements["runs-list"].replaceChildren(...visible.map(runRow));
  restoreRunRowFocus(focused);
  renderDecisionIndicator();
  elements["runs-load-more"].hidden = !state.runsHasMore;
  elements["runs-load-more"].disabled = state.runsLoadingMore;
  elements["runs-load-more"].textContent = state.runsLoadingMore ? "Loading…" : "Load more runs";
}

/**
 * Event-log failures never gate controls. Stop and interrupt stay available even while the
 * detail is loading or unavailable, because the server validates them against durable state.
 */
export function renderRunControls(run: OperatorRun | null): void {
  const detailBlocked = state.detailLoading || Boolean(state.detailError);
  const containmentSource = run ?? selectedSummary();
  for (const [element, key] of [
    [elements["stop-button"], "stop"],
    [elements["interrupt-button"], "interrupt"],
    [elements["resume-button"], "resume"],
    [elements["cleanup-button"], "cleanup"],
  ] as const) {
    const containment = key === "stop" || key === "interrupt";
    const source = containment ? containmentSource : run;
    // An action the run does not offer is absent; one that is only busy stays visible.
    element.hidden = !source?.controls?.[key];
    const busy = containment
      ? state.containmentPending.has(key)
      : state.actionPending || state.containmentPending.size > 0 || detailBlocked;
    element.disabled = element.hidden || busy;
  }
}

export function renderRunSummary(run: OperatorRun): void {
  const gates = run.gates ?? [];
  const resources = run.resources ?? {};
  const gatesPassed = gates.filter((gate) => tone(gate.status) === "pass").length;
  elements["gate-count"].textContent = gates.length
    ? `${gatesPassed} / ${gates.length}`
    : run.gates === null
      ? "Unavailable"
      : "None recorded";
  elements["artifact-count"].textContent = formatNumber(run.evidence?.present);
  elements["agent-count"].textContent = formatNumber(resources.agent_calls);
  elements["input-count"].textContent = formatNumber(resources.input);
  elements["output-count"].textContent = formatNumber(resources.output, "Unavailable");
  elements["cost-count"].textContent = formatCost(resources.cost);
  elements["updated-value"].textContent = formatDateTime(run.updated_at);
}

function emptyWorkspaceCopy(): [string, string] {
  if (state.runsError) return ["Runs unavailable", state.runsError];
  if (!state.projectId) return [NO_PROJECT_TITLE, NO_PROJECT_COPY];
  if (state.detailLoading) return ["Loading run details…", ""];
  if (state.detailError) return ["Run details unavailable", state.detailError];
  return state.runs.length
    ? ["Select a run", "Open a run to read its record and decide at its checkpoints."]
    : [
        "Describe your first task",
        "Describe a bounded repository change to start a run in this project.",
      ];
}

function renderEmptyWorkspace(): void {
  const [title, text] = emptyWorkspaceCopy();
  const emptyTitle = elements["workspace-empty"].querySelector("h1");
  if (emptyTitle) emptyTitle.textContent = title;
  const emptyCopy = elements["workspace-empty"].querySelector("p");
  if (emptyCopy) emptyCopy.textContent = text;
  const start = elements["workspace-empty"].querySelector<HTMLButtonElement>("[data-new-run]");
  if (start) start.hidden = Boolean(state.runsError) || !state.projectId;
  elements["new-run-button"].hidden = !state.projectId;
}

let announcedRun: { id: string; word: string } | null = null;

function announceRunChange(run: OperatorRun): void {
  const word = needsDecision(run) ? "Needs your decision" : statusLabel(run);
  if (announcedRun?.id === run.id && announcedRun.word !== word) announce(`This run: ${word}.`);
  announcedRun = { id: run.id, word };
}

/** While details load or after they failed, only a previously loaded detail counts. */
function detailRun(): OperatorRun | null {
  if (!state.detailLoading && !state.detailError) return currentRun();
  return state.runDetail?.id === state.runId ? state.runDetail : null;
}

export function renderRun(): void {
  const run = detailRun();
  // The summary row carries the header and the containment controls until details arrive.
  const shown = run ?? selectedSummary();
  elements["workspace-empty"].hidden = Boolean(shown);
  elements["run-content"].hidden = !shown;
  elements["detail-retry"].hidden = !state.detailError;
  elements["run-details"].hidden = !run;
  renderEmptyWorkspace();
  renderRunControls(run);
  renderCheckpoint(run);
  renderRunInstances();
  if (!shown) {
    elements["context-started"].textContent = "Unavailable";
    return;
  }
  announceRunChange(shown);
  elements["run-title"].textContent = shown.id;
  elements["run-branch"].textContent = shown.branch || "Not recorded";
  renderTaskHeadline(shown);
  if (!run) {
    renderPendingDetail(shown, state.detailLoading, state.detailError);
    return;
  }
  elements["run-workspace"].textContent = run.workspace_label
    ? `${run.workspace_label} (${humanize(run.workspace_mode).toLowerCase()})`
    : "Not recorded";
  elements["run-terminal"].textContent = statusLabel(run);
  elements["run-terminal"].dataset.tone = tone(run.status);
  elements["context-started"].textContent = formatDateTime(run.started_at);
  if (renderTaskView(run)) renderRecord(run);
  renderRunSummary(run);
}

let renderedTask = "";

/** The part of the full task that the headline does not already say. */
function taskRemainder(headline: string, full: string): string {
  const whole = full.trim();
  if (!whole || whole === headline) return "";
  return whole.startsWith(`${headline}\n`) ? whole.slice(headline.length).trim() : whole;
}

/** Clamps a long task to a few lines and offers a disclosure only when text is actually cut. */
function renderTaskHeadline(run: OperatorRun): void {
  const task = elements["run-task"];
  const full = elements["run-task-full"];
  const toggle = elements["task-toggle"];
  const text = run.task || "No task recorded";
  const rest = taskRemainder(text, run.task_full ?? "");
  const signature = JSON.stringify([run.id, text, rest]);
  if (signature !== renderedTask) {
    renderedTask = signature;
    task.textContent = text;
    full.textContent = rest;
    full.hidden = !rest;
    task.dataset.expanded = "false";
    full.dataset.expanded = "false";
    toggle.setAttribute("aria-expanded", "false");
    toggle.textContent = "Show full task";
  }
  const expanded = task.dataset.expanded === "true";
  // Descenders overflow the tight last line by a few pixels; a cut line overflows by far more.
  const cut = [task, full].some((part) => part.scrollHeight > part.clientHeight + 8);
  toggle.hidden = !expanded && !cut;
}

export function toggleTaskHeadline(): void {
  const expanded = elements["run-task"].dataset.expanded !== "true";
  elements["run-task"].dataset.expanded = String(expanded);
  elements["run-task-full"].dataset.expanded = String(expanded);
  elements["task-toggle"].setAttribute("aria-expanded", String(expanded));
  elements["task-toggle"].textContent = expanded ? "Show less" : "Show full task";
}

function renderDecisionControls(pending: boolean): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-decision]")) {
    button.disabled =
      !pending || state.actionPending || state.detailLoading || Boolean(state.detailError);
  }
}

let renderedCheckpointIdentity = "";

export function renderCheckpoint(run: OperatorRun | null): void {
  const checkpoint = pendingCheckpoint(run) ?? null;
  elements["checkpoint-empty"].hidden = Boolean(checkpoint);
  elements["checkpoint-content"].hidden = !checkpoint;
  const identity = checkpoint ? `${state.projectId}:${run?.id}:${checkpoint.checkpoint_id}` : "";
  const checkpointChanged = identity !== renderedCheckpointIdentity;
  if (checkpoint) renderedCheckpointIdentity = identity;
  renderDecisionControls(Boolean(checkpoint));
  if (!checkpoint) return;
  elements["checkpoint-title"].textContent =
    checkpoint.purpose === "ship"
      ? "Release checkpoint: your decision"
      : `${phaseLabel(checkpoint.phase)} checkpoint: your decision`;
  elements["checkpoint-message"].textContent = checkpoint.message ?? "";
  if (checkpointChanged) {
    elements["checkpoint-rationale"].value = "";
    elements["rationale-count"].textContent = "0 / 4096";
    elements["decision-error"].hidden = true;
  }
  elements["checkpoint-meta"].textContent =
    `${checkpoint.checkpoint_id ?? "Checkpoint"}, requested ${formatDateTime(checkpoint.requested_at)}`;
  elements["checkpoint-content"].dataset.checkpointId = checkpoint.checkpoint_id ?? "";
}

function eventDetails(event: OperatorEvent, status: string): string {
  return [
    `Sequence ${event.seq ?? "unavailable"}`,
    event.tier ? `Tier ${event.tier}` : null,
    event.gate_id ? `Gate ${event.gate_id}` : null,
    `Projected status ${status}`,
  ]
    .filter(Boolean)
    .join(", ");
}

function eventToggle(
  detailId: string,
  event: OperatorEvent,
  detail: HTMLTableRowElement,
): HTMLButtonElement {
  const toggle = node("button", {
    className: "evidence-toggle",
    attrs: {
      type: "button",
      "aria-expanded": "false",
      "aria-controls": detailId,
      "aria-label": `Show details for ${humanize(event.event)}, event ${event.seq}`,
    },
  });
  toggle.append(icon("arrow"));
  toggle.addEventListener("click", () =>
    setEventExpanded(toggle, detail, toggle.getAttribute("aria-expanded") !== "true"),
  );
  return toggle;
}

function resultIcon(statusTone: string): string {
  // The filled square is the recorded-pass glyph; every other result uses an open mark.
  if (statusTone === "pass") return "check";
  return statusTone === "error" ? "reject" : "info";
}

function eventResult(status: string, statusTone: string): HTMLSpanElement {
  return node("span", { className: "result", dataset: { tone: statusTone } }, [
    icon(resultIcon(statusTone)),
    document.createTextNode(humanize(status)),
  ]);
}

function eventTableRow(
  event: OperatorEvent,
  toggle: HTMLButtonElement,
  status: string,
  statusTone: string,
): HTMLTableRowElement {
  const reference =
    event.artifact_ref ?? event.gate_id ?? event.event_id ?? `Sequence ${event.seq}`;
  return node("tr", {}, [
    tableCell([toggle, document.createTextNode(formatTime(event.ts, renderedWithDate))]),
    tableCell(node("span", { className: "category", text: phaseLabel(event.phase) })),
    tableCell(node("span", { className: "evidence-title", text: humanize(event.event) })),
    tableCell(node("span", { className: "evidence-reference", text: String(reference) })),
    tableCell(eventResult(status, statusTone)),
  ]);
}

function eventRow(event: OperatorEvent, index: number): HTMLTableRowElement[] {
  const status = event.status ?? event.event ?? "unknown";
  const statusTone = tone(status);
  const detailId = `event-extra-${index}`;
  const detail = node("tr", { className: "evidence-extra", attrs: { id: detailId, hidden: "" } }, [
    tableCell(eventDetails(event, status), { attrs: { colspan: "5" } }),
  ]);
  const toggle = eventToggle(detailId, event, detail);
  return [eventTableRow(event, toggle, status, statusTone), detail];
}

function eventMessageRow({
  category,
  title,
  reference,
  toneValue,
  iconName,
  result,
}: {
  category: string;
  title: string;
  reference: string;
  toneValue: string;
  iconName: string;
  result: string;
}): HTMLTableRowElement {
  const resultNode = node("span", { className: "result", dataset: { tone: toneValue } }, [
    icon(iconName),
    document.createTextNode(result),
  ]);
  return node("tr", {}, [
    tableCell("Unavailable"),
    tableCell(node("span", { className: "category", text: category })),
    tableCell(node("span", { className: "evidence-title", text: title })),
    tableCell(reference),
    tableCell(resultNode),
  ]);
}

function setEventExpanded(toggle: Element, detail: HTMLElement, expanded: boolean): void {
  toggle.setAttribute("aria-expanded", String(expanded));
  detail.hidden = !expanded;
}

let renderedHistory: OperatorEvent[] | null = null;
let renderedCount = 0;
let renderedError: string | null = null;
let renderedWithDate = false;

export function renderEvents(): void {
  // Rows carry the date once the history crosses a day boundary; existing rows are redrawn then.
  const withDate = spansMultipleDays([state.events[0]?.ts, state.events.at(-1)?.ts]);
  const reset =
    renderedHistory !== state.events ||
    renderedCount > state.events.length ||
    renderedError !== state.eventError ||
    renderedWithDate !== withDate;
  if (reset) {
    elements["event-list"].replaceChildren();
    renderedHistory = state.events;
    renderedCount = 0;
    renderedError = state.eventError;
    renderedWithDate = withDate;
  }
  if (state.eventError) {
    const paused = state.eventError === EVENTS_PAUSED;
    elements["event-count"].textContent = paused ? "Paused" : "Unavailable";
    elements["event-list"].replaceChildren(
      eventMessageRow({
        category: "Runtime",
        title: paused ? "Events paused" : "Evidence unavailable",
        reference: state.eventError,
        toneValue: paused ? "muted" : "error",
        iconName: paused ? "info" : "reject",
        result: paused ? "Waiting" : "Error",
      }),
    );
    return;
  }
  elements["event-count"].textContent =
    `${state.events.length} ${state.events.length === 1 ? "event" : "events"}`;
  if (state.events.length && renderedCount > 0) {
    const rows = state.events
      .slice(renderedCount)
      .flatMap((event, index) => eventRow(event, renderedCount + index));
    elements["event-list"].append(...rows);
    renderedCount = state.events.length;
    return;
  }
  const rows = state.events.length
    ? state.events.flatMap(eventRow)
    : [
        eventMessageRow({
          category: "Run",
          title: "No events yet",
          reference: "This run has not written any.",
          toneValue: "muted",
          iconName: "info",
          result: "Empty",
        }),
      ];
  elements["event-list"].replaceChildren(...rows);
  renderedCount = state.events.length;
}

export function setEvidenceExpanded(expanded: boolean): void {
  for (const toggle of document.querySelectorAll<HTMLElement>(".evidence-toggle")) {
    const controls = toggle.getAttribute("aria-controls");
    const detail = controls ? document.getElementById(controls) : null;
    if (detail) setEventExpanded(toggle, detail, expanded);
  }
}
