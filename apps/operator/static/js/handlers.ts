/** Wire DOM controls to operator actions. */

import { dismissError, showError, showToast } from "./api.js";
import { closeConfirmation, openConfirmation, postAction, submitConfirmation } from "./actions.js";
import {
  loadExecutionProfiles,
  loadMoreRuns,
  loadProjects,
  loadRuns,
  selectRun,
  showRunsUnavailable,
  startCataloguePolling,
} from "./data.js";
import { announceMatches, renderRuns, setEvidenceExpanded, toggleTaskHeadline } from "./render.js";
import { discardWorkflowEdits, loadWorkflows } from "./workflows.js";
import { elements, state } from "./state.js";

import {
  bindTaskNavigation,
  openStartDialog,
  showRunCatalogue,
  showSelectedRun,
  focusSelectedTask,
} from "./navigation.js";
import { bindStartForm } from "./start-actions.js";
import { bindCheckpointActions } from "./checkpoint-actions.js";

function bindProjects(): void {
  elements["runs-load-more"].addEventListener("click", () => void loadMoreRuns().catch(showError));
  elements["project-select"].addEventListener("change", async () => {
    if (!discardWorkflowEdits()) {
      elements["project-select"].value = state.projectId ?? "";
      return;
    }
    state.projectId = elements["project-select"].value;
    state.runId = null;
    // Workflow ids are per project; the registry reload selects the new project's first entry.
    state.workflowId = null;
    state.workflow = null;
    clearSearch();
    // Nothing of the previous project may stay on screen, whether or not the new one loads.
    state.runs = [];
    state.runsCursor = null;
    state.runsHasMore = false;
    state.runsError = null;
    await selectRun(null);
    await loadRuns(false).catch(showRunsUnavailable);
    await loadExecutionProfiles().catch(showError);
    await loadWorkflows().catch(showError);
  });
}

const FILTERS = ["all", "active", "decision", "proof", "blocked"];

function setRunFilter(filter: string): void {
  state.runFilter = FILTERS.includes(filter) ? filter : "all";
  elements["filter-select"].value = state.runFilter;
  renderRuns();
  announceMatches();
}

/** A query must never keep filtering once its field is out of sight. */
function clearSearch(): void {
  state.runQuery = "";
  elements["run-search-input"].value = "";
}

function isApplePlatform(): boolean {
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform;
  return /mac|iphone|ipad|ipod/i.test(platform ?? "");
}

/** Opens the search field when it is closed and moves focus into it; it never toggles closed. */
function focusRunSearch(): void {
  elements["toggle-search"].setAttribute("aria-expanded", "true");
  elements["run-search"].hidden = false;
  showRunCatalogue();
  elements["run-search-input"].focus();
  (elements["run-search-input"] as unknown as HTMLInputElement).select();
}

function bindRunSearch(): void {
  const apple = isApplePlatform();
  elements["search-shortcut"].textContent = apple ? "⌘K" : "Ctrl K";
  elements["toggle-search"].setAttribute("aria-keyshortcuts", apple ? "Meta+K" : "Control+K");
  elements["toggle-search"].addEventListener("click", () => {
    const expanded = elements["toggle-search"].getAttribute("aria-expanded") !== "true";
    elements["toggle-search"].setAttribute("aria-expanded", String(expanded));
    elements["run-search"].hidden = !expanded;
    if (expanded) {
      showRunCatalogue();
      elements["run-search-input"].focus();
    } else {
      clearSearch();
      renderRuns();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (!(apple ? event.metaKey : event.ctrlKey) || event.key.toLowerCase() !== "k") return;
    event.preventDefault();
    focusRunSearch();
  });

  elements["run-search-input"].addEventListener("input", () => {
    state.runQuery = elements["run-search-input"].value;
    renderRuns();
    announceMatches();
  });

  elements["filter-select"].addEventListener("change", () => {
    setRunFilter(elements["filter-select"].value);
  });

  elements["decisions-pending"].addEventListener("click", () => {
    clearSearch();
    setRunFilter("decision");
    showRunCatalogue();
  });
}

function bindRunSelection(): void {
  elements["runs-list"].addEventListener("keydown", (event) => {
    if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"].includes(event.key)) return;
    const options = [...elements["runs-list"].querySelectorAll(".run-row")];
    const index = document.activeElement ? options.indexOf(document.activeElement) : -1;
    const direction = ["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : -1;
    const target = options[(Math.max(index, 0) + direction + options.length) % options.length] as
      | HTMLElement
      | undefined;
    if (target) {
      event.preventDefault();
      target.focus();
    }
  });

  // selectRun is used by run-row click handlers; keep reference live for list re-renders
  elements["runs-list"].addEventListener("click", (event) => {
    const row =
      event.target instanceof Element ? event.target.closest<HTMLElement>(".run-row") : null;
    if (!row?.dataset.runId) return;
    showSelectedRun();
    // The heading is there at once; focusing it after loading would interrupt typing.
    const loading = selectRun(row.dataset.runId);
    focusSelectedTask();
    loading.catch(showError);
  });
}

function bindRunActions(): void {
  elements["new-run-button"].addEventListener("click", openStartDialog);

  for (const id of ["start-close", "start-cancel"]) {
    elements[id].addEventListener("click", () => elements["start-dialog"].close());
  }

  elements["stop-button"].addEventListener("click", async () => {
    try {
      const { control } = await postAction("stop");
      showToast(
        control?.status === "stopped"
          ? "The run had no active process. It is stopped."
          : "Stop requested at the next safe boundary.",
        "notice",
      );
    } catch (error) {
      showError(error);
      // Disabling the button while sending dropped focus to the page.
      elements["stop-button"].focus();
    }
  });

  elements["resume-button"].addEventListener("click", async () => {
    try {
      await postAction("resume");
      showToast("Resume accepted.", "notice");
    } catch (error) {
      showError(error);
      elements["resume-button"].focus();
    }
  });

  elements["interrupt-button"].addEventListener("click", () => openConfirmation("interrupt"));
  elements["cleanup-button"].addEventListener("click", () => openConfirmation("cleanup"));
}

function bindConfirmations(): void {
  elements["confirm-run-id"].addEventListener("input", () => {
    elements["confirm-submit"].disabled =
      elements["confirm-run-id"].value !== elements["confirm-expected-id"].textContent;
  });

  for (const id of ["confirm-close", "confirm-cancel"]) {
    elements[id].addEventListener("click", closeConfirmation);
  }

  elements["confirm-form"].addEventListener("submit", async (event) => {
    event.preventDefault();
    await submitConfirmation();
  });
}

function bindRetries(): void {
  elements["runs-retry"].addEventListener("click", () => {
    state.runsError = null;
    // Without projects the first load never finished, so polling has not started either.
    const retry = state.projects.length ? loadRuns() : loadProjects().then(startCataloguePolling);
    retry.catch(showRunsUnavailable);
  });
  elements["detail-retry"].addEventListener("click", () => {
    selectRun(state.runId).catch(showError);
  });
}

function bindNotices(): void {
  elements["error-toast-close"].addEventListener("click", dismissError);
  elements["task-toggle"].addEventListener("click", toggleTaskHeadline);
}

function bindEvidenceControls(): void {
  elements["expand-all"].addEventListener("click", () => setEvidenceExpanded(true));
  elements["collapse-all"].addEventListener("click", () => setEvidenceExpanded(false));
}

export function bindHandlers(): void {
  bindTaskNavigation();
  bindStartForm();
  bindCheckpointActions();
  bindProjects();
  bindRunSearch();
  bindRunSelection();
  bindRunActions();
  bindConfirmations();
  bindEvidenceControls();
  bindNotices();
  bindRetries();
}
