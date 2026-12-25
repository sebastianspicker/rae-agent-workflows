/** Shares envelope persistence, draining, stop-driven abort, edge conditions, loop restarts and run budgets across schedulers. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { writeExclusiveFileAtomic } from "../primitives/atomic-file.js";
import { noteWrittenEvidence } from "./run-state-evidence.js";
import { canonicalJson } from "./workflow-contract.js";
import { validateNodeEnvelope } from "./workflow-envelope.js";
import type { JsonValue } from "@rae/contracts";
import type { WorkflowNodeEnvelope } from "./workflow-envelope.js";

/** Node envelope schemas cap `attempt` at this value. */
export const MAX_ENVELOPE_ATTEMPT = 3;
/** Node envelope schemas cap `loop_iteration` at this value. */
export const MAX_LOOP_ITERATION = 5;
/** Finding id a verification gate adds when only a writer's fresh output forces re-verification. */
export const WRITER_REVERIFICATION_FINDING = "writer-reverification";
const STOP_POLL_MS = 500;

/** Terminal reasons a bounded loop reports when it stops repeating. */
export type LoopState = "none" | "repeat" | "no-progress" | "budget-exhausted" | "rounds-exhausted";
/** Terminal reasons reported when a run-level budget is spent. */
export type RunBudgetStop = "wall-clock-exhausted" | "provider-attempts-exhausted";

interface ConditionEdge {
  condition?: string;
}
interface ConditionEnvelope {
  status: string;
  payload: JsonValue;
  findings?: Array<Record<string, unknown>>;
}

/** `<loop>.<attempt>.json` for v2.0 and `<instance>.<attempt>.json` for v2.1 and v2.2. */
function envelopeFileName(envelope: WorkflowNodeEnvelope): string {
  if (envelope.schema_version === "2.0.0") {
    return `${envelope.loop_iteration ?? 1}.${envelope.attempt}.json`;
  }
  const instance = envelope.instance_id.replaceAll(/[^a-zA-Z0-9._-]/g, "_");
  return `${instance}.${envelope.attempt}.json`;
}

function envelopePath(runDir: string, envelope: WorkflowNodeEnvelope): string {
  return resolve(runDir, "workflow", "attempts", envelope.node_id, envelopeFileName(envelope));
}

/** Validates and durably records one attempt envelope; an existing attempt is never replaced. */
export function persistEnvelope(runDir: string | null, envelope: WorkflowNodeEnvelope): void {
  validateNodeEnvelope(envelope);
  if (!runDir) return;
  const directory = resolve(runDir, "workflow", "attempts", envelope.node_id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const pathValue = resolve(directory, envelopeFileName(envelope));
  writeExclusiveFileAtomic(pathValue, `${JSON.stringify(envelope, null, 2)}\n`);
  noteWrittenEvidence(pathValue);
}

/**
 * Records a failed v2.0 attempt for run evidence under `workflow/failed-attempts`, which resume
 * never reads, so the attempt is counted without being treated as completed. The name carries a
 * random suffix because attempt numbers restart on resume.
 */
export function persistFailedAttempt(runDir: string | null, envelope: WorkflowNodeEnvelope): void {
  validateNodeEnvelope(envelope);
  if (!runDir) return;
  const directory = resolve(runDir, "workflow", "failed-attempts", envelope.node_id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const name = envelopeFileName(envelope).replace(/\.json$/, `.${randomUUID()}.json`);
  writeExclusiveFileAtomic(resolve(directory, name), `${JSON.stringify(envelope, null, 2)}\n`);
}

/**
 * Counts the attempts a v2.0 run has on disk for the selected nodes, thrown ones included. Attempt
 * numbers restart on resume, so the numbers inside the envelopes undercount.
 */
export function persistedAttemptCount(
  runDir: string | null,
  selected: (nodeId: string) => boolean,
): number {
  if (!runDir) return 0;
  let count = 0;
  for (const kind of ["attempts", "failed-attempts"]) {
    const root = resolve(runDir, "workflow", kind);
    if (!existsSync(root)) continue;
    for (const nodeId of readdirSync(root).filter(selected))
      count += readdirSync(resolve(root, nodeId)).filter((name) => name.endsWith(".json")).length;
  }
  return count;
}

/** Parses a persisted envelope and names the file when it is truncated or not JSON. */
export function readEnvelopeFile(pathValue: string): unknown {
  const text = readFileSync(pathValue, "utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(
      `workflow envelope ${basename(dirname(pathValue))}/${basename(pathValue)} is truncated or not valid JSON; inspect or move it aside before resuming`,
    );
  }
}

/** Reads the highest-attempt envelope a v2.0 run persisted for `nodeId` in `iteration`, if any. */
export function latestPersistedEnvelope(
  runDir: string,
  nodeId: string,
  iteration: number,
): WorkflowNodeEnvelope | null {
  const directory = resolve(runDir, "workflow", "attempts", nodeId);
  if (!existsSync(directory)) return null;
  let best: { attempt: number; name: string } | null = null;
  for (const name of readdirSync(directory)) {
    const match = /^(\d+)\.(\d+)\.json$/.exec(name);
    if (!match || Number(match[1]) !== iteration) continue;
    const attempt = Number(match[2]);
    if (!best || attempt > best.attempt) best = { attempt, name };
  }
  return best ? validateNodeEnvelope(readEnvelopeFile(resolve(directory, best.name))) : null;
}

export function findingBlocks(finding: Record<string, unknown>): boolean {
  return finding.blocking === true || finding.severity === "blocking";
}

/** How a scheduler must treat a thrown attempt; the runtime sets the matching error properties. */
export interface AttemptFailure {
  /** A human checkpoint is open: the run pauses, the attempt is not recorded. */
  waiting: boolean;
  /** Never evaluated again, in this pass or on resume. */
  terminal: boolean;
  /**
   * Set when a guard caught a change the node was not allowed to make: the fingerprint of the
   * worktree before the attempt. The change is still there, so another attempt would take it as
   * its baseline. The run ends, whatever failures the workflow tolerates, and resumes only once
   * the worktree matches this fingerprint again.
   */
  guard: string | null;
  /** The first attempt may still be running, so only a later resume may start another. */
  noRetry: boolean;
}

export function attemptFailure(error: unknown): AttemptFailure {
  const flags = (error ?? {}) as Record<string, unknown>;
  const guard = typeof flags.workflowGuard === "string" ? flags.workflowGuard : null;
  return {
    waiting: flags.workflowWaiting === true,
    terminal: guard !== null || flags.workflowTerminal === true,
    guard,
    noRetry: flags.workflowNoRetry === true,
  };
}

export function guardMessage(nodeId: string, message: unknown): string {
  return `node ${nodeId} broke a workspace guard: ${String(message)}; undo that change in the worktree and resume, or start a new run`;
}

/** Tells whether the worktree again matches the fingerprint recorded with a guard breach. */
export type GuardResolved = (baseline: string) => boolean;

/** Moves the record of an undone breach out of the attempts, where it stays as evidence. */
function setAside(runDir: string, file: string, nodeId: string): void {
  const directory = resolve(runDir, "workflow", "resolved-guards", nodeId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  renameSync(file, resolve(directory, `${id}.json`));
  // The next attempt reuses the number, and with it the name of the event log.
  const events = `${basename(file, ".json")}.events.jsonl`;
  const log = resolve(runDir, "workflow", "agent-outputs", events);
  if (existsSync(log)) renameSync(log, resolve(directory, `${id}.events.jsonl`));
}

export function archiveResolvedGuard(runDir: string | null, envelope: WorkflowNodeEnvelope): void {
  if (!runDir) return;
  const file = envelopePath(runDir, envelope);
  if (existsSync(file)) setAside(runDir, file, envelope.node_id);
}

/** The unresolved guard breach among a v2.0 run's failed attempts, if any. */
export function recordedGuardBreach(
  runDir: string | null,
  guardResolved: GuardResolved,
): string | null {
  const root = runDir ? resolve(runDir, "workflow", "failed-attempts") : null;
  if (!runDir || !root || !existsSync(root)) return null;
  for (const nodeId of readdirSync(root).sort()) {
    for (const name of readdirSync(resolve(root, nodeId)).filter((file) =>
      file.endsWith(".json"),
    )) {
      const envelope = validateNodeEnvelope(readEnvelopeFile(resolve(root, nodeId, name)));
      const baseline = payloadField(envelope.payload, "guard");
      if (typeof baseline !== "string") continue;
      const iteration = "loop_iteration" in envelope ? (envelope.loop_iteration ?? 1) : 1;
      // A result recorded for the same round can only come from a resume that found it resolved.
      if (latestPersistedEnvelope(runDir, nodeId, iteration)) continue;
      if (!guardResolved(baseline))
        return guardMessage(nodeId, payloadField(envelope.payload, "message"));
      setAside(runDir, resolve(root, nodeId, name), nodeId);
    }
  }
  return null;
}

/** Reads one top-level field of an object payload. */
export function payloadField(payload: JsonValue, key: string): JsonValue | undefined {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return payload[key];
}

/**
 * Evaluates an edge condition with each schema version's own semantics: v2.0 treats an absent
 * condition as always true and also reads a failed payload status as blocking; v2.1 and v2.2 treat
 * an absent condition as success, and v2.1 counts `collected` as a failure.
 */
export function conditionMatches(
  schemaVersion: string,
  edge: ConditionEdge,
  envelope: ConditionEnvelope,
): boolean {
  const legacy = schemaVersion === "2.0.0";
  if (!edge.condition) return legacy || envelope.status === "passed";
  if (edge.condition === "success") return envelope.status === "passed";
  if (edge.condition === "failure") {
    const failed =
      schemaVersion === "2.1.0" ? ["failed", "blocked", "collected"] : ["failed", "blocked"];
    return failed.includes(envelope.status);
  }
  if (edge.condition === "budget-available") {
    return payloadField(envelope.payload, "budget_available") !== false;
  }
  if (edge.condition === "blocking-findings") {
    const payloadFailed =
      legacy && ["failed", "blocked"].includes(String(payloadField(envelope.payload, "status")));
    return payloadFailed || (envelope.findings ?? []).some(findingBlocks);
  }
  return false;
}

interface OwnershipNode {
  id: string;
  kind: string;
  access?: string;
  ownership_plan?: boolean;
  loop?: { members?: readonly string[] };
}

/**
 * Writers are held to the ownership plan's `file_ownership`, so every writer, and every provider
 * node in a loop that contains a writer (its critics and diagnosis), receives the latest passed
 * plan envelope as an input even when the workflow has no edge from the planner. Gates, joins and
 * checkpoints never do: they would count the plan's findings as their own. Any existing input from
 * the planner, including a `context` edge, already carries the plan, so none is synthesized.
 */
export function ownershipPlanInput<Edge, Envelope extends { status: string }>(
  nodes: readonly OwnershipNode[],
  nodeId: string,
  inputs: ReadonlyArray<{ edge: { from: string } }>,
  planEnvelope: (planNodeId: string) => Envelope | undefined,
): { edge: Edge; envelope: Envelope } | null {
  const planNode = nodes.find((node) => node.ownership_plan === true);
  const node = nodes.find((candidate) => candidate.id === nodeId);
  if (!planNode || !node || planNode.id === nodeId || !isProviderKind(node.kind)) return null;
  if (inputs.some(({ edge }) => edge.from === planNode.id)) return null;
  const writes = (id: string): boolean =>
    nodes.some((node) => node.id === id && node.access === "write");
  const target =
    writes(nodeId) ||
    nodes.some((loop) => loop.loop?.members?.includes(nodeId) && loop.loop.members.some(writes));
  const envelope = target ? planEnvelope(planNode.id) : undefined;
  if (envelope?.status !== "passed") return null;
  const edge = { from: planNode.id, to: nodeId, type: "artifact", artifact: "ownership-plan" };
  return { edge: edge as Edge, envelope };
}

/** True for an edge that only carries data and never enables, orders or counts toward a join. */
export function isContextEdge(edge: { type: string }): boolean {
  return edge.type === "context";
}

/**
 * Inputs a node receives through its `context` edges when it executes: each source's latest
 * passed envelope, with the edge as declared. A source that has not passed contributes nothing.
 */
export function contextInputs<Edge extends { from: string; to: string; type: string }, Envelope>(
  edges: readonly Edge[],
  nodeId: string,
  latestPassed: (sourceId: string) => Envelope | undefined,
): Array<{ edge: Edge; envelope: Envelope }> {
  return edges
    .filter((edge) => edge.to === nodeId && isContextEdge(edge))
    .sort((left, right) => left.from.localeCompare(right.from))
    .flatMap((edge) => {
      const envelope = latestPassed(edge.from);
      return envelope ? [{ edge, envelope }] : [];
    });
}

/** Names the nodes whose failure disabled the remaining path, so a blocked run says why. */
export function noProgressMessage(
  failures: ReadonlyArray<{ id: string; kind: string; status: string; message?: unknown }>,
  completedIds: Iterable<string>,
): string {
  const failed = [
    ...new Set(
      failures.map(
        ({ id, kind, status, message }) =>
          `${kind === "gate" ? "gate" : "node"} ${id} ${status}${typeof message === "string" ? `: ${message}` : ""}`,
      ),
    ),
  ].sort();
  const reason = failed.length
    ? `${failed.join("; ")} and no loop-back or alternative path continues the workflow`
    : "no node is ready";
  return `workflow cannot make progress: ${reason}; completed: ${[...completedIds].sort().join(", ")}`;
}

/** Awaits every settled-record promise; they never reject, so none is left running. */
export async function drainSettled<T>(promises: Iterable<Promise<T>>): Promise<T[]> {
  return Promise.all([...promises]);
}

/**
 * Polls `stopRequested` while providers run and aborts `controller` once it is true, so an
 * operator stop terminates running provider process groups instead of waiting for them.
 * Returns a disposer that stops polling.
 */
export function abortOnStop(stopRequested: () => boolean, controller: AbortController): () => void {
  const timer = setInterval(() => {
    let requested = false;
    try {
      requested = stopRequested();
    } catch {
      // An unreadable control file is handled by the scheduler's own stop check.
    }
    if (requested) controller.abort(new Error("workflow stop requested"));
  }, STOP_POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Decides whether a persisted failed checkpoint is re-evaluated on resume. Checkpoints are exempt
 * from the per-node attempt budget and never retried within one scheduler pass, so each resume
 * evaluates them once and numbering continues from the persisted attempt. A final human decision
 * is never re-evaluated, and the envelope schema bounds the attempt number. Returns true or the
 * reason the checkpoint cannot be re-evaluated.
 */
export function checkpointResumable(envelope: {
  attempt: number;
  failure?: Record<string, unknown> | null;
}): true | string {
  if (terminalCheckpointFailure(envelope)) {
    const message = envelope.failure?.message;
    return `the human decision is final${typeof message === "string" ? ` (${message})` : ""}`;
  }
  if (envelope.attempt >= MAX_ENVELOPE_ATTEMPT) {
    return `all ${MAX_ENVELOPE_ATTEMPT} recordable attempts are used; start a new run`;
  }
  return true;
}

/** True for a persisted checkpoint failure caused by a final human rejection or escalation. */
export function terminalCheckpointFailure(envelope: {
  failure?: Record<string, unknown> | null;
}): boolean {
  const failure = envelope.failure;
  if (!failure) return false;
  if (failure.terminal === true) return true;
  // Envelopes written before `terminal` was recorded carry only the runtime's message.
  return (
    typeof failure.message === "string" &&
    /^checkpoint \S+ was (rejected|escalated)$/.test(failure.message)
  );
}

interface GateEnvelope {
  status: string;
  payload: JsonValue;
  findings?: Array<Record<string, unknown>>;
  output_digest: string;
}

/** Hex SHA-256 of the canonical JSON form of `value`. */
export function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Identifies a finding by its summary and blocking flag; the id only stands in for an empty summary. */
function findingIdentity(finding: Record<string, unknown>): string {
  const blocking = findingBlocks(finding);
  if (typeof finding.summary === "string" && finding.summary !== "") {
    return `summary:${finding.summary}|blocking:${blocking}`;
  }
  if (typeof finding.id === "string") return `id:${finding.id}|blocking:${blocking}`;
  return `finding:${canonicalJson(finding)}`;
}

/**
 * Summarizes a failed gate for repair accounting. The no-progress key is the digest of the sorted
 * blocking finding identities, excluding the writer re-verification finding; without blocking
 * findings the gate's output digest stands in. A failure caused only by the writer
 * re-verification finding (with every input passed) is writer-forced and consumes no repair round.
 */
export function gateProgress(envelope: GateEnvelope): { key: string; writerOnly: boolean } {
  const blocking = (envelope.findings ?? []).filter(findingBlocks);
  const substantive = blocking.filter((finding) => finding.id !== WRITER_REVERIFICATION_FINDING);
  const inputsFailed = payloadField(envelope.payload, "inputs_failed") === true;
  return {
    key: substantive.length
      ? digest([...new Set(substantive.map(findingIdentity))].sort())
      : `output:${envelope.output_digest}`,
    writerOnly: blocking.length > substantive.length && substantive.length === 0 && !inputsFailed,
  };
}

/**
 * `repairs` counts repair rounds already consumed and `repairLimit` is how many are allowed, so
 * `--max-repair-rounds N` permits N repairs. Writer-forced failures consume no round but still
 * advance the loop iteration, which the envelope schema caps at MAX_LOOP_ITERATION.
 */
function loopExhaustionReason({
  repairs,
  repairLimit,
  consumesRound,
  nextIteration,
  iterationLimit,
  repeats,
  budgetAvailable,
}: {
  repairs: number;
  repairLimit: number;
  consumesRound: boolean;
  nextIteration: number;
  iterationLimit: number;
  repeats: number;
  budgetAvailable: unknown;
}): "no-progress" | "budget-exhausted" | "rounds-exhausted" | null {
  if (repeats >= 2) return "no-progress";
  if (budgetAvailable === false) return "budget-exhausted";
  if ((consumesRound && repairs >= repairLimit) || nextIteration > iterationLimit) {
    return "rounds-exhausted";
  }
  return null;
}

/** Per-loop accounting for bounded loops, keyed by loop node id. */
export interface LoopLedger {
  iterations: Map<string, number>;
  repairs: Map<string, number>;
  progress: Map<string, string[]>;
  limits: Map<string, number>;
}

/**
 * Decides whether a failed gate restarts its bounded loop. Returns `repeat` after advancing the
 * ledger, or the reason the loop is exhausted; the caller clears the loop members on `repeat`.
 */
export function decideBoundedRepeat(
  ledger: LoopLedger,
  loopId: string,
  envelope: GateEnvelope,
  repairLimit: number,
): Exclude<LoopState, "none"> {
  const iteration = ledger.iterations.get(loopId) ?? 1;
  const repairs = ledger.repairs.get(loopId) ?? 0;
  const { key, writerOnly } = gateProgress(envelope);
  let repeats = 0;
  if (!writerOnly) {
    const prior = ledger.progress.get(loopId) ?? [];
    repeats = prior.filter((entry) => entry === key).length + 1;
    ledger.progress.set(loopId, [...prior, key]);
  }
  const exhaustion = loopExhaustionReason({
    repairs,
    repairLimit,
    consumesRound: !writerOnly,
    nextIteration: iteration + 1,
    iterationLimit: ledger.limits.get(loopId) ?? MAX_LOOP_ITERATION,
    repeats,
    budgetAvailable: payloadField(envelope.payload, "budget_available"),
  });
  if (exhaustion) return exhaustion;
  if (!writerOnly) ledger.repairs.set(loopId, repairs + 1);
  ledger.iterations.set(loopId, iteration + 1);
  return "repeat";
}

/** True for node kinds that call a provider. */
export function isProviderKind(kind: string): boolean {
  return kind === "agent" || kind === "map";
}

/**
 * Reports which run-level budget, if any, forbids more work. The wall clock is exceeded once more
 * than `max_wall_clock_seconds` have elapsed; provider attempts stop further provider launches
 * once `max_provider_attempts` have started.
 */
export function runBudgetStop(
  budgets: object | undefined,
  usage: { elapsedMs: number; providerAttempts: number; wantsProvider: boolean },
): RunBudgetStop | null {
  const limits = (budgets ?? {}) as {
    max_wall_clock_seconds?: number;
    max_provider_attempts?: number;
  };
  const wallClock = limits.max_wall_clock_seconds;
  if (wallClock !== undefined && usage.elapsedMs > wallClock * 1000) return "wall-clock-exhausted";
  const attempts = limits.max_provider_attempts;
  if (attempts !== undefined && usage.wantsProvider && usage.providerAttempts >= attempts) {
    return "provider-attempts-exhausted";
  }
  return null;
}
