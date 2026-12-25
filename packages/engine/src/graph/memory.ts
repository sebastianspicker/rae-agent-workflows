/** Persists, curates, and retrieves repository-isolated graph memory. */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  GRAPH_PROJECTOR,
  atomicWrite,
  canonicalJson,
  contained,
  credentialLike,
  graphContractValidators,
  graphRepositoryIdentity,
  jsonl,
  readJson,
  safeRegularFile,
  sha256,
} from "./core.js";
import { registeredWorktreeRoots } from "../primitives/git-worktrees.js";
import { acquireExclusiveLock } from "../primitives/stale-lock.js";
import { loadGraph, readJsonl, sourceCurrent, tokens } from "./query.js";
import type { GraphGraphNode } from "@rae/contracts";

interface MemoryPaths {
  root: string;
  repositoryId: string;
  facts: string;
  candidates: string;
  decisions: string;
  sources: string;
  lock: string;
}
/** Source files waiting to be written, keyed by digest. */
type PendingSources = Map<string, string>;
interface MemoryContextPaths extends MemoryPaths {
  projectRoot: string;
}
interface MemoryNode extends Record<string, unknown> {
  logical_id: string;
  kind: string;
  attributes: Record<string, unknown>;
  source_ref: string;
  source_digest: string;
  version_id: string;
  repository_id: string;
  trust_class: string;
  transaction_time: string;
}
interface MemoryDecision extends Record<string, unknown> {
  decision_id: string;
  candidate_id: string;
  decision: string;
  actor: string;
  rationale: string;
  source_ref: string;
  source_digest: string;
  recorded_at: string;
}

function memoryPaths(projectRoot: string): MemoryPaths {
  const { commonDir, repositoryId } = graphRepositoryIdentity(projectRoot);
  const root = resolve(commonDir, "rae-memory", "v1");
  return {
    root,
    repositoryId,
    facts: resolve(root, "facts.jsonl"),
    candidates: resolve(root, "candidates.jsonl"),
    decisions: resolve(root, "decisions.jsonl"),
    sources: resolve(root, "sources"),
    lock: resolve(root, "memory.lock"),
  };
}

function memoryRecord(node: GraphGraphNode, sources: PendingSources): MemoryNode {
  const evidence = canonicalJson({
    logical_id: node.logical_id,
    kind: node.kind,
    attributes: node.attributes,
    original_source_ref: node.source_ref,
    original_source_digest: node.source_digest,
  });
  const sourceBody = `${evidence}\n`;
  const digest = sha256(sourceBody);
  sources.set(digest, sourceBody);
  return {
    ...node,
    graph_family: "memory",
    source_ref: `memory:sources/${digest}.json`,
    source_digest: digest,
    version_id: sha256(`${node.kind}\0${node.logical_id}\0${digest}`),
    attributes: {
      ...node.attributes,
      original_source_ref: node.source_ref,
      original_source_digest: node.source_digest,
    },
  } as MemoryNode;
}

function memorySourceCurrent(paths: MemoryContextPaths, item: MemoryNode): boolean {
  if (!item.source_ref.startsWith("memory:sources/")) return sourceCurrent(paths.projectRoot, item);
  const name = item.source_ref.slice("memory:sources/".length);
  const path = resolve(paths.sources, name);
  try {
    return contained(path, paths.root) && sha256(readFileSync(path)) === item.source_digest;
  } catch {
    return false;
  }
}

const LOCK_WAIT_MS = 5_000;
const LOCK_RETRY_MS = 50;

function withMemoryLock<T>(paths: MemoryPaths, operation: () => T): T {
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  // The shared lock writes its owner record atomically, so a half-created lock never looks stale.
  const deadline = Date.now() + LOCK_WAIT_MS;
  let lock = acquireExclusiveLock(paths.lock);
  while (!lock && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
    lock = acquireExclusiveLock(paths.lock);
  }
  if (!lock) throw new Error("graph memory is locked by another process");
  try {
    return operation();
  } finally {
    lock.release();
  }
}

function appendJsonl(path: string, records: readonly unknown[]): void {
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  atomicWrite(path, `${existing}${jsonl(records)}`);
}

export function recordRunMemory({
  projectRoot,
  runId,
}: {
  projectRoot: string;
  runId: string;
}): Record<string, unknown> {
  const paths = { ...memoryPaths(projectRoot), projectRoot };
  return withMemoryLock(paths, () => {
    const existing = deduplicatedByVersion(readJsonl<MemoryNode>(paths.facts));
    const candidates = new Map(
      readJsonl<MemoryNode>(paths.candidates).map((item) => [item.version_id, item]),
    );
    const decisions = readJsonl<MemoryDecision>(paths.decisions);
    const sources: PendingSources = new Map();
    importRunMemory(paths, runId, existing, candidates, decisions, sources);
    writeMemoryRecords(paths, existing, candidates, decisions, sources);
    return memoryStatus(projectRoot);
  });
}

/** Folds one completed run into the in-memory records; nothing is written. */
function importRunMemory(
  paths: MemoryContextPaths,
  runId: string,
  existing: MemoryNode[],
  candidates: Map<string, MemoryNode>,
  decisions: MemoryDecision[],
  sources: PendingSources,
): void {
  validateCompletedMemoryRun(resolve(paths.projectRoot, ".pipeline", "runs", runId));
  const graph = loadGraph(paths.projectRoot, runId);
  invalidateStaleFacts(paths, existing, decisions, sources);
  recordMemoryNodes(graph.nodes, paths.projectRoot, existing, candidates, decisions, sources);
}

function runCompleted(runDir: string): boolean {
  const controlPath = resolve(runDir, "operator-control.json");
  const tracePath = resolve(runDir, "trace.jsonl");
  const completedControl = existsSync(controlPath) && readJson(controlPath).status === "completed";
  const completedTrace =
    existsSync(tracePath) && readFileSync(tracePath, "utf8").includes('"event":"run_completed"');
  return completedControl && completedTrace;
}

function validateCompletedMemoryRun(runDir: string): void {
  if (!runCompleted(runDir))
    throw new Error("graph memory imports only completed runs with durable completion evidence");
}

function invalidateStaleFacts(
  paths: MemoryContextPaths,
  existing: MemoryNode[],
  decisions: MemoryDecision[],
  sources: PendingSources,
): void {
  for (const prior of existing) {
    // A fact citing a repository file may only be stale in this checkout, so retrieval checks it
    // at read time and nothing permanent is recorded.
    if (
      !prior.source_ref.startsWith("memory:") ||
      sources.has(prior.source_digest) ||
      memorySourceCurrent(paths, prior) ||
      hasDecision(decisions, prior.version_id, "invalidated")
    )
      continue;
    const recordedAt = new Date().toISOString();
    decisions.push({
      schema_version: "1.0.0",
      decision_id: sha256(`${prior.version_id}\0invalidated\0${recordedAt}`),
      candidate_id: prior.version_id,
      decision: "invalidated",
      actor: GRAPH_PROJECTOR,
      rationale: "cached source digest no longer resolves",
      source_ref: prior.source_ref,
      source_digest: prior.source_digest,
      recorded_at: recordedAt,
    });
  }
}

function recordMemoryNodes(
  nodes: readonly GraphGraphNode[],
  projectRoot: string,
  existing: MemoryNode[],
  candidates: Map<string, MemoryNode>,
  decisions: MemoryDecision[],
  sources: PendingSources,
): void {
  for (const node of nodes) {
    const fact = memoryFact(node);
    if (!fact && node.trust_class !== "model-proposed") continue;
    if (!sourceCurrent(projectRoot, node)) continue;
    const storedNode = memoryRecord(node, sources);
    if (fact) recordMemoryFact(storedNode, existing, decisions);
    else candidates.set(storedNode.version_id, { ...storedNode, trust_class: "untrusted" });
  }
}

function memoryFact(node: GraphGraphNode): boolean {
  return (
    ["GateDecision", "CheckpointDecision", "CommandExecution", "ProjectSnapshot"].includes(
      node.kind,
    ) && ["authoritative", "verified-derived"].includes(node.trust_class)
  );
}

function recordMemoryFact(
  storedNode: MemoryNode,
  existing: MemoryNode[],
  decisions: MemoryDecision[],
): void {
  const index = existing.findIndex((item) => item.version_id === storedNode.version_id);
  // Re-importing a stored version is not news and must not supersede anything.
  if (index !== -1) {
    existing[index] = storedNode;
    return;
  }
  for (const prior of existing) {
    if (prior.logical_id !== storedNode.logical_id) continue;
    const reverse = supersededDecision(storedNode, prior).decision_id;
    if (
      !hasDecision(decisions, prior.version_id, "superseded") &&
      !decisions.some((item) => item.decision_id === reverse)
    )
      decisions.push(supersededDecision(prior, storedNode));
  }
  existing.push(storedNode);
}

export function deduplicatedByVersion(records: readonly MemoryNode[]): MemoryNode[] {
  // Map keeps first-insertion order while a later duplicate replaces the value.
  const unique = new Map<string, MemoryNode>();
  for (const record of records) unique.set(record.version_id, record);
  return [...unique.values()];
}

function hasDecision(
  decisions: readonly MemoryDecision[],
  candidateId: string,
  decision: string,
): boolean {
  return decisions.some((item) => item.candidate_id === candidateId && item.decision === decision);
}

function supersededDecision(prior: MemoryNode, storedNode: MemoryNode): MemoryDecision {
  return {
    schema_version: "1.0.0",
    decision_id: sha256(`${prior.version_id}\0superseded\0${storedNode.version_id}`),
    candidate_id: prior.version_id,
    decision: "superseded",
    actor: GRAPH_PROJECTOR,
    rationale: `superseded by ${storedNode.version_id}`,
    source_ref: storedNode.source_ref,
    source_digest: storedNode.source_digest,
    recorded_at: storedNode.transaction_time,
  };
}

function writeMemoryRecords(
  paths: MemoryPaths,
  existing: MemoryNode[],
  candidates: Map<string, MemoryNode>,
  decisions: MemoryDecision[],
  sources: PendingSources,
): void {
  for (const [digest, body] of sources) atomicWrite(resolve(paths.sources, `${digest}.json`), body);
  atomicWrite(paths.facts, jsonl(sortedByVersion(existing)));
  atomicWrite(paths.candidates, jsonl(sortedByVersion(candidates)));
  atomicWrite(paths.decisions, jsonl(validatedDecisions(decisions)));
}

function sortedByVersion(
  records: readonly MemoryNode[] | ReadonlyMap<string, MemoryNode>,
): MemoryNode[] {
  const items = Array.isArray(records) ? records : records.values();
  return [...items].sort((a, b) => a.version_id.localeCompare(b.version_id));
}

function validatedDecisions(decisions: readonly MemoryDecision[]): MemoryDecision[] {
  return decisions
    .map((decision) => {
      if (!graphContractValidators().decision(decision))
        throw new Error("graph memory decision does not satisfy its contract");
      return decision;
    })
    .sort(
      (a, b) =>
        a.recorded_at.localeCompare(b.recorded_at) || a.decision_id.localeCompare(b.decision_id),
    );
}

/** Fact and candidate versions that a recorded decision has taken out of use. */
function withdrawnVersions(
  facts: readonly MemoryNode[],
  decisions: readonly MemoryDecision[],
): Set<string> {
  // Only a promotion writes a fact with a repository source, at its transaction time.
  const promotedAt = new Map(
    facts
      .filter((item) => !item.source_ref.startsWith("memory:"))
      .map((item) => [item.version_id, item.transaction_time]),
  );
  return new Set(
    decisions
      .filter(
        (item) =>
          item.decision === "superseded" ||
          item.decision === "rejected" ||
          (item.decision === "invalidated" &&
            !((promotedAt.get(item.candidate_id) ?? "") > item.recorded_at)),
      )
      .map((item) => item.candidate_id),
  );
}

export function memoryStatus(projectRoot: string): Record<string, unknown> {
  const paths = { ...memoryPaths(projectRoot), projectRoot };
  const facts = readJsonl<MemoryNode>(paths.facts);
  const candidates = readJsonl<MemoryNode>(paths.candidates);
  const decisions = readJsonl<MemoryDecision>(paths.decisions);
  const decided = new Set(decisions.map((item) => item.candidate_id));
  const staleFacts = facts.filter((item) => !memorySourceCurrent(paths, item)).length;
  const withdrawn = withdrawnVersions(facts, decisions);
  const currentFacts = facts.filter(
    (item) => memorySourceCurrent(paths, item) && !withdrawn.has(item.version_id),
  );
  const logicalCounts = new Map<string, number>();
  for (const item of currentFacts)
    logicalCounts.set(item.logical_id, (logicalCounts.get(item.logical_id) ?? 0) + 1);
  return {
    repository_id: paths.repositoryId,
    facts: facts.length,
    candidates: candidates.length,
    pending_candidates: candidates.filter((item) => !decided.has(item.version_id)).length,
    decisions: decisions.length,
    stale_facts: staleFacts,
    unresolved_conflicts: [...logicalCounts.values()].filter((count) => count > 1).length,
    memory_dir: paths.root,
  };
}

export function listMemory({
  projectRoot,
  status = "all",
}: {
  projectRoot: string;
  status?: string;
}): Record<string, unknown> {
  const paths = memoryPaths(projectRoot);
  const facts = readJsonl<MemoryNode>(paths.facts);
  const candidates = readJsonl<MemoryNode>(paths.candidates);
  const decisions = readJsonl<MemoryDecision>(paths.decisions);
  if (status === "facts") return { status: memoryStatus(projectRoot), records: facts, decisions };
  if (status === "candidates")
    return { status: memoryStatus(projectRoot), records: candidates, decisions };
  return { status: memoryStatus(projectRoot), facts, candidates, decisions };
}

export function decideMemory({
  projectRoot,
  candidateId,
  decision,
  actor,
  rationale,
  sourceRef,
}: {
  projectRoot: string;
  candidateId: string;
  decision: string;
  actor: string;
  rationale: string;
  sourceRef: string;
}): MemoryDecision {
  for (const [label, value] of Object.entries({ candidateId, actor, rationale, sourceRef }))
    if (!value) throw new Error(`memory ${decision} requires ${label}`);
  const paths = memoryPaths(projectRoot);
  if (isAbsolute(sourceRef) || sourceRef.includes("\0"))
    throw new Error("corroborating source must be repository-relative");
  const absolute = resolve(projectRoot, sourceRef);
  if (!safeRegularFile(absolute, projectRoot) || credentialLike(sourceRef))
    throw new Error("corroborating source must be a safe repository-relative regular file");
  return withMemoryLock(paths, () => {
    const candidate = readJsonl<MemoryNode>(paths.candidates).find(
      (item) => item.version_id === candidateId,
    );
    const facts = new Map(
      readJsonl<MemoryNode>(paths.facts).map((item) => [item.version_id, item]),
    );
    if (!candidate && !(decision === "rejected" && facts.has(candidateId)))
      throw new Error(`memory candidate not found: ${candidateId}`);
    const recordedAt = new Date().toISOString();
    const sourceDigest = sha256(readFileSync(absolute));
    const targets =
      candidate && decision === "rejected"
        ? [candidateId, ...promotedVersions(candidate, facts, readJsonl(paths.decisions))]
        : [candidateId];
    const records = targets.map((target) => ({
      schema_version: "1.0.0",
      decision_id: sha256(`${target}\0${decision}\0${actor}\0${recordedAt}`),
      candidate_id: target,
      decision,
      actor,
      rationale,
      source_ref: sourceRef,
      source_digest: sourceDigest,
      recorded_at: recordedAt,
    }));
    if (!records.every((record) => graphContractValidators().decision(record)))
      throw new Error("graph memory decision does not satisfy its contract");
    appendJsonl(paths.decisions, records);
    if (candidate && decision === "promoted") {
      const version = promotedVersion(candidate, sourceDigest);
      facts.set(version, {
        ...candidate,
        version_id: version,
        trust_class: "verified-derived",
        source_ref: sourceRef,
        source_digest: sourceDigest,
        transaction_time: recordedAt,
        valid_from: recordedAt,
        valid_to: null,
      });
      atomicWrite(paths.facts, jsonl(sortedByVersion(facts)));
    }
    return records[0];
  });
}

function promotedVersion(candidate: MemoryNode, sourceDigest: string): string {
  return sha256(`${candidate.kind}\0${candidate.logical_id}\0${sourceDigest}`);
}

/** Versions of the stored facts that were promoted from this candidate. */
function promotedVersions(
  candidate: MemoryNode,
  facts: ReadonlyMap<string, MemoryNode>,
  decisions: readonly MemoryDecision[],
): string[] {
  const versions = decisions
    .filter((item) => item.decision === "promoted" && item.candidate_id === candidate.version_id)
    .map((item) => promotedVersion(candidate, item.source_digest))
    .filter((version) => facts.has(version));
  return [...new Set(versions)];
}

/**
 * Re-imports every completed run (oldest first) from the project root and every registered
 * worktree, on top of ALL existing facts and candidates: a rebuild never deletes records, because
 * runs execute in worktrees that may be gone while memory lives in the shared Git common dir.
 * Decisions are kept. Nothing is written until the whole rebuild succeeded.
 */
export function rebuildMemory({
  projectRoot,
  runId,
}: {
  projectRoot: string;
  runId?: string | null;
}): { rebuilt: true; run_id: string | null; imported_runs: string[]; skipped_runs: string[] } {
  const paths = { ...memoryPaths(projectRoot), projectRoot };
  return withMemoryLock(paths, () => {
    const decisions = readJsonl<MemoryDecision>(paths.decisions);
    const existing = deduplicatedByVersion(readJsonl<MemoryNode>(paths.facts));
    const candidates = new Map(
      readJsonl<MemoryNode>(paths.candidates).map((item) => [item.version_id, item]),
    );
    const roots = new Set([
      realpathSync(projectRoot),
      ...(registeredWorktreeRoots(projectRoot) ?? []),
    ]);
    const runs = [...roots]
      .flatMap((root) => {
        const runsDir = resolve(root, ".pipeline", "runs");
        if (!existsSync(runsDir)) return [];
        return readdirSync(runsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({
            root,
            id: entry.name,
            dir: resolve(runsDir, entry.name),
            mtime: statSync(resolve(runsDir, entry.name)).mtimeMs,
          }));
      })
      .sort((a, b) => a.mtime - b.mtime || a.id.localeCompare(b.id));
    const sources: PendingSources = new Map();
    const imported: string[] = [];
    const skipped: string[] = [];
    for (const run of runs) {
      if (!runCompleted(run.dir)) {
        skipped.push(run.id);
        continue;
      }
      try {
        importRunMemory(
          { ...paths, projectRoot: run.root },
          run.id,
          existing,
          candidates,
          decisions,
          sources,
        );
        imported.push(run.id);
      } catch {
        skipped.push(run.id); // a run without a projectable graph must not block the rebuild
      }
    }
    if (runId) importRunMemory(paths, runId, existing, candidates, decisions, sources);
    writeMemoryRecords(paths, existing, candidates, decisions, sources);
    return { rebuilt: true, run_id: runId ?? null, imported_runs: imported, skipped_runs: skipped };
  });
}

export function retrieveMemoryContext({
  projectRoot,
  seed,
  limit = 50,
}: {
  projectRoot: string;
  seed: unknown;
  limit?: number;
}): Array<Record<string, unknown>> {
  const paths = { ...memoryPaths(projectRoot), projectRoot };
  const facts = readJsonl<MemoryNode>(paths.facts);
  const withdrawn = withdrawnVersions(facts, readJsonl<MemoryDecision>(paths.decisions));
  const current = facts.filter(
    (item) =>
      item.repository_id === paths.repositoryId &&
      !withdrawn.has(item.version_id) &&
      memorySourceCurrent(paths, item) &&
      ["authoritative", "verified-derived"].includes(item.trust_class),
  );
  const versions = new Map<string, number>();
  for (const item of current)
    versions.set(item.logical_id, (versions.get(item.logical_id) ?? 0) + 1);
  const queryTokens = tokens(seed);
  return (
    current
      // Two current versions of one record contradict each other, so neither is served.
      .filter((item) => versions.get(item.logical_id) === 1)
      .map((item) => {
        const words = tokens(`${item.logical_id} ${canonicalJson(item.attributes)}`);
        return { item, score: [...queryTokens].filter((token) => words.has(token)).length };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.item.logical_id.localeCompare(b.item.logical_id))
      .slice(0, Math.min(limit, 200))
      .map(({ item }) => ({
        logical_id: item.logical_id,
        kind: item.kind,
        trust_class: item.trust_class,
        source_ref: item.source_ref,
        source_digest: item.source_digest,
        attributes: item.attributes,
      }))
  );
}
