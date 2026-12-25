/** Stores append-only workflow revisions and activation decisions beside Git metadata. */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, resolve } from "node:path";
import { loadWorkflow, validateWorkflow, workflowDigest } from "./workflow-contract.js";
import { workflowsRoot } from "../primitives/installation-paths.js";
import { registeredWorktreeRoots } from "../primitives/git-worktrees.js";
import { acquireExclusiveLock, lockOwnerAlive } from "../primitives/stale-lock.js";
import { readOperatorControl } from "../run/operator-control.js";
import type { WorkflowContract } from "./workflow-contract.js";

export const DEFAULT_WORKFLOW_PATH = resolve(workflowsRoot, "graph-native-default.workflow.json");
const SAFE_ID = /^[a-z][a-z0-9-]{2,63}$/;
const MAX_REGISTRY_FILE_BYTES = 512 * 1024;

interface HttpError extends Error {
  status: number;
}
interface WorkflowRevisionRecord extends Record<string, unknown> {
  schema_version: string;
  workflow_id: string;
  revision: number;
  digest: string;
  actor: string;
  rationale: string;
  created_at: string;
  workflow: WorkflowContract;
}
interface ActivationRecord extends Record<string, unknown> {
  workflow_id: string;
  revision: number;
  digest: string;
}
interface AttributionBody extends Record<string, unknown> {
  actor: string;
  rationale: string;
}
interface DraftBody extends Partial<AttributionBody> {
  workflow?: unknown;
  expected_revision?: number;
}
interface ActivateBody extends Partial<AttributionBody> {
  digest?: string;
}
interface DiffRecord {
  path: string;
  before: unknown;
  after: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function httpError(message: string, status = 400): HttpError {
  return Object.assign(new Error(message), { status }) as HttpError;
}

function gitCommonDirectory(projectRoot: string): string {
  const result = spawnSync(
    "git",
    ["-C", realpathSync(projectRoot), "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (result.status !== 0) throw new Error(`cannot resolve Git common directory: ${result.stderr}`);
  return realpathSync(result.stdout.trim());
}

function registeredWorktrees(projectRoot: string): string[] {
  const root = realpathSync(projectRoot);
  return registeredWorktreeRoots(root) ?? [root];
}

function assertNoActiveRun(projectRoot: string): void {
  for (const worktree of registeredWorktrees(projectRoot)) {
    const statePath = resolve(worktree, ".pipeline", "pipeline-state.json");
    if (!existsSync(statePath)) continue;
    let runId: unknown;
    try {
      const state: unknown = JSON.parse(readFileSync(statePath, "utf8"));
      runId = isRecord(state) ? state.run_id : undefined;
    } catch {
      throw httpError("workflow revisions are immutable while run state is unreadable", 409);
    }
    if (typeof runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) continue;
    // A lock on another host, or one that cannot be read, counts as alive.
    if (lockOwnerAlive(resolve(worktree, ".pipeline", "runs", runId, "autonomous.lock")))
      throw httpError("workflow revisions are immutable while a run is active", 409);
    let status: unknown;
    try {
      status = readOperatorControl(runId, worktree).status;
    } catch {
      throw httpError("workflow revisions are immutable while run state is unreadable", 409);
    }
    if (status === "waiting")
      throw httpError(
        `workflow revisions are immutable while run ${runId} is waiting; decide or stop it first`,
        409,
      );
  }
}

function ensureOwnerDirectory(pathValue: string): void {
  mkdirSync(pathValue, { recursive: true, mode: 0o700 });
  const stat = lstatSync(pathValue);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw httpError("registry path is unsafe", 409);
  chmodSync(pathValue, 0o700);
}

function assertSafeFile(pathValue: string): void {
  const stat = lstatSync(pathValue);
  if (!stat.isFile() || stat.isSymbolicLink()) throw httpError("registry file is unsafe", 409);
  if (stat.size > MAX_REGISTRY_FILE_BYTES) throw httpError("registry file exceeds size limit", 413);
}

function readJson(pathValue: string): Record<string, unknown> {
  assertSafeFile(pathValue);
  const value: unknown = JSON.parse(readFileSync(pathValue, "utf8"));
  if (!isRecord(value)) throw httpError("registry record is not a JSON object", 409);
  return value;
}

function atomicJson(pathValue: string, value: unknown): void {
  const temporary = resolve(
    resolve(pathValue, ".."),
    `.${basename(pathValue)}.${process.pid}.${Date.now()}.tmp`,
  );
  const body = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(body) > MAX_REGISTRY_FILE_BYTES)
    throw httpError("registry file exceeds size limit", 413);
  writeFileSync(temporary, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
  renameSync(temporary, pathValue);
  chmodSync(pathValue, 0o600);
}

function withLock<T>(root: string, action: () => T): T {
  // A lock whose recorded owner is dead is retired; a live owner's lock is never replaced.
  let lock: ReturnType<typeof acquireExclusiveLock>;
  try {
    lock = acquireExclusiveLock(resolve(root, ".registry.lock"));
  } catch (error) {
    // A lock held on another host throws a plain Error (no errno code).
    if (error instanceof Error && !("code" in error)) {
      throw httpError(`workflow registry is busy: ${error.message}`, 409);
    }
    throw error;
  }
  if (!lock) throw httpError("workflow registry is busy", 409);
  try {
    return action();
  } finally {
    lock.release();
  }
}

function workflowDirectory(root: string, workflowId: string): string {
  if (!SAFE_ID.test(workflowId ?? "")) throw httpError("invalid workflow id");
  return resolve(root, "workflows", workflowId);
}

function revisionName(revision: unknown): string {
  const number = Number(revision);
  if (!Number.isSafeInteger(number) || number < 1) throw httpError("invalid workflow revision");
  return `${String(number).padStart(6, "0")}.json`;
}

function revisionRecords(root: string, workflowId: string): WorkflowRevisionRecord[] {
  const revisions = resolve(workflowDirectory(root, workflowId), "revisions");
  if (!existsSync(revisions)) return [];
  const stat = lstatSync(revisions);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw httpError("revision directory is unsafe", 409);
  return readdirSync(revisions)
    .filter((name) => /^\d{6}\.json$/.test(name))
    .sort()
    .map((name) => readJson(resolve(revisions, name)) as WorkflowRevisionRecord);
}

function activationRecords(root: string): ActivationRecord[] {
  const pathValue = resolve(root, "activations.jsonl");
  if (!existsSync(pathValue)) return [];
  assertSafeFile(pathValue);
  return readFileSync(pathValue, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ActivationRecord);
}

function appendActivation(root: string, record: ActivationRecord): void {
  const records = activationRecords(root);
  atomicJsonLines(resolve(root, "activations.jsonl"), [...records, record]);
}

function atomicJsonLines(pathValue: string, records: readonly unknown[]): void {
  const temporary = resolve(resolve(pathValue, ".."), `.${basename(pathValue)}.${process.pid}.tmp`);
  const body = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  if (Buffer.byteLength(body) > MAX_REGISTRY_FILE_BYTES)
    throw httpError("activation history exceeds size limit", 413);
  writeFileSync(temporary, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
  renameSync(temporary, pathValue);
  chmodSync(pathValue, 0o600);
}

function requireAttribution(body: Partial<AttributionBody>): asserts body is AttributionBody {
  for (const key of ["actor", "rationale"]) {
    if (typeof body?.[key] !== "string" || !body[key].trim() || body[key].length > 4096) {
      throw httpError(`${key} is required and must not exceed 4096 characters`);
    }
  }
}

function diffValues(left: unknown, right: unknown, path = ""): DiffRecord[] {
  if (JSON.stringify(left) === JSON.stringify(right)) return [];
  if (!left || !right || typeof left !== "object" || typeof right !== "object") {
    return [{ path: path || "/", before: left, after: right }];
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
  return [...keys]
    .sort()
    .flatMap((key) => diffValues(leftRecord[key], rightRecord[key], `${path}/${key}`));
}

/**
 * Opens the registry without touching disk: directories and the seeded default
 * revision are created on the first write (draft or activate), so reads never
 * write into the repository's git directory.
 */
export function createWorkflowRegistry(projectRoot: string) {
  const root = resolve(gitCommonDirectory(projectRoot), "rae-workflows", "v2");
  const defaultSnapshot = loadWorkflow(DEFAULT_WORKFLOW_PATH);
  const defaultWorkflowId = defaultSnapshot.workflow.workflow_id;
  const defaultRecord: WorkflowRevisionRecord = {
    schema_version: defaultSnapshot.workflow.schema_version,
    workflow_id: defaultWorkflowId,
    revision: defaultSnapshot.workflow.revision,
    digest: defaultSnapshot.digest,
    actor: "repository",
    rationale: "Committed graph-native default workflow",
    created_at: new Date(0).toISOString(),
    workflow: defaultSnapshot.workflow,
  };

  /** Creates the registry directories and writes the default revision when missing. */
  function ensureSeeded(): void {
    ensureOwnerDirectory(root);
    ensureOwnerDirectory(resolve(root, "workflows"));
    const defaultDirectory = workflowDirectory(root, defaultWorkflowId);
    const defaultRevisionDirectory = resolve(defaultDirectory, "revisions");
    ensureOwnerDirectory(defaultDirectory);
    ensureOwnerDirectory(defaultRevisionDirectory);
    const defaultRevisionPath = resolve(
      defaultRevisionDirectory,
      revisionName(defaultSnapshot.workflow.revision),
    );
    if (!existsSync(defaultRevisionPath)) atomicJson(defaultRevisionPath, defaultRecord);
  }

  /** Stored revisions; the default workflow also reads as its committed revision until that file is written. */
  function records(workflowId: string): WorkflowRevisionRecord[] {
    const stored = revisionRecords(root, workflowId);
    if (workflowId !== defaultWorkflowId) return stored;
    if (stored.some((entry) => entry.revision === defaultRecord.revision)) return stored;
    return [...stored, defaultRecord].sort((left, right) => left.revision - right.revision);
  }

  function list(): Array<Record<string, unknown>> {
    const ids = new Set([defaultSnapshot.workflow.workflow_id]);
    const workflows = resolve(root, "workflows");
    for (const name of existsSync(workflows) ? readdirSync(workflows) : [])
      if (SAFE_ID.test(name)) ids.add(name);
    const activations = activationRecords(root);
    const active = activations.at(-1) ?? null;
    return [...ids].sort().map((workflowId) => {
      const revisions = records(workflowId);
      const latest = revisions.at(-1);
      return {
        workflow_id: workflowId,
        latest_revision:
          latest?.revision ?? (workflowId === defaultSnapshot.workflow.workflow_id ? 1 : null),
        latest_digest:
          latest?.digest ??
          (workflowId === defaultSnapshot.workflow.workflow_id ? defaultSnapshot.digest : null),
        active: active?.workflow_id === workflowId,
      };
    });
  }

  function show(workflowId: string): {
    workflow_id: string;
    active: ActivationRecord | null;
    revisions: WorkflowRevisionRecord[];
    workflow: WorkflowContract;
    digest: string;
    activation_history: ActivationRecord[];
  } {
    const revisions = records(workflowId);
    const fallback = workflowId === defaultSnapshot.workflow.workflow_id ? defaultSnapshot : null;
    if (!fallback && revisions.length === 0) throw httpError("workflow not found", 404);
    const latest = revisions.at(-1);
    return {
      workflow_id: workflowId,
      active: activationRecords(root).at(-1) ?? null,
      revisions,
      workflow: latest ? latest.workflow : (fallback?.workflow as WorkflowContract),
      digest: latest ? latest.digest : (fallback?.digest as string),
      activation_history: activationRecords(root).filter(
        (entry) => entry.workflow_id === workflowId,
      ),
    };
  }

  function draft(workflowId: string, body: DraftBody): WorkflowRevisionRecord {
    requireAttribution(body);
    if (!body.workflow || typeof body.workflow !== "object")
      throw httpError("workflow is required");
    const workflow = validateWorkflow(body.workflow);
    if (workflow.workflow_id !== workflowId)
      throw httpError("workflow id does not match request path");
    assertNoActiveRun(projectRoot);
    const checkDraft = (): void => {
      const currentRevision = records(workflowId).at(-1)?.revision ?? 0;
      if (Number(body.expected_revision ?? currentRevision) !== currentRevision) {
        throw httpError("workflow revision conflict", 409);
      }
      if (workflow.revision !== currentRevision + 1) {
        throw httpError(`workflow revision must be ${currentRevision + 1}`, 409);
      }
    };
    // Validate before seeding so a rejected request writes nothing; repeat under the lock.
    checkDraft();
    ensureSeeded();
    return withLock(root, () => {
      checkDraft();
      const directory = workflowDirectory(root, workflowId);
      const revisionDir = resolve(directory, "revisions");
      ensureOwnerDirectory(directory);
      ensureOwnerDirectory(revisionDir);
      const record: WorkflowRevisionRecord = {
        schema_version: workflow.schema_version,
        workflow_id: workflowId,
        revision: workflow.revision,
        digest: workflowDigest(workflow),
        actor: body.actor.trim(),
        rationale: body.rationale.trim(),
        created_at: new Date().toISOString(),
        workflow,
      };
      atomicJson(resolve(revisionDir, revisionName(workflow.revision)), record);
      return record;
    });
  }

  function validateRevision(workflowId: string, revision: unknown): Record<string, unknown> {
    const record = records(workflowId).find((entry) => entry.revision === Number(revision));
    if (!record) throw httpError("workflow revision not found", 404);
    const workflow = validateWorkflow(record.workflow);
    const digest = workflowDigest(workflow);
    if (digest !== record.digest) throw httpError("workflow revision digest mismatch", 409);
    return {
      valid: true,
      workflow_id: workflowId,
      revision: record.revision,
      digest,
      workflow_schema_version: workflow.schema_version,
    };
  }

  function diff(
    workflowId: string,
    query: { from?: number; to?: number } = {},
  ): Record<string, unknown> {
    const revisions = records(workflowId);
    const left = revisions.find(
      (entry) => entry.revision === Number(query.from ?? revisions.at(-2)?.revision),
    );
    const right = revisions.find(
      (entry) => entry.revision === Number(query.to ?? revisions.at(-1)?.revision),
    );
    if (!left || !right) throw httpError("both diff revisions must exist", 404);
    return {
      from: left.revision,
      to: right.revision,
      changes: diffValues(left.workflow, right.workflow),
    };
  }

  function activate(workflowId: string, revision: unknown, body: ActivateBody): ActivationRecord {
    requireAttribution(body);
    assertNoActiveRun(projectRoot);
    const checked = (): Record<string, unknown> => {
      const validation = validateRevision(workflowId, revision);
      if (body.digest !== validation.digest)
        throw httpError("typed digest confirmation does not match", 409);
      return validation;
    };
    // Validate before seeding so a rejected request writes nothing; repeat under the lock.
    checked();
    ensureSeeded();
    return withLock(root, () => {
      const validation = checked();
      const record: ActivationRecord = {
        schema_version: validation.workflow_schema_version,
        decision: "activated",
        workflow_id: workflowId,
        revision: validation.revision as number,
        digest: validation.digest as string,
        actor: body.actor.trim(),
        rationale: body.rationale.trim(),
        activated_at: new Date().toISOString(),
      };
      appendActivation(root, record);
      atomicJson(resolve(root, "active.json"), record);
      return record;
    });
  }

  return Object.freeze({ list, show, draft, validate: validateRevision, diff, activate, root });
}

export function resolveActivatedWorkflow(projectRoot: string): {
  workflow: WorkflowContract;
  digest: string;
  source: string;
} | null {
  const registry = createWorkflowRegistry(projectRoot);
  const activePath = resolve(registry.root, "active.json");
  if (!existsSync(activePath)) return null;
  const active = readJson(activePath);
  const workflowId = active.workflow_id;
  const activeRevision = active.revision;
  const activeDigest = active.digest;
  if (
    typeof workflowId !== "string" ||
    typeof activeRevision !== "number" ||
    typeof activeDigest !== "string"
  ) {
    throw new Error("active workflow registry record is invalid");
  }
  const shown = registry.show(workflowId);
  const revision = shown.revisions.find((entry) => entry.revision === activeRevision);
  if (!revision || revision.digest !== activeDigest)
    throw new Error("active workflow registry record is inconsistent");
  return {
    workflow: validateWorkflow(revision.workflow),
    digest: activeDigest,
    source: activePath,
  };
}
