#!/usr/bin/env node
/** Run every workspace test suite sequentially and stop at the first failing suite. */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "./repository-files.js";
import { assertNodeRuntime } from "./node-runtime.js";

/** Every suite with the directory its compiled tests land in. */
const suites = {
  "@rae/engine": "packages/engine/dist/test",
  "@rae/operator": "apps/operator/dist/tests",
  "apps/platform": "apps/platform/test",
  "@rae/ralph": "packages/ralph/dist/tests",
  "@rae/agent-profiles": "profiles/agent-environments/dist/test",
  "@rae/coauthor-trailer-cleaner": "tools/repo-hygiene/coauthor-trailer-cleaner/dist/test",
  "@rae/repository-tools": "scripts/dist",
  "@rae/dev-tool-verification": "packages/dev-tools/dist/tests",
  "@rae/fs-bridge": "packages/fs-bridge/dist/test",
} as const;
type Suite = keyof typeof suites;

export interface TestSuiteOptions {
  /** Skip the separately installed platform even when its dependencies are present. */
  skipPlatform?: boolean;
}

export interface SuitePlan {
  /** Suites to run, in order. */
  run: string[];
  /** One line per skipped suite, with the reason. */
  skipped: string[];
}

/**
 * Pure suite-list decision. The platform runs only when requested and installed, and a suite
 * without tests is reported as skipped: `node --test` passes when its pattern matches no file, and
 * the public repository does not contain the tests.
 */
export function planSuites(
  options: TestSuiteOptions,
  platformInstalled: boolean,
  hasTests: (suite: string) => boolean,
): SuitePlan {
  const plan: SuitePlan = { run: [], skipped: [] };
  for (const suite of Object.keys(suites)) {
    if (suite === "apps/platform" && options.skipPlatform)
      plan.skipped.push("SKIPPED apps/platform: excluded by the caller");
    else if (suite === "apps/platform" && !platformInstalled)
      plan.skipped.push(
        "SKIPPED apps/platform: dependencies not installed (run: npm ci --prefix apps/platform --ignore-scripts)",
      );
    else if (!hasTests(suite))
      plan.skipped.push(`SKIPPED ${suite}: this checkout contains no tests for it`);
    else plan.run.push(suite);
  }
  return plan;
}

function suiteHasTests(suite: string): boolean {
  const directory = resolve(repositoryRoot, suites[suite as Suite]);
  return (
    existsSync(directory) && readdirSync(directory).some((name) => /\.test\.[jt]s$/.test(name))
  );
}

/** Runs a command with inherited stdio, forwarding SIGINT/SIGTERM to the child until it exits. */
export async function run(command: string, args: string[], cwd = repositoryRoot): Promise<void> {
  console.log(`\n> ${command === process.execPath ? "node" : command} ${args.join(" ")}`);
  await new Promise<void>((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit",
      env: { ...process.env, NO_COLOR: "1" },
    });
    const onInterrupt = (): void => {
      child.kill("SIGINT");
    };
    const onTerminate = (): void => {
      child.kill("SIGTERM");
    };
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onTerminate);
    const cleanup = (): void => {
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onTerminate);
    };
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code, signal) => {
      cleanup();
      if (code === 0) resolveRun();
      else reject(new Error(`${command} failed (${signal ?? code})`));
    });
  });
}

/** Returns the skipped suites, so callers can report a partial result. */
export async function runTestSuites(options: TestSuiteOptions = {}): Promise<string[]> {
  assertNodeRuntime();
  const plan = planSuites(
    options,
    existsSync(resolve(repositoryRoot, "apps/platform/node_modules")),
    suiteHasTests,
  );
  for (const line of plan.skipped) console.log(line);
  for (const suite of plan.run) {
    const args =
      suite === "apps/platform"
        ? ["--prefix", "apps/platform", "test"]
        : ["run", "test", "--workspace", suite];
    try {
      await run("npm", args);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${suite} tests failed: ${reason}`);
    }
  }
  return plan.skipped;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const skipped = await runTestSuites();
    if (skipped.length) console.log(`TESTS: PARTIAL (${skipped.length} suites skipped)`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
