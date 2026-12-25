/** Keeps the run catalogue and local reference actions accessible beside a selected task. */
import { api, showToast } from "./api.js";
import { renderDecisionIndicator } from "./render.js";
import { elements, state } from "./state.js";

export function showRunCatalogue(): void {
  document.body.dataset.runView = "list";
  renderDecisionIndicator();
  const heading = document.getElementById("runs-heading");
  heading?.setAttribute("tabindex", "-1");
  heading?.focus();
  heading?.scrollIntoView({ block: "start" });
}

export function showSelectedRun(): void {
  document.body.dataset.runView = "selected";
  renderDecisionIndicator();
}

export function focusSelectedTask(): void {
  const heading = document.getElementById("run-task");
  heading?.setAttribute("tabindex", "-1");
  heading?.focus();
}

async function copyReference(button: HTMLButtonElement): Promise<void> {
  const text = button.dataset.copyReference;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast("Reference copied.", "notice");
  } catch {
    showToast("Clipboard unavailable. Select and copy the displayed reference.", "notice");
  }
}

/** A profile brings its own routes; the provider warning follows the chosen provider. */
export function renderProviderChoice(): void {
  const profile = Boolean(elements["start-execution-profile"].value);
  elements["start-provider"].disabled = profile;
  elements["start-model"].disabled = profile;
  elements["start-profile-note"].hidden = !profile;
  const health = state.providerHealth;
  const warning = elements["start-provider-warning"];
  const concerned = !profile && health?.provider === (elements["start-provider"].value || "codex");
  warning.hidden = !health || health.ok || !concerned;
  warning.textContent =
    health && !health.ok
      ? `Provider ${health.provider} is not ready: ${health.detail ?? "doctor failed"}`
      : "";
}

/** The server probes the provider after it starts, so the first answer is often still empty. */
export async function refreshProviderHealth(): Promise<void> {
  const data = await api<{ provider_health?: typeof state.providerHealth }>("/projects");
  state.providerHealth = data.provider_health ?? null;
  renderProviderChoice();
}

export function openStartDialog(): void {
  if (!state.projectId || state.actionPending) return;
  renderProviderChoice();
  elements["start-dialog"].showModal();
  elements["start-task"].focus();
  refreshProviderHealth().catch(() => {
    // The warning is advisory; starting reports its own failure.
  });
}

export function showWorkflows(): void {
  document.body.dataset.runView = "workflow";
  renderDecisionIndicator();
  const heading = document.getElementById("workflow-heading");
  heading?.setAttribute("tabindex", "-1");
  heading?.focus();
}

export function bindTaskNavigation(): void {
  document.getElementById("all-runs-button")?.addEventListener("click", showRunCatalogue);
  document.getElementById("workflows-button")?.addEventListener("click", showWorkflows);
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const copy = event.target.closest<HTMLButtonElement>("[data-copy-reference]");
    if (copy && !copy.disabled) void copyReference(copy);
    if (event.target.closest("[data-all-runs]")) showRunCatalogue();
    if (event.target.closest("[data-new-run]")) openStartDialog();
  });
}
