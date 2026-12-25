/** Allowlisted run control and confirmation actions. */

import { api, showError, showToast } from "./api.js";
import { currentRun, elements, selectedSummary, state } from "./state.js";
import { refreshSelectedRun } from "./data.js";
import { renderRun } from "./render.js";

/** Containment controls are validated by the server and never wait on run detail or events. */
const CONTAINMENT_ACTIONS = new Set(["stop", "interrupt"]);

interface ConfirmationCopy {
  kicker: string;
  heading: string;
  message: string;
  submit: string;
  progress: string;
  notice: string;
  typed: boolean;
}

const CONFIRMATIONS: Readonly<Record<string, ConfirmationCopy>> = {
  cleanup: {
    kicker: "Worktree cleanup",
    heading: "Confirm cleanup",
    message:
      "Cleanup preserves any dirty or unmerged worktree and remains subject to the pipeline ownership checks.",
    submit: "Cleanup run",
    progress: "Cleaning up worktree…",
    notice: "Worktree cleaned up.",
    typed: true,
  },
  interrupt: {
    kicker: "Process interruption",
    heading: "Confirm interrupt",
    message:
      "Interrupt signals the owned process group. Inspect provider activity before reusing an interrupted run.",
    submit: "Interrupt run",
    progress: "Interrupting…",
    notice: "Interrupt accepted.",
    typed: true,
  },
  reject: {
    kicker: "Terminal decision",
    heading: "Confirm rejection",
    message:
      "Rejecting this checkpoint is terminal: the console cannot resume the run afterwards. Your rationale is saved verbatim:",
    submit: "Reject checkpoint",
    progress: "Recording rejection…",
    notice: "Reject decision recorded.",
    typed: false,
  },
  escalate: {
    kicker: "Terminal decision",
    heading: "Confirm escalation",
    message:
      "Escalating this checkpoint is terminal: the console cannot resume the run afterwards. Your rationale is saved verbatim:",
    submit: "Escalate checkpoint",
    progress: "Recording escalation…",
    notice: "Escalate decision recorded.",
    typed: false,
  },
};

/** Runs the confirmed action and may return work to do once the dialog has closed. */
type ConfirmHandler = () => Promise<(() => void) | undefined>;
let confirmHandler: ConfirmHandler | null = null;
/** Identifies the confirmation on screen, so a late result never writes into another one. */
let confirmToken = 0;
/** What the open confirmation is about; the selection can change behind the dialog. */
let confirmTarget = "";
const selectionKey = () => JSON.stringify([state.projectId, state.runId]);

interface ActionResult {
  control?: { status?: string };
}

export async function postAction(
  action: string,
  body: Record<string, unknown> = {},
): Promise<ActionResult> {
  const containment = CONTAINMENT_ACTIONS.has(action);
  // Stop and interrupt proceed from the summary row alone; the server validates them.
  const run = currentRun() ?? (containment ? selectedSummary() : null);
  if (!run) throw new Error("No run is selected; nothing was sent.");
  // Stop and interrupt do not queue behind unrelated actions, only behind themselves.
  const busy = containment
    ? state.containmentPending.has(action)
    : state.actionPending || state.containmentPending.size > 0;
  if (busy) throw new Error("Another action is still in progress; nothing was sent.");
  if (!containment && (state.detailLoading || state.detailError))
    throw new Error("Refresh the run details before submitting a decision or control action.");
  const projectId = state.projectId;
  if (containment) state.containmentPending.add(action);
  else state.actionPending = true;
  renderRun();
  try {
    const result = await api<ActionResult>(
      `/projects/${encodeURIComponent(projectId ?? "")}/runs/${encodeURIComponent(run.id)}/${action}`,
      { method: "POST", body: JSON.stringify(body) },
    );
    if (state.projectId === projectId) await refreshSelectedRun();
    return result ?? {};
  } finally {
    if (containment) state.containmentPending.delete(action);
    else state.actionPending = false;
    renderRun();
  }
}

function confirmError(message: string | null): void {
  elements["confirm-error"].textContent = message ?? "";
  elements["confirm-error"].hidden = !message;
}

function confirmPending(message: string | null): void {
  elements["confirm-pending"].textContent = message ?? "";
  elements["confirm-pending"].hidden = !message;
}

export function openConfirmation(
  action: string,
  { rationale, onConfirm }: { rationale?: string; onConfirm?: ConfirmHandler } = {},
): void {
  const run = currentRun() ?? (CONTAINMENT_ACTIONS.has(action) ? selectedSummary() : null);
  const copy = CONFIRMATIONS[action];
  if (!run || !copy) return;
  state.confirmAction = action;
  confirmToken += 1;
  confirmHandler = onConfirm ?? null;
  confirmTarget = selectionKey();
  elements["confirm-kicker"].textContent = copy.kicker;
  elements["confirm-heading"].textContent = copy.heading;
  elements["confirm-message"].textContent = copy.message;
  elements["confirm-rationale"].textContent = rationale ?? "";
  elements["confirm-rationale"].hidden = !rationale;
  elements["confirm-run-id-field"].hidden = !copy.typed;
  elements["confirm-help"].hidden = !copy.typed;
  elements["confirm-run-id"].toggleAttribute("required", copy.typed);
  elements["confirm-expected-id"].textContent = run.id;
  elements["confirm-run-id"].value = "";
  elements["confirm-submit"].textContent = copy.submit;
  elements["confirm-submit"].disabled = copy.typed;
  confirmError(null);
  confirmPending(null);
  elements["confirm-dialog"].showModal();
  // Terminal decisions start on Cancel so a stray Enter cannot confirm them.
  (copy.typed ? elements["confirm-run-id"] : elements["confirm-cancel"]).focus();
}

export function closeConfirmation(): void {
  state.confirmAction = null;
  confirmToken += 1;
  confirmHandler = null;
  elements["confirm-dialog"].close();
}

export async function submitConfirmation(): Promise<void> {
  const action = state.confirmAction;
  const run =
    currentRun() ?? (action && CONTAINMENT_ACTIONS.has(action) ? selectedSummary() : null);
  const copy = action ? CONFIRMATIONS[action] : undefined;
  if (!action || !copy) return;
  if (!run || confirmTarget !== selectionKey()) {
    confirmError("Another run is selected now, so nothing was sent. Cancel and check the run.");
    return;
  }
  if (copy.typed && elements["confirm-run-id"].value !== run.id) return;
  const handler = confirmHandler;
  const token = confirmToken;
  // Escape closes the dialog without passing through closeConfirmation.
  const current = () => token === confirmToken && elements["confirm-dialog"].open;
  elements["confirm-submit"].disabled = true;
  confirmError(null);
  confirmPending(copy.progress);
  try {
    let afterClose: (() => void) | undefined;
    if (handler) afterClose = await handler();
    else {
      await postAction(action, { confirm_run_id: elements["confirm-run-id"].value });
      showToast(copy.notice, "notice");
    }
    if (current()) {
      closeConfirmation();
      afterClose?.();
    }
  } catch (error) {
    if (!current()) return showError(error);
    confirmError(error instanceof Error ? error.message : "The action could not be completed.");
    // Disabling the submit button dropped focus to the page.
    elements[copy.typed ? "confirm-run-id" : "confirm-cancel"].focus();
  } finally {
    if (current()) {
      confirmPending(null);
      elements["confirm-submit"].disabled = false;
    }
  }
}
