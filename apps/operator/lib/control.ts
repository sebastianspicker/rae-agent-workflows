/** Owns the one active local run and exposes only bounded operator mutations. */
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { resolve } from "node:path";
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import {
  appendTraceEvent,
  autonomousEntrypoint,
  ensureRuntimeStateReadable,
  executionRuntimeCwd,
  inspectRuntimeStateGuard,
  lockOwnerAlive,
  minimalChildEnvironment,
  pipelineInitEntrypoint,
  readOperatorControl,
  requestStop,
  resolveCheckpointById,
  setRunStatus,
} from "@rae/engine";
import { isResumableStatus, RunCatalog } from "./runs.js";
import type { InternalRun, RunView } from "./runs.js";
import type { LoadedExecutionProfile } from "./profiles.js";
import { sanitizeLogText, scrubMessage } from "./security.js";
import type { OperatorProject } from "./security.js";

type JsonRecord = Record<string, unknown>;
type HttpError = Error & { status: number };
interface ChildStream {
  on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  resume(): unknown;
}
interface ChildProcessLike {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stderr?: ChildStream | null;
  stdout?: ChildStream | null;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code?: number | null) => void): unknown;
  on(event: "close", listener: (code?: number | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}
type SpawnFunction = (
  command: string,
  args: readonly string[],
  options: Record<string, unknown>,
) => ChildProcessLike;
type DiscoverRunsFunction = (project: OperatorProject) => InternalRun[] | Promise<InternalRun[]>;
type LocateRunFunction = (
  project: OperatorProject,
  runId: string,
  options?: { view?: RunView },
) => InternalRun | Promise<InternalRun>;
interface OwnedRun {
  child: ChildProcessLike;
  projectId: string;
  project: OperatorProject;
  runId: string | null;
  baselineIds: Set<string>;
  /** Directories whose new entries show that the child has begun recording its run. */
  watched: Array<{ directory: string; baseline: ReadonlySet<string> }>;
  /** The run this child works on, once known. */
  run?: InternalRun;
  /** The run's engine lock has named this child. */
  lockConfirmed?: boolean;
  startedAt: number;
  stderr: string;
  processGroup: boolean;
  spawnFailed?: boolean;
  discovered?: boolean;
  exited?: boolean;
  settled: Promise<void>;
  exitCode?: number | null;
  timers?: NodeJS.Timeout[];
  interruptRun?: InternalRun;
}

const executionRoot = executionRuntimeCwd() as string;
const AUTONOMOUS = autonomousEntrypoint() as string;
const PIPELINE_INIT = pipelineInitEntrypoint() as string;
const TASK_MAX_BYTES = 32 * 1024;
const EARLY_EXIT_WAIT_MS = 2_000;
const OWNERSHIP_POLL_MS = 250;
const EXIT_GRACE_MS = 250;
const CLEANUP_TIMEOUT_MS = 60_000;
const START_PROVIDERS = new Set(["codex", "opencode"]);
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@+/-]{0,127}$/;
const CHECKPOINT_POLICIES = new Set(["none", "before-mutation", "before-mutation-and-ship"]);

/** Logs the sanitized child output server-side and returns only a scrubbed copy for the browser. */
function scrubFailure(raw: string, roots: string[]): string {
  console.error(`operator child failure: ${sanitizeLogText(raw)}`);
  return scrubMessage(raw, roots);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function httpError(status: number, message: string): HttpError {
  return Object.assign(new Error(message), { status });
}

function assertAllowedStartFields(body: JsonRecord): void {
  const allowed = new Set([
    "task",
    "checkpoint_policy",
    "execution_profile_id",
    "provider",
    "model",
  ]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw httpError(400, `unsupported start field: ${key}`);
  }
}

function normalizedStartTask(task: unknown): string {
  if (typeof task !== "string" || task.trim().length === 0) {
    throw httpError(400, "task is required");
  }
  if (Buffer.byteLength(task, "utf8") > TASK_MAX_BYTES) {
    throw httpError(413, `task exceeds ${TASK_MAX_BYTES} bytes`);
  }
  if (task.includes("\0")) throw httpError(400, "task must not contain NUL bytes");
  if (task.trim().startsWith("--")) throw httpError(400, "task must not start with --");
  return task.trim();
}

function startCheckpointPolicy(value: unknown): string {
  const policy = typeof value === "string" ? value : "before-mutation-and-ship";
  if (!CHECKPOINT_POLICIES.has(policy)) throw httpError(400, "invalid checkpoint policy");
  return policy;
}

/** Allowlisted provider (default codex) and engine-compatible model: OpenCode needs `provider/model`. */
function startProviderModel(body: JsonRecord): { provider: string; model?: string } {
  const provider = body.provider ?? "codex";
  if (typeof provider !== "string" || !START_PROVIDERS.has(provider)) {
    throw httpError(400, "provider must be codex or opencode");
  }
  const model = body.model;
  if (model === undefined) {
    if (provider === "opencode") throw httpError(400, "opencode requires model <provider/model>");
    return { provider };
  }
  if (typeof model !== "string" || !MODEL_PATTERN.test(model)) {
    throw httpError(400, "model must be 1-128 characters of letters, digits and . _ : @ + / -");
  }
  if (provider === "opencode" && !model.includes("/")) {
    throw httpError(400, "opencode requires model <provider/model>");
  }
  return { provider, model };
}

export function validateStartInput(
  body: JsonRecord,
  executionProfile: LoadedExecutionProfile | null = null,
): {
  task: string;
  checkpointPolicy: string;
  provider?: string;
  model?: string;
  executionProfile?: LoadedExecutionProfile;
} {
  assertAllowedStartFields(body);
  if (body.execution_profile_id !== undefined && !executionProfile?.source) {
    throw httpError(400, "execution_profile_id must name a preloaded execution profile");
  }
  // The profile routes providers and models itself; the engine rejects either alongside it.
  if (executionProfile && (body.provider !== undefined || body.model !== undefined)) {
    throw httpError(400, "an execution profile is mutually exclusive with provider and model");
  }
  return {
    task: normalizedStartTask(body.task),
    checkpointPolicy: startCheckpointPolicy(body.checkpoint_policy),
    ...(executionProfile ? { executionProfile } : startProviderModel(body)),
  };
}

export function requireTypedConfirmation(body: JsonRecord, runId: string): void {
  if (body.confirm_run_id !== runId) {
    throw httpError(400, "typed run-id confirmation does not match");
  }
}

/** Returns the provider to resume with, or null for profile runs, which the engine restores itself. */
function validateResumeRequest(run: InternalRun): string | null {
  ensureRuntimeStateReadable(run.workspaceRoot, { expectedRunId: run.id });
  const request = JSON.parse(
    readFileSync(resolve(run.workspaceRoot, ".pipeline", "runs", run.id, "request.json"), "utf8"),
  ) as JsonRecord;
  const agent =
    request.agent && typeof request.agent === "object" ? (request.agent as JsonRecord) : {};
  ensureRuntimeStateReadable(run.workspaceRoot, { expectedRunId: run.id });
  if (
    request.provider === "command" ||
    agent.provider === "command" ||
    agent.command ||
    agent.allow_unsafe_command_provider === true
  ) {
    throw httpError(409, "command-provider runs cannot be resumed from the operator console");
  }
  if (request.execution_profile || request.provider === "auto") return null;
  const provider = request.provider ?? agent.provider ?? "codex";
  if (provider !== "codex" && provider !== "opencode") {
    throw httpError(400, "run provider is not supported for resume from the operator console");
  }
  return provider;
}

function computeCheckpoint(
  run: InternalRun,
  body: JsonRecord,
  outcomes: Record<string, "approved" | "rejected" | "escalated">,
): unknown {
  const decision = String(body.decision ?? "");
  const checkpointId = String(body.checkpoint_id ?? "");
  const wasPending = (run.checkpoints ?? []).some(
    (item) => item.checkpoint_id === body.checkpoint_id && item.status === "pending",
  );
  const checkpoint = resolveCheckpointById(
    run.id,
    checkpointId,
    {
      status: outcomes[decision],
      decisionId: typeof body.decision_id === "string" ? body.decision_id : randomUUID(),
      actor: "rae-loopback-operator",
      rationale: String(body.rationale ?? ""),
    },
    run.workspaceRoot,
  );
  const resolved = checkpoint as JsonRecord;
  if (wasPending) {
    appendTraceEvent(
      run.id,
      {
        event: "checkpoint_resolved",
        phase: resolved.phase,
        status: resolved.status === "approved" ? "ok" : "blocked",
        metadata: { checkpoint_id: resolved.checkpoint_id, outcome: resolved.status },
      },
      run.workspaceRoot,
    );
    if (resolved.status !== "approved") {
      appendTraceEvent(
        run.id,
        { event: "run_blocked", phase: resolved.phase, status: "blocked" },
        run.workspaceRoot,
      );
    }
  }
  ensureRuntimeStateReadable(run.workspaceRoot, { expectedRunId: run.id });
  return checkpoint;
}

export class RunController {
  private readonly spawnFn: SpawnFunction;
  private readonly discoverRunsFn: DiscoverRunsFunction;
  private readonly locateRunFn: LocateRunFunction;
  private readonly usesNativeSpawn: boolean;
  private readonly cleanupsInFlight = new Set<string>();
  private owned: OwnedRun | null;

  constructor({
    spawnFn = spawn as unknown as SpawnFunction,
    catalog = new RunCatalog(),
    discoverRunsFn = (project) => catalog.list(project),
    locateRunFn = (project, runId, options) => catalog.locate(project, runId, options),
  }: {
    spawnFn?: SpawnFunction;
    /** Async run discovery shared with the server; its worker starts on first use. */
    catalog?: RunCatalog;
    discoverRunsFn?: DiscoverRunsFunction;
    locateRunFn?: LocateRunFunction;
  } = {}) {
    this.spawnFn = spawnFn;
    this.discoverRunsFn = discoverRunsFn;
    this.locateRunFn = locateRunFn;
    this.usesNativeSpawn = spawnFn === spawn;
    this.owned = null;
  }

  get ownedRunId(): string | null {
    const owned = this.owned;
    return this.#ownedActive() && owned ? owned.runId : null;
  }

  #ownedActive(): boolean {
    return Boolean(
      this.owned &&
        !this.owned.spawnFailed &&
        this.owned.child &&
        this.owned.child.exitCode === null &&
        this.owned.child.signalCode === null,
    );
  }

  #assertIdle(): void {
    if (this.#ownedActive()) {
      throw httpError(409, "one server-owned run is already active");
    }
  }

  #cleanupKey(project: OperatorProject, runId: string): string {
    return `${project.id}\0${runId}`;
  }

  /** Rejects run mutations while a worktree cleanup for the same run is still in flight. */
  #assertNotCleaning(project: OperatorProject, runId: string): void {
    if (this.cleanupsInFlight.has(this.#cleanupKey(project, runId))) {
      throw httpError(409, "a worktree cleanup is in progress for this run");
    }
  }

  #assertNoProjectCleanup(project: OperatorProject): void {
    for (const key of this.cleanupsInFlight) {
      if (key.startsWith(`${project.id}\0`)) {
        throw httpError(409, "a worktree cleanup is in progress for this project");
      }
    }
  }

  #spawn(
    project: OperatorProject,
    argv: string[],
    baselineIds: Set<string> = new Set(),
    known: InternalRun | null = null,
    watched: OwnedRun["watched"] = [],
  ): OwnedRun {
    this.#assertIdle();
    const child = this.spawnFn(process.execPath, [AUTONOMOUS, ...argv], {
      cwd: executionRoot,
      env: minimalChildEnvironment(process.env, executionRoot) as unknown,
      detached: this.usesNativeSpawn && process.platform !== "win32",
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settle = () => {};
    const owned: OwnedRun = {
      child,
      projectId: project.id,
      project,
      runId: known?.id ?? null,
      ...(known ? { run: known } : {}),
      baselineIds,
      watched,
      startedAt: Date.now(),
      stderr: "",
      processGroup: this.usesNativeSpawn && process.platform !== "win32",
      settled: new Promise<void>((done) => {
        settle = done;
      }),
    };
    this.owned = owned;
    child.stderr?.on("data", (chunk) => {
      owned.stderr = `${owned.stderr}${Buffer.from(chunk).toString()}`.slice(-4096);
    });
    child.stdout?.resume();
    child.on("error", (error) => {
      owned.spawnFailed = true;
      owned.stderr = error.message;
      settle();
    });
    // Settled means stdio has drained (close), so stderr is complete. If close never fires
    // (a grandchild holding a pipe), exit settles after a short grace period.
    let graceTimer: NodeJS.Timeout | undefined;
    child.on("close", () => {
      clearTimeout(graceTimer);
      settle();
    });
    child.on("exit", (code) => {
      // Finalization reads and writes run state; a failure there must never escape the listener.
      try {
        owned.exited = true;
        owned.exitCode = code ?? null;
        for (const timer of owned.timers ?? []) clearTimeout(timer);
        owned.timers = [];
        this.#finalizeExit(owned);
      } catch (error) {
        const message = errorMessage(error);
        console.error(`operator exit handling failed: ${sanitizeLogText(message)}`);
        owned.stderr = `${owned.stderr}\n${message}`.trim().slice(-4096);
      } finally {
        graceTimer = setTimeout(settle, EXIT_GRACE_MS);
        graceTimer.unref();
      }
    });
    return owned;
  }

  /** Records `interrupted` after an interrupt, or when the child died while its run was running. */
  #finalizeExit(owned: OwnedRun): void {
    const interrupted = owned.interruptRun !== undefined;
    const run = owned.interruptRun ?? owned.run;
    if (!run) return;
    // A clean exit has recorded its own outcome; `running` then means a decision just made.
    if (!interrupted && owned.exitCode === 0) return;
    try {
      ensureRuntimeStateReadable(run.workspaceRoot, { expectedRunId: run.id });
    } catch (error) {
      owned.stderr = `${owned.stderr}\n${errorMessage(error)}`.trim().slice(-4096);
      return;
    }
    const lockPath = engineLockPath(run);
    const ours = lockPid(run) === owned.child.pid;
    // Another live process holds the run now, so its state is not ours to end.
    if (!ours && lockOwnerAlive(lockPath)) return;
    if (!interrupted && !ours && !owned.lockConfirmed) return;
    if (interrupted && existsSync(lockPath)) {
      try {
        const lock = JSON.parse(readFileSync(lockPath, "utf8"));
        if (lock.pid === owned.child.pid) unlinkSync(lockPath);
      } catch {
        // Never remove a lock whose ownership cannot be proven.
      }
    }
    const current = readOperatorControl(run.id, run.workspaceRoot);
    const unfinished = interrupted ? ["running", "waiting", "stop-requested"] : ["running"];
    if (unfinished.includes(String(current.status ?? ""))) {
      setRunStatus(run.id, "interrupted", run.workspaceRoot, {
        stop_requested: false,
        interrupted_at: new Date().toISOString(),
      });
      appendTraceEvent(
        run.id,
        { event: "run_interrupted", phase: tracePhase(run), status: "interrupted" },
        run.workspaceRoot,
      );
    }
  }

  #signalOwned(signal: NodeJS.Signals): boolean {
    if (!this.owned) return false;
    if (this.owned.processGroup && Number.isInteger(this.owned.child.pid)) {
      try {
        process.kill(-(this.owned.child.pid ?? 0), signal);
        return true;
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
      }
    }
    return this.owned.child.kill(signal);
  }

  async refreshOwnership(): Promise<string | null> {
    const owned = this.owned;
    if (!this.#ownedActive() || !owned) return this.ownedRunId;
    if (owned.runId) {
      if (owned.run && !owned.lockConfirmed)
        owned.lockConfirmed = lockPid(owned.run) === owned.child.pid;
      return this.ownedRunId;
    }
    // Only the lock proves which run is ours: a terminal can record one at the same moment.
    const mine = (await this.discoverRunsFn(owned.project)).find(
      (run) => !owned.baselineIds.has(run.id) && lockPid(run) === owned.child.pid,
    );
    if (mine && !owned.runId) {
      owned.runId = mine.id;
      owned.run = mine;
      owned.lockConfirmed = true;
      owned.discovered = true;
    }
    return this.ownedRunId;
  }

  /** True once a newly started child has recorded its run directory. */
  async #recorded(owned: OwnedRun): Promise<boolean> {
    if (this.owned !== owned) return false;
    if (owned.runId) return owned.discovered === true;
    // A cheap directory listing gates the full discovery, which only runs once a candidate exists.
    if (!this.#hasNewRunDirectory(owned)) return false;
    await this.refreshOwnership();
    return owned.discovered === true;
  }

  #hasNewRunDirectory(owned: OwnedRun): boolean {
    return owned.watched.some(({ directory, baseline }) =>
      directoryEntries(directory).some((id) => !baseline.has(id)),
    );
  }

  /**
   * Waits for an early child exit so immediate engine rejections reach the caller. A start
   * returns as soon as its run directory is observed; otherwise the wait ends at exit, spawn
   * error, or the deadline.
   */
  async #earlyFailure(owned: OwnedRun): Promise<string | null> {
    await new Promise<void>((done) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        clearInterval(poll);
        done();
      };
      const deadline = setTimeout(finish, EARLY_EXIT_WAIT_MS);
      const poll = setInterval(() => {
        void this.#recorded(owned).then((recorded) => recorded && finish(), finish);
      }, OWNERSHIP_POLL_MS);
      void owned.settled.then(finish);
    });
    if (!owned.exited && !owned.spawnFailed) return null;
    if (owned.exited && owned.exitCode === 0) return null;
    return owned.stderr.trim() || "process exited before the run was recorded";
  }

  async start(
    project: OperatorProject,
    body: JsonRecord,
    executionProfile: LoadedExecutionProfile | null = null,
  ): Promise<JsonRecord> {
    const { task, checkpointPolicy, provider, model } = validateStartInput(body, executionProfile);
    this.#assertNoProjectCleanup(project);
    const baselineIds = new Set((await this.discoverRunsFn(project)).map((run) => run.id));
    this.#assertNoProjectCleanup(project); // re-check after the last await, before spawning
    const runsDirectory = resolve(project.root, ".pipeline", "runs");
    const watched = [{ directory: runsDirectory, baseline: baselineIds }];
    const worktrees = runWorktreeDirectory(project.root);
    if (worktrees)
      watched.push({ directory: worktrees, baseline: new Set(directoryEntries(worktrees)) });
    const owned = this.#spawn(
      project,
      [
        "run",
        "--project-root",
        project.root,
        "--task",
        task,
        ...(executionProfile
          ? ["--execution-profile", executionProfile.source]
          : ["--provider", provider ?? "codex", ...(model ? ["--model", model] : [])]),
        "--checkpoint-policy",
        checkpointPolicy,
        "--json",
      ],
      baselineIds,
      null,
      watched,
    );
    const failure = await this.#earlyFailure(owned);
    if (failure) {
      throw httpError(
        409,
        `run exited before it was recorded: ${scrubFailure(failure, [project.root])}`,
      );
    }
    return { accepted: true, run_id: await this.refreshOwnership() };
  }

  async stop(project: OperatorProject, runId: string): Promise<unknown> {
    const run = await this.locateRunFn(project, runId, { view: "summary" });
    if (!["running", "waiting", "stop-requested", "phase-active"].includes(run.status ?? "")) {
      throw httpError(409, `cannot request stop for run status: ${run.status}`);
    }
    try {
      // The guard of a live write phase tolerates a stop request, and nothing else, from outside.
      const guard = inspectRuntimeStateGuard(run.workspaceRoot, { expectedRunId: run.id });
      const writing = guard.found && guard.ownerActive;
      if (!writing) ensureRuntimeStateReadable(run.workspaceRoot, { expectedRunId: run.id });
      const previous = readOperatorControl(run.id, run.workspaceRoot);
      let control = requestStop(run.id, run.workspaceRoot);
      if (!["stop-requested", "stopped"].includes(String(previous.status ?? ""))) {
        const phase = writing ? (guard.phase ?? "build") : tracePhase(run);
        appendTraceEvent(
          run.id,
          { event: "run_stop_requested", phase, status: "ok" },
          run.workspaceRoot,
        );
      }
      if (writing) return control;
      // A child that is still starting has no lock yet but will read the request.
      const ownChild =
        this.#ownedActive() &&
        this.owned?.projectId === project.id &&
        (this.owned.runId === run.id || this.owned.runId === null);
      if (
        control.status === "stop-requested" &&
        !ownChild &&
        !lockOwnerAlive(engineLockPath(run))
      ) {
        // No process is left to act on the request, so the run is stopped already. The request
        // stays recorded for a process that is only just starting.
        control = setRunStatus(run.id, "stopped", run.workspaceRoot);
        appendTraceEvent(
          run.id,
          { event: "run_stopped", phase: tracePhase(run), status: "ok" },
          run.workspaceRoot,
        );
      }
      ensureRuntimeStateReadable(run.workspaceRoot, { expectedRunId: run.id });
      return control;
    } catch (error) {
      // Only engine input conflicts become 409; anything else is scrubbed by the server.
      if (error instanceof Error && "code" in error && error.code === "E_BAD_INPUT") {
        throw httpError(409, scrubMessage(error.message, [project.root, run.workspaceRoot]));
      }
      throw error;
    }
  }

  async resume(project: OperatorProject, runId: string): Promise<JsonRecord> {
    this.#assertNotCleaning(project, runId);
    const run = await this.locateRunFn(project, runId, { view: "checkpoints" });
    if (run.runtime_active) throw httpError(409, "run already has an active autonomous lock");
    if ((run.checkpoints ?? []).some((item) => item.status === "pending")) {
      throw httpError(409, "resolve the pending checkpoint before resume");
    }
    if (
      (run.checkpoints ?? []).some((item) => ["rejected", "escalated"].includes(item.status ?? ""))
    ) {
      throw httpError(409, "a rejected or escalated checkpoint cannot be resumed");
    }
    if (!isResumableStatus(run)) {
      throw httpError(409, `cannot resume run status: ${run.status}`);
    }
    const provider = validateResumeRequest(run);
    this.#assertNotCleaning(project, runId); // re-check after the last await, before spawning
    const owned = this.#spawn(
      project,
      [
        "resume",
        "--project-root",
        run.workspaceRoot,
        "--run-id",
        run.id,
        ...(provider ? ["--provider", provider] : []),
        "--json",
      ],
      new Set(),
      run,
    );
    const failure = await this.#earlyFailure(owned);
    if (failure) {
      throw httpError(
        409,
        `resume exited early: ${scrubFailure(failure, [project.root, run.workspaceRoot])}`,
      );
    }
    return { accepted: true, run_id: run.id };
  }

  async interrupt(project: OperatorProject, runId: string, body: JsonRecord): Promise<JsonRecord> {
    requireTypedConfirmation(body, runId);
    this.#assertNotCleaning(project, runId);
    const run = await this.locateRunFn(project, runId, { view: "summary" });
    await this.refreshOwnership();
    this.#assertNotCleaning(project, runId); // re-check after the last await
    const owned = this.owned;
    if (!owned || owned.projectId !== project.id || owned.runId !== runId || !this.#ownedActive()) {
      throw httpError(409, "interrupt is allowed only for the active server-owned process");
    }
    // A repeated interrupt restarts escalation instead of stacking a second timer pair.
    for (const timer of owned.timers ?? []) clearTimeout(timer);
    owned.interruptRun = run;
    this.#signalOwned("SIGINT");
    const escalate = (signal: NodeJS.Signals) => () => {
      if (this.owned === owned && this.#ownedActive()) this.#signalOwned(signal);
    };
    const term = setTimeout(escalate("SIGTERM"), 10_000);
    const hard = setTimeout(escalate("SIGKILL"), 20_000);
    term.unref?.();
    hard.unref?.();
    owned.timers = [term, hard];
    return {
      accepted: true,
      run_id: runId,
      signal: "SIGINT",
      containment_uncertain: true,
    };
  }

  async decideCheckpoint(
    project: OperatorProject,
    runId: string,
    body: JsonRecord,
  ): Promise<unknown> {
    const run = await this.locateRunFn(project, runId, { view: "checkpoints" });
    this.#assertNotCleaning(project, runId); // re-check after the last await
    ensureRuntimeStateReadable(run.workspaceRoot, { expectedRunId: run.id });
    const allowed = new Set(["checkpoint_id", "decision", "decision_id", "rationale"]);
    for (const key of Object.keys(body)) {
      if (!allowed.has(key)) throw httpError(400, `unsupported checkpoint field: ${key}`);
    }
    if (
      typeof body.decision !== "string" ||
      !new Set(["approve", "reject", "escalate"]).has(body.decision)
    ) {
      throw httpError(400, "decision must be approve, reject, or escalate");
    }
    if (
      typeof body.checkpoint_id !== "string" ||
      !/^checkpoint-[a-f0-9]{24}$/.test(body.checkpoint_id)
    ) {
      throw httpError(400, "invalid checkpoint_id");
    }
    if (!(run.checkpoints ?? []).some((item) => item.checkpoint_id === body.checkpoint_id)) {
      throw httpError(404, "checkpoint not found");
    }
    if (
      body.decision_id !== undefined &&
      (typeof body.decision_id !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(body.decision_id))
    ) {
      throw httpError(400, "decision_id must be an opaque identifier from 8 to 128 characters");
    }
    if (
      typeof body.rationale !== "string" ||
      body.rationale.trim().length === 0 ||
      body.rationale.length > 4096
    ) {
      throw httpError(400, "rationale is required and must be at most 4096 characters");
    }
    const outcomes = { approve: "approved", reject: "rejected", escalate: "escalated" } as const;
    try {
      return computeCheckpoint(run, body, outcomes);
    } catch (error) {
      if (
        error instanceof Error &&
        /conflicting terminal decision|being resolved/.test(error.message)
      )
        (error as Error & { status?: number }).status = 409;
      throw error;
    }
  }

  async cleanup(project: OperatorProject, runId: string, body: JsonRecord): Promise<JsonRecord> {
    requireTypedConfirmation(body, runId);
    this.#assertNotCleaning(project, runId);
    const run = await this.locateRunFn(project, runId, { view: "summary" });
    if (run.workspace_mode !== "git-worktree") {
      throw httpError(409, "only pipeline-owned worktree runs can be cleaned up");
    }
    if (!["stopped", "blocked", "interrupted", "completed"].includes(run.status ?? "")) {
      throw httpError(409, `cannot clean up run status: ${run.status}`);
    }
    if (this.owned?.runId === runId && this.#ownedActive()) {
      throw httpError(409, "cannot clean up an active server-owned run");
    }
    if (run.runtime_active) {
      throw httpError(409, "cannot clean up a run whose process is still active");
    }
    ensureRuntimeStateReadable(run.workspaceRoot, { expectedRunId: run.id });
    this.#assertNotCleaning(project, runId); // re-check after the last await, same sync block
    const key = this.#cleanupKey(project, runId);
    this.cleanupsInFlight.add(key);
    try {
      return await this.#runCleanup(project, run);
    } finally {
      this.cleanupsInFlight.delete(key);
    }
  }

  async #runCleanup(project: OperatorProject, run: InternalRun): Promise<JsonRecord> {
    const processGroup = this.usesNativeSpawn && process.platform !== "win32";
    const child = this.spawnFn(
      process.execPath,
      [PIPELINE_INIT, "--cleanup-worktree", run.workspaceRoot],
      {
        cwd: executionRoot,
        env: minimalChildEnvironment(process.env, executionRoot),
        detached: process.platform !== "win32",
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stdout?.resume();
    child.stderr?.on("data", (chunk) => {
      stderr = `${stderr}${Buffer.from(chunk).toString()}`.slice(-4096);
    });
    const result = await new Promise<{ code: number | null; error?: string }>((done) => {
      const timer = setTimeout(() => {
        killCleanup(child, processGroup);
        done({ code: null, error: "worktree cleanup timed out" });
      }, CLEANUP_TIMEOUT_MS);
      timer.unref?.();
      child.on("error", (error) => {
        clearTimeout(timer);
        done({ code: null, error: error.message });
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        done({ code: code ?? null });
      });
    });
    if (result.code === 0) return { accepted: true, run_id: run.id, exit_code: 0 };
    throw httpError(
      409,
      `worktree cleanup failed (exit ${result.code ?? "none"}): ${scrubFailure(
        result.error ?? (stderr.trim() || "no error output"),
        [project.root, run.workspaceRoot],
      )}`,
    );
  }
}

function engineLockPath(run: InternalRun): string {
  return resolve(run.workspaceRoot, ".pipeline", "runs", run.id, "autonomous.lock");
}

/** The pid recorded in a run's engine lock, or null when it is absent or unreadable. */
function lockPid(run: InternalRun): number | null {
  try {
    const lock = JSON.parse(readFileSync(engineLockPath(run), "utf8")) as JsonRecord;
    return typeof lock.pid === "number" ? lock.pid : null;
  } catch {
    return null;
  }
}

/** The phase recorded on trace events the console appends; graph runs may not have one yet. */
function tracePhase(run: InternalRun): string {
  return run.current_phase || (run.graphNative ? "workflow" : "arm");
}

function directoryEntries(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

/** Where `agent run` creates run worktrees; null when the root is not a readable repository. */
function runWorktreeDirectory(projectRoot: string): string | null {
  try {
    const commonDir = execFileSync(
      "git",
      ["-C", projectRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return resolve(commonDir, "rae-worktrees");
  } catch {
    return null;
  }
}

/** Kills a timed-out cleanup's whole process group, falling back to the direct child. */
function killCleanup(child: ChildProcessLike, processGroup: boolean): void {
  if (processGroup && Number.isInteger(child.pid)) {
    try {
      process.kill(-(child.pid ?? 0), "SIGKILL");
      return;
    } catch {
      // The group may already be gone or never formed; signal the child directly.
    }
  }
  child.kill("SIGKILL");
}
