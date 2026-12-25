/** Projects repository source files and references into graph records. */
import { dirname, extname, posix, relative, resolve } from "node:path";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import {
  GRAPH_LIMITS,
  addEdge,
  addNode,
  credentialLike,
  porcelainZEntries,
  readJson,
  runGit,
  safeRegularFile,
  sourceDigest,
} from "./core.js";
import type { GraphBuilder, GraphNodeSpec, GraphSource } from "./core.js";

type ProjectionSource = Omit<GraphSource, "family" | "trust"> &
  Partial<Pick<GraphSource, "family" | "trust">>;
type PythonReferenceMap = Map<string, string[]>;

export function trackedFiles(root: string, planOwned: readonly string[] = []): string[] {
  const paths = indexedPaths(root);
  addPlanOwnedChanges(root, paths, planOwned);
  return [...paths].sort().filter((path) => graphFileEligible(root, path));
}

function indexedPaths(root: string): Set<string> {
  const paths = new Set<string>();
  for (const row of runGit(root, ["ls-files", "-s", "-z"]).split("\0").filter(Boolean)) {
    const path = indexedPath(row);
    if (path) paths.add(path);
  }
  return paths;
}

function indexedPath(row: string): string | null {
  const match = row.match(/^(\d+) [a-f0-9]+ \d+\t(.+)$/);
  return match && match[1] !== "160000" ? (match[2] ?? null) : null;
}

function addPlanOwnedChanges(root: string, paths: Set<string>, planOwned: readonly string[]): void {
  const command = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
  for (const entry of porcelainZEntries(runGit(root, command))) {
    if (planOwnsPath(planOwned, entry.path)) paths.add(entry.path);
  }
}

function planOwnsPath(planOwned: readonly string[], candidate: string): boolean {
  return planOwned.some(
    (owned) =>
      owned === candidate || (owned.endsWith("/**") && candidate.startsWith(owned.slice(0, -2))),
  );
}

function graphFileEligible(root: string, path: string): boolean {
  if (credentialLike(path) || path.startsWith(".pipeline/")) return false;
  const absolute = resolve(root, path);
  if (!safeRegularFile(absolute, root)) return false;
  if (lstatSync(absolute).size > GRAPH_LIMITS.maxFileBytes) return false;
  return !readFileSync(absolute).subarray(0, 8192).includes(0);
}

export function planOwnedPaths(runDir: string): string[] {
  const path = resolve(runDir, "plan.json");
  if (!existsSync(path)) return [];
  const value = readJson(path).file_ownership;
  const ownership = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return Object.keys(ownership).sort();
}

function resolveLiteral(
  fromPath: string,
  literal: string,
  fileSet: ReadonlySet<string>,
): string | null {
  if (!literal || credentialLike(literal) || /^[a-z]+:/i.test(literal) || literal.startsWith("#"))
    return null;
  const clean = literal.split("?")[0].split("#")[0];
  const base = clean.startsWith("/")
    ? clean.slice(1)
    : relative("/", resolve("/", dirname(fromPath), clean));
  const candidates = [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.json`,
    `${base}.py`,
    `${base}/index.js`,
    `${base}/index.ts`,
  ];
  return candidates.find((candidate) => fileSet.has(candidate)) ?? null;
}

function literalReferences(path: string, text: string, fileSet: ReadonlySet<string>): string[] {
  const refs = new Set<string>();
  const patterns = [
    "(?:from\\s+|import\\s*\\(|require\\s*\\(|source\\s+|\\.\\s+)[\"']([^\"']+)[\"']",
    // Bounded, and no "[" inside the text, so unclosed brackets cannot cause quadratic scans.
    '\\[[^\\[\\]\\n]{0,1000}\\]\\(([^)\\s]{1,2000})(?:\\s+"[^"\\n]{0,1000}")?\\)',
    "[\"']((?:\\.\\.?\\/|\\/)?[A-Za-z0-9_.-]+(?:\\/[A-Za-z0-9_.-]+)+)[\"']",
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(new RegExp(pattern, "g"))) {
      const literal = match[1];
      if (!literal) continue;
      const resolved = resolveLiteral(path, literal, fileSet);
      if (resolved && resolved !== path) refs.add(resolved);
    }
  }
  for (const literal of manifestLiterals(path, text)) {
    const resolved = resolveLiteral(path, literal, fileSet);
    if (resolved && resolved !== path) refs.add(resolved);
  }
  return [...refs].sort();
}

function manifestLiterals(path: string, text: string): string[] {
  if (extname(path) === ".json") {
    try {
      const strings: string[] = [];
      const visit = (value: unknown): void => {
        if (typeof value === "string") strings.push(value);
        else if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === "object") Object.values(value).forEach(visit);
      };
      visit(JSON.parse(text));
      return strings;
    } catch {
      return [];
    }
  }
  if (extname(path) === ".toml")
    return [...text.matchAll(/=\s*["']([^"']+)["']/g)].map((match) => match[1]);
  return [];
}

function pythonImportReferences(
  root: string,
  pythonFiles: readonly string[],
  fileSet: ReadonlySet<string>,
): PythonReferenceMap {
  if (!pythonFiles.length) return new Map();
  const parsed = parsePythonImports(root, pythonFiles);
  return pythonReferenceMap(parsed, fileSet);
}

function parsePythonImports(root: string, pythonFiles: readonly string[]): unknown {
  const script = `import ast,json,sys
root=sys.argv[1]
out={}
for rel in json.load(sys.stdin):
 try:
  tree=ast.parse(open(root+'/'+rel,encoding='utf-8').read(),filename=rel)
 except (OSError,SyntaxError,UnicodeError):
  continue
 vals=[]
 for n in ast.walk(tree):
  if isinstance(n,ast.Import): vals += [a.name for a in n.names]
  elif isinstance(n,ast.ImportFrom):
   base='.'*n.level+(n.module or '')
   if n.module:
    vals.append(base)
    base+='.'
   vals += [base+a.name for a in n.names if a.name != '*']
 out[rel]=vals
print(json.dumps(out,sort_keys=True))`;
  const proc = spawnSync(process.env.RAE_PYTHON_BIN || "python3", ["-B", "-c", script, root], {
    input: JSON.stringify(pythonFiles),
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (proc.status !== 0) return new Map();
  return JSON.parse(proc.stdout || "{}") as unknown;
}

function pythonReferenceMap(parsed: unknown, fileSet: ReadonlySet<string>): PythonReferenceMap {
  const output: PythonReferenceMap = new Map();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return output;
  for (const [path, value] of Object.entries(parsed)) {
    const modules = Array.isArray(value)
      ? value.filter((module): module is string => typeof module === "string")
      : [];
    const refs = modules.flatMap((module) => pythonModuleCandidates(path, module));
    output.set(
      path,
      [...new Set(refs)].filter((candidate) => fileSet.has(candidate) && candidate !== path).sort(),
    );
  }
  return output;
}

function pythonModuleCandidates(path: string, module: string): string[] {
  const bare = module.replace(/^\.+/, "").replaceAll(".", "/");
  const level = module.length - module.replace(/^\.+/, "").length;
  if (level > 0) {
    // One dot is the file's own package; each further dot goes one directory up.
    const base = posix.join(dirname(path), "../".repeat(level - 1), bare);
    return [`${base}.py`, posix.join(base, "__init__.py")];
  }
  return [
    `${bare}.py`,
    `${bare}/__init__.py`,
    `${dirname(path)}/${bare}.py`,
    `${dirname(path)}/${bare}/__init__.py`,
  ].map((candidate) => (candidate.startsWith("./") ? candidate.slice(2) : candidate));
}

export function projectRepository(
  graph: GraphBuilder,
  root: string,
  source: ProjectionSource,
  files: readonly string[],
  snapshotId: string,
): { repoNode: string; snapshotNode: string } {
  const { repoNode, snapshotNode } = projectRepositoryNodes(graph, source, snapshotId);
  const fileSet = new Set(files);
  const pythonRefs = pythonImportReferences(
    root,
    files.filter((path) => extname(path) === ".py"),
    fileSet,
  );
  for (const path of files)
    projectRepositoryFile(graph, root, source, snapshotNode, path, fileSet, pythonRefs);
  return { repoNode, snapshotNode };
}

function projectRepositoryNodes(
  graph: GraphBuilder,
  source: ProjectionSource,
  snapshotId: string,
): { repoNode: string; snapshotNode: string } {
  const repoNode = addNode(graph, repositoryNode(source));
  const snapshotNode = addNode(graph, snapshotGraphNode(source, snapshotId));
  addRepositoryContainment(graph, source, repoNode, snapshotNode);
  return { repoNode, snapshotNode };
}

function repositoryNode(source: ProjectionSource): GraphNodeSpec {
  return {
    ...source,
    family: "repository",
    trust: "authoritative",
    kind: "Repository",
    id: source.repositoryId,
    attributes: { identity: source.repositoryId },
  };
}

function snapshotGraphNode(source: ProjectionSource, snapshotId: string): GraphNodeSpec {
  return {
    ...source,
    family: "repository",
    trust: "authoritative",
    kind: "ProjectSnapshot",
    id: snapshotId,
    attributes: { snapshot_id: snapshotId },
  };
}

function addRepositoryContainment(
  graph: GraphBuilder,
  source: ProjectionSource,
  from: string,
  to: string,
): void {
  addEdge(graph, {
    ...source,
    family: "repository",
    trust: "verified-derived",
    kind: "CONTAINS",
    from,
    to,
  });
}

function projectRepositoryFile(
  graph: GraphBuilder,
  root: string,
  source: ProjectionSource,
  snapshotNode: string,
  path: string,
  fileSet: ReadonlySet<string>,
  pythonRefs: PythonReferenceMap,
): void {
  const fileSource = { ...source, sourceRef: path, sourceHash: sourceDigest(root, path) };
  const node = addNode(graph, fileGraphNode(root, path, fileSource));
  addRepositoryContainment(graph, fileSource, snapshotNode, node);
  addFileReferenceEdges(graph, root, path, fileSource, node, fileSet, pythonRefs);
}

function fileGraphNode(root: string, path: string, source: ProjectionSource): GraphNodeSpec {
  return {
    ...source,
    family: "repository",
    trust: "authoritative",
    kind: "File",
    id: path,
    attributes: {
      path,
      bytes: lstatSync(resolve(root, path)).size,
      language: extname(path).slice(1) || "unknown",
    },
  };
}

function addFileReferenceEdges(
  graph: GraphBuilder,
  root: string,
  path: string,
  source: ProjectionSource,
  node: string,
  fileSet: ReadonlySet<string>,
  pythonRefs: PythonReferenceMap,
): void {
  const text = readFileSync(resolve(root, path), "utf8");
  const refs = new Set([
    ...literalReferences(path, text, fileSet),
    ...(pythonRefs.get(path) ?? []),
  ]);
  for (const target of [...refs].sort()) addReferenceEdge(graph, path, source, node, target);
}

function addReferenceEdge(
  graph: GraphBuilder,
  path: string,
  source: ProjectionSource,
  from: string,
  target: string,
): void {
  addEdge(graph, {
    ...source,
    family: "repository",
    trust: "verified-derived",
    kind: "REFERENCES",
    from,
    to: `File:${target}`,
    attributes: { extractor: extname(path) === ".py" ? "literal-or-python-ast" : "literal" },
  });
}
