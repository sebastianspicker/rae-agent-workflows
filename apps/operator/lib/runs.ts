/** Projects durable pipeline runs into the console's bounded public view. */
import { existsSync, readdirSync, realpathSync, readFileSync, statSync } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename, join, resolve } from "node:path";
import {
  ensureRuntimeStateReadable,
  graphStatus,
  lastBlockMessage,
  listCheckpoints,
  lockOwnerAlive,
  memoryStatus,
  projectOperatorEvents,
  readOperatorEventsAfter,
  readOperatorControl,
  redact,
  inspectRuntimeStateGuard,
} from "@rae/engine";
import { sanitizeLogText, scrubMessage, validateRunId } from "./security.js";
import type { OperatorProject } from "./security.js";
import type { OperatorEvent, OperatorRun } from "../static/js/types.js";

type JsonRecord = Record<string, unknown>;
interface PipelineState extends JsonRecord {
  run_id?: string;
  current_phase?: string;
  phase_order?: string[];
  completed_gates?: string[];
  workspace?: { primary_repo_root?: string; branch?: string; mode?: string };
}
interface DiscoveredDirectory {
  id: string;
  workspaceRoot: string;
  state: PipelineState;
}
export interface InternalRun extends OperatorRun {
  workspaceRoot: string;
  state?: PipelineState;
  checkpoints?: Array<JsonRecord & { status?: string }>;
  phase_order?: string[];
  completed_gates?: string[];
  /** Internal: the run was started in graph-native workflow mode. */
  graphNative?: boolean;
  /** Internal: phase_order/completed_gates came from this run's own pipeline-state. */
  gatesKnown?: boolean;
}
interface RunCursor {
  v: 1;
  started_at: string | null;
  id: string;
}
/** "checkpoints" is a summary plus the run's checkpoint rows, enough for resume and decisions. */
export type RunView = "summary" | "detail" | "checkpoints";
interface DiscoveryOptions {
  view?: RunView;
}
interface PageOptions extends DiscoveryOptions {
  cursor?: string | null;
  limit?: number;
}
interface EventPageOptions {
  after?: number;
  limit?: number;
}
interface CatalogSnapshot {
  runs: InternalRun[];
  signatures: Map<string, string>;
  /** Worktree roots of the last listing; reused when `git worktree list` fails. */
  worktreeRoots?: string[];
  worktreesFailed?: boolean;
}

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

const PHASES = [
  "arm",
  "design",
  "adversarial-review",
  "plan",
  "pmatch",
  "build",
  "quality-static",
  "quality-tests",
  "post-build",
  "release-readiness",
];
const execFileAsync = promisify(execFile);

function readJson<T>(pathValue: string, fallback: T): T {
  if (!existsSync(pathValue)) return fallback;
  try {
    return JSON.parse(readFileSync(pathValue, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function belongsToProject(
  state: PipelineState,
  workspaceRoot: string,
  projectRoot: string,
): boolean {
  const declared = state.workspace?.primary_repo_root;
  if (!declared) return workspaceRoot === projectRoot;
  try {
    return realpathSync(declared) === projectRoot;
  } catch {
    return false;
  }
}

function compareRunKeys(
  left: Pick<OperatorRun, "id" | "started_at">,
  right: Pick<OperatorRun, "id" | "started_at">,
): number {
  const time = String(right.started_at ?? "").localeCompare(String(left.started_at ?? ""));
  return time || String(right.id).localeCompare(String(left.id));
}

export function encodeRunCursor(run: Pick<OperatorRun, "id" | "started_at">): string {
  return Buffer.from(
    JSON.stringify({ v: 1, started_at: run.started_at ?? null, id: run.id }),
    "utf8",
  ).toString("base64url");
}

export function decodeRunCursor(value: string | null): RunCursor | null {
  if (value === null) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!decoded || typeof decoded !== "object") throw new Error("invalid");
    const cursor = decoded as Partial<RunCursor>;
    if (
      cursor.v !== 1 ||
      (cursor.started_at !== null && typeof cursor.started_at !== "string") ||
      typeof cursor.id !== "string" ||
      !cursor.id
    )
      throw new Error("invalid");
    if (Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url") !== value)
      throw new Error("invalid");
    return cursor as RunCursor;
  } catch {
    throw Object.assign(new Error("invalid run cursor"), { status: 400 });
  }
}

function isAfterCursor(run: InternalRun, cursor: RunCursor | null): boolean {
  if (!cursor) return true;
  return compareRunKeys(run, cursor) > 0;
}

/** Reconciles filesystem changes asynchronously and applies keysets before detail reads. */
export { RunCatalog } from "./catalog-client.js";
export class CatalogIndex {
  private readonly refreshes = new Map<string, Promise<CatalogSnapshot>>();
  private readonly snapshots = new Map<string, CatalogSnapshot>();
  private closed = false;

  async page(
    project: OperatorProject,
    { cursor = null, limit = 30, view = "detail" }: PageOptions = {},
  ): Promise<{ runs: OperatorRun[]; next_cursor: string | null }> {
    if (this.closed) throw new Error("run catalog is closed");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw Object.assign(new Error("invalid run page limit"), { status: 400 });
    const key = decodeRunCursor(cursor);
    const candidates = (await this.reconcile(project)).runs.filter((run) =>
      isAfterCursor(run, key),
    );
    const summaries = candidates.slice(0, limit);
    // Detail rows stay internal: the server projects them through publicRun exactly once.
    const runs =
      view === "summary"
        ? summaries.map(publicRunSummary)
        : await mapWithConcurrency(summaries, 4, async (run) => {
            await new Promise<void>((resolveReady) => setImmediate(resolveReady));
            // The full task belongs to the single-run response; a page of them would be large.
            const row = { ...projectRunDetails(project, run) };
            delete row.task_full;
            return row;
          });
    return {
      runs,
      next_cursor:
        candidates.length > summaries.length && summaries.length
          ? encodeRunCursor(summaries.at(-1)!)
          : null,
    };
  }

  /** Every run of the project as an internal summary, newest first. */
  async list(project: OperatorProject): Promise<InternalRun[]> {
    if (this.closed) throw new Error("run catalog is closed");
    return (await this.reconcile(project)).runs;
  }

  async locate(
    project: OperatorProject,
    runId: string,
    { view = "detail" }: DiscoveryOptions = {},
  ): Promise<InternalRun> {
    validateRunId(runId);
    if (this.closed) throw new Error("run catalog is closed");
    const run =
      (await this.refreshCached(project, runId)) ??
      (await this.reconcile(project)).runs.find((candidate) => candidate.id === runId);
    if (!run) throw Object.assign(new Error("run not found"), { status: 404 });
    if (view === "summary") return run;
    return view === "checkpoints" ? withCheckpoints(run) : projectRunDetails(project, run);
  }

  /**
   * Rechecks one known run where it was last found instead of rescanning every worktree. Any
   * doubt about its guard, ownership or directory returns null, which leads to a full scan.
   */
  private async refreshCached(
    project: OperatorProject,
    runId: string,
  ): Promise<InternalRun | null> {
    const snapshot = this.snapshots.get(project.id);
    const index = snapshot?.runs.findIndex((candidate) => candidate.id === runId) ?? -1;
    const cached = snapshot?.runs[index];
    if (!snapshot || !cached || cached.guarded || !cached.state) return null;
    const { workspaceRoot } = cached;
    const guarded = () =>
      (inspectRuntimeStateGuard(workspaceRoot) as { found: boolean }).found === true;
    try {
      const projectRoot = await realpath(project.root);
      if ((await realpath(workspaceRoot)) !== workspaceRoot || guarded()) return null;
      const state = await readJsonAsync<PipelineState | null>(
        join(workspaceRoot, ".pipeline", "pipeline-state.json"),
        null,
      );
      if (!state || !belongsToProject(state, workspaceRoot, projectRoot)) return null;
      if (!(await lstat(join(workspaceRoot, ".pipeline", "runs", runId))).isDirectory())
        return null;
      const directory = { id: runId, workspaceRoot, state };
      const cacheKey = `${workspaceRoot}\0${runId}`;
      const signature = await runIdentitySignature(directory);
      const run =
        snapshot.signatures.get(cacheKey) === signature
          ? withLiveness(cached)
          : await lightweightRunAsync(project, directory);
      if (guarded()) return null;
      snapshot.runs[index] = run;
      snapshot.signatures.set(cacheKey, signature);
      return run;
    } catch {
      return null;
    }
  }

  close(): void {
    this.closed = true;
    this.refreshes.clear();
    this.snapshots.clear();
  }

  private reconcile(project: OperatorProject): Promise<CatalogSnapshot> {
    const current = this.refreshes.get(project.id);
    if (current) return current;
    const refresh = discoverRunSummaries(project, this.snapshots.get(project.id))
      .then((snapshot) => {
        if (!this.closed) this.snapshots.set(project.id, snapshot);
        return snapshot;
      })
      .finally(() => {
        if (this.refreshes.get(project.id) === refresh) this.refreshes.delete(project.id);
      });
    this.refreshes.set(project.id, refresh);
    return refresh;
  }
}

async function mapWithConcurrency<T, U>(
  values: readonly T[],
  concurrency: number,
  transform: (value: T) => Promise<U>,
): Promise<U[]> {
  const results = new Array<U>(values.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = next++;
      if (index >= values.length) return;
      results[index] = await transform(values[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, worker));
  return results;
}

async function readJsonAsync<T>(pathValue: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(pathValue, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Falls back only for an absent file: a damaged one must not read as a healthy default. */
async function readJsonIfPresent<T>(pathValue: string, fallback: T): Promise<T> {
  let text: string;
  try {
    text = await readFile(pathValue, "utf8");
  } catch (error) {
    if (isMissing(error)) return fallback;
    throw error;
  }
  return JSON.parse(text) as T;
}

const reportedUnreadable = new Set<string>();

function reportUnreadable(location: string, error: unknown): void {
  if (reportedUnreadable.has(location)) return;
  reportedUnreadable.add(location);
  const message = error instanceof Error ? error.message : String(error);
  console.error(`operator cannot read run state: ${sanitizeLogText(`${location}: ${message}`)}`);
}

/** A row that says the run exists and nothing else; it offers no controls. */
function unreadableRun(project: OperatorProject, workspaceRoot: string, id: string): InternalRun {
  const lockPath = join(workspaceRoot, ".pipeline", "runs", id, "autonomous.lock");
  return {
    id,
    project_id: project.id,
    task: null,
    status: "unreadable",
    current_phase: null,
    branch: null,
    workspace_mode: null,
    workspace_label: basename(workspaceRoot),
    started_at: null,
    updated_at: null,
    runtime_active: lockOwnerAlive(lockPath),
    workspaceRoot,
  } as unknown as InternalRun;
}

async function registeredWorktreesAsync(
  projectRoot: string,
  previous?: CatalogSnapshot,
): Promise<{ roots: string[]; failed: boolean }> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", projectRoot, "-c", "core.fsmonitor=false", "worktree", "list", "--porcelain", "-z"],
      { encoding: "utf8", timeout: 10_000 },
    );
    const candidates = stdout
      .split("\0")
      .filter((field) => field.startsWith("worktree "))
      .map((field) => field.slice("worktree ".length));
    const roots = await Promise.all(
      candidates.map(async (candidate) => {
        try {
          return await realpath(candidate);
        } catch {
          return null;
        }
      }),
    );
    return {
      roots: [...new Set([projectRoot, ...roots.filter((root): root is string => root !== null)])],
      failed: false,
    };
  } catch (error) {
    // Keep the last known worktree roots so a transient git failure does not hide their runs.
    if (!previous?.worktreesFailed)
      console.error(
        `operator worktree listing failed: ${sanitizeLogText(error instanceof Error ? error.message : String(error))}`,
      );
    return { roots: previous?.worktreeRoots ?? [projectRoot], failed: true };
  }
}

async function runDirectoriesAsync(
  workspaceRoot: string,
  projectRoot: string,
): Promise<DiscoveredDirectory[]> {
  const state = await readJsonAsync<PipelineState | null>(
    join(workspaceRoot, ".pipeline", "pipeline-state.json"),
    null,
  );
  if (!state || !belongsToProject(state, workspaceRoot, projectRoot)) return [];
  try {
    const entries = await readdir(join(workspaceRoot, ".pipeline", "runs"), {
      withFileTypes: true,
    });
    return entries.flatMap((entry) => {
      if (!entry.isDirectory()) return [];
      try {
        validateRunId(entry.name);
        return [{ id: entry.name, workspaceRoot, state }];
      } catch {
        return [];
      }
    });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

async function lightweightRunAsync(
  project: OperatorProject,
  run: DiscoveredDirectory,
): Promise<InternalRun> {
  const runDir = join(run.workspaceRoot, ".pipeline", "runs", run.id);
  const [request, control] = await Promise.all([
    readJsonIfPresent<JsonRecord>(join(runDir, "request.json"), {}),
    readJsonIfPresent<JsonRecord>(join(runDir, "operator-control.json"), {
      schema_version: "1.0.0",
      run_id: run.id,
      status: "running",
      stop_requested: false,
      updated_at: null,
    }),
  ]);
  if (typeof control.status !== "string") throw new Error("operator control has no status");
  const requestedAt = typeof request.requested_at === "string" ? request.requested_at : null;
  const graphNative = record(request.workflow).mode === "graph-native";
  const events = graphNative || !requestedAt ? projectedEvents(run, runDir) : [];
  const legacyStarted = requestedAt ?? events[0]?.ts;
  return {
    id: run.id,
    project_id: project.id,
    ...runIdentity(request, control, events, run),
    ...runWorkspace(run),
    started_at:
      legacyStarted ?? (typeof control.updated_at === "string" ? control.updated_at : null),
    updated_at:
      typeof control.updated_at === "string" ? control.updated_at : (legacyStarted ?? null),
    runtime_active: lockOwnerAlive(join(runDir, "autonomous.lock")),
    workspaceRoot: run.workspaceRoot,
    state: run.state,
  };
}

async function fileIdentity(pathValue: string): Promise<string> {
  try {
    const info = await lstat(pathValue, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.mode}:${info.uid}:${info.nlink}`;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
    throw error;
  }
}

async function runSignature(run: DiscoveredDirectory): Promise<string> {
  const runDir = join(run.workspaceRoot, ".pipeline", "runs", run.id);
  const identities = await Promise.all([
    fileIdentity(join(runDir, "request.json")),
    fileIdentity(join(runDir, "operator-control.json")),
    fileIdentity(join(runDir, "autonomous.lock")),
    fileIdentity(join(runDir, "trace.jsonl")),
  ]);
  return identities.join("|");
}

async function runIdentitySignature(run: DiscoveredDirectory): Promise<string> {
  const state = await fileIdentity(join(run.workspaceRoot, ".pipeline/pipeline-state.json"));
  return `${state}|${await runSignature(run)}`;
}

/** An owner can die without touching the lock file, so liveness is rechecked on every hit. */
function withLiveness(cached: InternalRun): InternalRun {
  const lockPath = join(cached.workspaceRoot, ".pipeline", "runs", cached.id, "autonomous.lock");
  const alive = lockOwnerAlive(lockPath);
  return alive === cached.runtime_active ? cached : { ...cached, runtime_active: alive };
}

async function workspaceRunSummaries(
  project: OperatorProject,
  workspaceRoot: string,
  projectRoot: string,
  previousRuns: ReadonlyMap<string, InternalRun>,
  previousSignatures: ReadonlyMap<string, string>,
): Promise<CatalogSnapshot> {
  const lastKnown = (runId: string) => previousRuns.get(`${workspaceRoot}\0${runId}`);
  const before = guardedWorkspaceRun(project, workspaceRoot, lastKnown);
  if (before) return { runs: [before], signatures: new Map() };
  const directories = await runDirectoriesAsync(workspaceRoot, projectRoot);
  const signatures = new Map<string, string>();
  const runs = await mapWithConcurrency(directories, 32, async (run) => {
    const cacheKey = `${run.workspaceRoot}\0${run.id}`;
    try {
      const signature = await runIdentitySignature(run);
      const cached = previousRuns.get(cacheKey);
      const summary =
        cached && previousSignatures.get(cacheKey) === signature
          ? withLiveness(cached)
          : await lightweightRunAsync(project, run);
      signatures.set(cacheKey, signature);
      return summary;
    } catch (error) {
      reportUnreadable(join(run.workspaceRoot, ".pipeline", "runs", run.id), error);
      return unreadableRun(project, run.workspaceRoot, run.id);
    }
  });
  const after = guardedWorkspaceRun(project, workspaceRoot, lastKnown);
  return after ? { runs: [after], signatures: new Map() } : { runs, signatures };
}

/** Lists a failed workspace's runs by name only; none of their content is trusted. */
async function unreadableWorkspaceRuns(
  project: OperatorProject,
  workspaceRoot: string,
  previousRuns: ReadonlyMap<string, InternalRun>,
): Promise<InternalRun[]> {
  let ids: string[];
  try {
    const entries = await readdir(join(workspaceRoot, ".pipeline", "runs"), {
      withFileTypes: true,
    });
    ids = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    ids = [...previousRuns.values()]
      .filter((run) => run.workspaceRoot === workspaceRoot)
      .map((run) => run.id);
  }
  return ids.flatMap((id) => {
    try {
      validateRunId(id);
    } catch {
      return [];
    }
    return [unreadableRun(project, workspaceRoot, id)];
  });
}

async function discoverRunSummaries(
  project: OperatorProject,
  previous?: CatalogSnapshot,
): Promise<CatalogSnapshot> {
  const projectRoot = await realpath(project.root);
  const { roots, failed } = await registeredWorktreesAsync(projectRoot, previous);
  const previousRuns = new Map(
    (previous?.runs ?? []).map((run) => [`${run.workspaceRoot}\0${run.id}`, run]),
  );
  const groups = await mapWithConcurrency(roots, 8, async (workspaceRoot) => {
    try {
      return await workspaceRunSummaries(
        project,
        workspaceRoot,
        projectRoot,
        previousRuns,
        previous?.signatures ?? new Map(),
      );
    } catch (error) {
      reportUnreadable(workspaceRoot, error);
      return {
        runs: await unreadableWorkspaceRuns(project, workspaceRoot, previousRuns),
        signatures: new Map<string, string>(),
      };
    }
  });
  const found = new Map<string, InternalRun>();
  const signatures = new Map<string, string>();
  for (const group of groups) {
    for (const run of group.runs) if (!found.has(run.id)) found.set(run.id, run);
    for (const [key, signature] of group.signatures) signatures.set(key, signature);
  }
  return {
    runs: [...found.values()].sort(compareRunKeys),
    signatures,
    worktreeRoots: roots,
    worktreesFailed: failed,
  };
}

/**
 * The row of a run in a guarded write phase. Its state must not be read now, so it shows the last
 * summary read before the phase, and null where there is none.
 */
function guardedWorkspaceRun(
  project: OperatorProject,
  workspaceRoot: string,
  lastKnown: (runId: string) => InternalRun | undefined,
): InternalRun | null {
  const guard = inspectRuntimeStateGuard(workspaceRoot) as {
    found: boolean;
    ownerActive?: boolean;
    runId?: string;
    phase?: string;
    createdAt?: string;
  };
  if (!guard.found) return null;
  if (!guard.ownerActive) {
    ensureRuntimeStateReadable(workspaceRoot, { expectedRunId: guard.runId });
    return null;
  }
  const id = guard.runId ?? "guarded-run";
  const last = lastKnown(id);
  return {
    task: null,
    stop_requested: null,
    branch: null,
    workspace_mode: null,
    started_at: null,
    phase_order: [],
    completed_gates: [],
    gates: null,
    evidence: { present: null },
    resources: { input: null, output: null, cost: null, agent_calls: null },
    ...last,
    id,
    project_id: project.id,
    status: "phase-active",
    needs_human_decision: false,
    current_phase: guard.phase ?? last?.current_phase ?? null,
    workspace_label: basename(workspaceRoot),
    updated_at: guard.createdAt ?? last?.updated_at ?? null,
    runtime_active: true,
    guarded: true,
    checkpoints: [],
    workspaceRoot,
  } as unknown as InternalRun;
}

/** Detail projection is performed only after discovery and pagination. */
export function projectRunDetails(project: OperatorProject, run: InternalRun): InternalRun {
  const guarded = () =>
    guardedWorkspaceRun(project, run.workspaceRoot, (id) => (id === run.id ? run : undefined));
  try {
    const before = guarded();
    if (before) return before;
    // A guarded summary whose guard has since cleared has no state; the next poll rediscovers it.
    if (run.guarded || !run.state) return run;
    const result = summarizeRun(project, run as DiscoveredDirectory);
    return guarded() ?? result;
  } catch (error) {
    reportUnreadable(join(run.workspaceRoot, ".pipeline", "runs", run.id), error);
    return unreadableRun(project, run.workspaceRoot, run.id);
  }
}

/** Summary plus checkpoint rows: all that resume and checkpoint decisions read beyond a summary. */
function withCheckpoints(run: InternalRun): InternalRun {
  if (run.guarded) return run;
  return { ...run, checkpoints: checkpoints(join(run.workspaceRoot, ".pipeline", "runs", run.id)) };
}

export function publicRunSummary(run: InternalRun): OperatorRun {
  const {
    workspaceRoot: _root,
    state: _state,
    graphNative: _graph,
    gatesKnown: _gates,
    ...summary
  } = run;
  return summary;
}

function gateRows(runDir: string): Array<{ phase: string; status: string; artifact_ref?: string }> {
  return PHASES.map((phase) => {
    const fileName = phase === "post-build" ? "postbuild-gate.json" : `${phase}-gate.json`;
    const gate = readJson<JsonRecord | null>(join(runDir, "gates", fileName), null);
    return {
      phase,
      status: typeof gate?.status === "string" ? gate.status : "pending",
      ...(typeof gate?.artifact_ref === "string" ? { artifact_ref: gate.artifact_ref } : {}),
    };
  });
}

function checkpoints(runDir: string): Array<JsonRecord & { status?: string }> {
  const runId = basename(runDir);
  const workspaceRoot = resolve(runDir, "../../..");
  return (listCheckpoints(runId, workspaceRoot) as JsonRecord[]).map((item) => ({
    checkpoint_id: item.checkpoint_id,
    request_key: item.request_key,
    phase: item.phase,
    purpose: item.purpose,
    status: typeof item.status === "string" ? item.status : undefined,
    message: item.message,
    requested_by: item.requested_by,
    requested_at: item.requested_at,
    decision: item.decision ?? null,
    resolved_at: item.resolved_at ?? null,
  }));
}

function projectedEvents(run: DiscoveredDirectory, runDir: string): OperatorEvent[] {
  if (!existsSync(join(runDir, "trace.jsonl"))) return [];
  try {
    return projectOperatorEvents(run.id, run.workspaceRoot) as OperatorEvent[];
  } catch {
    return [];
  }
}

function runTiming(
  request: JsonRecord,
  events: OperatorEvent[],
  runDir: string,
): { startedAt: string | null; updatedAt: string | null } {
  const startedAtValue =
    request.requested_at ??
    events[0]?.ts ??
    record(readJson<unknown>(join(runDir, "operator-control.json"), null)).updated_at ??
    null;
  const controlUpdated = record(
    readOperatorControl(basename(runDir), resolve(runDir, "../../..")),
  ).updated_at;
  const startedAt = typeof startedAtValue === "string" ? startedAtValue : null;
  return {
    startedAt,
    updatedAt:
      typeof controlUpdated === "string" ? controlUpdated : (events.at(-1)?.ts ?? startedAt),
  };
}

function runResources(progress: JsonRecord, events: OperatorEvent[]) {
  const costs = record(progress.cost_summary);
  return {
    input: typeof costs.total_tokens_in === "number" ? costs.total_tokens_in : null,
    output: typeof costs.total_tokens_out === "number" ? costs.total_tokens_out : null,
    cost: typeof costs.total_cost_usd === "number" ? costs.total_cost_usd : null,
    agent_calls: events.filter((event) => event.event === "agent_call").length,
  };
}

const BLOCK_REASON_MAX = 500;

/** Why a blocked run stopped, without secrets and local paths; null when nothing was recorded. */
function blockReason(project: OperatorProject, run: DiscoveredDirectory): string | null {
  let message: string | null;
  try {
    message = lastBlockMessage(run.id, run.workspaceRoot);
  } catch {
    return null;
  }
  if (!message) return null;
  const clean = scrubMessage(sanitizeLogText(redact(message)), [project.root, run.workspaceRoot]);
  // Tools outside the known folders are named without their location; URLs stay readable.
  const located = clean.replace(/(?<![\w<>.:/-])\/(?:[^\s/:"'`]+\/)+/gu, "<path>/");
  return located.slice(0, BLOCK_REASON_MAX) || null;
}

function summarizeRun(project: OperatorProject, run: DiscoveredDirectory): InternalRun {
  const runDir = join(run.workspaceRoot, ".pipeline", "runs", run.id);
  const request = readJson<JsonRecord>(join(runDir, "request.json"), {});
  const control = record(readOperatorControl(run.id, run.workspaceRoot));
  const progress = readJson<JsonRecord>(join(runDir, "progress.summary.json"), {});
  const events = projectedEvents(run, runDir);
  const { startedAt, updatedAt } = runTiming(request, events, runDir);
  const projectedArtifacts = events.filter((event) => event.event === "artifact_write");
  const checkpointRows = checkpoints(runDir);
  const workflow = workflowProjection(request, runDir);
  const graphNative = record(request.workflow).mode === "graph-native";
  return {
    id: run.id,
    project_id: project.id,
    ...runIdentity(request, control, events, run),
    ...runWorkspace(run),
    workspace_label: basename(run.workspaceRoot),
    started_at: startedAt,
    updated_at: updatedAt,
    runtime_active: lockOwnerAlive(join(runDir, "autonomous.lock")),
    gates: graphNative ? graphGates(request, runDir) : gateRows(runDir),
    task_full: fullTask(request, run.id),
    blocked_reason: control.status === "blocked" ? blockReason(project, run) : null,
    evidence: { present: projectedArtifacts.length },
    resources: runResources(progress, events),
    checkpoints: checkpointRows,
    workflow,
    graph_health: publicGraphHealth(run.workspaceRoot, run.id),
    workspaceRoot: run.workspaceRoot,
  };
}

function workflowProjection(request: JsonRecord, runDir: string): JsonRecord | null {
  const workflow = record(request.workflow);
  if (workflow.mode !== "graph-native") return null;
  const snapshot = record(workflow.snapshot);
  return {
    workflow_id: workflow.workflow_id,
    schema_version: snapshot.schema_version ?? request.schema_version,
    digest: workflow.digest,
    revision: workflow.revision,
    budgets: snapshot.budgets ?? {},
    instances: workflowInstances(runDir),
  };
}

function workflowInstances(runDir: string): JsonRecord[] {
  const root = join(runDir, "workflow", "attempts");
  if (!existsSync(root)) return [];
  const latest = new Map<string, JsonRecord>();
  for (const nodeEntry of readdirSync(root, { withFileTypes: true })) {
    if (!nodeEntry.isDirectory()) continue;
    collectLatestInstances(latest, join(root, nodeEntry.name));
  }
  return [...latest.values()].sort(compareInstances);
}

function collectLatestInstances(latest: Map<string, JsonRecord>, directory: string): void {
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith(".json"))) {
    const file = join(directory, name);
    const envelope = readJson<JsonRecord | null>(file, null);
    // Envelopes carry no time, but each is written once, when its attempt ends.
    addLatestInstance(latest, envelope && { ...envelope, recorded_at: fileTime(file) });
  }
}

function addLatestInstance(latest: Map<string, JsonRecord>, envelope: JsonRecord | null): void {
  if (!envelope || envelope.workflow_digest === undefined) return;
  const instanceId = String(envelope.instance_id ?? envelope.node_id ?? "");
  const prior = latest.get(instanceId);
  if (!prior || compareAttemptOrder(envelope, prior) >= 0)
    latest.set(instanceId, publicInstance(envelope, instanceId));
}

/** Orders attempts by (loop_iteration, attempt); attempts reset for every loop iteration. */
function compareAttemptOrder(left: JsonRecord, right: JsonRecord): number {
  const iteration = (value: JsonRecord): number => Number(value.loop_iteration ?? 1) || 1;
  return iteration(left) - iteration(right) || Number(left.attempt) - Number(right.attempt);
}

function publicInstance(envelope: JsonRecord, instanceId: string): JsonRecord {
  return {
    instance_id: instanceId,
    node_id: envelope.node_id,
    parent_node: nullableProperty(envelope, "parent_node"),
    item_key: nullableProperty(envelope, "item_key"),
    item_digest: nullableProperty(envelope, "item_digest"),
    status: envelope.status,
    attempt: envelope.attempt,
    loop_iteration: envelope.loop_iteration ?? 1,
    execution_tier: propertyOr(envelope, "execution_tier", "runtime"),
    selection: nullableProperty(envelope, "selection"),
    quorum: nullableProperty(envelope, "quorum"),
    convergence: nullableProperty(envelope, "convergence"),
    recorded_at: nullableProperty(envelope, "recorded_at"),
  };
}

function nullableProperty(source: JsonRecord, key: string): unknown {
  return propertyOr(source, key, null);
}

function propertyOr(source: JsonRecord, key: string, fallback: unknown): unknown {
  return source[key] ?? fallback;
}

function fileTime(pathValue: string): string | null {
  try {
    return statSync(pathValue).mtime.toISOString();
  } catch {
    return null;
  }
}

/** Oldest first; the record in the browser reads this order as the course of the run. */
function compareInstances(left: JsonRecord, right: JsonRecord): number {
  return (
    String(left.recorded_at ?? "").localeCompare(String(right.recorded_at ?? "")) ||
    String(left.instance_id).localeCompare(String(right.instance_id))
  );
}

function publicGraphHealth(workspaceRoot: string, runId: string): JsonRecord {
  const status = record(graphStatus({ projectRoot: workspaceRoot, runId }));
  const memory = graphMemoryHealth(workspaceRoot);
  return {
    ...publicGraphStatus(status),
    stale_memory: memory.stale_facts === undefined ? 0 : memory.stale_facts,
    unresolved_conflicts: graphConflicts(status, memory),
  };
}

function graphMemoryHealth(workspaceRoot: string): JsonRecord {
  try {
    return record(memoryStatus(workspaceRoot));
  } catch {
    return { stale_facts: null, unresolved_conflicts: null };
  }
}

function publicGraphStatus(status: JsonRecord): JsonRecord {
  return {
    available: status.available,
    valid: status.valid,
    node_count: status.node_count ?? 0,
    edge_count: status.edge_count ?? 0,
    stale_sources: status.stale_sources ?? 0,
  };
}

function graphConflicts(status: JsonRecord, memory: JsonRecord): number | null {
  if (memory.unresolved_conflicts === null) return null;
  return Number(status.unresolved_conflicts ?? 0) + Number(memory.unresolved_conflicts ?? 0);
}

/** The workflow's own gate nodes with the status their newest attempt recorded. */
function graphGates(
  request: JsonRecord,
  runDir: string,
): Array<{ phase: string; gate_id: string; status: string }> {
  const nodes = record(record(request.workflow).snapshot).nodes;
  return (Array.isArray(nodes) ? nodes.map(record) : []).flatMap((node) => {
    const id = node.id;
    if (node.kind !== "gate" || typeof id !== "string" || !/^[A-Za-z0-9][\w.-]*$/.test(id))
      return [];
    const directory = join(runDir, "workflow", "attempts", id);
    const latest = new Map<string, JsonRecord>();
    if (existsSync(directory)) collectLatestInstances(latest, directory);
    const newest = [...latest.values()].sort(compareAttemptOrder).at(-1);
    const status = typeof newest?.status === "string" ? newest.status : "pending";
    return [{ phase: id, gate_id: id, status }];
  });
}

/** Graph runs never advance the legacy phase state, so their position comes from node events. */
function graphIdentity(request: JsonRecord, events: OperatorEvent[], runDir: string) {
  const gates = graphGates(request, runDir);
  const node = events.findLast((event) => event.event?.startsWith("workflow_node_"));
  return {
    current_phase: node?.phase ?? "",
    phase_order: gates.map((gate) => gate.phase),
    completed_gates: gates
      .filter((gate) => gate.status === "passed")
      .map((gate) => `${gate.phase}-gate`),
  };
}

function runIdentity(
  request: JsonRecord,
  control: JsonRecord,
  events: OperatorEvent[],
  run: DiscoveredDirectory,
): JsonRecord {
  return {
    task: runTask(request, run.id),
    status: control.status,
    needs_human_decision:
      typeof control.waiting_checkpoint_id === "string" && control.waiting_checkpoint_id.length > 0,
    stop_requested: control.stop_requested === true,
    ...(record(request.workflow).mode === "graph-native"
      ? graphIdentity(request, events, join(run.workspaceRoot, ".pipeline", "runs", run.id))
      : {
          current_phase: runPhase(run, events),
          phase_order: runPhaseOrder(run),
          completed_gates: runCompletedGates(run),
        }),
    graphNative: record(request.workflow).mode === "graph-native",
    gatesKnown: run.state.run_id === run.id,
  };
}
function runTask(request: JsonRecord, runId: string): string {
  return typeof request.task === "string" ? request.task.split("\n")[0].slice(0, 240) : runId;
}
const FULL_TASK_MAX_BYTES = 32 * 1024;
function fullTask(request: JsonRecord, runId: string): string {
  if (typeof request.task !== "string") return runId;
  // Streaming decode drops a character the byte limit cut in half.
  const bytes = Buffer.from(request.task, "utf8").subarray(0, FULL_TASK_MAX_BYTES);
  return new TextDecoder().decode(bytes, { stream: true });
}
function runPhase(run: DiscoveredDirectory, events: OperatorEvent[]): string {
  return run.state.run_id === run.id
    ? (run.state.current_phase ?? "arm")
    : (events.at(-1)?.phase ?? "arm");
}
function runPhaseOrder(run: DiscoveredDirectory): string[] {
  return run.state.run_id === run.id && Array.isArray(run.state.phase_order)
    ? run.state.phase_order
    : PHASES;
}
function runCompletedGates(run: DiscoveredDirectory): string[] {
  return run.state.run_id === run.id && Array.isArray(run.state.completed_gates)
    ? run.state.completed_gates
    : [];
}
function runWorkspace(run: DiscoveredDirectory): JsonRecord {
  return {
    branch: run.state.workspace?.branch ?? "",
    workspace_mode: run.state.workspace?.mode ?? "main-repo",
    workspace_label: basename(run.workspaceRoot),
  };
}

/**
 * Mirrors the engine: graph-native runs refuse resume once completed; legacy runs may resume a
 * completed run only while gates recorded by that same run remain open.
 */
export function isResumableStatus(
  run: Pick<
    InternalRun,
    "status" | "graphNative" | "gatesKnown" | "phase_order" | "completed_gates"
  >,
): boolean {
  const status = run.status ?? "";
  if (run.graphNative && status === "completed") return false;
  if (
    ["running", "waiting", "stop-requested", "stopped", "blocked", "interrupted"].includes(status)
  )
    return true;
  return (
    status === "completed" &&
    !run.graphNative &&
    run.gatesKnown === true &&
    (run.phase_order ?? []).some((phase) => !(run.completed_gates ?? []).includes(`${phase}-gate`))
  );
}

export function publicRun(
  run: OperatorRun &
    Partial<Pick<InternalRun, "workspaceRoot" | "state" | "graphNative" | "gatesKnown">>,
  ownedRunId: string | null = null,
): OperatorRun {
  const {
    workspaceRoot: _private,
    state: _state,
    graphNative: _graph,
    gatesKnown: _gates,
    ...value
  } = run;
  const pendingCheckpoint = (run.checkpoints ?? []).some((item) => item.status === "pending");
  const deniedCheckpoint = (run.checkpoints ?? []).some((item) =>
    ["rejected", "escalated"].includes(item.status ?? ""),
  );
  return {
    ...value,
    needs_human_decision: pendingCheckpoint || run.needs_human_decision === true,
    controls: {
      // A write phase tolerates exactly one outside change: a recorded stop request.
      stop: ["running", "waiting", "phase-active"].includes(run.status ?? ""),
      interrupt: run.status !== "unreadable" && run.id === ownedRunId,
      resume:
        !run.guarded &&
        !run.runtime_active &&
        !pendingCheckpoint &&
        !deniedCheckpoint &&
        isResumableStatus(run),
      cleanup:
        !run.guarded &&
        !run.runtime_active &&
        run.workspace_mode === "git-worktree" &&
        ["stopped", "blocked", "interrupted", "completed"].includes(run.status ?? ""),
    },
  };
}

export function paginatedEvents(
  run: InternalRun,
  { after = 0, limit = 100 }: EventPageOptions = {},
): { events: OperatorEvent[]; next_after: number; has_more: boolean } {
  if (run.guarded) {
    throw Object.assign(
      new Error(`run ${run.id} is in guarded phase ${run.current_phase}; events are unavailable`),
      { status: 409, code: "E_PIPELINE_PHASE_ACTIVE" },
    );
  }
  return readOperatorEventsAfter(run.id, run.workspaceRoot, { after, limit }) as {
    events: OperatorEvent[];
    next_after: number;
    has_more: boolean;
  };
}
