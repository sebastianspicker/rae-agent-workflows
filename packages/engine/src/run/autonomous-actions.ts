/** Handles autonomous workflow execution and operator control commands. */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AnySchema } from "ajv";
import { PHASE_ORDER } from "./constants.js";
import {
  acquireWorkflowLock,
  DEFAULT_CHECKPOINT_POLICY,
  initializeOrResume,
  mergeResumeOptions,
  type AutonomousCommandOptions,
  type AutonomousLifecycleContext,
} from "./autonomous-lifecycle.js";
import {
  assertGitRepository,
  assertGitStateInvariant,
  refreshResumeRefBaseline,
  requireDirectory,
} from "./autonomous-git.js";
import { completeReviewLoop, invokeRunner, runOnePhase } from "./autonomous-execution.js";
import { printFinal, writeRunReport } from "./autonomous-report.js";
import { appendTraceEvent, projectOperatorEvents } from "./trace.js";
import {
  discoverWorkspaceCandidateRoots,
  getRunDir,
  readJsonStrict,
  resolveWorkspaceRootForRun,
  writeJson,
} from "./state.js";
import {
  checkpointPolicy,
  clearStopRequest,
  createCheckpoint,
  listCheckpoints,
  readOperatorControl,
  requestStop,
  resolveCheckpointById,
  setRunStatus,
} from "./operator-control.js";
import { killTrackedProcessGroups } from "../agents/bounded-process.js";
import { ensureRuntimeStateReadable, inspectRuntimeStateGuard } from "./runtime-state-guard.js";
import { lockOwnerAlive } from "../primitives/stale-lock.js";
import { projectGraph, recordRunMemory } from "../graph/index.js";
import { runGraphWorkflow } from "../workflow/workflow-runtime.js";
import { recordWorkflowV22Signal } from "../workflow/workflow-v22-reducer.js";
import { validateWorkflow } from "../workflow/workflow-contract.js";
import type { AgentProvider } from "../agents/agent-executor.js";
import type { AutonomousPhase } from "./autonomous-phase-contract.js";
import type { PipelineState } from "./state.js";
import type { CheckpointPolicy, OperatorControl } from "./operator-control.js";

const DEFAULT_TIMEOUT_SECONDS = 1800;

export interface AutonomousActionOptions extends AutonomousCommandOptions {
  through?: string;
  json?: boolean;
  "node-id"?: string;
  signal?: string;
  "idempotency-key"?: string;
  "payload-json"?: string;
  decision?: "approved" | "rejected" | "escalated";
  "checkpoint-id"?: string;
  "decision-id"?: string;
  actor?: string;
  rationale?: string;
  "after-seq"?: number | string;
  limit?: number | string;
}

interface ControlCommandContext {
  workspaceRoot: string;
  runId: string;
  state: PipelineState;
  /** Set when a live guard owner holds the runtime state; only stop may proceed in that window. */
  guardedPhase?: string;
}
interface WorkflowError extends Error {
  pipelineStateUnsafe?: boolean;
  preserveControl?: boolean;
  workflowWaiting?: boolean;
}
interface LegacyPhaseResult extends Record<string, unknown> {
  agent_provider: AgentProvider;
  gate: { status: string };
}
interface GraphWorkflowResult extends Record<string, unknown> {
  status: string;
  reason?: string;
  wait?: { node_id?: string; deadline_at?: string };
}

function workflowError(error: unknown): WorkflowError {
  return error instanceof Error ? (error as WorkflowError) : new Error(String(error));
}

function checkpointPause(
  context: AutonomousLifecycleContext,
  phase: string,
  purpose: "mutation" | "ship",
): "stopped" | "continue" | "waiting" {
  const checkpoint = createCheckpoint(
    context.runId,
    {
      phase,
      purpose,
      message:
        purpose === "mutation"
          ? "Human approval is required before the build phase may modify the workspace."
          : "Human review is required before recording autonomous run completion.",
    },
    context.workspaceRoot,
  );
  if (readOperatorControl(context.runId, context.workspaceRoot).stop_requested) {
    return "stopped";
  }
  if (checkpoint.status === "approved") return "continue";
  if (checkpoint.status !== "pending") {
    throw new Error(`checkpoint ${checkpoint.checkpoint_id} was ${checkpoint.status}`);
  }
  const waitingControl = setRunStatus(context.runId, "waiting", context.workspaceRoot, {
    waiting_checkpoint_id: checkpoint.checkpoint_id,
    stop_requested: false,
  });
  if (waitingControl.stop_requested) return "stopped";
  appendTraceEvent(
    context.runId,
    { event: "checkpoint_requested", phase, status: "waiting", metadata: { purpose } },
    context.workspaceRoot,
  );
  appendTraceEvent(
    context.runId,
    { event: "run_waiting", phase, status: "waiting" },
    context.workspaceRoot,
  );
  return "waiting";
}

function publishStoppedRun(
  context: AutonomousLifecycleContext,
  provider: AgentProvider | "auto",
  phase: string,
  runOptions: AutonomousActionOptions,
): void {
  setRunStatus(context.runId, "stopped", context.workspaceRoot, { stop_requested: true });
  appendTraceEvent(
    context.runId,
    { event: "run_stopped", phase, status: "stopped" },
    context.workspaceRoot,
  );
  const report = writeRunReport(context, { provider, status: "stopped" });
  printFinal(context, report, runOptions);
}

function validateOptions(options: AutonomousActionOptions): void {
  validateCheckpointOption(options);
  validateThroughOption(options);
  validateProviderOptions(options);
  validateExecutionProfileOptions(options);
  validateGraphMemoryOption(options);
  validateContextModeOption(options);
  validateBoundedOption(options, "max-concurrency", 4, 4);
  validateBoundedOption(options, "max-repair-rounds", 5, 5);
}

function validateContextModeOption(options: AutonomousActionOptions): void {
  if (!["legacy", "bounded"].includes(options["context-mode"] ?? "legacy")) {
    throw new Error("--context-mode must be legacy or bounded");
  }
}

function validateExecutionProfileOptions(options: AutonomousActionOptions): void {
  if (
    options["execution-profile"] &&
    ((options.provider && options.provider !== "command") ||
      options.model ||
      options["reasoning-effort"] ||
      options.variant)
  ) {
    throw new Error(
      "--execution-profile is mutually exclusive with --provider, --model, --reasoning-effort, and --variant",
    );
  }
}

function validateGraphMemoryOption(options: AutonomousActionOptions): void {
  if (!["off", "read", "read-write"].includes(options["graph-memory"] ?? "off")) {
    throw new Error("--graph-memory must be off, read, or read-write");
  }
}

function validateBoundedOption(
  options: AutonomousActionOptions,
  name: "max-concurrency" | "max-repair-rounds",
  fallback: number,
  maximum: number,
): void {
  const value = Number(options[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`--${name} must be an integer between 1 and ${maximum}`);
  }
}

function validateCheckpointOption(options: AutonomousActionOptions): void {
  checkpointPolicy(options["checkpoint-policy"]);
  const timeout = Number(options["timeout-seconds"] ?? DEFAULT_TIMEOUT_SECONDS);
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 86_400) {
    throw new Error("--timeout-seconds must be an integer between 1 and 86400");
  }
  if (
    options["reasoning-effort"] &&
    !["low", "medium", "high", "xhigh"].includes(options["reasoning-effort"])
  ) {
    throw new Error("--reasoning-effort must be low, medium, high, or xhigh");
  }
}

function validateThroughOption(options: AutonomousActionOptions): void {
  const through = options.through ?? "release-readiness";
  if (
    options["legacy-linear"] !== true &&
    (options.provider !== "command" || Boolean(options.workflow))
  ) {
    if (!/^[a-z][a-z0-9._-]{0,63}$/.test(through))
      throw new Error("--through must be a valid workflow node id");
    return;
  }
  if (!PHASE_ORDER.includes(through as AutonomousPhase)) {
    throw new Error(`--through must be one of: ${PHASE_ORDER.join(", ")}`);
  }
}

function validateProviderOptions(options: AutonomousActionOptions): void {
  const provider = options.provider ?? "auto";
  if (!["auto", "codex", "opencode", "command"].includes(provider)) {
    throw new Error("--provider must be auto, codex, opencode, or command");
  }
  if (provider === "command") {
    validateCommandProvider(options);
    return;
  }
  if (provider === "opencode") {
    if (!options.model) throw new Error("--provider opencode requires --model <provider/model>");
    if (options["in-place"]) throw new Error("OpenCode write routes reject --in-place");
  }
  if (
    options["allow-unsafe-command-provider"] ||
    options["agent-command"] ||
    options.agentArgs?.length
  ) {
    throw new Error("command-provider options require --provider command");
  }
}

function validateCommandProvider(options: AutonomousActionOptions): void {
  if (options["allow-unsafe-command-provider"] !== true) {
    throw new Error(
      "--provider command is an unsandboxed test-integration surface and requires --allow-unsafe-command-provider",
    );
  }
  if (!options["agent-command"])
    throw new Error("--provider command requires --agent-command <executable>");
}

function validateFreshCommandResume(options: AutonomousActionOptions): void {
  if (options.provider !== "command") return;
  if (
    options["allow-unsafe-command-provider"] !== true ||
    !options["agent-command"] ||
    !options.agentArgs?.length
  ) {
    throw new Error(
      "command-provider resume requires --allow-unsafe-command-provider and fresh --provider command, --agent-command, and at least one --agent-arg",
    );
  }
}

/**
 * Preserve Git-state enforcement even when a phase gate rejects its artifact.
 * A provider must not be able to make a forbidden Git mutation and hide it
 * behind a lower-priority gate failure.
 */
async function runPhaseWithGitInvariant(
  context: AutonomousLifecycleContext,
  phase: AutonomousPhase,
  options: AutonomousActionOptions,
): Promise<LegacyPhaseResult> {
  let result: Record<string, unknown>;
  try {
    result = await runOnePhase(context, phase, options);
  } catch (error) {
    assertGitStateInvariant(context.workspaceRoot, context.initialGitState, phase);
    throw error;
  }
  assertGitStateInvariant(context.workspaceRoot, context.initialGitState, phase);
  return result as unknown as LegacyPhaseResult;
}

function recordFreshCommandResume(
  context: AutonomousLifecycleContext,
  command: string,
  options: AutonomousActionOptions,
): void {
  if (command !== "resume" || options.provider !== "command") return;
  const requestPath = resolve(getRunDir(context.runId, context.workspaceRoot), "request.json");
  const request = readJsonStrict(requestPath);
  writeJson(requestPath, {
    ...request,
    agent: {
      ...(request.agent && typeof request.agent === "object" && !Array.isArray(request.agent)
        ? (request.agent as Record<string, unknown>)
        : {}),
      provider: "command",
      command: options["agent-command"],
      command_args: options.agentArgs,
      allow_unsafe_command_provider: true,
    },
  });
}

/**
 * Finds the workspace of a run. A guard names its run in a file outside the provider's reach, so
 * it comes first: the run state in the workspace may be damaged while a writer runs.
 */
function controlWorkspaceRoot(runId: string, projectRoot: string): string {
  for (const root of new Set([projectRoot, ...discoverWorkspaceCandidateRoots(projectRoot)])) {
    try {
      const guard = inspectRuntimeStateGuard(root);
      if (guard.found && guard.runId === runId) return root;
    } catch {
      // An unreadable guard is reported when its own workspace is read.
    }
  }
  return resolveWorkspaceRootForRun(runId, projectRoot);
}

function controlCommandContext(
  options: AutonomousActionOptions,
  command?: string,
): ControlCommandContext {
  if (!options["run-id"])
    throw new Error(
      "control command requires --run-id <id>; run ids are the directory names in <git-common-dir>/rae-worktrees and in .pipeline/runs",
    );
  const projectRoot = requireDirectory(options["project-root"] ?? process.cwd(), "project root");
  assertGitRepository(projectRoot);
  // Runs live in their own worktrees; like `resume`, control commands work from the primary checkout.
  const workspaceRoot = controlWorkspaceRoot(options["run-id"], projectRoot);
  if (command === "stop") {
    // Stop only touches the control file and trace, which the guard tolerates, so it must not
    // wait for a live guarded phase (which may run for the whole timeout) to finish.
    const guard = inspectRuntimeStateGuard(workspaceRoot, { expectedRunId: options["run-id"] });
    if (guard.found && guard.ownerActive) {
      return {
        workspaceRoot,
        runId: options["run-id"],
        state: {} as PipelineState,
        guardedPhase: guard.phase ?? "build",
      };
    }
  }
  ensureRuntimeStateReadable(workspaceRoot, { expectedRunId: options["run-id"] });
  const statePath = resolve(workspaceRoot, ".pipeline", "pipeline-state.json");
  const notFound = `run ${options["run-id"]} was not found in ${projectRoot} or its worktrees; pass --project-root for another repository`;
  if (!existsSync(statePath)) throw new Error(notFound);
  const state = readJsonStrict(statePath);
  if (state.run_id !== options["run-id"]) {
    throw new Error(`run-id mismatch: ${notFound} (this workspace has ${state.run_id})`);
  }
  if (typeof state.run_id !== "string") throw new Error("pipeline state is missing run_id");
  return { workspaceRoot, runId: state.run_id, state };
}

function nextRunPhase(state: PipelineState): AutonomousPhase {
  const completed = new Set(Array.isArray(state.completed_gates) ? state.completed_gates : []);
  return PHASE_ORDER.find((phase) => !completed.has(`${phase}-gate`)) ?? "release-readiness";
}

function emitControlResult(
  result: Record<string, unknown>,
  options: AutonomousActionOptions,
): void {
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  for (const [key, value] of Object.entries(result)) {
    process.stdout.write(`${key}: ${typeof value === "object" ? JSON.stringify(value) : value}\n`);
  }
}

function emitReadableControlResult(
  context: Pick<AutonomousLifecycleContext, "workspaceRoot" | "runId">,
  result: Record<string, unknown>,
  options: AutonomousActionOptions,
): void {
  ensureRuntimeStateReadable(context.workspaceRoot, { expectedRunId: context.runId });
  emitControlResult(result, options);
}

export function runControlCommand(command: string, options: AutonomousActionOptions): void {
  const context = controlCommandContext(options, command);
  if (command === "status") {
    const runDir = getRunDir(context.runId, context.workspaceRoot);
    emitReadableControlResult(
      context,
      {
        schema_version: "1.0.0",
        run_id: context.runId,
        workspace_root: context.workspaceRoot,
        active_lock: lockOwnerAlive(resolve(runDir, "autonomous.lock")),
        completed_gates: context.state.completed_gates ?? [],
        operator_control: readOperatorControl(context.runId, context.workspaceRoot),
        checkpoints: listCheckpoints(context.runId, context.workspaceRoot),
      },
      options,
    );
    return;
  }
  if (command === "stop") {
    const control = requestRunStop(
      context,
      () => context.guardedPhase ?? nextRunPhase(context.state),
    );
    const stopResult = { success: true, run_id: context.runId, operator_control: control };
    if (context.guardedPhase) emitControlResult(stopResult, options);
    else emitReadableControlResult(context, stopResult, options);
    return;
  }
  if (command === "signal") {
    for (const key of ["node-id", "signal", "idempotency-key"]) {
      if (!options[key]) throw new Error(`signal requires --${key}`);
    }
    const request = readJsonStrict(
      resolve(getRunDir(context.runId, context.workspaceRoot), "request.json"),
    );
    const requestWorkflow =
      request.workflow && typeof request.workflow === "object" && !Array.isArray(request.workflow)
        ? (request.workflow as Record<string, unknown>)
        : null;
    const workflow = requestWorkflow?.snapshot
      ? validateWorkflow(requestWorkflow.snapshot, { mode: "snapshot" })
      : null;
    if (workflow?.schema_version !== "2.2.0") {
      throw new Error("signal is available only for a workflow schema 2.2.0 run");
    }
    const node = workflow.nodes.find((candidate) => candidate.id === options["node-id"]);
    if (node?.kind !== "wait") throw new Error("--node-id must name a v2.2 wait node");
    if (!node.wait) throw new Error(`wait ${node.id} is missing its wait contract`);
    const signalName = options.signal;
    const idempotencyKey = options["idempotency-key"];
    if (!signalName || !idempotencyKey) throw new Error("signal options are incomplete");
    if (!node.wait.signals.includes(signalName)) {
      throw new Error(`wait ${node.id} does not accept signal ${signalName}`);
    }
    let payload = null;
    if (options["payload-json"]) {
      try {
        payload = JSON.parse(options["payload-json"]);
      } catch {
        throw new Error("--payload-json must be valid JSON");
      }
    }
    const validateSignal = new Ajv2020({ allErrors: true, strict: false }).compile(
      workflow.signal_contracts[node.wait.signal_contract] as AnySchema,
    );
    if (!validateSignal(payload)) {
      const detail = (validateSignal.errors ?? [])
        .map(
          (error: { instancePath?: string; message?: string }) =>
            `${error.instancePath || "/"} ${error.message}`,
        )
        .join("; ");
      throw new Error(`signal payload does not match ${node.wait.signal_contract}: ${detail}`);
    }
    const state = recordWorkflowV22Signal({
      runDir: getRunDir(context.runId, context.workspaceRoot),
      runId: context.runId,
      workflowDigest:
        typeof requestWorkflow?.digest === "string"
          ? requestWorkflow.digest
          : (() => {
              throw new Error("stored workflow is missing digest");
            })(),
      nodeId: node.id,
      signal: signalName,
      idempotencyKey,
      payload,
    });
    appendTraceEvent(
      context.runId,
      {
        event: "workflow_signal_recorded",
        phase: node.id,
        status: "ok",
        metadata: { signal: signalName },
      },
      context.workspaceRoot,
    );
    emitReadableControlResult(
      context,
      { success: true, run_id: context.runId, node_id: node.id, signal: signalName, state },
      options,
    );
    return;
  }
  if (command === "resolve-checkpoint") {
    const decision = options.decision;
    if (!decision || !["approved", "rejected", "escalated"].includes(decision)) {
      throw new Error("--decision must be approved, rejected, or escalated");
    }
    for (const key of ["checkpoint-id", "decision-id", "actor", "rationale"]) {
      if (!options[key]) throw new Error(`resolve-checkpoint requires --${key}`);
    }
    const checkpointId = options["checkpoint-id"];
    const decisionId = options["decision-id"];
    const actor = options.actor;
    const rationale = options.rationale;
    if (!checkpointId || !decisionId || !actor || !rationale) {
      throw new Error("resolve-checkpoint options are incomplete");
    }
    const checkpoint = resolveCheckpointById(
      context.runId,
      checkpointId,
      {
        status: decision,
        decisionId,
        actor,
        rationale,
      },
      context.workspaceRoot,
    );
    appendTraceEvent(
      context.runId,
      {
        event: "checkpoint_resolved",
        phase: checkpoint.phase,
        status: decision === "approved" ? "ok" : "blocked",
        metadata: { checkpoint_id: checkpoint.checkpoint_id, outcome: decision },
      },
      context.workspaceRoot,
    );
    if (decision !== "approved") {
      appendTraceEvent(
        context.runId,
        { event: "run_blocked", phase: checkpoint.phase, status: "blocked" },
        context.workspaceRoot,
      );
    }
    emitReadableControlResult(
      context,
      { success: true, run_id: context.runId, checkpoint },
      options,
    );
    return;
  }
  if (command === "events") {
    const afterSeq = Number(options["after-seq"] ?? 0);
    const limit = Number(options.limit ?? 100);
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new Error("--after-seq must be a non-negative integer");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error("--limit must be an integer between 1 and 1000");
    }
    const all = projectOperatorEvents(context.runId, context.workspaceRoot).filter(
      (event) => typeof event.seq === "number" && event.seq > afterSeq,
    );
    const events = all.slice(0, limit);
    emitReadableControlResult(
      context,
      {
        schema_version: "1.0.0",
        run_id: context.runId,
        after_seq: afterSeq,
        next_after_seq: typeof events.at(-1)?.seq === "number" ? events.at(-1)?.seq : afterSeq,
        has_more: all.length > events.length,
        events,
      },
      { ...options, json: true },
    );
    return;
  }
  throw new Error(`unsupported control command: ${command}`);
}

function waitingReport(
  context: AutonomousLifecycleContext,
  provider: AgentProvider | "auto",
  runOptions: AutonomousActionOptions,
): void {
  const report = writeRunReport(context, { provider, status: "waiting" });
  printFinal(context, report, runOptions);
}

function reconcileResumeCheckpoint(
  context: AutonomousLifecycleContext,
  previousControl: OperatorControl,
  provider: AgentProvider | "auto",
  runOptions: AutonomousActionOptions,
): boolean {
  const checkpoints = listCheckpoints(context.runId, context.workspaceRoot);
  const terminal = checkpoints.find(({ status }) => ["rejected", "escalated"].includes(status));
  if (terminal) {
    if (previousControl.status === "waiting") {
      setRunStatus(context.runId, "blocked", context.workspaceRoot, {
        waiting_checkpoint_id: null,
        stop_requested: false,
      });
    }
    throw new Error(
      `cannot resume after checkpoint ${terminal.checkpoint_id} was ${terminal.status}`,
    );
  }
  const waiting = checkpoints.find(
    ({ checkpoint_id }) => checkpoint_id === previousControl.waiting_checkpoint_id,
  );
  if (previousControl.status !== "waiting") return false;
  if (waiting?.status === "pending") {
    waitingReport(context, provider, runOptions);
    return true;
  }
  if (waiting?.status !== "approved") {
    setRunStatus(context.runId, "blocked", context.workspaceRoot, {
      waiting_checkpoint_id: null,
      stop_requested: false,
    });
    throw new Error("cannot resume an unreconciled checkpoint state");
  }
  setRunStatus(context.runId, "running", context.workspaceRoot, {
    waiting_checkpoint_id: null,
    stop_requested: false,
  });
  return false;
}

function prepareLegacyRun(
  context: AutonomousLifecycleContext,
  command: string,
  runOptions: AutonomousActionOptions,
  completed: Set<unknown>,
  state: PipelineState,
  provider: AgentProvider | "auto",
): boolean {
  recordFreshCommandResume(context, command, runOptions);
  const previousControl = readOperatorControl(context.runId, context.workspaceRoot);
  const allPhasesCompleted = PHASE_ORDER.every((phase) => completed.has(`${phase}-gate`));
  if (command === "resume" && previousControl.status === "completed" && allPhasesCompleted) {
    throw new Error(`cannot resume terminal run status: ${previousControl.status}`);
  }
  if (
    command === "resume" &&
    reconcileResumeCheckpoint(context, previousControl, provider, runOptions)
  ) {
    return false;
  }
  // The workflow lock is held here, so any process that was asked to stop is gone.
  if (command === "resume") {
    clearStopRequest(context.runId, context.workspaceRoot, { lockOwnerConfirmedDead: true });
  }
  setRunStatus(context.runId, "running", context.workspaceRoot, { stop_requested: false });
  if (command === "resume") {
    appendTraceEvent(
      context.runId,
      { event: "run_resumed", phase: nextRunPhase(state), status: "ok" },
      context.workspaceRoot,
    );
    refreshResumeRefBaseline(context.workspaceRoot, context.initialGitState);
  } else {
    assertGitStateInvariant(
      context.workspaceRoot,
      context.initialGitState,
      "run preflight",
      "full",
    );
  }
  return true;
}

function checkpointOutcome(
  context: AutonomousLifecycleContext,
  provider: AgentProvider | "auto",
  phase: string,
  kind: "mutation" | "ship",
  runOptions: AutonomousActionOptions,
): "stopped" | "continue" | "waiting" {
  const result = checkpointPause(context, phase, kind);
  if (result === "stopped") publishStoppedRun(context, provider, phase, runOptions);
  if (result === "waiting") waitingReport(context, provider, runOptions);
  return result;
}

async function runLegacyPhases(
  context: AutonomousLifecycleContext,
  phases: AutonomousPhase[],
  controlPolicy: CheckpointPolicy,
  runOptions: AutonomousActionOptions,
  initialProvider: AgentProvider | "auto",
): Promise<AgentProvider | "auto" | null> {
  let provider = initialProvider;
  let current: AutonomousPhase | undefined = phases[0];
  const interruption = new AbortController();
  const removeSignalHandlers = installStopSignalHandlers(
    context,
    () => current ?? "arm",
    () => interruption.abort(),
  );
  try {
    for (const phase of phases) {
      current = phase;
      if (readOperatorControl(context.runId, context.workspaceRoot).stop_requested) {
        publishStoppedRun(context, provider, phase, runOptions);
        return null;
      }
      const mutationCheckpoint =
        phase === "build" &&
        ["before-mutation", "before-mutation-and-ship"].includes(controlPolicy);
      if (mutationCheckpoint) {
        const outcome = checkpointOutcome(context, provider, phase, "mutation", runOptions);
        if (["stopped", "waiting"].includes(outcome)) return null;
      }
      if (phase === "release-readiness") completeReviewLoop(context.workspaceRoot, context.runId);
      let result: LegacyPhaseResult;
      try {
        result = await runPhaseWithGitInvariant(context, phase, {
          ...runOptions,
          abortSignal: interruption.signal,
        });
      } catch (error) {
        // Only the abort itself is a stop: a guard failure, or a provider that may still run, is not.
        const failure = workflowError(error);
        const aborted =
          error === interruption.signal.reason ||
          ("code" in failure && failure.code === "PROCESS_ABORTED");
        const uncertain = failure.message.includes("containment_uncertain");
        if (!interruption.signal.aborted || !aborted || uncertain) throw error;
        publishStoppedRun(context, provider, phase, runOptions);
        return null;
      }
      provider = result.agent_provider;
      process.stderr.write(`RAE phase ${phase}: ${result.gate.status}\n`);
    }
    return provider;
  } finally {
    removeSignalHandlers();
  }
}

function writeLegacySummaries(context: AutonomousLifecycleContext): void {
  invokeRunner(context.workspaceRoot, ["summarize-progress", "--run-id", context.runId]);
  invokeRunner(context.workspaceRoot, [
    "summarize-run",
    "--run-id",
    context.runId,
    "--format",
    "markdown",
    "--output",
    `.pipeline/runs/${context.runId}/trace-summary.md`,
  ]);
}

function persistGraphMemory(
  context: AutonomousLifecycleContext,
  runOptions: AutonomousActionOptions,
): void {
  const mode = runOptions["graph-memory"] ?? "off";
  if (mode !== "off") projectGraph({ projectRoot: context.workspaceRoot, runId: context.runId });
  if (mode === "read-write") {
    recordRunMemory({ projectRoot: context.workspaceRoot, runId: context.runId });
  }
}

function finalizeLegacyRun(
  context: AutonomousLifecycleContext,
  through: AutonomousPhase,
  controlPolicy: CheckpointPolicy,
  provider: AgentProvider | "auto",
  runOptions: AutonomousActionOptions,
): void {
  if (through === "release-readiness") writeLegacySummaries(context);
  if (through === "release-readiness" && controlPolicy === "before-mutation-and-ship") {
    const outcome = checkpointOutcome(context, provider, "release-readiness", "ship", runOptions);
    if (["stopped", "waiting"].includes(outcome)) return;
  }
  if (readOperatorControl(context.runId, context.workspaceRoot).stop_requested) {
    publishStoppedRun(context, provider, through, runOptions);
    return;
  }
  const completedControl = setRunStatus(context.runId, "completed", context.workspaceRoot, {
    stop_requested: false,
  });
  if (completedControl.stop_requested) {
    publishStoppedRun(context, provider, through, runOptions);
    return;
  }
  appendTraceEvent(
    context.runId,
    { event: "run_completed", phase: through, status: "completed" },
    context.workspaceRoot,
  );
  persistGraphMemory(context, runOptions);
  printFinal(context, writeRunReport(context, { provider }), runOptions);
}

function reportUnreadablePipelineState(
  context: AutonomousLifecycleContext,
  runOptions: AutonomousActionOptions,
  error: Error,
): void {
  const payload = {
    success: false,
    status: "pipeline-state-unreadable",
    run_id: context.runId,
    workspace_root: context.workspaceRoot,
    report: null,
    cleanup_command: null,
    changed_files: [],
    documentation: null,
    error: error.message,
  };
  if (runOptions.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else process.stderr.write(`RAE pipeline state is unreadable: ${error.message}\n`);
  process.exitCode = 1;
}

function handleLegacyFailure(
  context: AutonomousLifecycleContext,
  provider: AgentProvider | "auto",
  runOptions: AutonomousActionOptions,
  caught: unknown,
): void {
  const error = workflowError(caught);
  if (error.pipelineStateUnsafe === true) {
    reportUnreadablePipelineState(context, runOptions, error);
    return;
  }
  const failedControl = readOperatorControl(context.runId, context.workspaceRoot);
  if (!["completed", "blocked"].includes(failedControl.status)) {
    setRunStatus(context.runId, "blocked", context.workspaceRoot, { stop_requested: false });
    const currentState = readJsonStrict(
      resolve(context.workspaceRoot, ".pipeline", "pipeline-state.json"),
    );
    appendTraceEvent(
      context.runId,
      {
        event: "run_blocked",
        phase: nextRunPhase(currentState),
        status: "blocked",
        message: error.message,
      },
      context.workspaceRoot,
    );
  }
  printFinal(
    context,
    writeRunReport(context, { provider, error: error.message }),
    runOptions,
    error,
  );
  process.exitCode = 1;
}

function legacyRunConfiguration(
  context: AutonomousLifecycleContext,
  runOptions: AutonomousActionOptions,
): {
  through: AutonomousPhase;
  controlPolicy: CheckpointPolicy;
  state: PipelineState;
  completed: Set<unknown>;
  phases: AutonomousPhase[];
} {
  const through = (runOptions.through ?? "release-readiness") as AutonomousPhase;
  const controlPolicy = checkpointPolicy(runOptions["checkpoint-policy"]);
  const state = readJsonStrict(resolve(context.workspaceRoot, ".pipeline", "pipeline-state.json"));
  const completed = new Set(Array.isArray(state.completed_gates) ? state.completed_gates : []);
  const phases = PHASE_ORDER.slice(0, PHASE_ORDER.indexOf(through) + 1).filter(
    (phase) => !completed.has(`${phase}-gate`),
  );
  return { through, controlPolicy, state, completed, phases };
}

async function runLegacyWorkflow(
  command: string,
  context: AutonomousLifecycleContext,
  runOptions: AutonomousActionOptions,
): Promise<void> {
  const initialProvider = runOptions.provider || "auto";
  const releaseLock = acquireWorkflowLock(context.workspaceRoot, context.runId);
  try {
    // Read completed_gates only once the lock is held.
    const { through, controlPolicy, state, completed, phases } = legacyRunConfiguration(
      context,
      runOptions,
    );
    try {
      if (!prepareLegacyRun(context, command, runOptions, completed, state, initialProvider)) {
        return;
      }
      const provider = await runLegacyPhases(
        context,
        phases,
        controlPolicy,
        runOptions,
        initialProvider,
      );
      if (provider) finalizeLegacyRun(context, through, controlPolicy, provider, runOptions);
    } catch (error) {
      handleLegacyFailure(context, initialProvider, runOptions, error);
    }
  } finally {
    releaseLock();
  }
}

export async function runWorkflow(
  command: string,
  suppliedOptions: AutonomousActionOptions,
): Promise<void> {
  // A new run that names no checkpoint policy uses the CLI default; resume keeps the stored one.
  const options =
    command === "run" && suppliedOptions["checkpoint-policy"] === undefined
      ? { ...suppliedOptions, "checkpoint-policy": DEFAULT_CHECKPOINT_POLICY }
      : suppliedOptions;
  if (command === "run") validateOptions(options);
  if (command === "resume") validateFreshCommandResume(options);
  const context = initializeOrResume(command, options);
  const runOptions = context.savedAgentOptions
    ? mergeResumeOptions(context.savedAgentOptions, options)
    : options;
  validateOptions(runOptions);
  if (context.workflowMode !== "graph-native")
    return await runLegacyWorkflow(command, context, runOptions);
  if (!context.workflow) throw new Error("graph-native run is missing workflow snapshot");
  if (runOptions.through && !context.workflow.nodes.some(({ id }) => id === runOptions.through)) {
    throw new Error(`--through names unknown workflow node: ${runOptions.through}`);
  }
  return runGraphWorkflowCommand(command, context, runOptions);
}

function prepareGraphRun(command: string, context: AutonomousLifecycleContext): void {
  const previousControl = readOperatorControl(context.runId, context.workspaceRoot);
  if (command === "resume" && previousControl.status === "completed") {
    const error: WorkflowError = new Error("cannot resume terminal run status: completed");
    error.preserveControl = true;
    throw error;
  }
  // The workflow lock is held here, so any process that was asked to stop is gone.
  if (command === "resume") {
    clearStopRequest(context.runId, context.workspaceRoot, { lockOwnerConfirmedDead: true });
  }
  setRunStatus(context.runId, "running", context.workspaceRoot, { stop_requested: false });
  if (command !== "resume") {
    assertGitStateInvariant(
      context.workspaceRoot,
      context.initialGitState,
      "run preflight",
      "full",
    );
    return;
  }
  refreshResumeRefBaseline(context.workspaceRoot, context.initialGitState);
  appendTraceEvent(
    context.runId,
    { event: "run_resumed", phase: context.workflow?.entry_node ?? "workflow", status: "ok" },
    context.workspaceRoot,
  );
}

/** Exported for tests. */
export function completeGraphRun(
  context: AutonomousLifecycleContext,
  result: GraphWorkflowResult,
  provider: AgentProvider | "auto",
  runOptions: AutonomousActionOptions,
): void {
  if (result.status === "waiting") {
    setRunStatus(context.runId, "waiting", context.workspaceRoot, {
      stop_requested: false,
      waiting_node_id: result.wait?.node_id ?? null,
      waiting_deadline_at: result.wait?.deadline_at ?? null,
    });
    appendTraceEvent(
      context.runId,
      {
        event: "run_waiting",
        phase: result.wait?.node_id ?? context.workflow?.entry_node ?? "workflow",
        status: "waiting",
        metadata: { deadline_at: result.wait?.deadline_at ?? null },
      },
      context.workspaceRoot,
    );
    waitingReport(context, provider, runOptions);
    return;
  }
  if (result.status === "stopped") {
    publishStoppedRun(context, provider, context.workflow?.terminal_node ?? "workflow", runOptions);
    return;
  }
  if (result.status === "repair-exhausted") {
    throw new Error(`repair loop stopped: ${result.reason}`);
  }
  if (result.status === "through") {
    setRunStatus(context.runId, "stopped", context.workspaceRoot, { stop_requested: false });
    printFinal(context, writeRunReport(context, { provider, status: "through" }), runOptions);
    return;
  }
  const terminalNode = context.workflow?.terminal_node ?? "workflow";
  if (readOperatorControl(context.runId, context.workspaceRoot).stop_requested) {
    publishStoppedRun(context, provider, terminalNode, runOptions);
    return;
  }
  const completedControl = setRunStatus(context.runId, "completed", context.workspaceRoot, {
    stop_requested: false,
  });
  if (completedControl.stop_requested) {
    publishStoppedRun(context, provider, terminalNode, runOptions);
    return;
  }
  // Graph memory validation requires the run_completed event, so it precedes persistence.
  appendTraceEvent(
    context.runId,
    { event: "run_completed", phase: terminalNode, status: "completed" },
    context.workspaceRoot,
  );
  persistGraphMemory(context, runOptions);
  printFinal(context, writeRunReport(context, { provider }), runOptions);
}

function handleGraphFailure(
  context: AutonomousLifecycleContext,
  provider: AgentProvider | "auto",
  runOptions: AutonomousActionOptions,
  caught: unknown,
): void {
  const error = workflowError(caught);
  if (error.preserveControl === true) throw error;
  if (readOperatorControl(context.runId, context.workspaceRoot).status === "completed") {
    // The change is finished and recorded; a report or graph-memory problem does not undo that.
    process.stderr.write(`WARNING: run ${context.runId} completed, but: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (error.workflowWaiting === true) {
    const checkpointId = readOperatorControl(
      context.runId,
      context.workspaceRoot,
    ).waiting_checkpoint_id;
    appendTraceEvent(
      context.runId,
      {
        event: "run_waiting",
        phase:
          listCheckpoints(context.runId, context.workspaceRoot).find(
            (checkpoint) => checkpoint.checkpoint_id === checkpointId,
          )?.phase ??
          context.workflow?.entry_node ??
          "workflow",
        status: "waiting",
        metadata: { checkpoint_id: checkpointId ?? null },
      },
      context.workspaceRoot,
    );
    waitingReport(context, provider, runOptions);
    return;
  }
  if (error.pipelineStateUnsafe === true) {
    reportUnreadablePipelineState(context, runOptions, error);
    return;
  }
  setRunStatus(context.runId, "blocked", context.workspaceRoot, { stop_requested: false });
  appendTraceEvent(
    context.runId,
    {
      event: "run_blocked",
      phase: context.workflow?.entry_node ?? "workflow",
      status: "blocked",
      message: error.message,
    },
    context.workspaceRoot,
  );
  printFinal(
    context,
    writeRunReport(context, { provider, error: error.message }),
    runOptions,
    error,
  );
  process.exitCode = 1;
}

/** Records a stop request exactly as `agent stop` does; the running scheduler picks it up. */
function requestRunStop(
  context: { runId: string; workspaceRoot: string },
  phase: () => string,
): OperatorControl {
  const previous = readOperatorControl(context.runId, context.workspaceRoot);
  const control = requestStop(context.runId, context.workspaceRoot);
  if (!["stop-requested", "stopped"].includes(previous.status)) {
    appendTraceEvent(
      context.runId,
      {
        event: "run_stop_requested",
        phase: phase(),
        status: "ok",
      },
      context.workspaceRoot,
    );
  }
  return control;
}

const STOP_SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

/**
 * The first SIGINT, SIGTERM or SIGHUP requests a graceful stop (the scheduler, or `onStop` in a
 * linear run, aborts and kills the provider group). A second one exits at once: a provider of this
 * process is killed first, and a worker stops its own because its parent is gone. Returns the
 * function that removes the handlers.
 */
function installStopSignalHandlers(
  context: AutonomousLifecycleContext,
  phase: () => string,
  onStop: () => void = () => {},
): () => void {
  let signalled = false;
  const exit = (name: keyof typeof STOP_SIGNAL_EXIT_CODES): never => {
    killTrackedProcessGroups();
    process.exit(STOP_SIGNAL_EXIT_CODES[name]);
  };
  const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((name) => {
    const handler = () => {
      if (signalled) exit(name);
      signalled = true;
      try {
        // A write node's guard accepts the stop event only under the guard's own phase.
        const guard = inspectRuntimeStateGuard(context.workspaceRoot, {
          expectedRunId: context.runId,
        });
        requestRunStop(context, () => (guard.found ? guard.phase : null) ?? phase());
        onStop();
      } catch {
        exit(name);
      }
    };
    process.on(name, handler);
    return [name, handler] as const;
  });
  return () => {
    for (const [name, handler] of handlers) process.removeListener(name, handler);
  };
}

async function runGraphWorkflowCommand(
  command: string,
  context: AutonomousLifecycleContext,
  runOptions: AutonomousActionOptions,
): Promise<void> {
  const releaseLock = acquireWorkflowLock(context.workspaceRoot, context.runId);
  const provider = runOptions.provider || "auto";
  let removeSignalHandlers = (): void => {};
  try {
    prepareGraphRun(command, context);
    removeSignalHandlers = installStopSignalHandlers(
      context,
      () => context.workflow?.entry_node ?? "workflow",
    );
    completeGraphRun(
      context,
      (await runGraphWorkflow(
        context as unknown as Parameters<typeof runGraphWorkflow>[0],
        runOptions,
      )) as GraphWorkflowResult,
      provider,
      runOptions,
    );
  } catch (error) {
    handleGraphFailure(context, provider, runOptions, error);
  } finally {
    removeSignalHandlers();
    releaseLock();
  }
}
