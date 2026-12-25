/** Implements journaled fixing promotion with descriptor-relative filesystem access. */
import {
  closeSync,
  cpSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  mkdirAt,
  openDirectoryAt,
  openFileAt,
  openLinkedFileAt,
  openParent,
  openRoot,
  readDirectory,
  readLinkAt,
  renameAt,
  symlinkAt,
  unlinkAt,
} from "@rae/fs-bridge";
import { EXIT, RalphError, errorMessage } from "./errors.js";
import { processStart, recycledPid } from "./lock.js";
import { atomicJson, canonicalDirectory, isoUtcCompact, isWithin, sha256 } from "./util.js";
import type {
  Identity,
  ManifestEntry,
  RuntimePaths,
  TransactionJournal,
  TransactionOperation,
} from "./types.js";

const FORMAT = 4 as const;
const FILE_MODE = 0o7777;
/** How often a file that changed while it was copied is copied again. */
const SNAPSHOT_RETRIES = 3;
/** Longest uninterrupted stretch of copying before signals are handled. */
const YIELD_MS = 25;
/** Longest symlink chain followed when a promoted link is resolved. */
const SYMLINK_HOPS = 40;
/** Error codes that mean a path's parent directory was moved or replaced. */
const MISSING_PARENT = ["ENOENT", "ENOTDIR", "ELOOP"];

/** Long filesystem work that pauses between steps, so it can run with or without yielding. */
type Work<T = void> = Generator<void, T, void>;

function drain<T>(work: Work<T>): T {
  for (;;) {
    const step = work.next();
    if (step.done) return step.value;
  }
}

/** Runs work while letting signal handlers run; an abort unwinds it at the next pause. */
async function drainYielding<T>(work: Work<T>, signal?: AbortSignal): Promise<T> {
  let resumed = 0;
  for (;;) {
    if (signal?.aborted)
      work.throw(new RalphError("interrupted while copying the repository", EXIT.general));
    const step = work.next();
    if (step.done) return step.value;
    if (Date.now() - resumed >= YIELD_MS) {
      await nextTurn();
      resumed = Date.now();
    }
  }
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}
function encoded(path: Buffer): string {
  return path.toString("base64url");
}
function decoded(value: string): Buffer {
  const path = Buffer.from(value, "base64url");
  if (
    !path.length ||
    path.includes(0) ||
    path[0] === 47 ||
    path.some((byte, index) => byte === 47 && (index === 0 || index === path.length - 1))
  )
    throw new RalphError("manifest path is invalid", EXIT.scope);
  for (const part of path.toString("binary").split("/"))
    if (part === "." || part === ".." || part === "")
      throw new RalphError("manifest path escapes the transaction root", EXIT.scope);
  return path;
}
function depth(value: string): number {
  return decoded(value).filter((byte) => byte === 47).length;
}
function under(path: Buffer, parent: Buffer): boolean {
  return (
    path.equals(parent) ||
    (path.length > parent.length &&
      path.subarray(0, parent.length).equals(parent) &&
      path[parent.length] === 47)
  );
}
function identity(fd: number): Identity {
  const stat = fstatSync(fd);
  return { device: stat.dev, inode: stat.ino };
}
function identityPath(path: string): Identity {
  const fd = openRoot(path);
  try {
    return identity(fd);
  } finally {
    closeSync(fd);
  }
}
function equal(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function readPrivateJson<T>(path: string, label: string): T {
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.geteuid?.() ||
    (stat.mode & 0o077) !== 0
  ) {
    throw new RalphError(`${label} must be a private, owned, non-linked regular file`, EXIT.scope);
  }
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    throw new RalphError(`${label} is not valid JSON: ${errorMessage(error)}`, EXIT.scope);
  }
}

function manifestPath(candidate: unknown, label: string): Buffer {
  if (!candidate || typeof candidate !== "object")
    throw new RalphError(`${label} manifest entry must be an object`, EXIT.scope);
  const entry = candidate as Partial<ManifestEntry>;
  if (typeof entry.path !== "string")
    throw new RalphError(`${label} manifest path is invalid`, EXIT.scope);
  return decoded(entry.path);
}
function validateFileEntry(entry: Partial<ManifestEntry>, label: string): void {
  if (
    !Number.isSafeInteger(entry.size) ||
    (entry.size ?? -1) < 0 ||
    typeof entry.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(entry.sha256)
  )
    throw new RalphError(`${label} file manifest entry is invalid`, EXIT.scope);
}
function validateSymlinkEntry(entry: Partial<ManifestEntry>, label: string): void {
  if (typeof entry.target !== "string")
    throw new RalphError(`${label} symlink manifest entry is invalid`, EXIT.scope);
  const target = Buffer.from(entry.target, "base64url");
  if (!target.length || target.includes(0) || target.toString("base64url") !== entry.target)
    throw new RalphError(`${label} symlink target is invalid`, EXIT.scope);
}
function validateEntryMetadata(entry: Partial<ManifestEntry>, label: string): void {
  if (
    !["dir", "file", "symlink"].includes(entry.kind ?? "") ||
    !Number.isInteger(entry.mode) ||
    (entry.mode ?? -1) < 0 ||
    (entry.mode ?? 0) > FILE_MODE
  )
    throw new RalphError(`${label} manifest entry is invalid`, EXIT.scope);
  if (entry.kind === "file") validateFileEntry(entry, label);
  if (entry.kind === "symlink") validateSymlinkEntry(entry, label);
}
function validateManifest(entries: unknown, label: string): asserts entries is ManifestEntry[] {
  if (!Array.isArray(entries))
    throw new RalphError(`${label} manifest must be an array`, EXIT.scope);
  let previous: Buffer | undefined;
  for (const candidate of entries) {
    const path = manifestPath(candidate, label);
    if (previous && Buffer.compare(previous, path) >= 0)
      throw new RalphError(`${label} manifest paths must be unique and sorted`, EXIT.scope);
    previous = path;
    validateEntryMetadata(candidate as Partial<ManifestEntry>, label);
  }
}
function validateOperationPlacement(operation: TransactionOperation): void {
  if (
    operation.placement !== undefined &&
    operation.placement !== "external" &&
    operation.placement !== "sibling"
  )
    throw new RalphError("transaction operation placement is invalid", EXIT.scope);
  if (
    operation.parent_identity !== undefined &&
    (!Number.isSafeInteger(operation.parent_identity.device) ||
      !Number.isSafeInteger(operation.parent_identity.inode))
  )
    throw new RalphError("transaction operation parent identity is invalid", EXIT.scope);
}
/** The exact shapes this module generates: `<uuid>-<role>`, or `.ralph-<uuid>-<role>` beside the target. */
function operationName(role: "staging" | "baseline" | "recovery"): RegExp {
  return new RegExp(
    `^(?:\\.ralph-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-${role}$`,
    "u",
  );
}
function validateOperationNames(operation: TransactionOperation): void {
  for (const [name, role] of [
    [operation.quarantine, "baseline"],
    [operation.staging, "staging"],
    [operation.recovery, "recovery"],
  ] as const)
    if (name !== undefined && !operationName(role).test(name))
      throw new RalphError("transaction operation name is invalid", EXIT.scope);
}
function validateOperation(operation: TransactionOperation): void {
  if (
    !operation ||
    typeof operation.path !== "string" ||
    ![
      "pending",
      "quarantining",
      "quarantined",
      "installing",
      "installed",
      "recovered",
      "conflict",
    ].includes(operation.state)
  )
    throw new RalphError("transaction operation is invalid", EXIT.scope);
  decoded(operation.path);
  validateManifest(operation.before, "operation before");
  validateManifest(operation.after, "operation after");
  validateOperationPlacement(operation);
  validateOperationNames(operation);
}
function validateJournalOperations(journal: TransactionJournal): void {
  const states = [
    "mirrored",
    "prepared",
    "applying",
    "recovering",
    "conflicted",
    "contained_uncertain",
    "committed",
    "recovered",
  ];
  if (
    !states.includes(journal.state) ||
    !Array.isArray(journal.changed) ||
    !Array.isArray(journal.promoted) ||
    !Array.isArray(journal.evidence)
  )
    throw new RalphError("transaction journal state is invalid", EXIT.scope);
  for (const key of [...journal.changed, ...journal.promoted]) {
    if (typeof key !== "string")
      throw new RalphError("transaction changed path is invalid", EXIT.scope);
    decoded(key);
  }
  if (journal.active !== null) decoded(journal.active);
  for (const operation of journal.evidence) validateOperation(operation);
  if (journal.dropped !== undefined) {
    if (!Array.isArray(journal.dropped))
      throw new RalphError("transaction dropped paths are invalid", EXIT.scope);
    for (const path of journal.dropped) manifestPath({ path }, "dropped");
  }
  const provider = journal.provider;
  if (
    provider !== undefined &&
    (!Number.isSafeInteger(provider?.pgid) ||
      provider.pgid <= 1 ||
      (provider.started !== undefined && !Number.isSafeInteger(provider.started)))
  )
    throw new RalphError("transaction provider record is invalid", EXIT.scope);
}

type EntryKind = { kind: ManifestEntry["kind"]; fd?: number; target?: Buffer };
function openKind(parentFd: number, name: Buffer, label = name.toString()): EntryKind {
  let denied = false;
  try {
    return { kind: "dir", fd: openDirectoryAt(parentFd, name) };
  } catch (error) {
    if (!["ENOTDIR", "ELOOP", "EINVAL"].includes(code(error) ?? "")) {
      if (code(error) === "ENOENT") throw error;
    }
  }
  try {
    const fd = openFileAt(parentFd, name, "read");
    if (fstatSync(fd).nlink !== 1) {
      closeSync(fd);
      throw new RalphError(`hard-linked file is not supported: ${label}`, EXIT.scope);
    }
    return { kind: "file", fd };
  } catch (error) {
    if (error instanceof RalphError) throw error;
    if (!["ELOOP", "EINVAL", "ENXIO", "EACCES", "EPERM"].includes(code(error) ?? "")) throw error;
    denied = ["EACCES", "EPERM"].includes(code(error) ?? "");
    try {
      const linked = openLinkedFileAt(parentFd, name);
      const links = fstatSync(linked).nlink;
      closeSync(linked);
      if (links !== 1)
        throw new RalphError(`hard-linked file is not supported: ${label}`, EXIT.scope);
    } catch (linkedError) {
      if (linkedError instanceof RalphError) throw linkedError;
    }
  }
  try {
    return { kind: "symlink", target: readLinkAt(parentFd, name) };
  } catch {
    throw new RalphError(
      denied ? `file is not readable: ${label}` : `special file is not supported: ${label}`,
      EXIT.scope,
    );
  }
}

function* hashFd(fd: number): Work<{ sha256: string; size: number }> {
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let size = 0;
  for (;;) {
    const count = readSync(fd, buffer, 0, buffer.length, null);
    if (!count) break;
    digest.update(buffer.subarray(0, count));
    size += count;
    yield;
  }
  return { sha256: digest.digest("hex"), size };
}

function* manifestFromFd(rootFd: number, exclusions: Buffer[] = []): Work<ManifestEntry[]> {
  const result: ManifestEntry[] = [];
  function* walk(directoryFd: number, prefix: Buffer): Work {
    const names = readDirectory(directoryFd).sort(Buffer.compare);
    for (const name of names) {
      const path = prefix.length ? Buffer.concat([prefix, Buffer.from("/"), name]) : name;
      if (exclusions.some((excluded) => under(path, excluded))) continue;
      if (name.equals(Buffer.from(".git")))
        throw new RalphError(`nested repository is not supported: ${path.toString()}`, EXIT.scope);
      const opened = openKind(directoryFd, name, path.toString());
      if (opened.kind === "dir" && opened.fd !== undefined) {
        try {
          const stat = fstatSync(opened.fd);
          result.push({ path: encoded(path), kind: "dir", mode: stat.mode & FILE_MODE });
          yield* walk(opened.fd, path);
        } finally {
          closeSync(opened.fd);
        }
      } else if (opened.kind === "file" && opened.fd !== undefined) {
        try {
          const stat = fstatSync(opened.fd);
          const hashed = yield* hashFd(opened.fd);
          result.push({
            path: encoded(path),
            kind: "file",
            mode: stat.mode & FILE_MODE,
            ...hashed,
          });
        } finally {
          closeSync(opened.fd);
        }
      } else {
        result.push({
          path: encoded(path),
          kind: "symlink",
          mode: 0o777,
          target: encoded(opened.target ?? Buffer.alloc(0)),
        });
      }
      yield;
    }
  }
  yield* walk(rootFd, Buffer.alloc(0));
  return result.sort((left, right) => Buffer.compare(decoded(left.path), decoded(right.path)));
}

function* manifestWork(root: string, runtime?: string): Work<ManifestEntry[]> {
  const fd = openRoot(root);
  try {
    if (runtime) {
      try {
        const candidate = openKind(fd, Buffer.from(".gitmodules"));
        if (candidate.fd !== undefined) closeSync(candidate.fd);
        throw new RalphError("Git submodules are not supported", EXIT.scope);
      } catch (error) {
        if (error instanceof RalphError) throw error;
        if (code(error) !== "ENOENT") throw error;
      }
    }
    const exclusions = runtime
      ? [Buffer.from(".git"), Buffer.from(relative(root, runtime).split(sep).join("/"))]
      : [];
    return yield* manifestFromFd(fd, exclusions);
  } finally {
    closeSync(fd);
  }
}

export function makeManifest(root: string, runtime?: string): ManifestEntry[] {
  return drain(manifestWork(root, runtime));
}

/** `durable` is false only for copies nothing refers to until the transaction pointer exists. */
function* copyBytes(sourceFd: number, targetFd: number, durable: boolean): Work {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (;;) {
    const size = readSync(sourceFd, buffer, 0, buffer.length, null);
    if (!size) break;
    let offset = 0;
    while (offset < size) offset += writeSync(targetFd, buffer, offset, size - offset);
    yield;
  }
  if (durable) fsyncSync(targetFd);
}

function changedWhileCopied(path: string): RalphError {
  return new RalphError(`live checkout changed while it was being copied: ${path}`, EXIT.scope);
}

function* copyFileEntry(
  sourceFd: number,
  targetParentFd: number,
  targetName: Buffer,
  entry: ManifestEntry,
  durable: boolean,
): Work {
  const path = decoded(entry.path);
  let input: number;
  try {
    const source = openParent(sourceFd, path);
    try {
      input = openFileAt(source.fd, source.name, "read");
    } finally {
      closeSync(source.fd);
    }
  } catch (error) {
    if (code(error) === "ENOENT") throw changedWhileCopied(path.toString());
    throw error;
  }
  try {
    const output = openFileAt(targetParentFd, targetName, "create");
    try {
      yield* copyBytes(input, output, durable);
      fchmodSync(output, entry.mode);
    } finally {
      closeSync(output);
    }
  } finally {
    closeSync(input);
  }
}

function* copyEntriesFromFds(
  sourceFd: number,
  targetFd: number,
  entries: ManifestEntry[],
  durable: boolean,
): Work {
  const directories: ManifestEntry[] = [];
  for (const entry of entries) {
    const target = openParent(targetFd, decoded(entry.path), true);
    try {
      if (entry.kind === "dir") {
        try {
          mkdirAt(target.fd, target.name, 0o700);
        } catch (error) {
          if (code(error) !== "EEXIST") throw error;
        }
        directories.push(entry);
      } else if (entry.kind === "symlink")
        symlinkAt(Buffer.from(entry.target ?? "", "base64url"), target.fd, target.name);
      else yield* copyFileEntry(sourceFd, target.fd, target.name, entry, durable);
    } finally {
      closeSync(target.fd);
    }
    yield;
  }
  // Modes come last and deepest first: one descriptor at a time, and no parent is read-only too early.
  for (const entry of directories.reverse()) {
    const parent = openParent(targetFd, decoded(entry.path));
    try {
      const fd = openDirectoryAt(parent.fd, parent.name);
      try {
        fchmodSync(fd, entry.mode);
      } finally {
        closeSync(fd);
      }
    } finally {
      closeSync(parent.fd);
    }
    yield;
  }
}

/** Copies for the mirror and the baseline store, which are not yet referred to by any pointer. */
function* copyWork(sourceRoot: string, targetRoot: string, entries: ManifestEntry[]): Work {
  const sourceFd = openRoot(sourceRoot);
  const targetFd = openRoot(targetRoot);
  try {
    yield* copyEntriesFromFds(sourceFd, targetFd, entries, false);
  } finally {
    closeSync(sourceFd);
    closeSync(targetFd);
  }
}

/** Replaces one file in the baseline store with its current live content, by rename. */
function* recopyFile(root: string, store: string, entry: ManifestEntry): Work {
  const sourceFd = openRoot(root);
  const storeFd = openRoot(store);
  try {
    const parent = openParent(storeFd, decoded(entry.path));
    try {
      const mode = fstatSync(parent.fd).mode & FILE_MODE;
      fchmodSync(parent.fd, 0o700);
      const temporary = Buffer.from(`.ralph-${randomUUID()}-copy`);
      yield* copyFileEntry(sourceFd, parent.fd, temporary, entry, false);
      renameAt(parent.fd, temporary, parent.fd, parent.name, false);
      fchmodSync(parent.fd, mode);
    } finally {
      closeSync(parent.fd);
    }
  } finally {
    closeSync(sourceFd);
    closeSync(storeFd);
  }
}

/**
 * Copies the live tree into the baseline store until the store matches the manifest, so no journal
 * ever refers to a store that fails its own check. Updates `baseline` for files copied again.
 */
function* snapshotBaseline(root: string, store: string, baseline: ManifestEntry[]): Work {
  yield* copyWork(root, store, baseline);
  for (let retry = 0; ; retry++) {
    const stale = changed(baseline, yield* manifestWork(store));
    if (!stale.length) return;
    if (retry === SNAPSHOT_RETRIES)
      throw changedWhileCopied(stale.map((key) => decoded(key).toString()).join(", "));
    for (const key of stale) {
      const [fresh] = manifestAt(root, key);
      const index = baseline.findIndex((entry) => entry.path === key);
      if (index < 0 || fresh?.kind !== "file") throw changedWhileCopied(decoded(key).toString());
      baseline[index] = fresh;
      yield* recopyFile(root, store, fresh);
    }
  }
}

function configuredMetadataRoot(): string {
  return (
    process.env.RALPH_TRANSACTION_METADATA_ROOT ??
    join(homedir(), ".local/state/ralph-fs-transactions")
  );
}

function metadataRoot(): string {
  const configured = configuredMetadataRoot();
  if (!isAbsolute(configured) || resolve(configured) !== configured)
    throw new RalphError(
      "RALPH_TRANSACTION_METADATA_ROOT must be absolute and normalized",
      EXIT.scope,
    );
  mkdirSync(configured, { recursive: true, mode: 0o700 });
  const root = canonicalDirectory(realpathSync.native(configured), "transaction metadata root");
  const stat = statSync(root);
  if (stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0)
    throw new RalphError(
      "transaction metadata root must be private and owned by the current user",
      EXIT.scope,
    );
  const temporary = realpathSync.native(tmpdir());
  if (isWithin(temporary, root) || isWithin(root, temporary))
    throw new RalphError(
      "transaction metadata root overlaps a provider-writable temp root",
      EXIT.scope,
    );
  return root;
}

export function pointerPath(paths: RuntimePaths): string {
  const root = metadataRoot();
  return join(
    root,
    "pointers",
    `${sha256(`${paths.repoRoot}\0${realpathSync.native(paths.stateDir)}`)}.json`,
  );
}

function assertBound(
  paths: RuntimePaths,
  journalPath: string,
  tolerateMissingMirror = false,
  tolerateDamagedBaseline = false,
): TransactionJournal {
  const meta = metadataRoot();
  const expectedTransactions = join(meta, "transactions");
  if (
    !isWithin(expectedTransactions, journalPath) ||
    dirname(journalPath) === expectedTransactions ||
    basename(journalPath) !== "journal.json"
  )
    throw new RalphError("transaction journal is outside metadata root", EXIT.scope);
  const journal = readPrivateJson<TransactionJournal>(journalPath, "transaction journal");
  if (
    journal.format !== FORMAT ||
    journal.root !== paths.repoRoot ||
    journal.runtime !== realpathSync.native(paths.stateDir) ||
    journal.metadata_root !== meta
  )
    throw new RalphError("transaction journal is bound to a different repository", EXIT.scope);
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/iu.test(journal.id))
    throw new RalphError("transaction journal id is invalid", EXIT.scope);
  if (journal.baseline_store !== join(dirname(journalPath), "baseline"))
    throw new RalphError("transaction baseline store has an unexpected location", EXIT.scope);
  const provider = dirname(journal.mirror);
  const temporary = realpathSync.native(tmpdir());
  if (
    basename(journal.mirror) !== "workspace" ||
    !basename(provider).startsWith("ralph-fs-provider-") ||
    !isWithin(temporary, provider)
  )
    throw new RalphError(
      `transaction mirror has an unexpected location: ${journal.mirror} is not a Ralph workspace below the current temp directory ${temporary}; run with the TMPDIR that was set when the transaction was created`,
      EXIT.scope,
    );
  if (journal.quarantine_root !== join(journal.runtime, ".fixing-quarantine", journal.id))
    throw new RalphError("transaction quarantine has an unexpected location", EXIT.scope);
  validateManifest(journal.baseline, "baseline");
  if (journal.prepared !== null) validateManifest(journal.prepared, "prepared");
  validateJournalOperations(journal);
  for (const [path, expected, label] of [
    [journal.root, journal.root_identity, "repository"],
    [journal.runtime, journal.runtime_identity, "runtime"],
    [journal.metadata_root, journal.metadata_root_identity, "metadata root"],
    [journal.mirror, journal.mirror_identity, "mirror"],
    [journal.baseline_store, journal.baseline_store_identity, "baseline store"],
  ] as const) {
    let actual: Identity;
    try {
      actual = identityPath(path);
    } catch (error) {
      // The provider temp tree may be reaped by the OS; cleanup and discard must still work.
      if (tolerateMissingMirror && label === "mirror" && code(error) === "ENOENT") continue;
      if (label === "baseline store" && code(error) === "ENOENT") {
        if (tolerateDamagedBaseline) continue;
        throw damagedBaseline(journal, journalPath);
      }
      throw error;
    }
    if (!equal(actual, expected)) throw new RalphError(`${label} identity changed`, EXIT.scope);
  }
  if (!tolerateDamagedBaseline && !baselineIntact(journal))
    throw damagedBaseline(journal, journalPath);
  return journal;
}

function damagedBaseline(journal: TransactionJournal, journalPath: string): RalphError {
  return new RalphError(
    `transaction baseline store does not match its manifest: ${journal.baseline_store}; inspect it and ${journalPath}, then run --discard-transaction ${journal.id} --force`,
    EXIT.scope,
  );
}

function baselineIntact(journal: TransactionJournal): boolean {
  return equal(makeManifest(journal.baseline_store), journal.baseline);
}

/** For a forced discard, which goes on whatever is wrong with the stored copy. */
function baselineReadable(journal: TransactionJournal): boolean {
  try {
    return baselineIntact(journal);
  } catch {
    return false;
  }
}

/** The provider's workspace without the paths that are left out of the promotion. */
function mirrorManifest(journal: TransactionJournal): ManifestEntry[] {
  const dropped = new Set(journal.dropped);
  return makeManifest(journal.mirror).filter((entry) => !dropped.has(entry.path));
}

function writeJournal(path: string, journal: TransactionJournal): void {
  atomicJson(path, journal);
}

export async function beginTransaction(
  paths: RuntimePaths,
  signal?: AbortSignal,
): Promise<{ journalPath: string; workspace: string }> {
  const meta = metadataRoot();
  const pointer = pointerPath(paths);
  if (statOptional(pointer)) throw new RalphError("transaction pointer already exists", EXIT.scope);
  const txnParent = join(meta, "transactions");
  const pointerParent = join(meta, "pointers");
  mkdirSync(txnParent, { recursive: true, mode: 0o700 });
  mkdirSync(pointerParent, { recursive: true, mode: 0o700 });
  let transactionDir: string | undefined;
  let providerDir: string | undefined;
  try {
    transactionDir = realpathSync.native(mkdtempSync(join(txnParent, "txn-")));
    providerDir = realpathSync.native(mkdtempSync(join(tmpdir(), "ralph-fs-provider-")));
    const mirror = join(providerDir, "workspace");
    const baselineStore = join(transactionDir, "baseline");
    mkdirSync(mirror, { mode: 0o700 });
    mkdirSync(baselineStore, { mode: 0o700 });
    const runtime = realpathSync.native(paths.stateDir);
    const baseline = await drainYielding(manifestWork(paths.repoRoot, runtime), signal);
    await drainYielding(snapshotBaseline(paths.repoRoot, baselineStore, baseline), signal);
    // The mirror comes from the store: an edit made during the copy must not look like provider work.
    await drainYielding(copyWork(baselineStore, mirror, baseline), signal);
    const id = randomUUID();
    const journal: TransactionJournal = {
      format: FORMAT,
      id,
      state: "mirrored",
      root: paths.repoRoot,
      runtime,
      metadata_root: meta,
      mirror,
      baseline_store: baselineStore,
      quarantine_root: join(runtime, ".fixing-quarantine", id),
      root_identity: identityPath(paths.repoRoot),
      runtime_identity: identityPath(runtime),
      metadata_root_identity: identityPath(meta),
      mirror_identity: identityPath(mirror),
      baseline_store_identity: identityPath(baselineStore),
      baseline,
      prepared: null,
      changed: [],
      promoted: [],
      active: null,
      active_started: false,
      evidence: [],
    };
    const journalPath = join(transactionDir, "journal.json");
    writeJournal(journalPath, journal);
    atomicJson(pointer, {
      format: FORMAT,
      id,
      root: paths.repoRoot,
      runtime,
      metadata_root: meta,
      journal: journalPath,
    });
    return { journalPath, workspace: mirror };
  } catch (error) {
    // Only the directories this call created; either may be unset if mkdtemp itself failed.
    for (const directory of [transactionDir, providerDir]) {
      if (!directory) continue;
      // A copied read-only directory would otherwise keep its content.
      makeDirectoriesWritable(directory);
      rmSync(directory, { recursive: true, force: true });
    }
    throw error;
  }
}

function statOptional(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if (code(error) === "ENOENT") return false;
    throw error;
  }
}
function maps(entries: ManifestEntry[]): Map<string, ManifestEntry> {
  return new Map(entries.map((entry) => [entry.path, entry]));
}
function changed(before: ManifestEntry[], after: ManifestEntry[]): string[] {
  const left = maps(before);
  const right = maps(after);
  return [...new Set([...left.keys(), ...right.keys()])]
    .filter((key) => !equal(left.get(key), right.get(key)))
    .sort((a, b) => Buffer.compare(decoded(a), decoded(b)));
}
function subtree(entries: ManifestEntry[], root: string): ManifestEntry[] {
  const rel = decoded(root);
  return entries.filter((entry) => under(decoded(entry.path), rel));
}
function parentKey(key: string): string | undefined {
  const path = decoded(key);
  const slash = path.lastIndexOf(47);
  return slash < 0 ? undefined : encoded(path.subarray(0, slash));
}
function collapseRoots(keys: string[]): string[] {
  return keys.filter(
    (key) => !keys.some((parent) => parent !== key && under(decoded(key), decoded(parent))),
  );
}
function entryRoots(journal: TransactionJournal): string[] {
  const baseline = maps(journal.baseline);
  const prepared = maps(journal.prepared ?? []);
  const structural = journal.changed.filter((key) => {
    const before = baseline.get(key);
    const after = prepared.get(key);
    return before?.kind === "dir" || after?.kind === "dir";
  });
  const initial = collapseRoots(
    journal.changed.filter(
      (key) => !structural.some((parent) => parent !== key && under(decoded(key), decoded(parent))),
    ),
  );
  const widened = initial.map((key) => {
    let root = key;
    for (;;) {
      const parent = parentKey(root);
      if (!parent) break;
      const before = baseline.get(parent);
      const after = prepared.get(parent);
      const readonlyParent = [before, after].some(
        (entry) => entry?.kind === "dir" && (entry.mode & 0o200) === 0,
      );
      if (!readonlyParent) break;
      root = parent;
    }
    return root;
  });
  return collapseRoots([...new Set(widened)]);
}

/** Changed paths; a directory is left out only when it was added or removed with its content. */
function visibleChanges(before: ManifestEntry[], after: ManifestEntry[]): string[] {
  const left = maps(before);
  const right = maps(after);
  const all = changed(before, after);
  return all
    .filter((key) => {
      const previous = left.get(key);
      const next = right.get(key);
      if (previous && next) return true;
      if ((previous ?? next)?.kind !== "dir") return true;
      return !all.some((other) => other !== key && under(decoded(other), decoded(key)));
    })
    .map((key) => decoded(key).toString());
}

export function transactionDiff(paths: RuntimePaths, journalPath: string): string[] {
  const journal = assertBound(paths, journalPath);
  return visibleChanges(journal.baseline, mirrorManifest(journal));
}

/**
 * Leaves new paths out of the promotion when `droppable` selects them, and returns the topmost
 * ones. Directories are offered with a trailing slash. A new directory goes with them only if
 * nothing below it stays. Nothing is deleted.
 */
export function dropNewPaths(
  paths: RuntimePaths,
  journalPath: string,
  droppable: (candidates: string[]) => ReadonlySet<string>,
): string[] {
  const journal = assertBound(paths, journalPath);
  if (journal.state !== "mirrored")
    throw new RalphError("transaction is not ready for preparation", EXIT.scope);
  const baseline = maps(journal.baseline);
  const added = makeManifest(journal.mirror).filter((entry) => !baseline.has(entry.path));
  const plain = (entry: ManifestEntry): string => decoded(entry.path).toString();
  const name = (entry: ManifestEntry): string =>
    `${plain(entry)}${entry.kind === "dir" ? "/" : ""}`;
  // A name that is not valid UTF-8 cannot be matched reliably, so it stays a change.
  const readable = added.filter((entry) => encoded(Buffer.from(plain(entry))) === entry.path);
  const chosen = droppable(readable.map(name));
  const dropped = new Set(
    readable.filter((entry) => entry.kind !== "dir" && chosen.has(name(entry))).map((e) => e.path),
  );
  // Manifests list parents first, so the reverse order settles children before their parent.
  const kept = new Set<string>();
  const emptied = new Set<string>();
  for (const entry of [...added].reverse()) {
    const parent = parentKey(entry.path);
    const goes =
      entry.kind === "dir"
        ? !kept.has(entry.path) && (emptied.has(entry.path) || chosen.has(name(entry)))
        : dropped.has(entry.path);
    if (goes) dropped.add(entry.path);
    if (parent) (goes ? emptied : kept).add(parent);
  }
  if (!dropped.size) return [];
  journal.dropped = [...dropped];
  writeJournal(journalPath, journal);
  return [...dropped]
    .filter((key) => !dropped.has(parentKey(key) ?? ""))
    .map((key) => decoded(key).toString())
    .sort();
}

function foldCase(path: string): string {
  return path.replace(/[A-Z]+/gu, (run) => run.toLowerCase());
}
/** Lookup key for a path of raw bytes as the filesystem would match it. */
function lookup(path: string): string {
  if (process.platform !== "darwin") return path;
  // APFS ignores case and Unicode composition, for accented letters as well.
  return Buffer.from(path, "binary").toString("utf8").normalize("NFD").toLowerCase();
}
function symlinkTargets(entries: ManifestEntry[]): Map<string, string> {
  return new Map(
    entries
      .filter((entry) => entry.kind === "symlink")
      .map((entry) => [
        lookup(decoded(entry.path).toString("binary")),
        Buffer.from(entry.target ?? "", "base64url").toString("binary"),
      ]),
  );
}

/** Follows the manifest's own links, so a chain that leaves the repository is found. */
function symlinkEscapes(entry: ManifestEntry, links: Map<string, string>): boolean {
  const target = Buffer.from(entry.target ?? "", "base64url").toString("binary");
  if (target.startsWith("/")) return true;
  const parts = decoded(entry.path).toString("binary").split("/").slice(0, -1);
  const queue = target.split("/");
  let hops = 0;
  for (let part = queue.shift(); part !== undefined; part = queue.shift()) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.pop() === undefined) return true;
      continue;
    }
    parts.push(part);
    const next = links.get(lookup(parts.join("/")));
    if (next === undefined) continue;
    if (++hops > SYMLINK_HOPS || next.startsWith("/")) return true;
    parts.pop();
    queue.unshift(...next.split("/"));
  }
  return false;
}

/** Rejects a promotion that adds, or redirects, a symlink to a place outside the repository. */
function assertContainedSymlinks(journal: TransactionJournal): void {
  const before = symlinkTargets(journal.baseline);
  const after = symlinkTargets(journal.prepared ?? []);
  const touched = new Set(journal.changed);
  for (const entry of journal.prepared ?? []) {
    if (entry.kind !== "symlink" || !symlinkEscapes(entry, after)) continue;
    // An untouched link that already pointed outside is the repository's own business.
    if (!touched.has(entry.path) && symlinkEscapes(entry, before)) continue;
    throw new RalphError(
      `promoted symlink target is absolute or escapes the repository: ${decoded(entry.path).toString()}`,
      EXIT.scope,
    );
  }
}

/** On a case-insensitive filesystem the new name still resolves to the old entry. */
function assertNoCaseOnlyRename(journal: TransactionJournal): void {
  const before = maps(journal.baseline);
  const after = maps(journal.prepared ?? []);
  const removed = new Map(
    journal.changed
      .filter((key) => !after.has(key))
      .map((key) => [foldCase(decoded(key).toString()), decoded(key).toString()]),
  );
  for (const key of journal.changed) {
    const added = decoded(key).toString();
    const previous = before.has(key) ? undefined : removed.get(foldCase(added));
    if (previous !== undefined && manifestAt(journal.root, key).length)
      throw new RalphError(
        `case-only rename is not supported on this filesystem: ${previous} -> ${added}`,
        EXIT.scope,
      );
  }
}

/**
 * Freezes the workspace as the state to promote and returns its changed paths. `expected` maps
 * paths Ralph wrote itself to the SHA-256 they must still have.
 */
export function prepareTransaction(
  paths: RuntimePaths,
  journalPath: string,
  expected: ReadonlyMap<string, string> = new Map(),
): string[] {
  const journal = assertBound(paths, journalPath);
  if (journal.state !== "mirrored")
    throw new RalphError("transaction is not ready for preparation", EXIT.scope);
  journal.prepared = mirrorManifest(journal);
  journal.changed = changed(journal.baseline, journal.prepared);
  const prepared = maps(journal.prepared);
  for (const [path, digest] of expected) {
    const entry = prepared.get(encoded(Buffer.from(path)));
    if (entry?.kind !== "file" || entry.sha256 !== digest)
      throw new RalphError(`provider workspace changed after it was checked: ${path}`, EXIT.scope);
  }
  assertContainedSymlinks(journal);
  assertNoCaseOnlyRename(journal);
  journal.state = "prepared";
  writeJournal(journalPath, journal);
  return visibleChanges(journal.baseline, journal.prepared);
}

function manifestAt(root: string, path: string): ManifestEntry[] {
  const full = decoded(path);
  const fd = openRoot(root);
  try {
    let parent: { fd: number; name: Buffer };
    try {
      parent = openParent(fd, full);
    } catch (error) {
      // A moved or replaced parent means the entry is not there.
      if (MISSING_PARENT.includes(code(error) ?? "")) return [];
      throw error;
    }
    try {
      let opened: EntryKind;
      try {
        opened = openKind(parent.fd, parent.name, full.toString());
      } catch (error) {
        if (code(error) === "ENOENT") return [];
        throw error;
      }
      if (opened.kind === "dir" && opened.fd !== undefined) {
        try {
          const stat = fstatSync(opened.fd);
          const base: ManifestEntry = { path, kind: "dir", mode: stat.mode & FILE_MODE };
          return [
            base,
            ...drain(manifestFromFd(opened.fd)).map((item) => ({
              ...item,
              path: encoded(Buffer.concat([full, Buffer.from("/"), decoded(item.path)])),
            })),
          ];
        } finally {
          closeSync(opened.fd);
        }
      }
      if (opened.kind === "file" && opened.fd !== undefined) {
        try {
          const stat = fstatSync(opened.fd);
          return [{ path, kind: "file", mode: stat.mode & FILE_MODE, ...drain(hashFd(opened.fd)) }];
        } finally {
          closeSync(opened.fd);
        }
      }
      return [
        { path, kind: "symlink", mode: 0o777, target: encoded(opened.target ?? Buffer.alloc(0)) },
      ];
    } finally {
      closeSync(parent.fd);
    }
  } finally {
    closeSync(fd);
  }
}

export function verifyTransaction(paths: RuntimePaths, journalPath: string): string[] {
  const journal = assertBound(paths, journalPath);
  if (journal.state !== "prepared" || !journal.prepared)
    throw new RalphError("transaction has not been prepared", EXIT.scope);
  if (!equal(mirrorManifest(journal), journal.prepared))
    throw new RalphError("transaction workspace changed after preparation", EXIT.scope);
  return entryRoots(journal)
    .filter((key) => !equal(manifestAt(journal.root, key), subtree(journal.baseline, key)))
    .map((key) => decoded(key).toString());
}

function copySubtreeToFd(
  journal: TransactionJournal,
  key: string,
  targetFd: number,
  stagingName: string,
): void {
  const entries = subtree(journal.prepared ?? [], key);
  if (!entries.length) return;
  const keyBytes = decoded(key);
  const rootEntry = entries[0];
  if (!rootEntry) return;
  const mirrorFd = openRoot(journal.mirror);
  try {
    if (rootEntry.kind === "dir") {
      mkdirAt(targetFd, Buffer.from(stagingName), 0o700);
      const stageFd = openDirectoryAt(targetFd, Buffer.from(stagingName));
      try {
        const descendants = entries.slice(1).map((entry) => ({
          ...entry,
          path: encoded(decoded(entry.path).subarray(keyBytes.length + 1)),
        }));
        const mirrorParent = openParent(mirrorFd, keyBytes);
        try {
          const sourceDirFd = openDirectoryAt(mirrorParent.fd, mirrorParent.name);
          try {
            drain(copyEntriesFromFds(sourceDirFd, stageFd, descendants, true));
          } finally {
            closeSync(sourceDirFd);
          }
        } finally {
          closeSync(mirrorParent.fd);
        }
      } finally {
        closeSync(stageFd);
      }
    } else if (rootEntry.kind === "symlink")
      symlinkAt(
        Buffer.from(rootEntry.target ?? "", "base64url"),
        targetFd,
        Buffer.from(stagingName),
      );
    else {
      const source = openParent(mirrorFd, keyBytes);
      try {
        const input = openFileAt(source.fd, source.name, "read");
        const output = openFileAt(targetFd, Buffer.from(stagingName), "create");
        try {
          drain(copyBytes(input, output, true));
          fchmodSync(output, rootEntry.mode);
        } finally {
          closeSync(input);
          closeSync(output);
        }
      } finally {
        closeSync(source.fd);
      }
    }
  } finally {
    closeSync(mirrorFd);
  }
}

function siblingKey(key: string, name: string): string {
  const path = decoded(key);
  const slash = path.lastIndexOf(47);
  const parent = slash < 0 ? Buffer.alloc(0) : path.subarray(0, slash);
  return encoded(
    parent.length
      ? Buffer.concat([parent, Buffer.from("/"), Buffer.from(name)])
      : Buffer.from(name),
  );
}

function remapSubtree(entries: ManifestEntry[], from: string, to: string): ManifestEntry[] {
  const source = decoded(from);
  const target = decoded(to);
  return entries.map((entry) => ({
    ...entry,
    path:
      entry.path === from
        ? to
        : encoded(Buffer.concat([target, decoded(entry.path).subarray(source.length)])),
  }));
}

function entryExistsAt(parentFd: number, name: string): boolean {
  try {
    const opened = openKind(parentFd, Buffer.from(name));
    if (opened.fd !== undefined) closeSync(opened.fd);
    return true;
  } catch (error) {
    if (code(error) === "ENOENT") return false;
    throw error;
  }
}

function removeEntryAt(parentFd: number, name: Buffer): void {
  let directory: number;
  try {
    directory = openDirectoryAt(parentFd, name);
  } catch (error) {
    if (code(error) === "ENOENT") return;
    if (["ENOTDIR", "ELOOP", "EINVAL"].includes(code(error) ?? "")) {
      unlinkAt(parentFd, name, false);
      return;
    }
    throw error;
  }
  try {
    fchmodSync(directory, 0o700);
    for (const child of readDirectory(directory)) removeEntryAt(directory, child);
  } finally {
    closeSync(directory);
  }
  unlinkAt(parentFd, name, true);
}

function persistOperation(
  journalPath: string,
  journal: TransactionJournal,
  operation: TransactionOperation,
): void {
  journal.active = operation.path;
  journal.active_started = operation.state !== "pending";
  writeJournal(journalPath, journal);
}

function promoteOne(journalPath: string, journal: TransactionJournal, key: string): void {
  const before = subtree(journal.baseline, key);
  const after = subtree(journal.prepared ?? [], key);
  const token = randomUUID();
  const operation: TransactionOperation = { path: key, before, after, state: "pending" };
  journal.evidence.push(operation);
  persistOperation(journalPath, journal, operation);
  mkdirSync(journal.quarantine_root, { recursive: true, mode: 0o700 });
  const rootFd = openRoot(journal.root);
  const quarantineFd = openRoot(journal.quarantine_root);
  try {
    const live = openParent(rootFd, decoded(key), after.length > 0);
    try {
      const directoryRoot = before[0]?.kind === "dir" || after[0]?.kind === "dir";
      operation.placement = directoryRoot ? "sibling" : "external";
      operation.parent_identity = identity(live.fd);
      const storageFd = directoryRoot ? live.fd : quarantineFd;
      if (after.length) {
        operation.staging = directoryRoot ? `.ralph-${token}-staging` : `${token}-staging`;
        persistOperation(journalPath, journal, operation);
        copySubtreeToFd(journal, key, storageFd, operation.staging);
        if (after[0]?.kind === "dir") {
          const staged = openDirectoryAt(storageFd, Buffer.from(operation.staging));
          try {
            fchmodSync(staged, after[0].mode);
          } finally {
            closeSync(staged);
          }
        }
        fsyncSync(storageFd);
      }
      persistOperation(journalPath, journal, operation);
      const storedRoot = directoryRoot ? journal.root : journal.quarantine_root;
      const storedKey = (name: string): string =>
        directoryRoot ? siblingKey(key, name) : encoded(Buffer.from(name));
      if (operation.staging) {
        const staged = storedKey(operation.staging);
        if (!equal(manifestAt(storedRoot, staged), remapSubtree(after, key, staged)))
          throw new RalphError(
            `provider workspace changed while it was being staged: ${decoded(key).toString()}`,
            EXIT.scope,
          );
      }
      if (before.length) {
        operation.quarantine = directoryRoot ? `.ralph-${token}-baseline` : `${token}-baseline`;
        operation.state = "quarantining";
        persistOperation(journalPath, journal, operation);
        try {
          renameAt(live.fd, live.name, storageFd, Buffer.from(operation.quarantine), true);
          fsyncSync(live.fd);
          if (storageFd !== live.fd) fsyncSync(storageFd);
        } catch (error) {
          operation.state = "conflict";
          persistOperation(journalPath, journal, operation);
          throw new RalphError(
            `live checkout changed during promotion: ${decoded(key).toString()}: ${errorMessage(error)}`,
            EXIT.scope,
          );
        }
        operation.state = "quarantined";
        persistOperation(journalPath, journal, operation);
        const backupKey = storedKey(operation.quarantine);
        if (!equal(manifestAt(storedRoot, backupKey), remapSubtree(before, key, backupKey))) {
          try {
            renameAt(storageFd, Buffer.from(operation.quarantine), live.fd, live.name, true);
            fsyncSync(live.fd);
            operation.state = "conflict";
            persistOperation(journalPath, journal, operation);
          } catch {
            operation.state = "conflict";
            persistOperation(journalPath, journal, operation);
          }
          throw new RalphError(
            `live checkout changed during promotion: ${decoded(key).toString()}`,
            EXIT.scope,
          );
        }
      }
      if (after.length && operation.staging) {
        // Recovery must know the staged entry may already be live before the rename can be journaled.
        operation.state = "installing";
        persistOperation(journalPath, journal, operation);
        try {
          renameAt(storageFd, Buffer.from(operation.staging), live.fd, live.name, true);
          fsyncSync(live.fd);
        } catch (error) {
          operation.state = "conflict";
          persistOperation(journalPath, journal, operation);
          throw new RalphError(
            `live checkout changed during promotion install: ${decoded(key).toString()}: ${errorMessage(error)}`,
            EXIT.scope,
          );
        }
        const rootEntry = after[0];
        if (rootEntry?.kind === "dir") {
          const installed = openDirectoryAt(live.fd, live.name);
          try {
            fchmodSync(installed, rootEntry.mode);
          } finally {
            closeSync(installed);
          }
        }
      }
      operation.state = "installed";
      journal.promoted.push(key);
      journal.active = null;
      journal.active_started = false;
      writeJournal(journalPath, journal);
    } finally {
      closeSync(live.fd);
    }
  } finally {
    closeSync(rootFd);
    closeSync(quarantineFd);
  }
}

function cleanup(paths: RuntimePaths, journalPath: string, journal: TransactionJournal): void {
  const rootFd = openRoot(journal.root);
  try {
    for (const operation of journal.evidence) {
      if (operation.placement !== "sibling") continue;
      let parent: { fd: number; name: Buffer };
      try {
        parent = openParent(rootFd, decoded(operation.path), false);
      } catch (error) {
        if (MISSING_PARENT.includes(code(error) ?? "")) continue;
        throw error;
      }
      try {
        if (operation.parent_identity && !equal(identity(parent.fd), operation.parent_identity))
          throw new RalphError("transaction operation parent identity changed", EXIT.scope);
        for (const name of [operation.staging, operation.quarantine, operation.recovery])
          if (name) removeEntryAt(parent.fd, Buffer.from(name));
        fsyncSync(parent.fd);
      } finally {
        closeSync(parent.fd);
      }
    }
  } finally {
    closeSync(rootFd);
  }
  removePointer(paths);
  makeDirectoriesWritable(journal.mirror);
  makeDirectoriesWritable(journal.quarantine_root);
  makeDirectoriesWritable(journal.baseline_store);
  rmSync(dirname(journal.mirror), { recursive: true, force: true });
  rmSync(journal.quarantine_root, { recursive: true, force: true });
  rmSync(dirname(journalPath), { recursive: true, force: true });
}

function makeDirectoriesWritable(root: string): void {
  let rootFd: number;
  try {
    rootFd = openRoot(root);
  } catch (error) {
    if (code(error) === "ENOENT") return;
    throw error;
  }
  const walk = (fd: number): void => {
    for (const name of readDirectory(fd)) {
      let child: number;
      try {
        child = openDirectoryAt(fd, name);
      } catch {
        continue;
      }
      try {
        fchmodSync(child, 0o700);
        walk(child);
      } finally {
        closeSync(child);
      }
    }
  };
  try {
    fchmodSync(rootFd, 0o700);
    walk(rootFd);
  } finally {
    closeSync(rootFd);
  }
}

/** Flushes the baseline store, which is written without a flush per file. */
function syncStore(root: string): void {
  const walk = (directoryFd: number): void => {
    for (const name of readDirectory(directoryFd)) {
      const { fd, kind } = openKind(directoryFd, name);
      if (fd === undefined) continue;
      try {
        if (kind === "dir") walk(fd);
        else fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    fsyncSync(directoryFd);
  };
  const rootFd = openRoot(root);
  try {
    walk(rootFd);
  } finally {
    closeSync(rootFd);
  }
}

export function promoteTransaction(paths: RuntimePaths, journalPath: string): void {
  const journal = assertBound(paths, journalPath);
  const drift = verifyTransaction(paths, journalPath);
  if (drift.length)
    throw new RalphError(`live checkout drifted at: ${drift.join(", ")}`, EXIT.scope);
  // From here on recovery depends on the store, also after a power loss.
  syncStore(journal.baseline_store);
  journal.state = "applying";
  writeJournal(journalPath, journal);
  // prd.json goes last, so a story is never marked passed before its change is live.
  const prd = Buffer.from(relative(journal.root, paths.prdFile).split(sep).join("/"));
  const holdsPrd = (key: string): number => Number(under(prd, decoded(key)));
  for (const key of entryRoots(journal).sort(
    (a, b) => holdsPrd(a) - holdsPrd(b) || depth(a) - depth(b) || a.localeCompare(b),
  ))
    promoteOne(journalPath, journal, key);
  journal.state = "committed";
  journal.active = null;
  journal.active_started = false;
  writeJournal(journalPath, journal);
  try {
    cleanup(paths, journalPath, journal);
  } catch (error) {
    // The story is live; reporting it as failed would record the opposite.
    process.stderr.write(
      `[ralph][WARN] fixing transaction ${journal.id} was committed, but its temporary files could not be removed: ${errorMessage(error)}; the next fixing story or run tries again. To look at them, see ${dirname(journalPath)} and ${journal.mirror}\n`,
    );
  }
}

function restoreOperation(
  journalPath: string,
  journal: TransactionJournal,
  operation: TransactionOperation,
): boolean {
  const current = manifestAt(journal.root, operation.path);
  const rootFd = openRoot(journal.root);
  const quarantineFd = openRoot(journal.quarantine_root);
  try {
    let live: { fd: number; name: Buffer };
    try {
      live = openParent(rootFd, decoded(operation.path));
    } catch (error) {
      if (!MISSING_PARENT.includes(code(error) ?? "")) throw error;
      operation.state = "conflict";
      persistOperation(journalPath, journal, operation);
      return false;
    }
    try {
      if (operation.parent_identity && !equal(identity(live.fd), operation.parent_identity)) {
        operation.state = "conflict";
        persistOperation(journalPath, journal, operation);
        return false;
      }
      const sibling = operation.placement === "sibling";
      const storageFd = sibling ? live.fd : quarantineFd;
      const backupExists = operation.quarantine
        ? entryExistsAt(storageFd, operation.quarantine)
        : false;
      if (equal(current, operation.before) && !backupExists && operation.recovery) {
        operation.state = "recovered";
        journal.active = null;
        journal.active_started = false;
        writeJournal(journalPath, journal);
        return true;
      }
      if (
        operation.state === "quarantining" &&
        equal(current, operation.before) &&
        (!operation.quarantine || !entryExistsAt(storageFd, operation.quarantine))
      ) {
        operation.state = "recovered";
        journal.active = null;
        journal.active_started = false;
        writeJournal(journalPath, journal);
        return true;
      }
      const untouched = !backupExists && !operation.recovery && current.length > 0;
      const interrupted = ["quarantining", "conflict"].includes(operation.state);
      // The original is gone from where this operation put it, so the live entry must stay.
      if (untouched && operation.before.length && !interrupted) return false;
      // An entry that existed before counts as untouched even if someone made the same change.
      if (
        untouched &&
        interrupted &&
        (operation.before.length || !equal(current, operation.after))
      ) {
        // No quarantine entry exists, so this operation never moved live data; the live change is not ours to restore.
        operation.state = "recovered";
        journal.active = null;
        journal.active_started = false;
        writeJournal(journalPath, journal);
        return true;
      }
      if (current.length && !equal(current, operation.after)) {
        operation.state = "conflict";
        persistOperation(journalPath, journal, operation);
        return false;
      }
      if (current.length) {
        operation.recovery = sibling
          ? `.ralph-${randomUUID()}-recovery`
          : `${randomUUID()}-recovery`;
        persistOperation(journalPath, journal, operation);
        const removed = Buffer.from(operation.recovery);
        try {
          renameAt(live.fd, live.name, storageFd, removed, true);
          fsyncSync(live.fd);
        } catch {
          operation.state = "conflict";
          persistOperation(journalPath, journal, operation);
          return false;
        }
      }
      if (operation.before.length && operation.quarantine) {
        try {
          renameAt(storageFd, Buffer.from(operation.quarantine), live.fd, live.name, true);
          fsyncSync(live.fd);
        } catch {
          operation.state = "conflict";
          persistOperation(journalPath, journal, operation);
          return false;
        }
      }
      operation.state = "recovered";
      journal.active = null;
      journal.active_started = false;
      writeJournal(journalPath, journal);
      return true;
    } finally {
      closeSync(live.fd);
    }
  } finally {
    closeSync(rootFd);
    closeSync(quarantineFd);
  }
}

interface TransactionPointer {
  format: number;
  id?: string;
  journal: string;
  root: string;
  runtime: string;
}

function readPointer(paths: RuntimePaths): { path: string; data: TransactionPointer } | undefined {
  const path = pointerPath(paths);
  if (!statOptional(path)) return undefined;
  const data = readPrivateJson<TransactionPointer>(path, "transaction pointer");
  if (
    data.format !== FORMAT ||
    data.root !== paths.repoRoot ||
    data.runtime !== realpathSync.native(paths.stateDir)
  )
    throw new RalphError("transaction pointer is bound to a different repository", EXIT.scope);
  return { path, data };
}

/** Removes the transaction pointer through its parent descriptor. */
export function removePointer(paths: RuntimePaths): void {
  const pointer = pointerPath(paths);
  const pointerParent = openRoot(dirname(pointer));
  try {
    unlinkAt(pointerParent, Buffer.from(basename(pointer)), false);
    fsyncSync(pointerParent);
  } finally {
    closeSync(pointerParent);
  }
  clearContainmentSentinel(paths);
}

/** Operations that may have moved live data and therefore need restoring on recovery. */
function needsRestore(journal: TransactionJournal, operation: TransactionOperation): boolean {
  if (
    ["quarantining", "quarantined", "installing", "installed", "conflict"].includes(operation.state)
  )
    return true;
  // A pending new path whose live entry already equals the prepared result was installed.
  return (
    operation.state === "pending" &&
    operation.before.length === 0 &&
    operation.after.length > 0 &&
    equal(manifestAt(journal.root, operation.path), operation.after)
  );
}

const CONTAINMENT_SENTINEL = "containment-uncertain";

/** Sentinel next to the runtime state that blocks automatic cleanup after uncertain containment. */
function containmentSentinel(paths: RuntimePaths): string {
  return join(paths.stateDir, CONTAINMENT_SENTINEL);
}

/** Records uncertain containment outside the journal, for when the journal itself cannot be marked. */
export function writeContainmentSentinel(paths: RuntimePaths, journalPath: string): void {
  atomicJson(containmentSentinel(paths), { format: FORMAT, journal: journalPath });
}

/** Removes the containment sentinel; true when one existed. */
export function clearContainmentSentinel(paths: RuntimePaths): boolean {
  const path = containmentSentinel(paths);
  if (!statOptional(path)) return false;
  const parent = openRoot(dirname(path));
  try {
    unlinkAt(parent, Buffer.from(basename(path)), false);
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
  return true;
}

/** The containment sentinel, when one is blocking recovery. */
export function containmentSentinelPath(paths: RuntimePaths): string | undefined {
  const path = containmentSentinel(paths);
  return statOptional(path) ? path : undefined;
}

/** Records the running provider's process group in the journal, or clears it once it has exited. */
export function recordProvider(journalPath: string, pgid: number | null): void {
  const journal = readPrivateJson<TransactionJournal>(journalPath, "transaction journal");
  if (pgid === null) delete journal.provider;
  else {
    const started = processStart(pgid);
    journal.provider = { pgid, ...(started === undefined ? {} : { started }) };
  }
  writeJournal(journalPath, journal);
}

function providerRunning(provider: NonNullable<TransactionJournal["provider"]>): boolean {
  try {
    process.kill(-provider.pgid, 0);
  } catch (error) {
    if (code(error) === "ESRCH") return false;
  }
  // Linux start times move with the clock, so there an existing group always counts as running.
  if (process.platform === "linux") return true;
  // A group whose leader started at another time reuses the number; it is not the provider.
  return !recycledPid(provider, processStart(provider.pgid));
}

export function recoverTransaction(paths: RuntimePaths): void {
  if (statOptional(containmentSentinel(paths)))
    throw new RalphError(
      `Fixing transaction stopped with uncertain provider containment (${containmentSentinel(paths)}); confirm the provider process group has exited, then run --discard-transaction <journal-id> --force (any id when --doctor lists no pending transaction)`,
      EXIT.scope,
    );
  recoverPending(paths);
}

function recoverPending(paths: RuntimePaths): void {
  const pointer = readPointer(paths);
  if (!pointer) return;
  const { data } = pointer;
  if (!statOptional(data.journal)) {
    process.stderr.write(
      `[ralph][WARN] transaction pointer ${pointer.path} references missing journal ${data.journal}; the pointer is kept. Inspect it, then run --discard-transaction ${data.id ?? "<journal-id>"} --force to remove it.\n`,
    );
    return;
  }
  const journal = assertBound(paths, data.journal, true);
  if (journal.state === "contained_uncertain")
    throw new RalphError(
      `Fixing transaction ${journal.id} stopped with uncertain provider containment; confirm the provider process group has exited, inspect ${data.journal} and ${journal.mirror}, then run --discard-transaction ${journal.id}`,
      EXIT.scope,
    );
  if (journal.provider && providerRunning(journal.provider))
    throw new RalphError(
      `Fixing transaction ${journal.id} has uncertain provider containment: process group ${journal.provider.pgid} from an interrupted run is still running; confirm the provider process group has exited, then run Ralph again, or run --discard-transaction ${journal.id}`,
      EXIT.scope,
    );
  if (["applying", "recovering", "conflicted"].includes(journal.state)) {
    journal.state = "recovering";
    writeJournal(data.journal, journal);
    let okay = true;
    for (const operation of [...journal.evidence].reverse())
      if (needsRestore(journal, operation))
        okay = restoreOperation(data.journal, journal, operation) && okay;
    if (!okay) {
      journal.state = "conflicted";
      writeJournal(data.journal, journal);
      const conflicts = journal.evidence
        .filter((operation) => operation.state === "conflict")
        .map((operation) => displayPath(journal.root, decoded(operation.path)));
      throw new RalphError(
        `Could not recover interrupted fixing transaction ${journal.id} due concurrent live changes at: ${conflicts.join(", ")}; inspect those paths and ${data.journal}, then run --discard-transaction ${journal.id} --force`,
        EXIT.scope,
      );
    }
    journal.state = "recovered";
    writeJournal(data.journal, journal);
  }
  cleanup(paths, data.journal, journal);
}

/** Marks a transaction whose provider may still be running; automatic cleanup is refused. */
export function markContainmentUncertain(paths: RuntimePaths, journalPath: string): void {
  const journal = assertBound(paths, journalPath);
  journal.state = "contained_uncertain";
  writeJournal(journalPath, journal);
}

export function discardTransaction(paths: RuntimePaths, journalPath: string): void {
  const journal = assertBound(paths, journalPath, true);
  if (["applying", "recovering", "conflicted"].includes(journal.state)) {
    recoverPending(paths);
    return;
  }
  cleanup(paths, journalPath, journal);
}

/** Journal states in which nothing has been promoted into the live repository. */
const UNPROMOTED_STATES = ["mirrored", "prepared", "contained_uncertain"];

function displayPath(root: string, path: Buffer): string {
  const text = path.toString("utf8");
  return Buffer.from(text, "utf8").equals(path)
    ? join(root, text)
    : `${root}/<base64url:${path.toString("base64url")}>`;
}

/** Live paths a promoting transaction may have half-promoted, and sibling backups left in place. */
function livePromotionPaths(journal: TransactionJournal): string[] {
  const result: string[] = [];
  const rootFd = openRoot(journal.root);
  try {
    for (const operation of journal.evidence) {
      if (operation.state !== "recovered")
        result.push(displayPath(journal.root, decoded(operation.path)));
      if (operation.placement !== "sibling") continue;
      let parent: { fd: number; name: Buffer };
      try {
        parent = openParent(rootFd, decoded(operation.path), false);
      } catch (error) {
        if (!MISSING_PARENT.includes(code(error) ?? "")) throw error;
        result.push(displayPath(journal.root, decoded(operation.path)));
        continue;
      }
      try {
        // This only lists paths: in a replaced folder the backups cannot be looked up any more.
        if (operation.parent_identity && !equal(identity(parent.fd), operation.parent_identity)) {
          result.push(displayPath(journal.root, decoded(operation.path)));
          continue;
        }
        for (const name of [operation.staging, operation.quarantine, operation.recovery])
          if (name && entryExistsAt(parent.fd, name))
            result.push(displayPath(journal.root, decoded(siblingKey(operation.path, name))));
      } finally {
        closeSync(parent.fd);
      }
    }
  } finally {
    closeSync(rootFd);
  }
  return [...new Set(result)];
}

function openVerifiedRoot(path: string, expected: Identity | undefined, label: string): number {
  const fd = openRoot(path);
  if (expected && !equal(identity(fd), expected)) {
    closeSync(fd);
    throw new RalphError(`${label} identity changed`, EXIT.scope);
  }
  return fd;
}

/** Outcome of moving one evidence tree: whether it was already gone, plus entries left behind. */
interface Relocation {
  missing: boolean;
  warnings: string[];
}

/** Moves one evidence tree with descriptor-relative no-clobber renames; copies only across devices. */
function relocate(
  base: string,
  expected: Identity | undefined,
  relativePath: Buffer,
  destinationFd: number,
  destination: string,
  target: string,
): Relocation {
  let baseFd: number;
  try {
    baseFd = openVerifiedRoot(base, expected, base);
  } catch (error) {
    if (code(error) === "ENOENT") return { missing: true, warnings: [] };
    throw error;
  }
  try {
    let parent: { fd: number; name: Buffer };
    try {
      parent = openParent(baseFd, relativePath, false);
    } catch (error) {
      if (code(error) === "ENOENT") return { missing: true, warnings: [] };
      throw error;
    }
    try {
      renameAt(parent.fd, parent.name, destinationFd, Buffer.from(target), true);
      fsyncSync(parent.fd);
      fsyncSync(destinationFd);
      return { missing: false, warnings: [] };
    } catch (error) {
      if (code(error) === "ENOENT") return { missing: true, warnings: [] };
      if (code(error) !== "EXDEV") throw error;
    } finally {
      closeSync(parent.fd);
    }
  } finally {
    closeSync(baseFd);
  }
  // Cross-device moves only touch private metadata or provider temp trees, never the live checkout.
  const source = join(base, relativePath.toString("utf8"));
  const warnings: string[] = [];
  cpSync(source, join(destination, target), {
    recursive: true,
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
    filter: (entry) => {
      const stat = lstatSync(entry);
      if (!stat.isFIFO() && !stat.isSocket()) return true;
      warnings.push(`${target}: skipped special file ${entry}`);
      return false;
    },
  });
  makeDirectoriesWritable(source);
  rmSync(source, { recursive: true, force: true });
  return { missing: false, warnings };
}

/**
 * Retires a pending transaction without deleting evidence. The journal moves first into a
 * timestamped directory under the runtime state directory, then the mirror and external
 * quarantine; pieces that are already gone or cannot be moved are skipped and reported, so a
 * retried discard never wedges. A transaction that may have promoted live entries is refused
 * unless forced; when forced, sibling backups stay in place in the live tree and the possibly
 * half-promoted live paths are returned for the operator to inspect.
 */
export function retainTransaction(
  paths: RuntimePaths,
  journalPath: string,
  force = false,
): {
  destination: string;
  live: string[];
  skipped: string[];
  promotion: "none" | "completed" | "partial";
} {
  const journal = assertBound(paths, journalPath, true, force);
  if (!UNPROMOTED_STATES.includes(journal.state) && !force)
    throw new RalphError(
      `transaction ${journal.id} is in state ${journal.state} and may have modified live files; let recovery run, or re-run --discard-transaction ${journal.id} --force to retire it without restoring live files`,
      EXIT.scope,
    );
  const unpromoted = UNPROMOTED_STATES.includes(journal.state);
  const live = unpromoted ? [] : livePromotionPaths(journal);
  const promotion = unpromoted
    ? "none"
    : ["committed", "recovered"].includes(journal.state)
      ? "completed"
      : "partial";
  const name = `${journal.id}-${isoUtcCompact()}`;
  const runtimeFd = openVerifiedRoot(journal.runtime, journal.runtime_identity, "runtime");
  let destinationFd: number;
  try {
    const discarded = openDirectoryAt(runtimeFd, Buffer.from("discarded"), true);
    try {
      mkdirAt(discarded, Buffer.from(name), 0o700);
      destinationFd = openDirectoryAt(discarded, Buffer.from(name));
    } finally {
      closeSync(discarded);
    }
  } finally {
    closeSync(runtimeFd);
  }
  const destination = join(journal.runtime, "discarded", name);
  const skipped: string[] = [];
  if (force && !baselineReadable(journal))
    skipped.push(
      "baseline: damaged, so original files can only be restored by hand from the kept evidence",
    );
  const move = (label: string, run: () => Relocation, required = false): void => {
    try {
      const result = run();
      if (result.missing) skipped.push(`${label}: already missing, nothing to retain`);
      skipped.push(...result.warnings);
    } catch (error) {
      if (required) throw error;
      skipped.push(`${label}: not moved (${errorMessage(error)}); inspect it in place`);
    }
  };
  try {
    // The journal goes first: if a later piece fails, a discoverable journal is already retained.
    move(
      "journal",
      () =>
        relocate(
          journal.metadata_root,
          journal.metadata_root_identity,
          Buffer.from(relative(journal.metadata_root, dirname(journalPath))),
          destinationFd,
          destination,
          "journal",
        ),
      true,
    );
    const provider = dirname(journal.mirror);
    move("mirror", () =>
      relocate(
        dirname(provider),
        undefined,
        Buffer.from(basename(provider)),
        destinationFd,
        destination,
        "mirror",
      ),
    );
    if (statOptional(journal.quarantine_root))
      move("quarantine", () =>
        relocate(
          journal.runtime,
          journal.runtime_identity,
          Buffer.from(relative(journal.runtime, journal.quarantine_root)),
          destinationFd,
          destination,
          "quarantine",
        ),
      );
  } finally {
    closeSync(destinationFd);
  }
  removePointer(paths);
  return { destination, live, skipped, promotion };
}

/** Describes the pending transaction, if any, and the paths that retain its recovery evidence. */
export function pendingTransaction(
  paths: RuntimePaths,
  force = false,
): { journalPath: string; id: string; state: string; evidence: string[] } | undefined {
  const pointer = readPointer(paths);
  if (!pointer || !statOptional(pointer.data.journal)) return undefined;
  const { data } = pointer;
  const journal = assertBound(paths, data.journal, true, force);
  const evidence = [data.journal, journal.mirror, journal.quarantine_root];
  for (const operation of journal.evidence)
    for (const name of [operation.staging, operation.quarantine, operation.recovery])
      if (name)
        evidence.push(
          operation.placement === "sibling"
            ? displayPath(journal.root, decoded(siblingKey(operation.path, name)))
            : join(journal.quarantine_root, name),
        );
  return { journalPath: data.journal, id: journal.id, state: journal.state, evidence };
}

/** Read-only summary for --doctor: never creates the metadata root or runtime directory. */
export function transactionStatus(
  paths: RuntimePaths,
): { id: string | null; state: string; journal: string } | null {
  if (!statOptional(configuredMetadataRoot()) || !statOptional(paths.stateDir)) return null;
  const pending = pendingTransaction(paths);
  if (pending) return { id: pending.id, state: pending.state, journal: pending.journalPath };
  const orphan = orphanedPointer(paths);
  return orphan
    ? { id: orphan.id ?? null, state: "journal_missing", journal: orphan.journal }
    : null;
}

/** Describes a pointer whose journal is missing; it is only removed by a forced discard. */
export function orphanedPointer(
  paths: RuntimePaths,
): { pointer: string; journal: string; id: string | undefined } | undefined {
  const pointer = readPointer(paths);
  if (!pointer || statOptional(pointer.data.journal)) return undefined;
  return { pointer: pointer.path, journal: pointer.data.journal, id: pointer.data.id };
}
