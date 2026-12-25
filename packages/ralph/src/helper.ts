/** Implements Ralph's local authoring, archive, and embedded-bootstrap helpers. */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { RalphError } from "./errors.js";
import { lockState } from "./lock.js";
import { atomicWriteRelative } from "./safe-fs.js";
import { appendProgress, recordLearning, writeProgress } from "./state.js";
import { isWithin, isoUtc, isoUtcCompact, safeRelativePath } from "./util.js";
import type { Mode, Prd, RuntimePaths, Story } from "./types.js";

const EMBEDDED_FILES = [
  "INSTRUCTIONS.md",
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "LICENSE",
  "learnings.md",
  "prd.json.example",
  "prd.schema.json",
  "skills/prd/SKILL.md",
  "skills/ralph/SKILL.md",
] as const;
const EMBEDDED_DEPENDENCIES = [
  "ajv",
  "ajv-formats",
  "fast-deep-equal",
  "fast-uri",
  "json-schema-traverse",
  "require-from-string",
] as const;
const require = createRequire(import.meta.url);
/** Receipt written by bootstrap; --force only replaces a directory that carries it. */
const INSTALL_MARKER = ".ralph-install.json";
const INSTALL_KIND = "ralph-audit-embedded";
/** Local state and dependencies an embedded install must not put under version control. */
const INSTALL_IGNORE =
  "/.runtime/\n/node_modules/\n/archive/\n/prd.json\n/progress.txt\n/progress.log.md\n";
const BRIDGE_ADDON = "rae_fs_bridge.node";

/** True when the directory is a Ralph embedded install: its receipt, or a pre-receipt manifest. */
function isRalphInstall(destination: string): boolean {
  const entry = lstatSync(destination);
  if (entry.isSymbolicLink() || !entry.isDirectory()) return false;
  try {
    const marker = join(destination, INSTALL_MARKER);
    if (lstatSync(marker).isFile())
      return (JSON.parse(readFileSync(marker, "utf8")) as { kind?: unknown }).kind === INSTALL_KIND;
  } catch {
    /* fall through to the pre-receipt manifest */
  }
  try {
    const manifest = JSON.parse(readFileSync(join(destination, "package.json"), "utf8")) as {
      name?: unknown;
      bin?: { ralph?: unknown };
    };
    return manifest.name === "ralph-audit" && manifest.bin?.ralph === "dist/src/cli.js";
  } catch {
    return false;
  }
}

function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

function existingDirectory(path: string, label: string): string {
  const absolute = resolve(path);
  if (!existsSync(absolute) || !statSync(absolute).isDirectory())
    throw new RalphError(`${label} does not exist: ${path}`);
  return realpathSync.native(absolute);
}

function helperPaths(root: string, prdFile = join(root, "prd.json")): RuntimePaths {
  return {
    packageRoot: root,
    repoRoot: root,
    prdFile,
    schemaFile: join(root, "prd.schema.json"),
    policyFile: join(root, "INSTRUCTIONS.md"),
    stateDir: join(root, ".runtime"),
    runLog: join(root, ".runtime", "run.log"),
    eventLog: join(root, ".runtime", "events.log"),
  };
}

function canonicalDestination(path: string): string {
  const missing: string[] = [];
  let cursor = resolve(path);
  while (!existsSync(cursor)) {
    missing.unshift(basename(cursor));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return join(realpathSync.native(cursor), ...missing);
}

/** Names --force may replace inside a receipt-marked install; everything else there is the user's. */
const OWNED_PAYLOAD = [
  "dist",
  "node_modules",
  "package.json",
  ...EMBEDDED_FILES.filter((file) => file !== "learnings.md"),
];

/** Checks every input of an install before anything in the destination is touched. */
function assertBootstrapSource(sourceRoot: string, bridgeRoot: string): void {
  if (!existsSync(join(sourceRoot, "dist", "src", "cli.js")))
    throw new RalphError("compiled Ralph runtime is missing; run npm run build first");
  const missing = ["package.json", ...EMBEDDED_FILES].filter(
    (file) => !existsSync(join(sourceRoot, file)),
  );
  for (const item of ["package.json", "dist", join("build", "Release", BRIDGE_ADDON)])
    if (!existsSync(join(bridgeRoot, item))) missing.push(join(bridgeRoot, item));
  for (const dependency of EMBEDDED_DEPENDENCIES) {
    try {
      require.resolve(`${dependency}/package.json`);
    } catch {
      missing.push(dependency);
    }
  }
  if (missing.length > 0)
    throw new RalphError(`cannot bootstrap; missing build inputs: ${missing.join(", ")}`);
}

/** Keeps an edited INSTRUCTIONS.md, which is the user's story policy, before it is replaced. */
function backupPolicy(sourceRoot: string, destination: string): void {
  const policy = join(destination, "INSTRUCTIONS.md");
  if (!lstatSync(policy, { throwIfNoEntry: false })?.isFile()) return;
  const current = readFileSync(policy);
  if (current.equals(readFileSync(join(sourceRoot, "INSTRUCTIONS.md")))) return;
  const backup = `${policy}.bak`;
  if (!lstatSync(backup, { throwIfNoEntry: false }))
    writeFileSync(backup, current, { flag: "wx", mode: 0o600 });
  else if (!readFileSync(backup).equals(current))
    throw new RalphError(
      `refusing to replace the edited ${policy}: ${backup} already holds another version; move it first`,
    );
}

export function bootstrap(target: string, force = false, sourceRoot = packageRoot()): string {
  const targetRoot = existingDirectory(target, "target repo");
  const claude = join(targetRoot, ".claude");
  const destination = join(claude, "ralph-audit");
  if (existsSync(claude)) {
    const entry = lstatSync(claude);
    if (entry.isSymbolicLink()) throw new RalphError(`.claude must not be a symlink: ${claude}`);
    if (!entry.isDirectory()) throw new RalphError(`.claude must be a directory: ${claude}`);
  }
  if (existsSync(destination) && !force)
    throw new RalphError(`destination already exists: ${destination} (use --force to overwrite)`);
  const bridgeRoot = resolve(sourceRoot, "../fs-bridge");
  assertBootstrapSource(sourceRoot, bridgeRoot);
  if (existsSync(destination)) {
    if (!isRalphInstall(destination))
      throw new RalphError(
        `refusing to replace ${destination}: it has no Ralph install receipt (${INSTALL_MARKER})`,
      );
    // A symlinked or non-directory parent would make the deletes below follow it out of the install.
    for (const name of OWNED_PAYLOAD) {
      const parts = name.split("/").slice(0, -1);
      for (let depth = 1; depth <= parts.length; depth += 1) {
        const parent = join(destination, ...parts.slice(0, depth));
        const entry = lstatSync(parent, { throwIfNoEntry: false });
        if (!entry) break;
        if (entry.isSymbolicLink() || !entry.isDirectory())
          throw new RalphError(
            `refusing to replace ${destination}: ${parent} is not a plain directory`,
          );
      }
    }
    if (lockState(helperPaths(destination)).held)
      throw new RalphError(`refusing to replace ${destination}: a Ralph run holds its lock`);
    backupPolicy(sourceRoot, destination);
    // The receipt is overwritten below. prd.json, .runtime/, audit/ and learnings.md stay.
    for (const name of OWNED_PAYLOAD)
      rmSync(join(destination, name), { recursive: true, force: true });
  }
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  const version = (
    JSON.parse(readFileSync(join(sourceRoot, "package.json"), "utf8")) as { version: string }
  ).version;
  // The receipt goes down first, so --force can replace an interrupted bootstrap.
  const writeReceipt = (state: "installing" | "installed"): void =>
    atomicWriteRelative(
      destination,
      INSTALL_MARKER,
      `${JSON.stringify({ kind: INSTALL_KIND, version, state, installed_at: isoUtc(), platform: process.platform, arch: process.arch })}\n`,
    );
  writeReceipt("installing");
  for (const relativePath of EMBEDDED_FILES) {
    const source = join(sourceRoot, relativePath);
    const output = join(destination, relativePath);
    if (relativePath === "learnings.md" && existsSync(output)) continue;
    mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
    cpSync(source, output, { preserveTimestamps: true });
  }
  const compiled = join(sourceRoot, "dist", "src");
  cpSync(compiled, join(destination, "dist", "src"), { recursive: true });
  // The loader needs only the compiled addon at build/Release; CMake state embeds local paths.
  for (const item of ["package.json", "dist", join("build", "Release", BRIDGE_ADDON)]) {
    const output = join(destination, "node_modules", "@rae", "fs-bridge", item);
    mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
    cpSync(join(bridgeRoot, item), output, { recursive: true });
  }
  for (const dependency of EMBEDDED_DEPENDENCIES) {
    const dependencyRoot = dirname(require.resolve(`${dependency}/package.json`));
    cpSync(dependencyRoot, join(destination, "node_modules", dependency), {
      recursive: true,
      dereference: true,
    });
  }
  atomicWriteRelative(
    destination,
    "package.json",
    `${JSON.stringify(
      {
        name: "ralph-audit",
        private: true,
        version,
        type: "module",
        engines: { node: ">=24.0.0" },
        bin: { ralph: "dist/src/cli.js", "ralph-helper": "dist/src/helper-cli.js" },
        scripts: { ralph: "node ./dist/src/cli.js" },
      },
      null,
      2,
    )}\n`,
  );
  if (!lstatSync(join(destination, ".gitignore"), { throwIfNoEntry: false }))
    atomicWriteRelative(destination, ".gitignore", INSTALL_IGNORE);
  writeReceipt("installed");
  return destination;
}

export function generateProgress(prdPath: string, outputPath: string): void {
  const absolutePrd = resolve(prdPath);
  if (!existsSync(absolutePrd)) throw new RalphError(`missing prd file: ${prdPath}`);
  const prd = JSON.parse(readFileSync(absolutePrd, "utf8")) as Prd;
  const root = existingDirectory(dirname(absolutePrd), "PRD parent");
  const paths = helperPaths(root, absolutePrd);
  const output = canonicalDestination(outputPath);
  const rel = relative(root, output);
  if (!rel || rel.startsWith("..") || isAbsolute(rel))
    throw new RalphError(`progress output escapes Ralph root: ${output}`);
  writeProgress(paths, prd, output);
}

/** Returns whether AGENTS.md was changed. */
export function syncAgents(rootPath: string): boolean {
  const root = existingDirectory(rootPath, "Ralph root");
  const learnings = join(root, "learnings.md");
  const agents = join(root, "AGENTS.md");
  if (!existsSync(learnings) || !existsSync(agents)) return false;
  const latest = readFileSync(learnings, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("- Note: "))
    .at(-1);
  if (!latest) return false;
  const current = readFileSync(agents, "utf8");
  if (current.split("\n").includes(latest)) return false;
  const heading = "## Learned Patterns";
  const next = current.includes(heading)
    ? current.replace(heading, () => `${heading}\n\n${latest}`)
    : `${current.trimEnd()}\n\n${heading}\n\n${latest}\n`;
  atomicWriteRelative(root, "AGENTS.md", next);
  return true;
}

export function recordLearningEntry(
  rootPath: string,
  id: string,
  note: string,
  files = "",
  outputPath?: string,
): string {
  const root = existingDirectory(rootPath, "Ralph root");
  const output = resolve(outputPath ?? join(root, "learnings.md"));
  recordLearning(helperPaths(root), id, note, files, output);
  return output;
}

export function appendProgressEntry(
  rootPath: string,
  id: string,
  mode: Mode,
  title: string,
  report: string,
  outputPath?: string,
): string {
  const root = existingDirectory(rootPath, "Ralph root");
  const story: Story = {
    id,
    mode,
    title,
    priority: 0,
    scope: [],
    acceptance_criteria: [],
    passes: false,
  };
  const output = resolve(outputPath ?? join(root, "progress.log.md"));
  appendProgress(helperPaths(root), story, mode, report, output);
  return output;
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "") || "run"
  );
}

export function archiveState(
  sourcePath: string,
  archivePath: string,
  label = "",
  reason = "",
  force = false,
  /** `prdCopy` is the PRD to archive instead of source/prd.json; reports live under `repoRoot`. */
  options: { prdCopy?: string; repoRoot?: string } = {},
): string {
  const source = existingDirectory(sourcePath, "source root");
  // An embedded install keeps report_dir relative to the repository that holds it.
  const embedded = basename(source) === "ralph-audit" && basename(dirname(source)) === ".claude";
  const repoRoot = options.repoRoot
    ? existingDirectory(options.repoRoot, "repo root")
    : embedded
      ? resolve(source, "../..")
      : source;
  const archive = resolve(archivePath);
  if (archive === dirname(archive))
    throw new RalphError("archive root must not be filesystem root");
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  const canonicalArchive = realpathSync.native(archive);
  // A missing previous copy (first run after an upgrade) must not archive the new project's PRD.
  const missingCopy = Boolean(options.prdCopy) && !existsSync(options.prdCopy as string);
  const prdFile = options.prdCopy && !missingCopy ? options.prdCopy : join(source, "prd.json");
  const prd = existsSync(prdFile) ? (JSON.parse(readFileSync(prdFile, "utf8")) as Prd) : undefined;
  const target = join(
    canonicalArchive,
    `${isoUtcCompact()}-${slug(label || prd?.project || "run")}`,
  );
  if (existsSync(target) && !force)
    throw new RalphError(`archive target already exists: ${target} (use --force)`);
  if (existsSync(target)) rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { mode: 0o700 });
  const copy = (from: string, to: string): void => {
    if (existsSync(from)) cpSync(from, join(target, to), { recursive: true });
  };
  if (!missingCopy) copy(prdFile, "prd.json");
  for (const item of ["progress.txt", "learnings.md"]) copy(join(source, item), item);
  if (prd?.defaults.report_dir) {
    const reportDir = safeRelativePath(prd.defaults.report_dir, "defaults.report_dir");
    const reports = resolve(repoRoot, reportDir);
    if (!isWithin(repoRoot, reports))
      throw new RalphError(`defaults.report_dir escapes the repository: ${reportDir}`);
    if (
      existsSync(reports) &&
      !isWithin(realpathSync.native(repoRoot), realpathSync.native(reports))
    )
      throw new RalphError(`defaults.report_dir resolves outside the repository: ${reportDir}`);
    if (!existsSync(reports))
      process.stderr.write(`[ralph][WARN] no reports archived; directory not found: ${reports}\n`);
    mkdirSync(dirname(join(target, reportDir)), { recursive: true, mode: 0o700 });
    copy(reports, reportDir);
  }
  const metadata = `archived_at_utc=${isoUtc()}\n${reason ? `reason=${reason}\n` : ""}source_root=${source}\n${missingCopy ? "prd=missing-previous-copy\n" : ""}`;
  atomicWriteRelative(target, "archive.meta", metadata);
  return target;
}
