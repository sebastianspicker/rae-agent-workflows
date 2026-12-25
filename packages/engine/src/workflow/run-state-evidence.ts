/** Detects changes to durable run evidence while a read-only provider node runs. */
import { existsSync, readdirSync, readFileSync, lstatSync } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";
import { writeExclusiveFileAtomic } from "../primitives/atomic-file.js";
import { sameJson, sha256, validateConcurrentControl } from "../run/autonomous-git.js";

/** Content digests of attempts and opened checkpoints this process wrote, by absolute path. */
const written = new Map<string, string>();

/** Parallel nodes finish, and may open a checkpoint, while another node still runs. */
export function noteWrittenEvidence(pathValue: string): void {
  written.set(pathValue, fingerprint(pathValue));
}

export interface RunStateEvidence {
  /** Files that nothing changes during a run. */
  fixed: Map<string, string>;
  attempts: Map<string, string>;
  checkpoints: Map<string, string>;
  control: string | null;
}

const FIXED = ["request.json", "workflow/snapshot.json", "workflow/payload-contracts.json"];

function fingerprint(pathValue: string): string {
  try {
    const stat = lstatSync(pathValue);
    return stat.isFile() ? `file:${sha256(readFileSync(pathValue))}` : `other:${stat.mode}`;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
    throw error;
  }
}

function files(runDir: string, ref: string): Map<string, string> {
  const result = new Map<string, string>();
  const visit = (directory: string): void => {
    if (!existsSync(resolve(runDir, directory))) return;
    for (const entry of readdirSync(resolve(runDir, directory), { withFileTypes: true })) {
      const child = `${directory}/${entry.name}`;
      if (entry.isDirectory()) visit(child);
      else if (entry.name.endsWith(".json")) result.set(child, fingerprint(resolve(runDir, child)));
    }
  };
  visit(ref);
  return result;
}

export function runStateEvidence(runDir: string): RunStateEvidence {
  const control = resolve(runDir, "operator-control.json");
  return {
    fixed: new Map(FIXED.map((ref) => [ref, fingerprint(resolve(runDir, ref))])),
    attempts: files(runDir, "workflow/attempts"),
    checkpoints: files(runDir, "checkpoints"),
    control: existsSync(control) ? readFileSync(control, "utf8") : null,
  };
}

function jsonRecord(text: string | null): Record<string, unknown> {
  const value: unknown = text === null ? {} : JSON.parse(text);
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The pending checkpoint that a decided one came from, in the form in which it was written. */
function undecided(pathValue: string): string | null {
  try {
    const { decision, resolved_at: _at, ...rest } = jsonRecord(readFileSync(pathValue, "utf8"));
    const outcome = (decision as Record<string, unknown> | undefined)?.outcome;
    if (!outcome || rest.status !== outcome) return null;
    return `file:${sha256(`${JSON.stringify({ ...rest, status: "pending" }, null, 2)}\n`)}`;
  } catch {
    return null;
  }
}

function controlChanged(
  before: string | null,
  after: string | null,
  runId: string,
  opened: ReadonlySet<string>,
): boolean {
  if (before === after) return false;
  try {
    const initial = { schema_version: "1.0.0", run_id: runId, ...jsonRecord(before) };
    const { waiting_checkpoint_id: waitingFor = null, ...current } = jsonRecord(after);
    const { waiting_checkpoint_id: waitedFor = null, ...previous } = initial as Record<
      string,
      unknown
    >;
    // Opening a checkpoint sets "waiting"; its answer sets "running" or "blocked".
    const answered =
      opened.size > 0 && ["waiting", "running", "blocked"].includes(String(current.status));
    if (answered && (waitingFor === null || opened.has(String(waitingFor)))) {
      const changing = new Set(["status", "stop_requested", "stop_requested_at", "updated_at"]);
      const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);
      return [...keys].some((key) => !changing.has(key) && !sameJson(previous[key], current[key]));
    }
    if (waitingFor !== waitedFor && !opened.has(String(waitingFor))) return true;
    validateConcurrentControl(previous, current, runId);
    return false;
  } catch {
    return true;
  }
}

/**
 * Names the run evidence that changed since `before`. Allowed are attempts and checkpoints that
 * this process wrote, the answer to such a checkpoint, and a recorded stop request.
 */
export function changedRunState(runDir: string, runId: string, before: RunStateEvidence): string[] {
  const after = runStateEvidence(runDir);
  const changed: string[] = [];
  for (const [ref, value] of before.fixed) if (after.fixed.get(ref) !== value) changed.push(ref);
  const own = [...written.keys()]
    .filter((pathValue) => pathValue.startsWith(`${runDir}${sep}`))
    .map((pathValue) => relative(runDir, pathValue).replaceAll("\\", "/"));
  const expected = (ref: string, known: Map<string, string>) =>
    known.get(ref) ?? written.get(resolve(runDir, ref));
  const opened = new Set<string>();
  for (const ref of new Set([
    ...before.attempts.keys(),
    ...after.attempts.keys(),
    ...own.filter((ref) => ref.startsWith("workflow/attempts/")),
  ]))
    if (after.attempts.get(ref) !== expected(ref, before.attempts)) changed.push(ref);
  for (const ref of new Set([
    ...before.checkpoints.keys(),
    ...after.checkpoints.keys(),
    ...own.filter((ref) => ref.startsWith("checkpoints/")),
  ])) {
    const pending = written.get(resolve(runDir, ref));
    if (pending !== undefined) opened.add(basename(ref, ".json"));
    const current = after.checkpoints.get(ref);
    if (current === expected(ref, before.checkpoints)) continue;
    if (pending === undefined || undecided(resolve(runDir, ref)) !== pending) changed.push(ref);
  }
  if (controlChanged(before.control, after.control, runId, opened))
    changed.push("operator-control.json");
  return changed.sort();
}

const BREACH = "workflow/run-state-breach.json";

/** Kept outside the attempts, because a forged attempt could stand in for a failed one. */
export function recordRunStateBreach(runDir: string, nodeId: string, changed: string[]): void {
  try {
    writeExclusiveFileAtomic(
      resolve(runDir, BREACH),
      `${JSON.stringify({ node_id: nodeId, changed, recorded_at: new Date().toISOString() }, null, 2)}\n`,
    );
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
}

export function assertNoRunStateBreach(runDir: string): void {
  if (existsSync(resolve(runDir, BREACH)))
    throw new Error(
      `run evidence was changed while a read-only node ran, so this run cannot continue; see ${BREACH} in the run directory and start a new run`,
    );
}
