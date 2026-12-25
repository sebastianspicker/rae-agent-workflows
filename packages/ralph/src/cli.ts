#!/usr/bin/env node
/** Implements Ralph's command-line lifecycle and stable exit-code contract. */
import { closeSync, existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { syncBranch } from "./branch.js";
import { EXIT, RalphError, errorMessage } from "./errors.js";
import {
  assertInstallPlatform,
  assertNodeVersion,
  parseArgs,
  resolvePaths,
  USAGE,
  VERSION,
} from "./config.js";
import { Logger } from "./logger.js";
import { archiveState } from "./helper.js";
import { RunLock, lockState } from "./lock.js";
import { applyDefaults, loadPrd, openStories, storyById } from "./prd.js";
import {
  aggregateReports,
  appendProgress,
  clearFailure,
  exportState,
  importState,
  incrementFailure,
  resetSkipped,
  resetStory,
  skipStory,
  writeProgress,
} from "./state.js";
import {
  codexExecutable,
  exitReason,
  modelPreflight,
  processStory,
  ScopeViolation,
} from "./runner.js";
import { openRoot } from "@rae/fs-bridge";
import { CONTAINMENT_EXIT } from "./supervisor.js";
import { securityPreflight } from "./preflight.js";
import {
  clearContainmentSentinel,
  containmentSentinelPath,
  orphanedPointer,
  pendingTransaction,
  recoverTransaction,
  removePointer,
  retainTransaction,
  transactionStatus,
} from "./transaction.js";
import { appendRelative, atomicWriteRelative } from "./safe-fs.js";
import type { CliOptions, Mode, Prd, RuntimePaths, Story } from "./types.js";

function ensureRuntimeFiles(paths: RuntimePaths): void {
  for (const path of [paths.runLog, paths.eventLog])
    appendRelative(paths.repoRoot, relative(paths.repoRoot, path).split("\\").join("/"), "");
}

function status(paths: RuntimePaths, prd: Prd, mode: Mode, options: CliOptions): void {
  const passed = prd.stories.filter((story) => story.passes).length;
  const skipped = prd.stories.filter((story) => story.skipped).length;
  const remaining = prd.stories.length - passed - skipped;
  const open = openStories(prd, mode);
  const next = open[0];
  const lock = lockState(paths);
  if (options.statusFormat === "json") {
    process.stdout.write(
      `${JSON.stringify({ command: "status", mode, stories: { total: prd.stories.length, passed, skipped, remaining_total: remaining, remaining_mode: open.length }, next: { id: next?.id ?? null, priority: next?.priority ?? null }, lock })}\n`,
    );
  } else if (options.statusFormat === "compact")
    process.stdout.write(
      `mode=${mode} stories=${prd.stories.length}/${passed}/${skipped}/${remaining} next=${next?.id ?? "(none)"} lock=${lock.stale ? "stale" : lock.held ? "held" : "not_held"}\n`,
    );
  else
    process.stdout.write(
      `Mode: ${mode}\nStories: ${prd.stories.length} total, ${passed} passed, ${skipped} skipped, ${remaining} remaining\nOpen in mode (${mode}): ${open.length}\nNext: ${next ? `${next.id} (priority ${next.priority})` : "(none)"}\nLock: ${lock.status}\n`,
    );
}

function listStories(prd: Prd, mode: Mode, options: CliOptions): void {
  const stories = openStories(prd, mode);
  if (options.listFormat === "json")
    process.stdout.write(
      `${JSON.stringify(stories.map(({ id, priority, mode: storyMode, title }) => ({ id, priority, mode: storyMode, title })))}\n`,
    );
  else
    for (const story of stories)
      process.stdout.write(
        options.listFormat === "ids"
          ? `${story.id}\n`
          : options.listFormat === "id+title"
            ? `${story.id}\t${story.title}\n`
            : `${story.id}\tpriority=${story.priority}\tmode=${story.mode}\t${story.title}\n`,
      );
}

function codexStatus(repoRoot: string): "found" | "missing" {
  try {
    codexExecutable(repoRoot);
    return "found";
  } catch {
    return "missing";
  }
}

interface ConfigCheck {
  ok: boolean;
  detail: string;
}

/** Probes one prerequisite with the same code the runner uses; the detail names the failure. */
function probe(run: () => string): ConfigCheck {
  try {
    return { ok: true, detail: run() };
  } catch (error) {
    return { ok: false, detail: errorMessage(error) };
  }
}

function fsBridgeStatus(paths: RuntimePaths): ConfigCheck {
  return probe(() => {
    closeSync(openRoot(paths.repoRoot));
    return "ok";
  });
}

/** Reports PRD (already parsed by now), Node, fs bridge and Codex; failures exit non-zero, Codex only when `requireCodex`. */
function validateConfig(
  paths: RuntimePaths,
  prd: Prd,
  mode: Mode,
  options: CliOptions,
  requireCodex: boolean,
): void {
  void prd;
  const lock = lockState(paths);
  const checks = {
    node: probe(() => {
      assertNodeVersion();
      return process.versions.node;
    }),
    fs_bridge: fsBridgeStatus(paths),
    tool: probe(() => {
      codexExecutable(paths.repoRoot);
      return "found";
    }),
  };
  const failures = Object.entries(checks).filter(
    ([name, check]) => !check.ok && (requireCodex || name !== "tool"),
  );
  const ok = failures.length === 0;
  // Reported, not failed: the next run recovers most pending transactions by itself.
  const transaction = requireCodex ? describeTransaction(pendingSummary(paths)) : undefined;
  const label = (check: ConfigCheck): string => (check.ok ? "ok" : `FAILED (${check.detail})`);
  if (options.outputFormat === "json")
    process.stdout.write(
      `${JSON.stringify({
        command: "validate-config",
        ok,
        mode,
        checks: {
          prd: "ok",
          node: label(checks.node),
          fs_bridge: label(checks.fs_bridge),
          tool: checks.tool.ok ? "found" : "missing",
          lock: lock.held ? "held" : "not_held",
          ...(transaction ? { transaction } : {}),
        },
        failures: failures.map(([name, check]) => ({ check: name, detail: check.detail })),
      })}\n`,
    );
  else
    process.stderr.write(
      `[ralph] Checklist: PRD ok, Node ${label(checks.node)}, fs bridge ${label(checks.fs_bridge)}, codex ${checks.tool.ok ? "found" : `missing (${checks.tool.detail})`}, lock ${lock.held ? "held" : "not held"}${transaction ? `, pending transaction ${transaction}` : ""}\n`,
    );
  const [first] = failures;
  if (first)
    throw new RalphError(
      `Check failed: ${first[0] === "tool" ? "codex" : first[0]}: ${first[1].detail}`,
      first[0] === "tool" ? EXIT.tool : EXIT.general,
    );
}

function pendingSummary(paths: RuntimePaths): ReturnType<typeof transactionStatus> | string {
  try {
    return transactionStatus(paths);
  } catch (error) {
    return `unavailable: ${errorMessage(error)}`;
  }
}

function describeTransaction(transaction: ReturnType<typeof pendingSummary>): string {
  if (typeof transaction === "string") return transaction;
  return transaction
    ? `${transaction.id ?? "?"} (state=${transaction.state}, journal=${transaction.journal})`
    : "none";
}

/** Diagnostics work without a readable PRD, because that is when they are needed. */
function doctor({ paths, options }: BaseContext): void {
  let prd: Prd | undefined;
  let prdError: string | undefined;
  try {
    prd = loadPrd(paths);
  } catch (error) {
    prdError = errorMessage(error);
  }
  const mode = options.mode ?? prd?.defaults.mode_default ?? "audit";
  const lock = lockState(paths);
  const bridge = fsBridgeStatus(paths);
  const transaction = pendingSummary(paths);
  const sentinel = containmentSentinelPath(paths) ?? null;
  const reportDir = prd?.defaults.report_dir;
  const ready =
    Boolean(reportDir) && !reportDir?.startsWith("/") && !reportDir?.split("/").includes("..");
  const result = {
    command: "doctor",
    mode,
    paths: {
      repo_root: paths.repoRoot,
      package_root: paths.packageRoot,
      script_dir: paths.packageRoot,
      prd_file: paths.prdFile,
      state_dir: paths.stateDir,
    },
    dependencies: {
      tool: codexStatus(paths.repoRoot),
      python: "not-required",
      jq: "not-required",
      mktemp: "not-required",
      node: process.versions.node,
      fs_bridge: bridge.ok ? "found" : "missing",
    },
    prd: prdError ?? "ok",
    lock,
    transaction,
    containment_sentinel: sentinel,
    strict_report_dir: {
      enabled: options.strictReportDir,
      default_report_dir: reportDir || null,
      ready,
      reason: ready ? null : prd ? "defaults.report_dir is unsafe" : "PRD is not readable",
    },
  };
  if (options.outputFormat === "json") process.stdout.write(`${JSON.stringify(result)}\n`);
  else
    process.stdout.write(
      `Doctor Report\nMode: ${mode}\nRepo root: ${paths.repoRoot}\nPackage root: ${paths.packageRoot}\nPRD file: ${paths.prdFile}\nPRD: ${prdError ?? "ok"}\nState dir: ${paths.stateDir}\nDependencies: codex=${result.dependencies.tool} node=${process.versions.node} fs_bridge=${result.dependencies.fs_bridge}\nLock: ${lock.status}\nPending transaction: ${describeTransaction(transaction)}\nContainment sentinel: ${sentinel ?? "none"}\nStrict report dir: ${options.strictReportDir ? (ready ? `enabled (ready, defaults.report_dir=${reportDir})` : "enabled (not ready)") : "disabled"}\n`,
    );
}

function maybeAutoArchive(
  prd: Prd,
  paths: RuntimePaths,
  mode: Mode,
  options: CliOptions,
  logger: Logger,
): void {
  if (mode !== "fixing") {
    logger.event("INFO", `auto_archive_skipped mode=${mode}`);
    return;
  }
  const current = prd.project || "unknown-project";
  const tracking = join(paths.stateDir, ".last-project");
  const lastPrd = join(paths.stateDir, "last-prd.json");
  let previous = "";
  try {
    previous = readFileSync(tracking, "utf8").trim();
  } catch {
    /* first run */
  }
  if (options.autoArchive && previous && previous !== current) {
    archiveState(
      dirname(paths.prdFile),
      join(dirname(paths.prdFile), "archive"),
      previous,
      `auto-archive on project change (${previous} -> ${current})`,
      false,
      { prdCopy: lastPrd, repoRoot: paths.repoRoot },
    );
    logger.event("INFO", `auto_archive_on_project_change previous=${previous} current=${current}`);
  }
  const relativeTracking = relative(paths.repoRoot, tracking).split("\\").join("/");
  atomicWriteRelative(paths.repoRoot, relativeTracking, `${current}\n`);
  // The validated PRD of this run, so a later project change archives the old PRD, not the new one.
  const relativeCopy = relative(paths.repoRoot, lastPrd).split("\\").join("/");
  atomicWriteRelative(paths.repoRoot, relativeCopy, readFileSync(paths.prdFile, "utf8"));
}

/** Read-only actions create no runtime files, take no lock, and write no logs. */
function readonlyAction(action: CliOptions["action"]): boolean {
  return [
    "check",
    "doctor",
    "dry-run",
    "status",
    "validate-prd",
    "validate-config",
    "list-stories",
    "export-state",
  ].includes(action);
}

interface BaseContext {
  options: CliOptions;
  paths: RuntimePaths;
  logger: Logger;
}
interface CommandContext extends BaseContext {
  prd: Prd;
  mode: Mode;
  sandbox: string;
  maximum: number;
}
function baseContext(argv: string[]): BaseContext {
  const options = parseArgs(argv);
  const paths = resolvePaths(readonlyAction(options.action));
  if (!readonlyAction(options.action)) ensureRuntimeFiles(paths);
  const logger = new Logger(paths, options, !readonlyAction(options.action));
  return { options, paths, logger };
}
/** A missing PRD during a pending transaction is restored by recovery, not from the example. */
function readPrd(paths: RuntimePaths): Prd {
  try {
    return loadPrd(paths);
  } catch (error) {
    if (existsSync(paths.prdFile)) throw error;
    const transaction = pendingSummary(paths);
    if (!transaction) throw error;
    throw new RalphError(
      `Missing PRD file: ${paths.prdFile}; a fixing transaction is pending: ${describeTransaction(transaction)}. Do not copy the example over it: run Ralph to recover, or see --doctor and --discard-transaction`,
      EXIT.prd,
    );
  }
}
function loadContext(base: BaseContext): CommandContext {
  const { options, paths } = base;
  const prd = readPrd(paths);
  const defaults = applyDefaults(prd, options);
  options.mode = defaults.mode;
  options.model = defaults.model;
  options.reasoningEffort = defaults.reasoningEffort;
  const mode = defaults.mode;
  const sandbox = prd.defaults.sandbox_by_mode[mode];
  if (sandbox !== (mode === "fixing" ? "workspace-write" : "read-only"))
    throw new RalphError(`Invalid sandbox_by_mode mapping for mode=${mode}`, EXIT.prd);
  const configured = options.maxStoriesExplicit ? options.maxStories : defaults.maxStories;
  const maximum =
    configured === "all_open" || configured === undefined
      ? openStories(prd, mode).length
      : configured;
  return { ...base, prd, mode, sandbox, maximum };
}
function queryCommand({ options, paths, logger, prd, mode }: CommandContext): boolean {
  switch (options.action) {
    case "validate-prd":
      logger.log("PRD validation passed.");
      break;
    case "status":
      status(paths, prd, mode, options);
      break;
    case "list-stories":
      listStories(prd, mode, options);
      break;
    case "validate-config":
      validateConfig(paths, prd, mode, options, false);
      break;
    case "check":
      validateConfig(paths, prd, mode, options, true);
      status(paths, prd, mode, options);
      break;
    case "aggregate-reports": {
      const output = aggregateReports(paths, prd);
      logger.log(
        output ? `Wrote report summary to ${output}` : "No report directory; skipping aggregation.",
      );
      break;
    }
    case "export-state":
      process.stdout.write(`${JSON.stringify(exportState(prd))}\n`);
      break;
    default:
      return false;
  }
  return true;
}
function discardOrphan({ options, paths, logger }: BaseContext): boolean {
  const orphan = orphanedPointer(paths);
  if (!orphan) return false;
  if (orphan.id !== undefined && orphan.id !== options.actionValue)
    throw new RalphError(
      `--discard-transaction requires the pending journal id (${orphan.id}, journal missing)`,
      EXIT.scope,
    );
  if (!options.force)
    throw new RalphError(
      `Transaction pointer ${orphan.pointer} references missing journal ${orphan.journal}; re-run with --force to remove the pointer`,
      EXIT.scope,
    );
  removePointer(paths);
  logger.log(`Removed transaction pointer ${orphan.pointer} (journal ${orphan.journal} missing).`);
  return true;
}
function discardCommand(context: BaseContext): void {
  const { options, paths, logger } = context;
  const pending = pendingTransaction(paths, options.force === true);
  if (!pending) {
    if (discardOrphan(context)) return;
    const sentinel = containmentSentinelPath(paths);
    if (sentinel && !options.force)
      throw new RalphError(
        `No journal is pending, but ${sentinel} blocks recovery; confirm the provider process group has exited, then re-run with --force`,
        EXIT.scope,
      );
    if (options.force && clearContainmentSentinel(paths))
      logger.log("Removed the containment-uncertain sentinel; no journal was pending.");
    else logger.log("No pending fixing transaction.");
    return;
  }
  if (pending.id !== options.actionValue)
    throw new RalphError(
      `--discard-transaction requires the pending journal id (${pending.id}, state=${pending.state})`,
      EXIT.scope,
    );
  logger.log(`Retiring fixing transaction ${pending.id} (state=${pending.state}); evidence:`);
  for (const path of pending.evidence) logger.log(`  ${path}`);
  const retained = retainTransaction(paths, pending.journalPath, options.force === true);
  for (const note of retained.skipped) logger.warn(`  skipped: ${note}`);
  const where = `Evidence retained under ${retained.destination}`;
  const baselines = `external-placement baselines moved to ${retained.destination}/quarantine`;
  if (retained.promotion === "none") {
    logger.log(
      `${where}; nothing was promoted, so the live repository was not modified (${baselines}).`,
    );
    return;
  }
  if (retained.promotion === "completed") {
    logger.log(`${where}; promotion completed; evidence retained (${baselines}).`);
    return;
  }
  logger.warn(
    `${where}. Promotion had started; these live paths may be half-promoted (sibling backups were left in place; ${baselines}):`,
  );
  for (const path of retained.live) logger.warn(`  ${path}`);
}
function stateCommand(context: CommandContext): boolean {
  const { options, paths, logger, prd } = context;
  switch (options.action) {
    case "import-state":
      importState(paths, prd, options.actionValue ?? "");
      logger.log(`Imported story state from ${options.actionValue ?? ""}`);
      break;
    case "reset-story":
      resetStory(paths, prd, options.actionValue ?? "");
      logger.log(`Story ${options.actionValue ?? ""} has been reset.`);
      break;
    case "retry-failed": {
      const count = resetSkipped(paths, prd);
      logger.log(count ? `Reset ${count} skipped stories for retry.` : "No skipped stories found.");
      break;
    }
    default:
      return false;
  }
  return true;
}
function refreshProgress({ options, paths, logger, prd }: CommandContext): void {
  const path = join(dirname(paths.prdFile), "progress.txt");
  if (!options.autoProgressRefresh || !existsSync(path)) return;
  try {
    writeProgress(paths, prd);
    logger.event("INFO", `progress_snapshot_refreshed path=${path}`);
  } catch {
    logger.event("WARN", `progress_snapshot_refresh_failed path=${path}`);
  }
}
function completeStory(context: CommandContext, id: string): void {
  refreshProgress(context);
  const { options, paths, mode, logger, prd } = context;
  if (!options.autoProgressLog) return;
  try {
    // The status write re-read the PRD, so the story object from before the run is outdated.
    const story = storyById(prd, id);
    appendProgress(paths, story, mode, story.report_path ?? "");
    logger.event("INFO", `progress_log_appended story=${id}`);
  } catch {
    logger.event("WARN", `progress_log_append_failed story=${id}`);
  }
}
/** Counts a failed run and skips the story once the threshold is reached. */
function countFailure(
  context: CommandContext,
  story: Story,
  cause: string,
): { failures: number; skipped: boolean } {
  const { options, paths, logger, prd } = context;
  const failures = incrementFailure(paths, story.id);
  if (failures < options.skipAfterFailures) return { failures, skipped: false };
  const reason = `Skipped after ${failures} failed runs (${cause})`;
  skipStory(paths, prd, story.id, reason);
  clearFailure(paths, story.id);
  refreshProgress(context);
  logger.event("STORY_SKIPPED", `id=${story.id} reason=${reason}`);
  logger.log(`story=${story.id} skipped after repeated failures (count=${failures} ${cause})`);
  return { failures, skipped: true };
}
function failedStory(context: CommandContext, story: Story, code: number): void {
  const { options, paths, logger, mode } = context;
  logger.event("STORY_FAIL", `id=${story.id} mode=${mode} rc=${code}`);
  if (code === CONTAINMENT_EXIT)
    throw new RalphError(
      "Provider containment is uncertain; further stories are stopped and recovery evidence is retained",
      EXIT.scope,
    );
  const reason = exitReason(code);
  const rc = reason ? `rc=${code}: ${reason}` : `rc=${code}`;
  if (options.skipAfterFailures <= 0)
    throw new RalphError(
      `Codex exec failed for story ${story.id} (${rc}; see ${paths.runLog} for redacted details)`,
      EXIT.tool,
    );
  const { failures, skipped } = countFailure(context, story, `last_rc=${code}`);
  if (!skipped)
    throw new RalphError(
      `Codex exec failed for story ${story.id} (${rc}, failure_count=${failures} skip_after=${options.skipAfterFailures})`,
      EXIT.tool,
    );
}
/** The story's exit code, or "skipped" when a scope violation used up its attempts. */
async function executeStory(context: CommandContext, story: Story): Promise<number | "skipped"> {
  const { paths, prd, mode, sandbox, options, logger } = context;
  try {
    return await processStory(paths, prd, story, mode, sandbox, options, logger);
  } catch (error) {
    if (error instanceof ScopeViolation && options.skipAfterFailures > 0) {
      logger.event("STORY_FAIL", `id=${story.id} mode=${mode} rc=${error.exitCode}`);
      if (!countFailure(context, story, "scope violation").skipped) throw error;
      process.stderr.write(`[ralph][ERROR] story=${story.id} failed: ${error.message}\n`);
      return "skipped";
    }
    if (error instanceof RalphError && error.exitCode !== EXIT.tool) throw error;
    process.stderr.write(`[ralph][ERROR] story=${story.id} failed: ${errorMessage(error)}\n`);
    return EXIT.tool;
  }
}
function summarize(
  context: CommandContext,
  processed: number,
  passed: number,
  started: number,
): void {
  const { prd, mode, logger, options } = context;
  const remaining = openStories(prd, mode).length;
  const skipped = prd.stories.filter((story) => story.mode === mode && story.skipped).length;
  const elapsed = Math.floor((Date.now() - started) / 1000);
  logger.log(
    `summary processed=${processed} passed=${passed} remaining=${remaining} skipped=${skipped} mode=${mode} tool=codex elapsed=${elapsed}s`,
  );
  logger.event(
    "RUN_END",
    `processed=${processed} passed=${passed} remaining=${remaining} skipped=${skipped} mode=${mode} tool=codex elapsed_seconds=${elapsed}`,
  );
  if (remaining !== 0 || options.action === "dry-run") return;
  if (!prd.stories.some((story) => story.mode === mode)) {
    logger.log(`No ${mode} stories in prd.json; nothing was run.`);
    return;
  }
  if (skipped > 0)
    logger.log(`${skipped} stories skipped; use --retry-failed to reset them. Not complete.`);
  else {
    process.stdout.write("<promise>COMPLETE</promise>\n");
    logger.log("All stories complete.");
  }
}
async function runStories(context: CommandContext): Promise<void> {
  const { options, paths, logger, prd, mode, sandbox, maximum } = context;
  const dryRun = options.action === "dry-run";
  // A dry run has no side effects: no lock, logs, recovery, archive, branch sync, or provider.
  securityPreflight(options, logger);
  if (!dryRun) {
    maybeAutoArchive(prd, paths, mode, options, logger);
    syncBranch(prd, paths, mode, options, logger);
  }
  if (maximum > 0 && !dryRun) await modelPreflight(paths, options, logger);
  if (options.signal?.aborted) return;
  logger.log(`start mode=${mode} tool=codex max_stories=${maximum} sandbox=${sandbox}`);
  logger.event(
    "RUN_START",
    `mode=${mode} tool=codex max_stories=${maximum} sandbox=${sandbox} search=${options.search}`,
  );
  const started = Date.now();
  let processed = 0,
    passed = 0;
  const preview = dryRun ? openStories(prd, mode) : [];
  while (processed < maximum) {
    const story = dryRun ? preview[processed] : openStories(prd, mode)[0];
    if (!story) break;
    processed++;
    logger.log(`Processing story ${processed}/${maximum} (${story.id})`);
    const code = await executeStory(context, story);
    if (options.signal?.aborted && code !== CONTAINMENT_EXIT) return;
    if (code === "skipped") continue;
    if (code !== 0) failedStory(context, story, code);
    else if (!dryRun) {
      passed++;
      completeStory(context, story.id);
    }
  }
  summarize(context, processed, passed, started);
}
async function runLocked(base: BaseContext): Promise<number> {
  const { paths, options } = base;
  const lock = new RunLock(paths, options.staleLockSeconds);
  lock.acquire();
  const cancellation = new AbortController();
  options.signal = cancellation.signal;
  let interruption = 0;
  const cancel = (code: number): void => {
    interruption ||= code;
    cancellation.abort();
  };
  const interrupt = (): void => cancel(130);
  const terminate = (): void => cancel(143);
  const hangup = (): void => {
    // The terminal is gone, and a failed write to it must not end the cleanup.
    for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
    cancel(129);
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.on("SIGHUP", hangup);
  try {
    if (options.action === "discard-transaction") {
      discardCommand(base);
      return 0;
    }
    // Recovery comes before the PRD is read: an interrupted promotion may have changed or removed it.
    recoverTransaction(paths);
    const context = loadContext(base);
    if (stateCommand(context)) return 0;
    await runStories(context);
    return interruption;
  } catch (error) {
    if (interruption && !(error instanceof RalphError && error.exitCode === EXIT.scope))
      return interruption;
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", hangup);
    lock.release();
  }
}
async function runMain(argv: string[]): Promise<number> {
  assertNodeVersion();
  assertInstallPlatform();
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (argv.includes("--version")) {
    process.stdout.write(`ralph ${VERSION}\n`);
    return 0;
  }
  const base = baseContext(argv);
  const { action } = base.options;
  if (action === "doctor") {
    doctor(base);
    return 0;
  }
  if (action === "dry-run") {
    // A preview is read-only: it neither takes the run lock nor writes logs.
    await runStories(loadContext(base));
    return 0;
  }
  if (
    [
      "validate-prd",
      "validate-config",
      "check",
      "status",
      "list-stories",
      "aggregate-reports",
      "export-state",
    ].includes(action)
  ) {
    queryCommand(loadContext(base));
    return 0;
  }
  return runLocked(base);
}

runMain(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const exit = error instanceof RalphError ? error.exitCode : EXIT.general;
    process.stderr.write(`[ralph][ERROR] ${errorMessage(error)}\n`);
    process.exitCode = exit;
  });
