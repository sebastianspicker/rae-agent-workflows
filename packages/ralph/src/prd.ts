/** Validates PRD contracts and resolves story scope and report destinations. */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { createRequire } from "node:module";
import { Ajv2020 } from "ajv/dist/2020.js";
import { EXIT, RalphError } from "./errors.js";
import { readRelative } from "./safe-fs.js";
import { isWithin, safeRelativePath } from "./util.js";
import type { Mode, Prd, RuntimePaths, Story } from "./types.js";

const CREATED = /^Created\s+(`?[^`\s]+`?)(?:\s+.*)?$/;
const HIDDEN_CONTROL_RANGES = [
  [0, 8],
  [11, 12],
  [14, 31],
  [127, 159],
  [0x061c, 0x061c],
  [0x200b, 0x200b],
  [0x200e, 0x200f],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
] as const;
function hasHiddenControl(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (HIDDEN_CONTROL_RANGES.some(([lower, upper]) => code >= lower && code <= upper)) return true;
  }
  return false;
}
function assertVisibleValues(value: unknown): void {
  const pending: unknown[] = [value];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === "string" && hasHiddenControl(current))
      throw new RalphError(
        "prd.json contains hidden control or bidirectional characters",
        EXIT.prd,
      );
    if (Array.isArray(current)) {
      for (const child of current) pending.push(child);
    } else if (current && typeof current === "object")
      for (const [key, child] of Object.entries(current)) pending.push(key, child);
  }
}
function parsePrd(bytes: Buffer): unknown {
  let value: unknown;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw new RalphError(`Invalid prd.json JSON: ${String(error)}`, EXIT.prd);
  }
  if (hasHiddenControl(text))
    throw new RalphError("prd.json contains hidden control or bidirectional characters", EXIT.prd);
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new RalphError(`Invalid prd.json JSON: ${String(error)}`, EXIT.prd);
  }
  assertVisibleValues(value);
  return value;
}

const addFormats = createRequire(import.meta.url)("ajv-formats") as (validator: Ajv2020) => Ajv2020;

export function loadPrd(paths: RuntimePaths): Prd {
  for (const [path, label] of [
    [paths.prdFile, "PRD"],
    [paths.schemaFile, "PRD schema"],
    [paths.policyFile, "policy"],
  ] as const) {
    if (!existsSync(path)) {
      const hint =
        path === paths.prdFile
          ? `; create it from the example: cp ${resolve(dirname(path), "prd.json.example")} ${path}`
          : "";
      throw new RalphError(`Missing ${label} file: ${path}${hint}`, EXIT.prd);
    }
  }
  const value = parsePrd(readRuntimeFile(paths, paths.prdFile));
  let schema: object;
  try {
    schema = JSON.parse(readRuntimeFile(paths, paths.schemaFile).toString("utf8")) as object;
  } catch (error) {
    throw new RalphError(`Invalid PRD schema JSON: ${String(error)}`, EXIT.prd);
  }
  try {
    readRuntimeFile(paths, paths.policyFile);
  } catch (error) {
    throw new RalphError(`Invalid policy file: ${String(error)}`, EXIT.prd);
  }
  return checkPrd(paths, value, schema);
}

/**
 * Re-reads the live PRD before a status write. Reports written during this run already exist, so
 * the refusal to overwrite them is left to the check made before each story runs.
 */
export function reloadPrd(paths: RuntimePaths): Prd {
  return validatePrdValue(paths, parsePrd(readRuntimeFile(paths, paths.prdFile)), false);
}

/** Reads a bundle file confined to the repository, or the schema from an external package. */
function readRuntimeFile(paths: RuntimePaths, file: string): Buffer {
  const limit = 4 * 1024 * 1024;
  if (!isWithin(paths.repoRoot, resolve(file)))
    return readRelative(realpathSync.native(dirname(file)), basename(file), limit);
  return readRelative(
    paths.repoRoot,
    safeRelativePath(relative(paths.repoRoot, file).split("\\").join("/")),
    limit,
  );
}

/** Validates an in-memory PRD with the shipped schema and story rules. */
export function validatePrdValue(paths: RuntimePaths, value: unknown, overwriteCheck = true): Prd {
  let schema: object;
  try {
    schema = JSON.parse(readRuntimeFile(paths, paths.schemaFile).toString("utf8")) as object;
  } catch (error) {
    throw new RalphError(`Invalid PRD schema JSON: ${String(error)}`, EXIT.prd);
  }
  assertVisibleValues(value);
  return checkPrd(paths, value, schema, overwriteCheck);
}

function checkPrd(paths: RuntimePaths, value: unknown, schema: object, overwriteCheck = true): Prd {
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  if (!validate(value)) {
    const details =
      validate.errors
        ?.map((item) => `${item.instancePath || "/"} ${item.message ?? "invalid"}`)
        .join("; ") ?? "schema validation failed";
    throw new RalphError(`Invalid prd.json structure or story constraints: ${details}`, EXIT.prd);
  }
  const prd = value as Prd;
  const ids = new Set<string>();
  // --aggregate-reports writes summary.md, so no story may use it either.
  const reports = new Set([
    `${safeRelativePath(prd.defaults.report_dir, "defaults.report_dir")}/summary.md`.toLowerCase(),
  ]);
  for (const story of prd.stories) {
    if (ids.has(story.id)) throw new RalphError(`Duplicate story id: ${story.id}`, EXIT.prd);
    ids.add(story.id);
    assertSingleLine(story);
    assertSupportedScope(story);
    const created = story.acceptance_criteria.filter((line) => CREATED.test(line));
    if (created.length !== 1)
      throw new RalphError(
        `Story ${story.id} must contain exactly one Created <path>.md acceptance criterion`,
        EXIT.prd,
      );
    // A finished story's own report is expected to exist; nothing writes it again.
    const own = story.passes ? story.report_path : undefined;
    const report = extractReportPath(created[0] ?? "", prd, paths, false, overwriteCheck, own);
    if (reports.has(report.toLowerCase()))
      throw new RalphError(
        `Story ${story.id} report path is already used by another story or by the report summary: ${report}`,
        EXIT.prd,
      );
    reports.add(report.toLowerCase());
  }
  return prd;
}

/**
 * Rejects scope syntax the matcher does not support and would silently match nothing with. Only
 * open fixing stories are held to their scope; elsewhere it is guidance for the prompt.
 */
function assertSupportedScope(story: Story): void {
  if (story.mode !== "fixing" || story.passes) return;
  for (const pattern of story.scope)
    if (/[{}]|\/$/u.test(pattern))
      throw new RalphError(
        `Story ${story.id} has an unsupported scope pattern: ${pattern} (only *, ** and ? are wildcards; list alternatives as separate patterns and end a directory with /**)`,
        EXIT.prd,
      );
}

/** Titles, scope patterns, and step titles must be single lines so they cannot forge prompt text. */
function assertSingleLine(story: Story): void {
  const values = [story.title, ...story.scope, ...(story.steps ?? []).map((step) => step.title)];
  if (values.some((value) => /[\r\n]/u.test(value)))
    throw new RalphError(
      `Story ${story.id} title, scope, and step titles must be single lines`,
      EXIT.prd,
    );
}

export function openStories(prd: Prd, mode: Mode): Story[] {
  return prd.stories
    .filter((story) => story.mode === mode && story.passes !== true && story.skipped !== true)
    .sort((left, right) => left.priority - right.priority || left.id.localeCompare(right.id));
}

export function storyById(prd: Prd, id: string): Story {
  const story = prd.stories.find((item) => item.id === id);
  if (!story) throw new RalphError(`Unknown story id: ${id}`, EXIT.prd);
  return story;
}

export function createdLine(story: Story): string {
  const lines = story.acceptance_criteria.filter((line) => CREATED.test(line));
  if (lines.length !== 1)
    throw new RalphError(
      `Story ${story.id} must contain exactly one Created acceptance criterion`,
      EXIT.prd,
    );
  return lines[0] ?? "";
}

export function extractReportPath(
  line: string,
  prd: Prd,
  paths: RuntimePaths,
  strict = true,
  overwriteCheck = true,
  ownReport?: string,
): string {
  let first = CREATED.exec(line)?.[1] ?? "";
  first = first.replace(/^`|`$/gu, "").replace(/^\.\//u, "");
  const relativePath = safeRelativePath(first, "Report path");
  if (!relativePath.endsWith(".md"))
    throw new RalphError(`Report path must end with .md: ${relativePath}`, EXIT.scope);
  const reportDir = safeRelativePath(prd.defaults.report_dir, "defaults.report_dir");
  if (strict && relativePath !== reportDir && !relativePath.startsWith(`${reportDir}/`)) {
    throw new RalphError(
      `Report path must stay under defaults.report_dir (${reportDir}): ${relativePath}`,
      EXIT.scope,
    );
  }
  const absolute = resolve(paths.repoRoot, relativePath);
  const nearest = nearestExisting(absolute);
  const realNearest = realpathSync.native(nearest);
  const effective = resolve(realNearest, absolute.slice(nearest.length).replace(/^\//u, ""));
  if (!isWithin(paths.repoRoot, effective))
    throw new RalphError(`Report path resolves outside repository: ${relativePath}`, EXIT.scope);
  if (
    !strict &&
    overwriteCheck &&
    relativePath !== ownReport &&
    existsSync(absolute) &&
    relativePath !== reportDir &&
    !relativePath.startsWith(`${reportDir}/`) &&
    !relativePath.startsWith("audit/")
  ) {
    throw new RalphError(
      `Refusing to overwrite existing non-report file: ${relativePath}`,
      EXIT.scope,
    );
  }
  return relativePath;
}

function nearestExisting(path: string): string {
  let cursor = path;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return cursor;
}

function globRegex(pattern: string): RegExp {
  const clean = pattern.replace(/^\.\//u, "");
  let body = "";
  for (let index = 0; index < clean.length; index++) {
    const char = clean[index] ?? "";
    if (char === "*") {
      if (clean[index + 1] === "*") {
        index++;
        if (clean[index + 1] === "/") {
          index++;
          body += "(?:.*/)?";
        } else body += ".*";
      } else body += "[^/]*";
    } else if (char === "?") body += "[^/]";
    else body += char.replace(/[|\\{}()[\]^$+?.]/gu, "\\$&");
  }
  return new RegExp(`^${body}$`, "u");
}

export function pathMatchesScope(story: Story, path: string): boolean {
  const sawPositive = story.scope.some((raw) => raw.length > 0 && !raw.startsWith("!"));
  let matched = !sawPositive && story.scope.length > 0;
  for (const raw of story.scope) {
    if (!raw) continue;
    const negated = raw.startsWith("!");
    const pattern = negated ? raw.slice(1) : raw;
    if (globRegex(pattern).test(path)) matched = !negated;
  }
  return matched;
}

/** Resolves run defaults; an unset model stays undefined so the provider uses its own default. */
export function applyDefaults(
  prd: Prd,
  requested: { mode?: Mode; model?: string; reasoningEffort?: "low" | "medium" | "high" },
): {
  mode: Mode;
  model: string | undefined;
  reasoningEffort: "low" | "medium" | "high";
  maxStories: number | "all_open";
} {
  return {
    mode: requested.mode ?? prd.defaults.mode_default ?? "audit",
    model: requested.model ?? prd.defaults.model_default,
    reasoningEffort: requested.reasoningEffort ?? prd.defaults.reasoning_effort_default ?? "high",
    maxStories: prd.defaults.max_stories_default ?? "all_open",
  };
}
