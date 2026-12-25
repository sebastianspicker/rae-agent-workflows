/** Validates the bounded start form and separates accepted requests from discovered runs. */
import { api, showError, showToast } from "./api.js";
import { waitForNewRun } from "./data.js";
import { renderProviderChoice } from "./navigation.js";
import { elements, state } from "./state.js";
import { validateTask } from "./task-input.js";
import { renderRun } from "./render.js";

function startError(message: string | null): void {
  const error = document.getElementById("start-error");
  if (error) {
    error.textContent = message ?? "";
    error.hidden = !message;
  }
  elements["start-task"].setAttribute("aria-invalid", String(Boolean(message)));
}

function startPending(message: string | null): void {
  elements["start-pending"].textContent = message ?? "";
  elements["start-pending"].hidden = !message;
}

export async function submitStart(event: Event): Promise<void> {
  event.preventDefault();
  if (state.actionPending || !state.projectId) return;
  if (!elements["start-form"].reportValidity()) return;
  const validation = validateTask(elements["start-task"].value);
  startError(validation);
  if (validation) {
    elements["start-task"].focus();
    return;
  }
  const projectId = state.projectId;
  const previousIds = new Set(state.runs.map((run) => run.id));
  state.actionPending = true;
  elements["start-submit"].disabled = true;
  elements["new-run-button"].disabled = true;
  startError(null);
  startPending("Starting…");
  let result: { run_id?: string };
  try {
    result = await api<{ run_id?: string }>(`/projects/${encodeURIComponent(projectId)}/runs`, {
      method: "POST",
      body: JSON.stringify({
        task: elements["start-task"].value,
        checkpoint_policy: elements["start-checkpoint-policy"].value,
        ...(elements["start-execution-profile"].value
          ? { execution_profile_id: elements["start-execution-profile"].value }
          : {
              provider: elements["start-provider"].value,
              ...(elements["start-model"].value.trim()
                ? { model: elements["start-model"].value.trim() }
                : {}),
            }),
      }),
    });
    elements["start-task"].value = "";
    startPending(null);
    elements["start-dialog"].close();
    showToast("Run accepted. Waiting for its isolated worktree and run identifier…", "notice");
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to start run.";
    // The dialog's own alert carries the error while it is open; afterwards use the error slip.
    if (elements["start-dialog"].open) startError(message);
    else showError(error);
    // The disabled submit button dropped focus to the page.
    if (elements["start-dialog"].open) elements["start-task"].focus();
    return;
  } finally {
    startPending(null);
    state.actionPending = false;
    elements["start-submit"].disabled = false;
    elements["new-run-button"].disabled = !state.projectId;
    renderRun();
  }
  // Outside the pending state: discovery can take seconds and must not hold back other actions.
  await waitForNewRun(previousIds, projectId, result.run_id).catch(showError);
}

export function bindStartForm(): void {
  elements["start-form"].addEventListener("submit", (event) => void submitStart(event));
  elements["start-task"].addEventListener("input", () => startError(null));
  for (const id of ["start-execution-profile", "start-provider"]) {
    elements[id].addEventListener("change", renderProviderChoice);
  }
}
