/** Runs one bounded provider attempt and persists a story through its transaction. */
import {
  accessSync,
  constants,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { basename, delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { EXIT, RalphError, errorMessage } from "./errors.js";
import { createdLine, extractReportPath, pathMatchesScope } from "./prd.js";
import { appendRelative, atomicWriteRelative, readRelative } from "./safe-fs.js";
import { buildPrompt } from "./prompt.js";
import { syncAgents } from "./helper.js";
import { clearFailure, markPassed } from "./state.js";
import {
  beginTransaction,
  dropNewPaths,
  markContainmentUncertain,
  pendingTransaction,
  prepareTransaction,
  promoteTransaction,
  recordProvider,
  recoverTransaction,
  transactionDiff,
  verifyTransaction,
  writeContainmentSentinel,
} from "./transaction.js";
import {
  ABORT_EXIT,
  CONTAINMENT_EXIT,
  OVERFLOW_EXIT,
  REPORT_LIMIT,
  RAW_LIMIT,
  supervise,
  TIMEOUT_EXIT,
} from "./supervisor.js";
import { safeRelativePath, sha256 } from "./util.js";
import type { CliOptions, Mode, Prd, RuntimePaths, Story } from "./types.js";
import type { Logger } from "./logger.js";

const ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "USER",
  "LOGNAME",
  "SHELL",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "OPENAI_API_KEY",
  "CODEX_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
];

/** Resolves the Codex executable on PATH, rejecting links and anything inside the target repository. */
export function codexExecutable(repoRoot: string): string {
  let candidate: string | undefined;
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const path = join(directory, "codex");
    try {
      accessSync(path, constants.X_OK);
      candidate = path;
      break;
    } catch {
      /* continue */
    }
  }
  if (!candidate) throw new RalphError("Missing required command: codex", EXIT.tool);
  const real = realpathSync.native(candidate);
  const stat = statSync(real);
  if (!stat.isFile() || stat.nlink !== 1)
    throw new RalphError("Codex executable must be a regular non-linked file", EXIT.security);
  if (real === repoRoot || real.startsWith(`${repoRoot}/`))
    throw new RalphError("Codex executable must be outside the target repository", EXIT.security);
  return real;
}

export function sanitizedEnv(cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PWD: cwd,
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "codex_cli_rs",
    // Byte code written by a check run would count as a change outside the story's scope.
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const name of ALLOWLIST) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

// Every quantifier that can be retried from many start positions is bounded, to stay linear.
const REDACTIONS: Array<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----|$)/gu,
    "[REDACTED]",
  ],
  // NAME=value, NAME: value and the quoted or escaped JSON forms.
  [
    /(\b(?:[A-Za-z_][A-Za-z0-9_]{0,63})?(?:TOKEN|SECRET|PASSWORD|API[-_]?KEY|ACCESS[-_]?KEY|PRIVATE[-_]?KEY)[A-Za-z0-9_]{0,64}\\{0,2}["']?\s*[:=]\s*\\{0,2}["':]?)[^\s"'}{,\\]+/giu,
    "$1[REDACTED]",
  ],
  [
    /((?:--?(?:token|secret|password|api-key|api_key|access-key|access_key|private-key|private_key))(?:\s+|=))\S+/giu,
    "$1[REDACTED]",
  ],
  [
    /(Authorization\\{0,2}["']?\s*[:=]\s*\\{0,2}["']?(?:(?:Bearer|Basic|Token|ApiKey)[ \t]+)?)[^\s"'\\,}]+/giu,
    "$1[REDACTED]",
  ],
  [/(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@:"']{0,256}:[^\s/@"']{1,256}@/giu, "$1[REDACTED]@"],
  [/AKIA[0-9A-Z]{16}/gu, "[REDACTED]"],
  [/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{10,}\b/gu, "[REDACTED]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/gu, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/gu, "[REDACTED]"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/gu, "[REDACTED]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/gu, "[REDACTED]"],
];

function redact(text: string): string {
  return REDACTIONS.reduce(
    (result, [pattern, replacement]) => result.replace(pattern, replacement),
    text,
  );
}

/** Reports whether a value contains a credential shape that the output redaction would mask. */
export function containsCredential(value: string): boolean {
  return redact(value) !== value;
}

function reportContract(report: string, storyId: string, options: CliOptions): number {
  if (storyId === "MODEL_PREFLIGHT" || !options.search || !options.requireExternalReferences)
    return 0;
  if (!/^##\s+External References\s*$/mu.test(report)) return 41;
  if (!/\[[^\]]+\]\(https?:\/\/[^)]+\)|https?:\/\/\S+|www\.\S+/u.test(report)) return 42;
  if (!/20\d{2}-\d{2}-\d{2}/u.test(report)) return 43;
  return 0;
}

/** Plain reason for the exit codes Ralph itself assigns to an attempt. */
export function exitReason(code: number): string | undefined {
  return new Map([
    [41, "report has no `## External References` section"],
    [42, "report cites no source link"],
    [43, "report has no access date in YYYY-MM-DD form"],
    [44, "provider returned no report"],
    [TIMEOUT_EXIT, "provider exceeded its deadline"],
    [OVERFLOW_EXIT, "provider output exceeded its size limit"],
  ]).get(code);
}

/** Bytes of stderr kept, so that redaction sees whole lines before the excerpt is cut. */
const STDERR_TAIL = 64 * 1024;

/** A short redacted end of stderr, for runs whose provider output is not captured. */
function excerpt(stderr: Buffer): string {
  return redact(stderr.toString("utf8")).trimEnd().split("\n").slice(-5).join("\n").slice(-1000);
}

/** Where a provider runs, and what has to happen around its attempts. */
interface Workspace {
  root: string;
  /** Rebuilds the workspace before a retry, so no attempt inherits another's files. */
  renew?: () => Promise<void>;
  /** Told the provider's process group while it may be running, then null. */
  running?: (pgid: number | null) => void;
}

async function runCodex(
  paths: RuntimePaths,
  storyId: string,
  prompt: string,
  workspace: Workspace,
  mode: Mode,
  sandbox: string,
  options: CliOptions,
  logger: Logger,
): Promise<{ code: number; report: string }> {
  const executable = codexExecutable(paths.repoRoot);
  let lastCode = 1;
  for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
    if (options.signal?.aborted) return { code: ABORT_EXIT, report: "" };
    if (attempt > 1) await workspace.renew?.();
    const toolRoot = workspace.root;
    let stderr: Buffer = Buffer.alloc(0);
    const temporary = mkdtempSync(join(paths.stateDir, `.codex-${storyId}-`));
    const raw = join(temporary, "raw.log");
    const report = join(temporary, "last-message.md");
    const args = [
      "-a",
      "never",
      ...(mode === "fixing"
        ? [
            "-c",
            "sandbox_workspace_write.writable_roots=[]",
            "-c",
            "sandbox_workspace_write.exclude_slash_tmp=true",
            "-c",
            "sandbox_workspace_write.exclude_tmpdir_env_var=true",
          ]
        : []),
      ...(options.search ? ["--search"] : []),
      "exec",
      // The fixing workspace is a temporary copy without .git; the sandbox flags and the transaction enforce the boundary.
      "--skip-git-repo-check",
      "-C",
      toolRoot,
      "-s",
      sandbox,
      ...(options.model ? ["-m", options.model] : []),
      ...(options.reasoningEffort
        ? ["-c", `model_reasoning_effort="${options.reasoningEffort}"`]
        : []),
      "--output-last-message",
      report,
    ];
    try {
      lastCode = await supervise({
        command: executable,
        args,
        cwd: toolRoot,
        env: sanitizedEnv(toolRoot),
        input: Buffer.from(prompt),
        timeoutSeconds: options.timeoutSeconds,
        rawOutput: raw,
        report,
        rawLimit: RAW_LIMIT,
        reportLimit: REPORT_LIMIT,
        signal: options.signal,
        onSpawn: (pid) => workspace.running?.(pid),
        onStderr: (chunk) => {
          stderr = Buffer.concat([stderr, chunk]).subarray(-STDERR_TAIL);
        },
      });
      if (lastCode !== CONTAINMENT_EXIT) workspace.running?.(null);
    } catch (error) {
      rmSync(temporary, { recursive: true, force: true });
      throw new RalphError(
        `Could not launch Codex: ${error instanceof Error ? error.message : String(error)}`,
        EXIT.tool,
      );
    }
    if (lastCode === CONTAINMENT_EXIT) {
      logger.event("ERROR", `story=${storyId} codex_containment_uncertain attempt=${attempt}`);
      return { code: lastCode, report: "" };
    }
    if (lastCode === ABORT_EXIT) {
      rmSync(temporary, { recursive: true, force: true });
      return { code: lastCode, report: "" };
    }
    let rawText: string, reportText: string;
    try {
      rawText = readRelative(temporary, "raw.log", RAW_LIMIT).toString("utf8");
      reportText = lastCode === 0 ? readOptionalReport(temporary) : "";
    } catch (error) {
      rmSync(temporary, { recursive: true, force: true });
      throw new RalphError(
        `Unsafe provider output: ${error instanceof Error ? error.message : String(error)}`,
        EXIT.tool,
      );
    }
    if (lastCode === 0 && reportText.length)
      lastCode = reportContract(reportText, storyId, options);
    else if (lastCode === 0) lastCode = 44;
    const runLog = relative(paths.repoRoot, paths.runLog).split("\\").join("/");
    if (lastCode === 0) {
      if (options.captureToolOutput) appendRelative(paths.repoRoot, runLog, redact(rawText));
      rmSync(temporary, { recursive: true, force: true });
      return { code: 0, report: reportText };
    }
    const failure = options.captureToolOutput
      ? redact(rawText)
      : `codex story=${storyId} exit=${lastCode}\n${excerpt(stderr)}\n`;
    appendRelative(paths.repoRoot, runLog, failure);
    if (lastCode === TIMEOUT_EXIT)
      logger.event("WARN", `story=${storyId} codex_deadline_exceeded attempt=${attempt}`);
    if (lastCode === OVERFLOW_EXIT)
      logger.event("WARN", `story=${storyId} codex_output_overflow attempt=${attempt}`);
    const shown = options.captureToolOutput
      ? redact(rawText).split("\n").slice(-25).join("\n")
      : excerpt(stderr);
    if (attempt === options.maxAttempts && shown)
      process.stderr.write(`[ralph] codex failure excerpt (redacted):\n${shown}\n`);
    rmSync(temporary, { recursive: true, force: true });
    if (attempt < options.maxAttempts) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return { code: lastCode, report: "" };
}

function readOptionalReport(directory: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      readRelative(directory, "last-message.md", REPORT_LIMIT),
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
}

/** Repository-relative prefix of the PRD bundle (prd.json, INSTRUCTIONS.md, learnings.md). */
function packagePrefix(paths: RuntimePaths): string {
  const value = relative(paths.repoRoot, dirname(paths.prdFile)).split("\\").join("/");
  return value ? `${safeRelativePath(value)}/` : "";
}

/** learnings.md content, or undefined when the file does not exist. */
function readLearnings(root: string, path: string): Buffer | undefined {
  try {
    return readRelative(root, path, 16 * 1024 * 1024);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** True when the file grew and kept everything it had: rewriting or deleting is not an entry. */
function appended(before: Buffer | undefined, after: Buffer | undefined): boolean {
  const kept = before ?? Buffer.alloc(0);
  return (
    after !== undefined && after.length > kept.length && after.subarray(0, kept.length).equals(kept)
  );
}

export async function modelPreflight(
  paths: RuntimePaths,
  options: CliOptions,
  logger: Logger,
): Promise<void> {
  if (!options.modelPreflight) return;
  // The provider only has to answer, so it gets an empty directory and no write access.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ralph-preflight-")));
  let result: Awaited<ReturnType<typeof runCodex>>;
  try {
    result = await runCodex(
      paths,
      "MODEL_PREFLIGHT",
      "Reply with exactly:\nMODEL_PREFLIGHT_OK\n",
      { root },
      "audit",
      "read-only",
      options,
      logger,
    );
  } finally {
    try {
      rmdirSync(root);
    } catch {
      /* a directory that is not empty is left for the OS to reap */
    }
  }
  if (result.code === CONTAINMENT_EXIT)
    throw new RalphError(
      "Model preflight containment is uncertain; recovery evidence is retained",
      EXIT.scope,
    );
  if (result.code !== 0 || result.report.trim() !== "MODEL_PREFLIGHT_OK")
    throw new RalphError(
      `Model preflight check failed (model=${options.model ?? ""} rc=${result.code}${exitReason(result.code) ? `: ${exitReason(result.code)}` : ""})`,
      EXIT.tool,
    );
  logger.event("INFO", `model_preflight_ok tool=codex model=${options.model ?? ""}`);
}

const RUNTIME_NAMES = ["prd.json", "INSTRUCTIONS.md", "prd.schema.json", "learnings.md"];
const RUNTIME_DIRECTORIES = ["dist", "node_modules", ".runtime"];

/** Ralph's own files are never writable by a story, except its report and required learnings entry. */
export function isRuntimePath(path: string, prefix: string, options: CliOptions): boolean {
  if (options.requireLearningEntry && path === `${prefix}learnings.md`) return false;
  if (prefix) return path.startsWith(prefix);
  return (
    RUNTIME_NAMES.includes(path) ||
    RUNTIME_DIRECTORIES.some((directory) => path === directory || path.startsWith(`${directory}/`))
  );
}

/** Automation, agent policy, VCS, and dependency-control paths no story scope can unlock. */
const PROTECTED_DIRECTORIES = [".github", ".claude", ".codex", ".husky", ".git"];
const PROTECTED_NAMES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".gitignore",
  ".gitattributes",
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "Gemfile.lock",
  "Pipfile.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "go.sum",
  // One submodule declaration would stop every later fixing run.
  ".gitmodules",
];

/** Fixed denylist checked independently of story scope, at any depth, ignoring letter case. */
export function isProtectedPath(path: string): boolean {
  const parts = path.toLowerCase().split("/");
  const name = parts.at(-1) ?? "";
  return (
    parts.some((part) => PROTECTED_DIRECTORIES.some((entry) => entry.toLowerCase() === part)) ||
    PROTECTED_NAMES.some((entry) => entry.toLowerCase() === name)
  );
}

/** A story changed something it may not; these count towards skipping the story. */
export class ScopeViolation extends RalphError {
  public constructor(message: string) {
    super(message, EXIT.scope);
  }
}

/**
 * The given untracked paths (directories end in a slash) that a `.gitignore` of the live repository
 * covers; none if Git fails.
 */
export function gitIgnored(repoRoot: string, candidates: string[]): ReadonlySet<string> {
  if (!candidates.length) return new Set();
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
  const result = spawnSync(
    "git",
    ["-C", repoRoot, "-c", "core.fsmonitor=false", "check-ignore", "-v", "-z", "--stdin"],
    {
      env,
      input: `${candidates.join("\0")}\0`,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      timeout: 60_000,
    },
  );
  if (result.error || result.status !== 0) return new Set();
  const fields = result.stdout.split("\0");
  const ignored = new Set<string>();
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const [source = "", , pattern = "", path = ""] = fields.slice(index, index + 4);
    // Personal exclude files do not count, and `!` marks a path that a pattern keeps.
    if (basename(source) === ".gitignore" && !isAbsolute(source) && !pattern.startsWith("!"))
      ignored.add(path);
  }
  return ignored;
}

/** Refuses runtime, protected and out-of-scope changes. */
function assertStoryChanges(
  story: Story,
  changed: string[],
  reportPath: string,
  prefix: string,
  options: CliOptions,
): void {
  const reject = (what: string, found: string[]): void => {
    if (found.length)
      throw new ScopeViolation(
        `Story ${story.id} modified ${what}:\n${found.map((path) => `- ${path}`).join("\n")}\nThe isolated workspace was discarded; the live repository was not changed`,
      );
  };
  reject(
    "Ralph runtime paths, which are never writable",
    changed.filter((path) => path !== reportPath && isRuntimePath(path, prefix, options)),
  );
  const exempt = (path: string): boolean =>
    path === reportPath || (options.requireLearningEntry && path === `${prefix}learnings.md`);
  reject(
    "protected paths, which no story scope can unlock",
    changed.filter((path) => !exempt(path) && isProtectedPath(path)),
  );
  reject(
    "files outside scope",
    changed.filter((path) => !exempt(path) && !pathMatchesScope(story, path)),
  );
}

/** Stops promotion after cancellation; the isolated workspace is discarded. */
function abandon(paths: RuntimePaths, transaction: { journalPath: string } | undefined): number {
  if (transaction) recoverTransaction(paths);
  return ABORT_EXIT;
}

export async function processStory(
  paths: RuntimePaths,
  prd: Prd,
  story: Story,
  mode: Mode,
  sandbox: string,
  options: CliOptions,
  logger: Logger,
): Promise<number> {
  const reportPath = extractReportPath(createdLine(story), prd, paths, options.strictReportDir);
  if (options.action === "dry-run") {
    logger.log(`dry-run: would execute story=${story.id} mode=${mode} (tool not invoked)`);
    logger.log(`dry-run: would persist report=${reportPath} for ${story.id}`);
    return 0;
  }
  let transaction: Awaited<ReturnType<typeof beginTransaction>> | undefined;
  const workspace: Workspace = { root: paths.repoRoot };
  const prefix = mode === "fixing" ? packagePrefix(paths) : "";
  const learnings = `${prefix}learnings.md`;
  let learningBefore: Buffer | undefined;
  const begin = async (): Promise<void> => {
    // Finishes the cleanup of a committed transaction whose files could not be removed before.
    recoverTransaction(paths);
    transaction = await beginTransaction(paths, options.signal);
    workspace.root = transaction.workspace;
    if (options.requireLearningEntry) learningBefore = readLearnings(workspace.root, learnings);
  };
  try {
    if (mode === "fixing") {
      await begin();
      workspace.renew = async () => {
        transaction = undefined;
        await begin();
      };
      workspace.running = (pgid) => {
        if (transaction) recordProvider(transaction.journalPath, pgid);
      };
      logger.event("INFO", `fixing_transaction_started story=${story.id}`);
    }
    const prompt = buildPrompt(
      paths,
      story,
      mode,
      reportPath,
      sandbox,
      options,
      workspace.root,
      prd.defaults.lint_detection_order,
    );
    logger.event("STORY_START", `id=${story.id} mode=${mode} report=${reportPath}`);
    logger.log(`story=${story.id} mode=${mode}`);
    const result = await runCodex(
      paths,
      story.id,
      prompt,
      workspace,
      mode,
      sandbox,
      options,
      logger,
    );
    if (result.code === CONTAINMENT_EXIT) {
      // Keep the isolated workspace and journal; recovery refuses cleanup until an explicit discard.
      if (transaction) {
        try {
          markContainmentUncertain(paths, transaction.journalPath);
        } catch (error) {
          logger.event(
            "ERROR",
            `story=${story.id} containment_mark_failed error=${errorMessage(error)}`,
          );
          // Block automatic recovery even though the journal could not be marked.
          let id = transaction.journalPath;
          try {
            writeContainmentSentinel(paths, transaction.journalPath);
            id = pendingTransaction(paths)?.id ?? id;
          } catch {
            /* the journal path in the message is the remaining evidence */
          }
          throw new RalphError(
            `Story ${story.id} stopped with uncertain provider containment and the journal ${id} could not be marked (${errorMessage(error)}); confirm the provider process group has exited, then run --discard-transaction ${id}`,
            EXIT.scope,
          );
        }
      }
      transaction = undefined;
      return result.code;
    }
    if (mode === "fixing" && transaction) {
      const dropped = dropNewPaths(paths, transaction.journalPath, (added) => {
        const files = added.filter((candidate) => {
          const path = candidate.replace(/\/$/u, "");
          return (
            path !== reportPath &&
            path !== learnings &&
            !isRuntimePath(path, prefix, options) &&
            !pathMatchesScope(story, path)
          );
        });
        return gitIgnored(paths.repoRoot, files);
      });
      if (dropped.length)
        logger.warn(
          `story ${story.id}: left out ${dropped.length} new ignored path(s): ${dropped.join(", ")}`,
        );
      assertStoryChanges(
        story,
        transactionDiff(paths, transaction.journalPath),
        reportPath,
        prefix,
        options,
      );
    }
    if (result.code !== 0) {
      if (transaction) {
        recoverTransaction(paths);
        transaction = undefined;
      }
      return result.code;
    }
    let learningAfter: Buffer | undefined;
    if (mode === "fixing" && options.requireLearningEntry) {
      learningAfter = readLearnings(workspace.root, learnings);
      if (!appended(learningBefore, learningAfter))
        throw new RalphError(
          `fixing story ${story.id} requires at least one new learnings.md entry, appended to the existing content`,
          EXIT.tool,
        );
    }
    if (options.signal?.aborted) return abandon(paths, transaction);
    atomicWriteRelative(workspace.root, reportPath, result.report);
    const written = markPassed(paths, prd, story.id, reportPath, workspace.root);
    if (transaction) {
      if (options.signal?.aborted) return abandon(paths, transaction);
      // The files Ralph wrote or checked must be promoted exactly as they were then.
      const expected = new Map([
        [reportPath, sha256(result.report)],
        [relative(paths.repoRoot, paths.prdFile).split("\\").join("/"), sha256(written)],
      ]);
      if (learningAfter) expected.set(learnings, sha256(learningAfter));
      const promoted = prepareTransaction(paths, transaction.journalPath, expected);
      // Checked again on the manifest that is promoted: a late writer may have changed more.
      assertStoryChanges(
        story,
        promoted.filter((path) => !expected.has(path)),
        reportPath,
        prefix,
        options,
      );
      const drift = verifyTransaction(paths, transaction.journalPath);
      if (drift.length)
        throw new RalphError(
          `Live repository drift detected before promoting story ${story.id}: ${drift.join(", ")}`,
          EXIT.scope,
        );
      if (options.signal?.aborted) return abandon(paths, transaction);
      promoteTransaction(paths, transaction.journalPath);
      transaction = undefined;
      logger.event("INFO", `fixing_transaction_committed story=${story.id}`);
    }
    try {
      clearFailure(paths, story.id);
    } catch (error) {
      // The story is already recorded; a damaged counter file must not end the run here.
      logger.warn(`could not clear the failure count for ${story.id}: ${errorMessage(error)}`);
    }
    if (options.autoSyncAgents && mode === "fixing") {
      const agentsPath = `${packagePrefix(paths)}AGENTS.md`;
      if (pathMatchesScope(story, agentsPath)) {
        try {
          const synced = syncAgents(dirname(paths.prdFile));
          logger.event(
            "INFO",
            synced ? "agents_synced_from_learnings" : "agents_sync_from_learnings_unchanged",
          );
        } catch {
          logger.event("WARN", "agents_sync_from_learnings_failed");
        }
      } else
        logger.event(
          "WARN",
          `agents_sync_skipped_out_of_scope story=${story.id} path=${agentsPath}`,
        );
    }
    logger.event("STORY_COMPLETE", `id=${story.id} report=${reportPath}`);
    return 0;
  } catch (error) {
    if (transaction) {
      try {
        recoverTransaction(paths);
      } catch (failure) {
        // The private journal stays for the next run, and the user has to hear about it.
        if (options.signal?.aborted) throw failure;
      }
    }
    // An interrupted copy is a cancellation, not a failed story.
    if (options.signal?.aborted) return ABORT_EXIT;
    throw error;
  }
}
