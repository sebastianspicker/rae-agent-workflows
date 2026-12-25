#!/usr/bin/env node
/**
 * Provides the pipeline runner CLI that validates and advances staged workflow state.
 */
import { CONFIG_IDS as CONFIG_ID_LIST, DEFAULT_CONFIG_ID, PHASE_ORDER } from "../run/constants.js";
import { assertSupportedNodeRuntime } from "../primitives/node-runtime.js";
import { badInput } from "../primitives/errors.js";
import {
  activateWorkspaceRoot,
  ensureRunDirs,
  resolveWorkspaceRootForRun,
  withLockedState,
} from "../run/state.js";
import { appendTraceEvent } from "../run/trace.js";
import {
  assertGateStatus,
  emitRetryEventIfNeeded,
  gateStatusFromPhaseAndProfile,
} from "../run/gates.js";
import {
  printUsage,
  runEndPhase,
  runRecordArtifact,
  runRecordGate,
  runRecordReviewState,
  runStartPhase,
  runSummarizeProgress,
  runSummarizeRun,
  type CommandOptions,
} from "../run/commands.js";
import {
  appendTaskSessionEvent,
  ensureStateForRun,
  loadTasksetTask,
  resolveActivityProfile,
  resolveCognitiveTier,
  resolveTaskSession,
  stageProfileFromTask,
  type ActivityProfile,
  type TaskContext,
  type TaskSession,
} from "../run/stage-inputs.js";
import {
  appendRunEndIfMissing,
  appendRunStartIfMissing,
  emitPrimaryGate,
  evaluateAuxiliaryGates,
  recordPhaseCompletion,
  resolveAndWriteArtifact,
} from "../run/stage-recording.js";
import { sandboxEnforcementReport } from "../run/subprocess.js";
import type { PipelineState } from "../run/state.js";

assertSupportedNodeRuntime();

const PHASES = PHASE_ORDER;
const CONFIG_IDS = new Set(CONFIG_ID_LIST);
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor", "toString"]);
type Phase = (typeof PHASES)[number];
type ConfigId = (typeof CONFIG_ID_LIST)[number];
type ParsedOptions = CommandOptions & { _: string[] };

function assertSafeKey(key: string, label: string): void {
  if (UNSAFE_KEYS.has(key)) {
    throw badInput(`${label} is not allowed: ${key}`);
  }
}

const COMMAND_OPTIONS = new Map<string, readonly string[]>([
  ["start-phase", ["run-id", "phase"]],
  ["end-phase", ["run-id", "phase", "status"]],
  ["record-artifact", ["run-id", "phase", "artifact-ref", "action"]],
  ["record-gate", ["run-id", "phase", "status", "gate-id", "artifact-ref", "gate-file"]],
  ["record-review-state", ["run-id", "state", "status", "note"]],
  ["summarize-run", ["run-id", "format", "output"]],
  ["summarize-progress", ["run-id", "format", "output"]],
  ["doctor", []],
  [
    "run-stage",
    [
      "run-id",
      "phase",
      "config-id",
      "taskset",
      "task-id",
      "test-case-id",
      "artifact-ref",
      "schema-ref",
      "input-artifact",
      "gate-status",
    ],
  ],
]);

function parseOptions(command: string, argv: string[]): ParsedOptions {
  const allowed = new Set(["project-root", ...(COMMAND_OPTIONS.get(command) ?? [])]);
  const out = Object.create(null) as ParsedOptions;
  out._ = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      assertSafeKey(key, "option name");
      if (key.startsWith("project-root=")) {
        out["project-root"] = key.slice("project-root=".length);
        continue;
      }
      if (key === "help") {
        out.help = true;
        continue;
      }
      if (!allowed.has(key)) throw badInput(`unknown option --${key} for ${command}`);
      const next = argv[i + 1];
      // A note is free text and may start with dashes.
      if (!next || (next.startsWith("--") && key !== "note")) {
        throw badInput(`missing value for --${key}`);
      }
      out[key] = next;
      i++;
      continue;
    }
    throw badInput(`unexpected argument ${token}`);
  }
  return out;
}

function requireOption(options: CommandOptions, key: string): string {
  const value = options[key];
  if (typeof value !== "string" || value === "") {
    throw badInput(`missing required option --${key}`);
  }
  return value;
}

function assertKnownPhase(phase: string, source = "phase"): asserts phase is Phase {
  if (!PHASES.includes(phase as Phase)) {
    throw badInput(`${source} must be one of: ${PHASES.join(", ")}`);
  }
}

function assertPhaseReady(state: PipelineState, phase: Phase): void {
  const completedGates = new Set(Array.isArray(state.completed_gates) ? state.completed_gates : []);
  const expectedPhase = PHASES.find((candidate) => !completedGates.has(`${candidate}-gate`));
  if (!expectedPhase) {
    throw badInput("pipeline run is already complete");
  }
  if (phase !== expectedPhase) {
    throw badInput(`phase out of order: expected ${expectedPhase}, received ${phase}`);
  }
}

function stageOptions(options: CommandOptions): {
  runId: string;
  phase: Phase;
  configId: ConfigId;
} {
  const runId = requireOption(options, "run-id");
  const phase = requireOption(options, "phase");
  if (!PHASES.includes(phase as Phase)) {
    throw badInput(`unsupported phase: ${phase}. Valid phases: ${PHASES.join(", ")}`);
  }

  const configId =
    typeof options["config-id"] === "string" ? options["config-id"] : DEFAULT_CONFIG_ID;
  if (!CONFIG_IDS.has(configId as ConfigId)) {
    throw badInput(
      `unsupported config-id: ${configId}. Valid config IDs: ${[...CONFIG_IDS].join(", ")}`,
    );
  }
  return { runId, phase: phase as Phase, configId: configId as ConfigId };
}

function recordTasksetRead(
  runId: string,
  phase: Phase,
  taskContext: TaskContext | null,
  root: string,
): void {
  if (!taskContext?.taskset_path) return;
  appendTraceEvent(
    runId,
    { event: "artifact_read", phase, artifact_ref: taskContext.taskset_path, status: "ok" },
    root,
  );
}

interface StageExecutionContext {
  taskContext: TaskContext | null;
  taskSession: TaskSession | null;
  activityProfile: ActivityProfile;
  stageProfile: Record<string, unknown>;
}
interface StageArguments {
  runId: string;
  phase: Phase;
  configId: ConfigId;
  options: CommandOptions;
  root: string;
}

function stageTaskContext({
  phase,
  configId,
  options,
  state,
}: {
  phase: Phase;
  configId: ConfigId;
  options: CommandOptions;
  state: PipelineState;
}): StageExecutionContext {
  const taskset = Array.isArray(options.taskset) ? undefined : options.taskset;
  const taskId = Array.isArray(options["task-id"]) ? undefined : options["task-id"];
  const taskContext = loadTasksetTask(taskset, taskId);
  const taskSession = resolveTaskSession(phase, taskContext, options);
  const activityProfile = resolveActivityProfile(phase, state, taskSession);
  if (taskSession) taskSession.activity_profile = activityProfile;
  return {
    taskContext,
    taskSession,
    activityProfile,
    stageProfile: stageProfileFromTask({ task: taskContext?.task, configId, phase }),
  };
}

function recordStageStart({
  runId,
  phase,
  state,
  taskSession,
  activityProfile,
  root,
}: {
  runId: string;
  phase: Phase;
  state: PipelineState;
  taskSession: TaskSession | null;
  activityProfile: ActivityProfile;
  root: string;
}): unknown {
  const cognitiveTier = activityProfile.tier ?? resolveCognitiveTier(phase, state);
  appendTraceEvent(
    runId,
    phaseStartEvent(phase, cognitiveTier, taskSession, activityProfile),
    root,
  );
  appendTaskSessionEvent(runId, phase, "task_session_start", "ok", taskSession, root);
  return cognitiveTier;
}

function phaseStartEvent(
  phase: Phase,
  cognitiveTier: unknown,
  taskSession: TaskSession | null,
  activityProfile: ActivityProfile,
): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    activity_id: activityProfile.activity_id,
    runtime_name: activityProfile.runtime_name,
    runtime_version: activityProfile.runtime_version,
  };
  if (cognitiveTier) metadata.cognitive_tier = cognitiveTier;
  if (taskSession)
    Object.assign(metadata, {
      task_session_id: taskSession.session.session_id,
      task_session_kind: taskSession.session.session_kind,
    });
  return {
    event: "phase_start",
    phase,
    status: "ok",
    tier: cognitiveTier ?? undefined,
    model_hint: activityProfile.model_hint ?? undefined,
    activity_id: activityProfile.activity_id,
    runtime_name: activityProfile.runtime_name,
    runtime_version: activityProfile.runtime_version,
    metadata,
  };
}

function executeStageLocked(
  state: PipelineState,
  { runId, phase, configId, options, root }: StageArguments,
): Record<string, unknown> {
  ensureStateForRun(state, runId);
  ensureRunDirs(runId, root);
  assertPhaseReady(state, phase);
  appendRunStartIfMissing(runId, state, root);
  const context = stageTaskContext({ phase, configId, options, state });
  recordTasksetRead(runId, phase, context.taskContext, root);
  emitRetryEventIfNeeded(runId, phase, root);
  const cognitiveTier = recordStageStart({
    runId,
    phase,
    state,
    taskSession: context.taskSession,
    activityProfile: context.activityProfile,
    root,
  });
  const { artifact, artifactRef, schemaRef } = resolveAndWriteArtifact({
    runId,
    phase,
    configId,
    options,
    taskContext: context.taskContext,
    stageProfile: context.stageProfile,
    state,
    root,
  });
  const { gateStatuses, extraGates } = evaluateAuxiliaryGates({
    runId,
    phase,
    artifact,
    artifactRef,
    schemaRef,
    state,
    root,
  });
  const desiredStatus =
    (typeof options["gate-status"] === "string" ? options["gate-status"] : undefined) ??
    gateStatusFromPhaseAndProfile(phase, context.stageProfile);
  assertGateStatus(desiredStatus, "--gate-status");
  const primaryGate = emitPrimaryGate({
    runId,
    phase,
    artifact,
    artifactRef,
    schemaRef,
    configId,
    cognitiveTier,
    activityProfile: context.activityProfile,
    desiredStatus,
    gateStatuses,
    root,
  });
  ensureStateForRun(state, runId);
  appendTaskSessionEvent(
    runId,
    phase,
    "task_session_end",
    primaryGate.status === "fail" ? "error" : "ok",
    context.taskSession,
    root,
  );
  recordPhaseCompletion({ runId, phase, state, primaryGate, root });
  return {
    success: primaryGate.status !== "fail",
    run_id: runId,
    phase,
    config_id: configId,
    gate: primaryGate,
    auxiliary_gates: extraGates,
    artifact_ref: artifactRef,
    schema_ref: schemaRef,
    task_session: context.taskSession?.session ?? null,
    activity_profile: context.activityProfile,
  };
}

function runStage(options: CommandOptions): void {
  const { runId, phase, configId } = stageOptions(options);
  const root = resolveWorkspaceRootForRun(runId);
  const result = withLockedState(root, (state) =>
    executeStageLocked(state, { runId, phase, configId, options, root }),
  );
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

// Shared context passed to command functions
const ctx = {
  requireOption,
  assertKnownPhase,
  ensureStateForRun,
  appendRunStartIfMissing,
  appendRunEndIfMissing,
};

type CommandHandler = (options: CommandOptions) => void;
const COMMANDS = new Map<string, CommandHandler>([
  ["start-phase", (opts) => runStartPhase(opts, ctx)],
  ["end-phase", (opts) => runEndPhase(opts, ctx)],
  ["record-artifact", (opts) => runRecordArtifact(opts, ctx)],
  ["record-gate", (opts) => runRecordGate(opts, ctx)],
  ["record-review-state", (opts) => runRecordReviewState(opts, ctx)],
  ["summarize-run", (opts) => runSummarizeRun(opts, ctx)],
  ["summarize-progress", (opts) => runSummarizeProgress(opts, ctx)],
  [
    "doctor",
    () => {
      const sandbox = sandboxEnforcementReport();
      process.stdout.write(`${JSON.stringify({ success: sandbox.enforced, sandbox }, null, 2)}\n`);
      if (!sandbox.enforced) {
        throw badInput(`sandbox enforcement unavailable: ${sandbox.reason}`);
      }
    },
  ],
  ["run-stage", runStage],
]);

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return;
  }

  assertSafeKey(command, "command");
  const handler = COMMANDS.get(command);
  if (!handler) {
    throw badInput(
      `unknown command: ${command}. Available commands: ${[...COMMANDS.keys()].join(", ")}`,
    );
  }
  const options = parseOptions(command, rest);
  if (options.help) {
    printUsage();
    return;
  }
  const projectRoot = options["project-root"];
  if (typeof projectRoot === "string") activateWorkspaceRoot(projectRoot);
  handler(options);
}

/**
 * Human-readable hints for common tool error codes.
 * These codes are generated by toolError() in subprocess.mjs via
 * the pattern E_<TOOL_KEY>_<SUFFIX>. If tool names change in
 * SKILL_ENTRYPOINTS (constants.mjs), update these keys accordingly.
 * @see packages/engine/src/run/subprocess.mjs
 * @see packages/engine/src/run/errors.mjs toolError()
 */
const ERROR_HINTS = new Map([
  ["E_QUALITY_GATE_MISSING", "Hint: Run 'npm run build' in packages/dev-tools/quality-gate/"],
  [
    "E_QUALITY_GATE_TIMEOUT",
    "Hint: Quality-gate subprocess timed out. Check for large artifacts or increase timeout.",
  ],
  ["E_QUALITY_GATE_SIGNAL", "Hint: Quality-gate subprocess was killed. Check system resources."],
  [
    "E_QUALITY_GATE_EMPTY",
    "Hint: Quality-gate returned no output. Verify the skill builds cleanly.",
  ],
  ["E_TRACE_COLLECTOR_MISSING", "Hint: Run 'npm run build' in packages/dev-tools/trace-collector/"],
  [
    "E_TRACE_COLLECTOR_TIMEOUT",
    "Hint: Trace-collector subprocess timed out. Check trace.jsonl size.",
  ],
  [
    "E_TRACE_COLLECTOR_EMPTY",
    "Hint: Trace-collector returned no output. Verify the skill builds cleanly.",
  ],
  ["E_BAD_INPUT", "Hint: Run 'npm run rae -- orchestrate --help' for usage."],
  ["E_BAD_TRACE", "Hint: Check trace.jsonl for malformed lines."],
]);

try {
  main();
} catch (error) {
  const code = error instanceof Error && "code" in error ? error.code : "E_UNKNOWN";
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${code}: ${message}\n`);
  const hint = typeof code === "string" ? ERROR_HINTS.get(code) : undefined;
  if (hint) {
    process.stderr.write(`${hint}\n`);
  }
  process.exit(1);
}
