/** Schedules the local v2.2 wait-and-signal workflow subset deterministically. */
import { randomUUID } from "node:crypto";
import { validateWorkflow, workflowDigest } from "./workflow-contract.js";
import { assembleWorkflowContextV22 } from "./workflow-context-v22.js";
import { applyWorkflowV22Event, readWorkflowV22State } from "./workflow-v22-reducer.js";
import {
  abortOnStop,
  archiveResolvedGuard,
  attemptFailure,
  checkpointResumable,
  conditionMatches as edgeConditionMatches,
  contextInputs,
  digest,
  findingBlocks,
  guardMessage,
  payloadField,
  isContextEdge,
  noProgressMessage,
  ownershipPlanInput,
  persistEnvelope,
} from "./workflow-scheduler-common.js";
import type { AttemptFailure, GuardResolved } from "./workflow-scheduler-common.js";
import type {
  JsonValue,
  WorkflowsNodeEnvelopeV22,
  WorkflowsWorkflowV22,
  WorkflowsWorkflowV22DefsEdge,
  WorkflowsWorkflowV22DefsNode,
} from "@rae/contracts";

type WorkflowNode = WorkflowsWorkflowV22DefsNode;
type WorkflowEdge = WorkflowsWorkflowV22DefsEdge;
interface WorkflowInput {
  edge: WorkflowEdge;
  envelope: WorkflowsNodeEnvelopeV22;
}
interface WorkflowContext extends Record<string, unknown> {
  manifest: WorkflowsNodeEnvelopeV22["context_manifest"];
}
interface ExecutionResult extends Record<string, unknown> {
  payload?: JsonValue;
  status?: WorkflowsNodeEnvelopeV22["status"];
  findings?: Array<Record<string, unknown>>;
  evidence_refs?: string[];
  ownership?: Record<string, unknown>;
  changed_paths?: string[];
  command_evidence?: Array<Record<string, unknown>>;
  resource_usage?: Record<string, unknown>;
  execution_tier?: WorkflowsNodeEnvelopeV22["execution_tier"];
}
interface ResolvedTier extends Record<string, unknown> {
  tier: WorkflowsNodeEnvelopeV22["execution_tier"];
}
interface WorkflowSignal {
  signal_id: string;
  signal: string;
  payload: JsonValue;
}
interface WorkflowWaitState {
  status: string;
  deadline_at: string;
  last_consumed_signal_id?: string | null;
}
interface WorkflowV22State {
  waits: Record<string, WorkflowWaitState>;
  signals: WorkflowSignal[];
}
type WaitOutcome =
  | { kind: "signal"; signal: WorkflowSignal; deadline_at: string }
  | { kind: "timeout" | "waiting"; deadline_at: string };
interface ScheduleV22Options {
  workflow: WorkflowsWorkflowV22;
  runId: string;
  execute: (context: Record<string, unknown>) => Promise<ExecutionResult>;
  runDir?: string | null;
  resumeEnvelopes?: WorkflowsNodeEnvelopeV22[];
  maxConcurrency?: number;
  stopRequested?: () => boolean;
  through?: string | null;
  onEvent?: (event: Record<string, unknown>) => void;
  now?: () => string;
  resolveTier?: (tier?: string, nodeId?: string) => ResolvedTier;
  task?: string;
  verifiedGraphRecords?: unknown[];
  admittedMemory?: unknown[];
  contextPolicy?: Record<string, unknown>;
  guardResolved?: GuardResolved;
}
type ContextAssembler = (options: Record<string, unknown>) => WorkflowContext;
type StateReader = (options: Record<string, unknown>) => WorkflowV22State;
type StateReducer = (options: Record<string, unknown>) => WorkflowV22State;

function conditionMatches(edge: WorkflowEdge, envelope: WorkflowsNodeEnvelopeV22): boolean {
  return edgeConditionMatches("2.2.0", edge, envelope);
}

function inputsFor(
  workflow: WorkflowsWorkflowV22,
  nodeId: string,
  completed: Map<string, Readonly<WorkflowsNodeEnvelopeV22>>,
): WorkflowInput[] {
  return predecessors(workflow, nodeId)
    .filter((edge) => completed.has(edge.from))
    .filter((edge) => edgeActive(workflow, edge, completed))
    .sort((left, right) => left.from.localeCompare(right.from))
    .map((edge) => ({ edge, envelope: completed.get(edge.from) as WorkflowsNodeEnvelopeV22 }));
}

/** Edges that enable the node; `context` edges never do. */
function predecessors(workflow: WorkflowsWorkflowV22, nodeId: string): WorkflowEdge[] {
  return workflow.edges.filter((edge) => edge.to === nodeId && !isContextEdge(edge));
}

/** Blocking findings reach a gate even when another edge handles the failure itself. */
function edgeActive(
  workflow: WorkflowsWorkflowV22,
  edge: WorkflowEdge,
  completed: Map<string, Readonly<WorkflowsNodeEnvelopeV22>>,
): boolean {
  const envelope = completed.get(edge.from);
  if (!envelope) return false;
  if (conditionMatches(edge, envelope)) return true;
  return (
    envelope.status !== "passed" &&
    (edge.condition ?? "success") === "success" &&
    workflow.nodes.find(({ id }) => id === edge.to)?.kind === "gate" &&
    (envelope.findings ?? []).some(findingBlocks)
  );
}

/**
 * A gate cannot decide on its other inputs while a node before it failed and no edge takes the
 * failure up. An `any` join tolerates failures, so the search ends there.
 */
function hasUnhandledFailure(
  workflow: WorkflowsWorkflowV22,
  nodeId: string,
  completed: Map<string, Readonly<WorkflowsNodeEnvelopeV22>>,
  seen = new Set<string>(),
): boolean {
  return predecessors(workflow, nodeId).some(({ from }) => {
    if (seen.has(from)) return false;
    seen.add(from);
    const envelope = completed.get(from);
    if (
      envelope &&
      envelope.status !== "passed" &&
      !workflow.edges.some(
        (edge) => edge.from === from && !isContextEdge(edge) && conditionMatches(edge, envelope),
      )
    )
      return true;
    if (workflow.nodes.find(({ id }) => id === from)?.join === "any") return false;
    return hasUnhandledFailure(workflow, from, completed, seen);
  });
}

/** Nodes whose incoming edges are all resolved but none is active are skipped, transitively. */
function disabledNodes(
  workflow: WorkflowsWorkflowV22,
  completed: Map<string, Readonly<WorkflowsNodeEnvelopeV22>>,
): Set<string> {
  const disabled = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of workflow.nodes) {
      if (completed.has(node.id) || disabled.has(node.id)) continue;
      const incoming = predecessors(workflow, node.id);
      if (!incoming.length) continue;
      if (!incoming.every((edge) => completed.has(edge.from) || disabled.has(edge.from))) continue;
      if (incoming.some((edge) => edgeActive(workflow, edge, completed))) continue;
      disabled.add(node.id);
      changed = true;
    }
  }
  return disabled;
}

function ready(
  workflow: WorkflowsWorkflowV22,
  node: WorkflowNode,
  completed: Map<string, Readonly<WorkflowsNodeEnvelopeV22>>,
  disabled: Set<string>,
): boolean {
  if (completed.has(node.id) || disabled.has(node.id)) return false;
  if (node.id === workflow.entry_node) return true;
  const incoming = predecessors(workflow, node.id);
  if (!incoming.length) return false;
  const active = incoming.filter((edge) => edgeActive(workflow, edge, completed));
  if (node.kind === "join" && node.join === "any") return active.length > 0;
  if (!incoming.every((edge) => completed.has(edge.from) || disabled.has(edge.from))) return false;
  if (node.kind === "gate" && hasUnhandledFailure(workflow, node.id, completed)) return false;
  if (node.kind === "join" && node.join === "all") {
    return (
      active.length > 0 &&
      active.length === incoming.filter((edge) => !disabled.has(edge.from)).length
    );
  }
  return active.length > 0;
}

function freezeEnvelope(
  value: Partial<WorkflowsNodeEnvelopeV22>,
): Readonly<WorkflowsNodeEnvelopeV22> {
  return Object.freeze({
    schema_version: "2.2.0",
    findings: [],
    evidence_refs: [],
    ownership: {},
    changed_paths: [],
    command_evidence: [],
    resource_usage: {},
    failure: null,
    execution_tier: "standard",
    ...value,
  } as WorkflowsNodeEnvelopeV22);
}

interface EnvelopeArguments {
  runId: string;
  workflowHash: string;
  node: WorkflowNode;
  inputs: WorkflowInput[];
  attempt: number;
  context: WorkflowContext;
}

function ordinaryEnvelope({
  runId,
  workflowHash,
  node,
  inputs,
  attempt,
  result,
  context,
}: EnvelopeArguments & { result: ExecutionResult }): Readonly<WorkflowsNodeEnvelopeV22> {
  const payload = result.payload ?? (result as unknown as JsonValue);
  const payloadFindings = payloadField(payload, "findings");
  const output = {
    payload,
    findings:
      result.findings ??
      ((Array.isArray(payloadFindings) ? payloadFindings : []) as Array<Record<string, unknown>>),
    evidence_refs: result.evidence_refs ?? [],
    ownership: result.ownership ?? {},
    changed_paths: result.changed_paths ?? [],
    command_evidence: result.command_evidence ?? [],
    resource_usage: result.resource_usage ?? {},
  };
  return freezeEnvelope({
    run_id: runId,
    workflow_digest: workflowHash,
    node_id: node.id,
    instance_id: node.id,
    attempt,
    status: result.status ?? "passed",
    ...output,
    input_digest: digest(inputs.map(({ envelope }) => envelope.output_digest)),
    output_digest: digest(output),
    execution_tier: result.execution_tier ?? node.tier ?? "runtime",
    context_manifest: context.manifest,
  });
}

function failureEnvelope({
  runId,
  workflowHash,
  node,
  inputs,
  attempt,
  error,
  context,
  terminal = false,
  guard = null,
}: EnvelopeArguments & {
  error: unknown;
  terminal?: boolean;
  guard?: string | null;
}): Readonly<WorkflowsNodeEnvelopeV22> {
  const failure = {
    type: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
    ...(terminal ? { terminal: true } : {}),
    ...(guard ? { guard } : {}),
  };
  const payload = { status: "failed", failure };
  return freezeEnvelope({
    run_id: runId,
    workflow_digest: workflowHash,
    node_id: node.id,
    instance_id: node.id,
    attempt,
    status: "failed",
    failure,
    payload,
    input_digest: digest(inputs.map(({ envelope }) => envelope.output_digest)),
    output_digest: digest(payload),
    context_manifest: context.manifest,
  });
}

function waitEnvelope({
  runId,
  workflowHash,
  node,
  inputs,
  attempt,
  payload,
  status,
  failure,
  context,
}: EnvelopeArguments & {
  payload: JsonValue;
  status: WorkflowsNodeEnvelopeV22["status"];
  failure: Record<string, unknown> | null;
}): Readonly<WorkflowsNodeEnvelopeV22> {
  const output = {
    payload,
    failure,
    findings: [],
    evidence_refs: [],
    ownership: {},
    changed_paths: [],
    command_evidence: [],
    resource_usage: {},
  };
  return freezeEnvelope({
    run_id: runId,
    workflow_digest: workflowHash,
    node_id: node.id,
    instance_id: node.id,
    attempt,
    status,
    ...output,
    input_digest: digest(inputs.map(({ envelope }) => envelope.output_digest)),
    output_digest: digest(output),
    context_manifest: context.manifest,
  });
}

function waitOutcome({
  runDir,
  runId,
  workflowHash,
  node,
  now,
}: {
  runDir: string;
  runId: string;
  workflowHash: string;
  node: WorkflowNode;
  now: string;
}): WaitOutcome {
  if (!node.wait) throw new Error(`wait ${node.id} is missing its validated wait configuration`);
  let state = (readWorkflowV22State as unknown as StateReader)({
    runDir,
    runId,
    workflowDigest: workflowHash,
  });
  let wait = state.waits[node.id];
  if (!wait) {
    const deadline = new Date(
      new Date(now).getTime() + node.wait.timeout_seconds * 1000,
    ).toISOString();
    state = (applyWorkflowV22Event as unknown as StateReducer)({
      runDir,
      runId,
      workflowDigest: workflowHash,
      event: {
        type: "wait-open",
        node_id: node.id,
        deadline_at: deadline,
        accepted_signals: node.wait.signals,
      },
    });
    wait = state.waits[node.id];
  }
  if (!wait) throw new Error(`wait ${node.id} state was not persisted`);
  if (wait.status === "signalled" && wait.last_consumed_signal_id) {
    const signal = state.signals.find((entry) => entry.signal_id === wait.last_consumed_signal_id);
    if (!signal) throw new Error(`wait ${node.id} references an unknown consumed signal`);
    return {
      kind: "signal",
      signal,
      deadline_at: wait.deadline_at,
    };
  }
  state = (applyWorkflowV22Event as unknown as StateReducer)({
    runDir,
    runId,
    workflowDigest: workflowHash,
    event: { type: "wait-consume-earliest", node_id: node.id },
  });
  wait = state.waits[node.id];
  if (!wait) throw new Error(`wait ${node.id} state disappeared after signal consumption`);
  if (wait.last_consumed_signal_id) {
    const signal = state.signals.find((entry) => entry.signal_id === wait.last_consumed_signal_id);
    if (!signal) throw new Error(`wait ${node.id} references an unknown consumed signal`);
    return {
      kind: "signal",
      signal,
      deadline_at: wait.deadline_at,
    };
  }
  if (new Date(now).getTime() >= new Date(wait.deadline_at).getTime()) {
    (applyWorkflowV22Event as unknown as StateReducer)({
      runDir,
      runId,
      workflowDigest: workflowHash,
      event: { type: "wait-timeout", node_id: node.id },
    });
    return { kind: "timeout", deadline_at: wait.deadline_at };
  }
  return { kind: "waiting", deadline_at: wait.deadline_at };
}

/** Executes only v2.2 workflows. Waits return a resumable waiting result, not a provider call. */
export async function scheduleWorkflowV22({
  workflow: suppliedWorkflow,
  runId,
  execute,
  runDir,
  resumeEnvelopes = [],
  maxConcurrency,
  stopRequested = () => false,
  through = null,
  onEvent = () => {},
  now = () => new Date().toISOString(),
  resolveTier = (tier) => ({
    tier: (tier ?? "standard") as WorkflowsNodeEnvelopeV22["execution_tier"],
  }),
  task = "",
  verifiedGraphRecords = [],
  admittedMemory = [],
  contextPolicy = {},
  guardResolved = () => false,
}: ScheduleV22Options): Promise<Record<string, unknown>> {
  // Stored snapshots validate structurally so newer authoring rules cannot strand a resumed run.
  const workflow = validateWorkflow(suppliedWorkflow, { mode: "snapshot" }) as WorkflowsWorkflowV22;
  if (workflow.schema_version !== "2.2.0") throw new Error("v2.2 scheduler requires schema 2.2.0");
  if (!runDir) throw new Error("v2.2 scheduler requires durable run directory");
  const durableRunDir = runDir;
  const workflowHash = workflowDigest(workflow);
  const attemptsLimit = Math.min(workflow.budgets?.max_attempts_per_node ?? 3, 3);
  const concurrency = Math.min(maxConcurrency ?? workflow.budgets?.max_concurrency ?? 4, 4);
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error("max concurrency must be from 1 to 4");
  const completed = new Map<string, Readonly<WorkflowsNodeEnvelopeV22>>();
  const attempts = new Map<string, number>();
  const nodeKinds = new Map<string, string>(workflow.nodes.map((node) => [node.id, node.kind]));
  for (const entry of resumeEnvelopes) {
    // A non-terminal checkpoint failure is re-evaluated once per resume, continuing the attempt
    // numbering; a final human decision or an exhausted checkpoint stays failed.
    if (entry.status === "failed" && nodeKinds.get(entry.node_id) === "checkpoint") {
      if (checkpointResumable(entry) === true) attempts.set(entry.node_id, entry.attempt);
      else completed.set(entry.node_id, Object.freeze(entry));
      continue;
    }
    const guard = entry.failure?.guard;
    if (typeof guard === "string") {
      if (!guardResolved(guard))
        throw new Error(guardMessage(entry.node_id, entry.failure?.message));
      // The undone attempt is set aside, so it neither counts nor blocks a later resume.
      archiveResolvedGuard(durableRunDir, entry);
      attempts.set(entry.node_id, entry.attempt - 1);
      continue;
    }
    // A thrown attempt produced no verdict and runs again; a node that finished keeps its result.
    if (entry.status === "failed" && entry.failure && entry.attempt < attemptsLimit) {
      attempts.set(entry.node_id, entry.attempt);
    } else {
      completed.set(entry.node_id, Object.freeze(entry));
    }
  }
  let sequence = 0;
  const abort = new AbortController();
  const emit = (event: string, metadata: Record<string, unknown> = {}): void =>
    onEvent({ seq: ++sequence, event, ...metadata });
  const contextFor = (node: WorkflowNode, inputs: WorkflowInput[]): WorkflowContext =>
    (assembleWorkflowContextV22 as unknown as ContextAssembler)({
      task,
      node,
      item: null,
      inputs,
      verifiedGraphRecords,
      admittedMemory,
      contextPolicy,
      capBytes: workflow.budgets?.max_context_bytes,
    });

  async function executeOrdinary(
    node: WorkflowNode,
    inputs: WorkflowInput[],
    context: WorkflowContext,
  ): Promise<Readonly<WorkflowsNodeEnvelopeV22>> {
    let envelope: Readonly<WorkflowsNodeEnvelopeV22>;
    let retry = false;
    do {
      const attempt = (attempts.get(node.id) ?? 0) + 1;
      attempts.set(node.id, attempt);
      emit("node_instance_started", { node_id: node.id, instance_id: node.id, attempt });
      let failure: AttemptFailure | null = null;
      try {
        const execution = resolveTier(node.tier ?? "standard", node.id);
        const result = await execute({
          node,
          inputs,
          attempt,
          sessionId: randomUUID(),
          context,
          execution,
          signal: abort.signal,
        });
        envelope = ordinaryEnvelope({
          runId,
          workflowHash,
          node,
          inputs,
          attempt,
          result: { ...result, execution_tier: execution.tier },
          context,
        });
      } catch (error) {
        failure = attemptFailure(error);
        // A wait is resumable and an attempt aborted by a stop is not recorded.
        if (failure.waiting || (abort.signal.aborted && !failure.guard)) throw error;
        envelope = failureEnvelope({
          runId,
          workflowHash,
          node,
          inputs,
          attempt,
          error,
          context,
          terminal: failure.terminal,
          guard: failure.guard,
        });
      }
      persistEnvelope(durableRunDir, envelope);
      emit("node_instance_completed", {
        node_id: node.id,
        instance_id: node.id,
        status: envelope.status,
        attempt,
      });
      if (failure?.guard) throw new Error(guardMessage(node.id, envelope.failure?.message));
      // Its process may still be running, so nothing else may start in this worktree.
      if (failure?.noRetry)
        throw new Error(`workflow node ${node.id} failed: ${String(envelope.failure?.message)}`);
      // Only a thrown attempt is retried: a node that finished with status "failed" has given its
      // verdict, and asking again until it passes would discard its findings. Checkpoints are
      // evaluated once per pass; a resume re-evaluates them.
      retry =
        failure !== null &&
        !failure.terminal &&
        node.kind !== "checkpoint" &&
        attempt < attemptsLimit;
      if (retry) {
        emit("node_instance_retrying", { node_id: node.id, instance_id: node.id, attempt });
      }
    } while (retry);
    return envelope;
  }

  function executeWait(
    node: WorkflowNode,
    inputs: WorkflowInput[],
    context: WorkflowContext,
  ):
    | { waiting: { node_id: string; deadline_at: string }; envelope?: undefined }
    | { envelope: Readonly<WorkflowsNodeEnvelopeV22>; waiting?: undefined } {
    const attempt = (attempts.get(node.id) ?? 0) + 1;
    attempts.set(node.id, attempt);
    emit("node_instance_started", { node_id: node.id, instance_id: node.id, attempt });
    const outcome = waitOutcome({
      runDir: durableRunDir,
      runId,
      workflowHash,
      node,
      now: now(),
    });
    if (outcome.kind === "waiting") {
      // Asking an open wait again is not another attempt.
      attempts.set(node.id, attempt - 1);
      emit("wait_open", { node_id: node.id, deadline_at: outcome.deadline_at });
      return { waiting: { node_id: node.id, deadline_at: outcome.deadline_at } };
    }
    const envelope =
      outcome.kind === "signal"
        ? waitEnvelope({
            runId,
            workflowHash,
            node,
            inputs,
            attempt,
            context,
            status: "passed",
            failure: null,
            payload: {
              status: "passed",
              signal: outcome.signal.signal,
              signal_id: outcome.signal.signal_id,
              payload: outcome.signal.payload,
              deadline_at: outcome.deadline_at,
            },
          })
        : waitEnvelope({
            runId,
            workflowHash,
            node,
            inputs,
            attempt,
            context,
            status: "failed",
            failure: {
              type: "TimeoutError",
              message: `wait ${node.id} timed out at ${outcome.deadline_at}`,
            },
            payload: { status: "failed", timeout: true, deadline_at: outcome.deadline_at },
          });
    persistEnvelope(durableRunDir, envelope);
    emit("node_instance_completed", {
      node_id: node.id,
      instance_id: node.id,
      status: envelope.status,
      attempt,
    });
    return { envelope };
  }

  const cannotProgress = (): Error =>
    new Error(
      noProgressMessage(
        [...completed.values()]
          .filter((envelope) => envelope.status === "failed" || envelope.status === "blocked")
          .map((envelope) => ({
            id: envelope.node_id,
            kind: nodeKinds.get(envelope.node_id) ?? "node",
            status: "failed",
            message: (envelope as { failure?: { message?: unknown } }).failure?.message,
          })),
        completed.keys(),
      ),
    );

  /** Nodes sharing a `resource` label never start together; the skipped one runs in a later batch. */
  function resourceBatch(nodes: WorkflowNode[], limit: number): WorkflowNode[] {
    const busy = new Set<string>();
    const picked: WorkflowNode[] = [];
    for (const node of nodes) {
      if (picked.length >= limit) break;
      if (node.resource && busy.has(node.resource)) continue;
      if (node.resource) busy.add(node.resource);
      picked.push(node);
    }
    return picked;
  }

  async function mainLoop(): Promise<Record<string, unknown>> {
    /** Waits already opened in this pass, by node id, with their deadlines. */
    const open = new Map<string, { node_id: string; deadline_at: string }>();
    while (!completed.has(workflow.terminal_node)) {
      if (stopRequested()) {
        emit("workflow_stopped");
        return { status: "stopped", completed, workflow_digest: workflowHash };
      }
      const disabled = disabledNodes(workflow, completed);
      // Also true when a resume starts past the node or a condition routed around it.
      if (through && (completed.has(through) || disabled.has(through)))
        return { status: "through", completed, workflow_digest: workflowHash };
      if (disabled.has(workflow.terminal_node)) throw cannotProgress();
      const readyNodes = workflow.nodes.filter((node) =>
        ready(workflow, node, completed, disabled),
      );
      if (!readyNodes.length) throw cannotProgress();
      // Waits open at once, so their deadlines start, but they hold up only what depends on them.
      const waits = readyNodes.filter((node) => node.kind === "wait");
      const work = readyNodes.filter((node) => node.kind !== "wait");
      const pollWaits = !work.length || waits.some((node) => !open.has(node.id));
      const writer = work.find((node) => node.access === "write");
      const batch = pollWaits ? waits : writer ? [writer] : resourceBatch(work, concurrency);
      // Every batch member settles before any outcome is acted on, so none is abandoned.
      const outcomes = await Promise.allSettled(
        batch.map(async (node) => {
          const edgeInputs = [
            ...inputsFor(workflow, node.id, completed),
            ...contextInputs(workflow.edges, node.id, (id) => {
              const envelope = completed.get(id);
              return envelope?.status === "passed" ? envelope : undefined;
            }),
          ];
          const planInput = ownershipPlanInput<WorkflowEdge, WorkflowsNodeEnvelopeV22>(
            workflow.nodes,
            node.id,
            edgeInputs,
            (id) => completed.get(id) as WorkflowsNodeEnvelopeV22 | undefined,
          );
          const inputs = planInput ? [...edgeInputs, planInput] : edgeInputs;
          const context = contextFor(node, inputs);
          return {
            node,
            result:
              node.kind === "wait"
                ? executeWait(node, inputs, context)
                : { envelope: await executeOrdinary(node, inputs, context) },
          };
        }),
      );
      const rejected = outcomes.find((outcome) => outcome.status === "rejected");
      // A stop aborts running providers; the loop head then reports the stop.
      if (rejected && abort.signal.aborted && stopRequested()) continue;
      if (rejected) throw rejected.reason;
      const settled = outcomes.flatMap((outcome) =>
        outcome.status === "fulfilled" ? [outcome.value] : [],
      );
      for (const { node, result } of settled) {
        if (result.waiting) {
          open.set(node.id, result.waiting);
          continue;
        }
        open.delete(node.id);
        completed.set(node.id, result.envelope);
      }
      if (!work.length && settled.every(({ result }) => result.waiting)) {
        const [next] = [...open.values()].sort((left, right) =>
          left.deadline_at.localeCompare(right.deadline_at),
        );
        return { status: "waiting", completed, workflow_digest: workflowHash, wait: next };
      }
    }
    if (through === workflow.terminal_node)
      return { status: "through", completed, workflow_digest: workflowHash };
    emit("workflow_completed", { node_id: workflow.terminal_node });
    return { status: "completed", completed, workflow_digest: workflowHash };
  }

  // Batches always settle completely, so nothing is left running when the loop throws.
  const stopWatch = abortOnStop(stopRequested, abort);
  try {
    return await mainLoop();
  } finally {
    stopWatch();
  }
}
