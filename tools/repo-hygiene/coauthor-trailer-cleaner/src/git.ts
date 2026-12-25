/** Exact-OID history transactions; no checkout resets or wildcard ref mutation. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { cleanMessage, hasExtendedTrailer, transformCommit, type Target } from "./objects.js";

export interface Repository {
  url: string;
  path: string;
}
export interface RewriteOptions {
  targets: readonly Target[];
  dryRun: boolean;
  validateOnly: boolean;
  noPush: boolean;
  backupRemote: string;
  deleteRecoveryBranch?: boolean;
  allowBackupPush?: boolean;
}
export interface RewriteResult {
  original: string;
  rewritten: string;
  commits: number;
  changedCommits: number;
  invalidatedSignatures: number;
  recoveryRef?: string;
  /** Remote still holding the unrewritten backup ref (it retains the targeted trailers). */
  backupRemoteRetained?: string;
  /** Local refs other than the recovery ref that still contain a rewritten original commit. */
  residualRefs?: string[];
  /** An --apply found no commit to rewrite, so no refs were created or pushed. */
  nothingToChange?: boolean;
  /** Non-fatal problems found before or after a rewrite. */
  warnings?: string[];
  /** After a local-only rewrite: the leased push that publishes it. */
  publishCommand?: string;
  /** After a local-only rewrite: moves the branch back to the recovery ref. */
  restoreCommand?: string;
}
/** Recognised GitHub remote shapes; owner and repository capture groups come first. */
const GITHUB_URLS = [
  /^https:\/\/(?:[^/@\s]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  /^ssh:\/\/git@github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  /^git:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
];
export function githubIdentity(url: string): string {
  for (const pattern of GITHUB_URLS) {
    const match = url.trim().match(pattern);
    if (match) return `${match[1]}/${match[2]}`.toLowerCase();
  }
  throw new Error(`Unsupported GitHub URL: ${url}`);
}
export function git(
  path: string,
  args: readonly string[],
  input?: Buffer | string,
  overrides: NodeJS.ProcessEnv = {},
): Buffer {
  const environment = {
    ...process.env,
    ...overrides,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
  ])
    delete environment[key as keyof typeof environment];
  const child = spawnSync("git", ["-C", path, ...args], {
    input,
    env: environment,
    maxBuffer: 256 * 1024 * 1024, // rev-list prints 41 bytes per commit; fits ~1M commits
  });
  if (child.error) throw child.error;
  if (child.status !== 0)
    throw new Error(
      `git ${args.includes("update-ref") ? "update-ref" : args[0]} failed: ${child.stderr.toString("utf8").slice(-4096)}`,
    );
  return child.stdout;
}
function text(path: string, ...args: string[]): string {
  return git(path, args).toString("utf8").trim();
}
function oid(path: string, ref: string): string {
  return text(path, "rev-parse", "--verify", `${ref}^{commit}`);
}
function clean(path: string): boolean {
  return git(path, ["status", "--porcelain", "--untracked-files=all"]).length === 0;
}
function referenceTransactions(
  path: string,
  branch: string,
  expected: string,
): { update: (commands: string[]) => void; close: () => void } {
  // The guard reads HEAD and HEAD.lock as files, which reftable storage does not provide.
  if (text(path, "rev-parse", "--show-ref-format") === "reftable")
    throw new Error("Reftable ref storage is unsupported; refusing rewrite");
  const head = text(path, "rev-parse", "--path-format=absolute", "--git-path", "HEAD");
  const existingHook = text(
    path,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "hooks/reference-transaction",
  );
  let original = "";
  try {
    accessSync(existingHook, constants.X_OK);
    original = existingHook;
  } catch (error) {
    if (
      !error ||
      typeof error !== "object" ||
      !("code" in error) ||
      !["ENOENT", "EACCES"].includes(String(error.code))
    )
      throw error;
  }
  const directory = mkdtempSync(join(tmpdir(), "rae-history-ref-guard-"));
  try {
    chmodSync(directory, 0o700);
    const hook = join(directory, "reference-transaction");
    copyFileSync(new URL("./ref-guard.js", import.meta.url), hook);
    chmodSync(hook, 0o700);
    const receipt = join(directory, "prepared");
    const environment = {
      RAE_HISTORY_HEAD_PATH: head,
      RAE_HISTORY_BRANCH: branch,
      RAE_HISTORY_REFERENCE_HOOK: original,
      RAE_HISTORY_PREPARED_RECEIPT: receipt,
    };
    // Prove the installed Git invokes the guard before any ref mutation. Older
    // implementations that ignore this hook cannot silently bypass protection.
    git(
      path,
      ["-c", `core.hooksPath=${directory}`, "update-ref", "--stdin", "--no-deref"],
      ["start", `verify ${branch} ${expected}`, "prepare", "abort", ""].join("\n"),
      environment,
    );
    if (!existsSync(receipt))
      throw new Error("Git reference-transaction guards are unavailable; refusing rewrite");
    return {
      update(commands) {
        git(
          path,
          ["-c", `core.hooksPath=${directory}`, "update-ref", "--stdin", "--no-deref"],
          ["start", ...commands, "prepare", "commit", ""].join("\n"),
          {
            ...environment,
          },
        );
      },
      close() {
        rmSync(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
function tree(path: string, commit: string): string {
  return text(path, "rev-parse", `${commit}^{tree}`);
}

/** Raw commit objects in the order requested, read by one Git process per batch. */
function readCommits(path: string, oids: readonly string[]): Buffer[] {
  const commits: Buffer[] = [];
  for (let index = 0; index < oids.length; index += 1000) {
    const batch = oids.slice(index, index + 1000);
    const output = git(path, ["cat-file", "--batch"], `${batch.join("\n")}\n`);
    let offset = 0;
    for (const commit of batch) {
      const end = output.indexOf("\n", offset);
      const [name, type, size] = output.subarray(offset, end).toString("ascii").split(" ");
      if (end < 0 || name !== commit || type !== "commit")
        throw new Error(`Cannot read commit ${commit}`);
      offset = end + 1 + Number(size);
      commits.push(output.subarray(end + 1, offset));
      offset++;
    }
  }
  return commits;
}
function messageOf(raw: Buffer): Buffer {
  return raw.subarray(raw.indexOf(Buffer.from("\n\n")) + 2);
}
/** The first header line of a commit object names its tree. */
function treeLine(raw: Buffer): string {
  return raw.subarray(0, raw.indexOf("\n")).toString("ascii");
}
/** Hash (and optionally store) a transformed commit; a failure names the commit it came from. */
function hashCommit(path: string, source: string, bytes: Buffer, store: boolean): string {
  try {
    return git(path, ["hash-object", "-t", "commit", ...(store ? ["-w"] : []), "--stdin"], bytes)
      .toString("ascii")
      .trim();
  } catch (error) {
    throw new Error(`Commit ${source}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
/** `transformCommit`, with the commit named in its errors. */
function transform(
  commit: string,
  ...args: Parameters<typeof transformCommit>
): ReturnType<typeof transformCommit> {
  try {
    return transformCommit(...args);
  } catch (error) {
    throw new Error(`Commit ${commit}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function warn(result: RewriteResult, warning: string): void {
  result.warnings = [...(result.warnings ?? []), warning];
}
function matchesRepository(candidate: string, url: string): boolean {
  try {
    return githubIdentity(candidate) === githubIdentity(url);
  } catch {
    return false;
  }
}

/** A checkout whose GitHub remotes all name other repositories is probably not the one meant. */
function namesOtherRepository(path: string, url: string): boolean {
  const urls = text(path, "remote")
    .split("\n")
    .filter(Boolean)
    .flatMap((remote) => {
      try {
        return text(path, "remote", "get-url", "--all", remote).split("\n");
      } catch {
        // A remote known only from other settings has no URL to compare.
        return [];
      }
    });
  const github = urls.filter((candidate) => GITHUB_URLS.some((shape) => shape.test(candidate)));
  return github.length > 0 && !github.some((candidate) => matchesRepository(candidate, url));
}

/** Notes are keyed by commit id, so they do not follow a rewritten commit. */
function warnAboutNotes(path: string, changed: ReadonlySet<string>, result: RewriteResult): void {
  const noted = new Set<string>();
  // Notes only inform the user, so failing to read them must not stop the rewrite.
  const read = (what: string, ...args: string[]): string[] => {
    try {
      return text(path, ...args).split("\n");
    } catch (error) {
      warn(
        result,
        `Could not read ${what}; check for notes on rewritten commits (${error instanceof Error ? error.message : String(error)})`,
      );
      return [];
    }
  };
  for (const ref of read("the notes refs", "for-each-ref", "--format=%(refname)", "refs/notes/")) {
    if (!ref) continue;
    for (const line of read(ref, "notes", `--ref=${ref}`, "list")) {
      const [, commit] = line.split(" ");
      if (commit && changed.has(commit)) noted.add(commit);
    }
  }
  if (noted.size)
    warn(
      result,
      `${noted.size} rewritten commit(s) carry Git notes; the notes stay on the original commit ids and are not copied`,
    );
}

/** The commit a remote branch holds now, or undefined when the remote cannot be read. */
function remoteHead(path: string, remote: string, ref: string): string | undefined {
  try {
    const lines = text(path, "ls-remote", remote, ref).split("\n");
    return lines.map((line) => line.split("\t")).find(([, name]) => name === ref)?.[0] ?? "";
  } catch {
    return undefined;
  }
}

function quote(value: string): string {
  return /^[a-zA-Z0-9_./:=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}
function command(path: string, ...args: string[]): string {
  return ["git", "-C", path, ...args].map(quote).join(" ");
}

/** Commands for publishing or undoing a local-only rewrite. */
function localFollowUp(
  repository: Repository,
  branch: string,
  history: readonly string[],
  result: RewriteResult,
): void {
  const path = repository.path;
  if (result.recoveryRef)
    result.restoreCommand = command(
      path,
      "update-ref",
      branch,
      result.recoveryRef,
      result.rewritten,
    );
  // `@{upstream}` rejects a full ref name, so the tracking ref is read here.
  const [remote, ref, tracking] = text(
    path,
    "for-each-ref",
    "--format=%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream)",
    branch,
  ).split("\t");
  // "." means the upstream is a local branch, so there is nothing to publish to.
  if (!remote || remote === "." || !ref?.startsWith("refs/heads/") || !tracking) return;
  if (!text(path, "for-each-ref", "--format=%(objectname)", tracking)) {
    warn(result, `No publish command: the tracking ref of ${branch} is missing; fetch first`);
    return;
  }
  const upstream = oid(path, tracking);
  const pushUrls = text(path, "remote", "get-url", "--push", "--all", remote).split("\n");
  if (pushUrls.length !== 1 || !matchesRepository(pushUrls[0] ?? "", repository.url)) return;
  // A lease on a commit outside the rewritten history would discard the upstream's own commits.
  if (!history.includes(upstream)) {
    warn(result, `No publish command: the upstream of ${branch} has commits this branch lacks`);
    return;
  }
  const unpublished = Number(text(path, "rev-list", "--count", `${upstream}..${result.original}`));
  if (unpublished)
    warn(
      result,
      `${unpublished} commit(s) of ${branch} are not in its upstream yet; the publish command publishes them too`,
    );
  result.publishCommand = command(
    path,
    "push",
    `--force-with-lease=${ref}:${upstream}`,
    remote,
    `${result.rewritten}:${ref}`,
  );
}

/**
 * The backup push sends the original history (with the targeted trailers) off-machine. It runs
 * only when pushing is enabled or explicitly allowed, and never republishes the original history
 * to the repository being cleaned unless --allow-backup-push is passed.
 */
function authorizeBackupRemote(path: string, url: string, options: RewriteOptions): void {
  const remote = options.backupRemote;
  if (remote.startsWith("-") || !/^[a-zA-Z0-9_.-]+$/.test(remote))
    throw new Error("Invalid backup remote name");
  if (options.noPush && !options.allowBackupPush)
    throw new Error(
      `Backup remote ${remote} would push the original history while pushing is disabled; pass --push or --allow-backup-push`,
    );
  if (options.allowBackupPush) return;
  if (!text(path, "remote").split("\n").includes(remote))
    throw new Error(`Backup remote ${remote} is not a configured remote`);
  const pushUrls = text(path, "remote", "get-url", "--push", "--all", remote).split("\n");
  // A push URL that is not a recognised GitHub shape (a host alias, say) cannot be proven
  // different from the repository being cleaned, so it is refused like a match.
  const sameRepository = pushUrls.some((candidate) => {
    try {
      return githubIdentity(candidate) === githubIdentity(url);
    } catch {
      return true;
    }
  });
  if (sameRepository)
    throw new Error(
      `Backup remote ${remote} pushes to the repository being cleaned or to a URL that cannot be proven different, which would republish the original history; use a different remote or pass --allow-backup-push`,
    );
}

/** Refs that still reach any rewritten original commit, i.e. residual exposure of the trailers. */
function residualRefs(path: string, originals: readonly string[], exclude: string[]): string[] {
  const refs = new Set<string>();
  for (let index = 0; index < originals.length; index += 200) {
    const contains = originals
      .slice(index, index + 200)
      .flatMap((commit) => ["--contains", commit]);
    for (const ref of text(path, "for-each-ref", "--format=%(refname)", ...contains).split("\n"))
      if (ref && !exclude.includes(ref)) refs.add(ref);
  }
  return [...refs].sort();
}

/** Parent OIDs from a raw commit header. */
function parents(raw: Buffer): string[] {
  const header = raw.subarray(0, raw.indexOf(Buffer.from("\n\n"))).toString("latin1");
  return header
    .split("\n")
    .filter((line) => line.startsWith("parent "))
    .map((line) => line.slice(7));
}

export function rewriteRepository(repository: Repository, options: RewriteOptions): RewriteResult {
  githubIdentity(repository.url);
  const path = repository.path;
  if (!isAbsolute(path)) throw new Error("Local repository path must be absolute");
  if (text(path, "rev-parse", "--is-inside-work-tree") !== "true")
    throw new Error("A worktree is required");
  if (text(path, "rev-parse", "--is-shallow-repository") !== "false")
    throw new Error("Shallow history is unsupported");
  if (existsSync(text(path, "rev-parse", "--path-format=absolute", "--git-path", "info/grafts")))
    throw new Error("Grafted history is unsupported");
  const branch = text(path, "symbolic-ref", "--quiet", "HEAD");
  const original = oid(path, branch);
  if (!options.validateOnly && !options.dryRun && !clean(path))
    throw new Error("Repository worktree must be clean before rewrite");
  let upstreamRemote = "",
    upstreamRef = "",
    upstreamPushUrl = "",
    expectedUpstream = "";
  if (!options.noPush) {
    [upstreamRemote, upstreamRef] = text(
      path,
      "for-each-ref",
      "--format=%(upstream:remotename)%09%(upstream:remoteref)",
      branch,
    ).split("\t");
    if (!upstreamRemote || !upstreamRef?.startsWith("refs/heads/"))
      throw new Error("Current branch must track a remote branch");
    expectedUpstream = oid(path, "@{upstream}");
    if (expectedUpstream !== original)
      throw new Error("Branch must be in sync with upstream before push rewrite");
    const matching = text(path, "remote")
      .split("\n")
      .filter((remote) => {
        const urls = text(path, "remote", "get-url", "--all", remote).split("\n");
        return urls.some((url) => {
          try {
            return githubIdentity(url) === githubIdentity(repository.url);
          } catch {
            return false;
          }
        });
      });
    if (matching.length !== 1 || matching[0] !== upstreamRemote)
      throw new Error("Expected exactly one matching GitHub upstream remote");
    const pushUrls = text(path, "remote", "get-url", "--push", "--all", upstreamRemote).split("\n");
    if (pushUrls.length !== 1 || githubIdentity(pushUrls[0]) !== githubIdentity(repository.url))
      throw new Error("Push URL differs from authorized repository");
    upstreamPushUrl = pushUrls[0];
  }
  // A dry run never pushes, so it does not need the backup remote authorized.
  if (options.backupRemote && !(options.dryRun && !options.validateOnly))
    authorizeBackupRemote(path, repository.url, options);
  const result: RewriteResult = {
    original,
    rewritten: original,
    commits: 0,
    changedCommits: 0,
    invalidatedSignatures: 0,
  };
  if (namesOtherRepository(path, repository.url)) {
    const mismatch = `No GitHub remote of ${path} matches ${repository.url}`;
    if (!options.dryRun) throw new Error(`${mismatch}; refusing rewrite`);
    warn(result, `${mismatch}; --apply would be refused`);
  }
  const leftover = text(
    path,
    "for-each-ref",
    "--format=%(refname)",
    "refs/coauthor-trailer-cleaner/",
  );
  if (leftover)
    warn(
      result,
      `Refs from earlier runs still keep original commits and their trailers reachable: ${leftover.split("\n").join(", ")}`,
    );
  if (options.validateOnly) return result;
  const history = text(path, "rev-list", "--reverse", "--topo-order", original).split("\n");
  const originals = readCommits(path, history);
  const extended = history.filter((_commit, index) =>
    hasExtendedTrailer(messageOf(originals[index]), options.targets),
  );
  if (extended.length)
    warn(
      result,
      `${extended.length} commit(s) have a line that starts with a targeted trailer and continues; such lines are left unchanged: ${extended.slice(0, 5).join(", ")}`,
    );
  if (options.dryRun) {
    // Compute the transformation in memory: hash-object without -w writes nothing.
    const mapping = new Map<string, string>();
    const changedCommits = new Set<string>();
    history.forEach((commit, index) => {
      const raw = originals[index];
      const transformed = transform(commit, raw, mapping, options.targets);
      const changed = !transformed.bytes.equals(raw);
      mapping.set(commit, changed ? hashCommit(path, commit, transformed.bytes, false) : commit);
      result.commits++;
      if (changed) {
        result.changedCommits++;
        changedCommits.add(commit);
      }
      result.invalidatedSignatures += transformed.invalidatedSignatures;
    });
    warnAboutNotes(path, changedCommits, result);
    return result;
  }
  // Scan first: a no-op apply must not create recovery/transaction refs or push.
  const scanned = new Map<string, string>();
  const unchanged = history.every((commit, index) => {
    scanned.set(commit, commit);
    return transform(commit, originals[index], scanned, options.targets).bytes.equals(
      originals[index],
    );
  });
  if (unchanged) {
    result.commits = scanned.size;
    result.nothingToChange = true;
    return result;
  }
  const guard = referenceTransactions(path, branch, original);
  try {
    const suffix = `${new Date().toISOString().replace(/[^0-9]/g, "")}-${randomBytes(6).toString("hex")}`;
    // Outside refs/heads/ so branch push globs and mirror-less pushes never publish it.
    const recovery = `refs/coauthor-trailer-cleaner/recovery/${suffix}`;
    const transaction = `refs/coauthor-trailer-cleaner/transactions/${suffix}`;
    result.recoveryRef = recovery;
    const assertState = (expected: string): void => {
      if (
        text(path, "symbolic-ref", "--quiet", "HEAD") !== branch ||
        oid(path, branch) !== expected ||
        !clean(path)
      )
        throw new Error(
          `Repository changed; retained recovery ${recovery} and transaction ${transaction}`,
        );
    };
    assertState(original);
    guard.update([
      `verify ${branch} ${original}`,
      `create ${recovery} ${original}`,
      `create ${transaction} ${original}`,
    ]);
    try {
      if (options.backupRemote) {
        git(path, ["push", "--", options.backupRemote, `${original}:${recovery}`]);
        result.backupRemoteRetained = options.backupRemote;
      }
      const mapping = new Map<string, string>();
      // Earliest rewritten originals: every ref reaching a rewritten commit reaches one of these.
      const exposed: string[] = [];
      for (const [index, commit] of history.entries()) {
        const raw = originals[index];
        const transformed = transform(commit, raw, mapping, options.targets);
        const rewritten = transformed.bytes.equals(raw)
          ? commit
          : hashCommit(path, commit, transformed.bytes, true);
        if (rewritten !== commit && parents(raw).every((parent) => mapping.get(parent) === parent))
          exposed.push(commit);
        mapping.set(commit, rewritten);
        result.commits++;
        if (rewritten !== commit) result.changedCommits++;
        result.invalidatedSignatures += transformed.invalidatedSignatures;
      }
      const rewritten = mapping.get(original);
      if (!rewritten) throw new Error("Missing rewritten HEAD");
      // Verify before any ref moves so a failure never reaches the branch or remote.
      // Read back what Git stored, not the bytes computed above.
      const stored = readCommits(
        path,
        history.map((commit) => mapping.get(commit) ?? commit),
      );
      const changedCommits = new Set<string>();
      stored.forEach((raw, index) => {
        if (treeLine(raw) !== treeLine(originals[index])) throw new Error("Tree mismatch");
        const message = messageOf(raw);
        if (!cleanMessage(message, options.targets).equals(message))
          throw new Error("Target verification failed");
        if (mapping.get(history[index]) !== history[index]) changedCommits.add(history[index]);
      });
      warnAboutNotes(path, changedCommits, result);
      result.rewritten = rewritten;
      assertState(original);
      guard.update([
        `verify ${recovery} ${original}`,
        `update ${transaction} ${rewritten} ${original}`,
        `update ${branch} ${rewritten} ${original}`,
      ]);
      assertState(rewritten);
      if (!options.noPush) {
        try {
          guard.update([
            `verify ${recovery} ${original}`,
            `verify ${transaction} ${rewritten}`,
            `verify ${branch} ${rewritten}`,
          ]);
          git(path, [
            "push",
            upstreamRemote,
            `--force-with-lease=${upstreamRef}:${expectedUpstream}`,
            `${rewritten}:${upstreamRef}`,
          ]);
        } catch (error) {
          // A lost connection can report a failure for a push the server accepted.
          // Ask where the push went; the remote's fetch URL may be somewhere else.
          const published = remoteHead(path, upstreamPushUrl, upstreamRef);
          if (published === rewritten)
            warn(result, "git push reported a failure, but the remote holds the rewritten commit");
          else {
            try {
              assertState(rewritten);
              if (tree(path, original) !== tree(path, rewritten))
                throw new Error("Rollback refused: tree mismatch");
              guard.update([
                `verify ${recovery} ${original}`,
                `verify ${transaction} ${rewritten}`,
                `update ${branch} ${original} ${rewritten}`,
              ]);
            } catch (rollbackError) {
              throw new Error(
                rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
                { cause: error },
              );
            }
            const unknown =
              published === undefined
                ? `; the remote state is unknown, check it with ${command(path, "ls-remote", upstreamRemote, upstreamRef)} before pulling`
                : "";
            throw new Error(
              `Push failed; restored local branch and retained ${recovery} and ${transaction}${unknown}`,
              { cause: error },
            );
          }
        }
      }
      assertState(rewritten);
      // The recovery branch is kept unless explicitly requested otherwise.
      guard.update([
        `verify ${branch} ${rewritten}`,
        ...(options.deleteRecoveryBranch ? [`delete ${recovery} ${original}`] : []),
        `delete ${transaction} ${rewritten}`,
      ]);
      if (options.deleteRecoveryBranch) {
        delete result.recoveryRef;
        if (result.backupRemoteRetained) {
          try {
            git(path, ["push", "--", result.backupRemoteRetained, `:${recovery}`]);
            delete result.backupRemoteRetained;
          } catch {
            // Reported through backupRemoteRetained; the rewrite itself succeeded.
          }
        }
      }
      try {
        result.residualRefs = residualRefs(path, exposed, [recovery]);
      } catch (error) {
        // The rewrite is complete; failing to enumerate leftovers must not report it as failed.
        warn(
          result,
          `Could not check for residual refs (${error instanceof Error ? error.message : String(error)}); inspect refs that contain the original commits`,
        );
      }
      if (options.noPush) {
        try {
          localFollowUp(repository, branch, history, result);
        } catch (error) {
          warn(
            result,
            `Could not prepare the follow-up commands (${error instanceof Error ? error.message : String(error)})`,
          );
        }
      }
      return result;
    } catch (error) {
      // Both refs exist from here on, so every failure has to say where they are.
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes(recovery) && message.includes(transaction)) throw error;
      throw new Error(`${message} (retained recovery ${recovery} and transaction ${transaction})`, {
        cause: error instanceof Error ? error.cause : undefined,
      });
    }
  } finally {
    guard.close();
  }
}
