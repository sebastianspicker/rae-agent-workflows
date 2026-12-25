/** Persists fingerprinted PRD state and derived Ralph operational artifacts. */
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { atomicWriteRelative } from "./safe-fs.js";
import { readRelative } from "./safe-fs.js";
import { EXIT, RalphError } from "./errors.js";
import { isoUtc, safeRelativePath, sha256 } from "./util.js";
import { createdLine, extractReportPath, reloadPrd, storyById, validatePrdValue } from "./prd.js";
import type { Mode, Prd, RuntimePaths, Story } from "./types.js";

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/** Everything about a story except its status. */
function definition(story: Story): object {
  return {
    id: story.id,
    title: story.title,
    priority: story.priority,
    mode: story.mode,
    scope: story.scope,
    acceptance_criteria: story.acceptance_criteria,
    objective: story.objective ?? "",
    steps: story.steps ?? [],
    verification: story.verification ?? [],
    out_of_scope: story.out_of_scope ?? [],
    notes: story.notes ?? "",
  };
}

function definitions(prd: Prd): unknown[] {
  return [...prd.stories].sort((left, right) => left.id.localeCompare(right.id)).map(definition);
}

export function fingerprints(prd: Prd): { project: string; ids: string; definitions: string } {
  return {
    project: sha256(`${stable({ project: prd.project ?? "" })}\n`),
    ids: sha256(`${stable(prd.stories.map((story) => story.id).sort())}\n`),
    definitions: sha256(`${stable(definitions(prd))}\n`),
  };
}

export function exportState(prd: Prd): object {
  const marks = fingerprints(prd);
  return {
    project: prd.project ?? "",
    project_fingerprint_sha256: marks.project,
    story_ids_fingerprint_sha256: marks.ids,
    story_definitions_fingerprint_sha256: marks.definitions,
    stories: prd.stories.map((story) => ({
      id: story.id,
      passes: story.passes,
      skipped: story.skipped === true,
      report_path: story.report_path ?? "",
      completed_at: story.completed_at ?? "",
      skip_reason: story.skip_reason ?? "",
      skipped_at: story.skipped_at ?? "",
    })),
    exported_at: isoUtc(),
  };
}

interface ImportedStory {
  id: string;
  passes?: boolean;
  skipped?: boolean;
  report_path?: string;
  completed_at?: string;
  skip_reason?: string;
  skipped_at?: string;
}
interface ImportedState {
  project: string;
  project_fingerprint_sha256: string;
  story_ids_fingerprint_sha256: string;
  story_definitions_fingerprint_sha256: string;
  stories: ImportedStory[];
}

/** Story status fields an import may restore; definitions always come from prd.json. */
const IMPORTED_FIELDS = [
  "passes",
  "skipped",
  "report_path",
  "completed_at",
  "skip_reason",
  "skipped_at",
] as const;
const IMPORTED_STORY_KEYS = new Set<string>(["id", ...IMPORTED_FIELDS]);
const IMPORTED_STATE_KEYS = new Set<string>([
  "project",
  "project_fingerprint_sha256",
  "story_ids_fingerprint_sha256",
  "story_definitions_fingerprint_sha256",
  "stories",
  "exported_at",
]);

function rejectUnknownKeys(value: object, allowed: Set<string>, label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length)
    throw new RalphError(
      `Invalid import-state payload: unknown ${label} key(s): ${unknown.sort().join(", ")}`,
      EXIT.prd,
    );
}

export function importState(paths: RuntimePaths, prd: Prd, file: string): Prd {
  let imported: ImportedState;
  try {
    imported = JSON.parse(readFileSync(file, "utf8")) as ImportedState;
  } catch {
    throw new RalphError(`Invalid import-state payload: ${file}`, EXIT.prd);
  }
  if (!imported || typeof imported.project !== "string" || !Array.isArray(imported.stories))
    throw new RalphError(
      "Invalid import-state payload: expected fingerprinted story status objects",
      EXIT.prd,
    );
  rejectUnknownKeys(imported, IMPORTED_STATE_KEYS, "top-level");
  const ids = new Set<string>();
  for (const item of imported.stories) {
    if (item && typeof item === "object") rejectUnknownKeys(item, IMPORTED_STORY_KEYS, "story");
    if (
      !item ||
      typeof item.id !== "string" ||
      ids.has(item.id) ||
      [item.passes, item.skipped].some(
        (value) => value !== undefined && typeof value !== "boolean",
      ) ||
      [item.report_path, item.completed_at, item.skip_reason, item.skipped_at].some(
        (value) => value !== undefined && typeof value !== "string",
      )
    )
      throw new RalphError(
        "Invalid import-state payload: expected unique ids and boolean/string fields only",
        EXIT.prd,
      );
    ids.add(item.id);
  }
  const marks = fingerprints(prd);
  if (
    imported.project_fingerprint_sha256 !== marks.project ||
    imported.story_ids_fingerprint_sha256 !== marks.ids ||
    imported.story_definitions_fingerprint_sha256 !== marks.definitions
  )
    throw new RalphError(
      "Import-state fingerprints do not match the current project/story definitions",
      EXIT.prd,
    );
  const updates = new Map(imported.stories.map((item) => [item.id, item]));
  const next = structuredClone(prd);
  for (const story of next.stories) {
    const update = updates.get(story.id);
    if (!update) continue;
    for (const field of IMPORTED_FIELDS) {
      const value = update[field];
      if (value === undefined) continue;
      if (field === "passes" || field === "skipped") story[field] = value as boolean;
      else story[field] = value as string;
    }
    if (story.passes !== true) {
      delete story.report_path;
      delete story.completed_at;
    }
    if (story.skipped !== true) {
      delete story.skip_reason;
      delete story.skipped_at;
    }
  }
  validatePrdValue(paths, next);
  writePrd(paths, next);
  return next;
}

export function writePrd(paths: RuntimePaths, prd: Prd, writeRoot = paths.repoRoot): string {
  const relativePath = safeRelativePath(
    relative(paths.repoRoot, paths.prdFile).split("\\").join("/"),
  );
  const content = `${JSON.stringify(prd, null, 2)}\n`;
  atomicWriteRelative(writeRoot, relativePath, content);
  return content;
}

/**
 * Applies a status change to the live PRD rather than to the copy read at start, so edits made
 * while a story ran are kept. `prd` then holds what was written; the content is returned.
 */
function updateStatus(
  paths: RuntimePaths,
  prd: Prd,
  ids: string[],
  change: (story: Story) => void,
  writeRoot = paths.repoRoot,
): string {
  const live = reloadPrd(paths);
  for (const id of ids) {
    const story = live.stories.find((item) => item.id === id);
    if (!story || stable(definition(story)) !== stable(definition(storyById(prd, id))))
      throw new RalphError(
        `Story ${id} was changed or removed in ${paths.prdFile} during this run; its status was not written`,
        EXIT.prd,
      );
    change(story);
  }
  const content = writePrd(paths, live, writeRoot);
  Object.assign(prd, live);
  return content;
}

export function markPassed(
  paths: RuntimePaths,
  prd: Prd,
  id: string,
  reportPath: string,
  writeRoot = paths.repoRoot,
): string {
  return updateStatus(
    paths,
    prd,
    [id],
    (story) => {
      story.passes = true;
      story.skipped = false;
      story.report_path = reportPath;
      story.completed_at = isoUtc();
      delete story.skip_reason;
      delete story.skipped_at;
    },
    writeRoot,
  );
}

function reopen(story: Story): void {
  story.passes = false;
  story.skipped = false;
  delete story.report_path;
  delete story.completed_at;
  delete story.skip_reason;
  delete story.skipped_at;
}

export function resetStory(paths: RuntimePaths, prd: Prd, id: string): void {
  const story = storyById(prd, id);
  try {
    // Without its record the story may not replace the report, so this has to be settled first.
    extractReportPath(createdLine(story), prd, paths, false);
  } catch (error) {
    if (!story.passes) throw error;
    throw new RalphError(
      `Story ${id} cannot be reset while its report exists outside ${prd.defaults.report_dir}: move or delete ${story.report_path ?? "the report"} first`,
      EXIT.scope,
    );
  }
  updateStatus(paths, prd, [id], reopen);
  clearFailure(paths, id);
}

export function resetSkipped(paths: RuntimePaths, prd: Prd): number {
  const ids = prd.stories.filter((story) => story.skipped).map((story) => story.id);
  if (ids.length) updateStatus(paths, prd, ids, reopen);
  writeFailures(paths, new Map());
  return ids.length;
}

function failureFile(paths: RuntimePaths): string {
  return join(paths.stateDir, ".story-failures.tsv");
}
function failures(paths: RuntimePaths): Map<string, number> {
  try {
    const rel = safeRelativePath(
      relative(paths.repoRoot, failureFile(paths)).split("\\").join("/"),
    );
    const result = new Map<string, number>();
    for (const line of readRelative(paths.repoRoot, rel, 1024 * 1024)
      .toString("utf8")
      .split("\n")
      .filter(Boolean)) {
      const match = /^([^\t]+)\t([1-9]\d*)$/u.exec(line);
      if (!match || result.has(match[1] ?? "") || !Number.isSafeInteger(Number(match[2])))
        throw new RalphError(`Story failure state is invalid: ${failureFile(paths)}`, EXIT.scope);
      result.set(match[1] ?? "", Number(match[2]));
    }
    return result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
}
function writeFailures(paths: RuntimePaths, values: Map<string, number>): void {
  const text = [...values]
    .filter(([, count]) => count > 0)
    .map(([id, count]) => `${id}\t${count}`)
    .join("\n");
  atomicWriteRelative(
    paths.repoRoot,
    safeRelativePath(relative(paths.repoRoot, failureFile(paths)).split("\\").join("/")),
    text ? `${text}\n` : "",
  );
}
export function incrementFailure(paths: RuntimePaths, id: string): number {
  const values = failures(paths);
  const count = (values.get(id) ?? 0) + 1;
  values.set(id, count);
  writeFailures(paths, values);
  return count;
}
export function clearFailure(paths: RuntimePaths, id: string): void {
  const values = failures(paths);
  values.delete(id);
  writeFailures(paths, values);
}
export function skipStory(paths: RuntimePaths, prd: Prd, id: string, reason: string): void {
  updateStatus(paths, prd, [id], (story) => {
    story.passes = false;
    story.skipped = true;
    story.skip_reason = reason;
    story.skipped_at = isoUtc();
    delete story.report_path;
    delete story.completed_at;
  });
}

export function writeProgress(
  paths: RuntimePaths,
  prd: Prd,
  output = join(dirname(paths.prdFile), "progress.txt"),
): void {
  const passed = prd.stories.filter((story) => story.passes).length;
  const skipped = prd.stories.filter((story) => story.skipped).length;
  const lines = [
    "# Ralph Audit Progress (Generated)",
    "",
    `Source of truth: \`${basename(paths.prdFile)}\` (\`stories[].passes\`).`,
    "This file is generated. Regenerate with: `ralph-helper generate-progress`.",
    "",
    `Generated at (UTC): ${isoUtc()}`,
    "",
    "## Runtime Snapshot",
    "",
    `- Stories passed: \`${passed}/${prd.stories.length}\``,
    `- Stories skipped: \`${skipped}\``,
    `- Remaining: \`${prd.stories.length - passed - skipped}\``,
    "",
    "## Mode Breakdown",
    "",
  ];
  for (const mode of [...new Set(prd.stories.map((story) => story.mode))].sort()) {
    const items = prd.stories.filter((story) => story.mode === mode);
    lines.push(
      `- \`${mode}\`: total=${items.length}, passed=${items.filter((story) => story.passes).length}, skipped=${items.filter((story) => story.skipped).length}, remaining=${items.filter((story) => !story.passes && !story.skipped).length}`,
    );
  }
  lines.push("", "## Story Status", "");
  for (const story of [...prd.stories].sort(
    (a, b) => a.priority - b.priority || a.id.localeCompare(b.id),
  ))
    lines.push(
      `- [${story.passes ? "x" : story.skipped ? "-" : " "}] \`${story.id}\` (\`${story.mode}\`, priority=${story.priority}, steps=${story.steps?.length ?? 0}${story.skipped ? ", skipped" : ""})`,
    );
  const rel = relative(paths.repoRoot, output).split("\\").join("/");
  atomicWriteRelative(paths.repoRoot, safeRelativePath(rel), `${lines.join("\n")}\n`, 0o600);
}

export function appendProgress(
  paths: RuntimePaths,
  story: Story,
  mode: Mode,
  report: string,
  output = join(dirname(paths.prdFile), "progress.log.md"),
): void {
  const file = resolve(output);
  const header = existsSync(file)
    ? ""
    : "# Ralph Progress Log (Append-Only)\n\n## Codebase Patterns\n\n- Add reusable patterns here over time.\n\n## Entries\n";
  appendSafe(
    paths,
    file,
    `${header}\n### ${isoUtc()} UTC | ${story.id}\n- Mode: ${mode}\n- Title: ${story.title}\n- Report: ${report}\n`,
  );
}

export function recordLearning(
  paths: RuntimePaths,
  id: string,
  note: string,
  files = "",
  output = join(dirname(paths.prdFile), "learnings.md"),
): void {
  const header = existsSync(output)
    ? ""
    : "# Ralph Learnings (Append-Only)\n\nThis file stores durable, reusable learnings across iterations.\nDo not rewrite history; append new entries only.\n\n## Codebase Patterns\n\n- Add stable cross-story patterns here (short bullets).\n\n## Learning Log\n\n<!-- Append entries below this line -->\n";
  appendSafe(
    paths,
    output,
    `${header}\n### ${isoUtc()} UTC | ${id}\n- Note: ${note}\n${files ? `- Files: ${files}\n` : ""}`,
  );
}

function appendSafe(paths: RuntimePaths, file: string, content: string): void {
  const absolute = resolve(file);
  if (!absolute.startsWith(`${paths.repoRoot}/`))
    throw new RalphError(`append target escapes repository: ${file}`, EXIT.scope);
  const rel = safeRelativePath(relative(paths.repoRoot, absolute).split("\\").join("/"));
  let existing = "";
  try {
    existing = readRelative(paths.repoRoot, rel, 16 * 1024 * 1024).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  atomicWriteRelative(paths.repoRoot, rel, `${existing}${content}`);
}

export function aggregateReports(paths: RuntimePaths, prd: Prd): string | null {
  const reportDir = safeRelativePath(prd.defaults.report_dir, "defaults.report_dir");
  const absolute = join(paths.repoRoot, reportDir);
  if (!existsSync(absolute)) return null;
  if (realpathSync.native(absolute) !== absolute)
    throw new RalphError("defaults.report_dir must be a canonical directory", EXIT.scope);
  const reports: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "summary.md")
        reports.push(relative(absolute, path).split("\\").join("/"));
    }
  };
  walk(absolute);
  reports.sort();
  const output = join(absolute, "summary.md");
  const content = `# Ralph Reports Summary\n\nGenerated at (UTC): ${isoUtc()}\n\n## Reports\n\n${reports.map((item) => `- [${item}](${item})`).join("\n")}\n`;
  atomicWriteRelative(
    paths.repoRoot,
    safeRelativePath(relative(paths.repoRoot, output).split("\\").join("/")),
    content,
  );
  return output;
}
