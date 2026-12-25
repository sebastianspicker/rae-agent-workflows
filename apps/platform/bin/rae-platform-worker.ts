#!/usr/bin/env node
/** Purpose: experimental worker diagnostics and polling CLI. */
import { doctorWorkerEnvironment, runWorker } from "../src/worker.js";
import { createLocalClaimExecutor, doctorLocalClaimExecutor } from "../src/local-executor.js";

const command = process.argv[2];
const projectMapFile = process.env.RAE_PROJECT_MAP_FILE;
if (command === "doctor") {
  const { missing, problems } = await doctorWorkerEnvironment(process.env);
  let surfaces: ReturnType<typeof doctorLocalClaimExecutor> = [];
  if (!problems.length && projectMapFile)
    try {
      surfaces = doctorLocalClaimExecutor({ projectMapFile });
    } catch (error) {
      problems.push(error instanceof Error ? error.message : "project map check failed");
    }
  console.log(
    JSON.stringify({
      experimental: true,
      status: problems.length ? "blocked" : "ready",
      missing,
      problems,
      surfaces,
    }),
  );
  process.exitCode = problems.length ? 1 : 0;
} else if (command === "run") {
  const baseUrl = process.env.RAE_PLATFORM_URL;
  const token = process.env.RAE_PLATFORM_TOKEN;
  if (
    !baseUrl ||
    !token ||
    !process.env.RAE_WORKER_ID ||
    !process.env.RAE_REPOSITORY_DIGEST ||
    !process.env.RAE_WORKTREE_DIGEST ||
    !process.env.RAE_PROJECT_MAP_FILE
  )
    throw new Error(
      "platform URL, token, stable worker ID, project map, repository digest, and worktree digest are required",
    );
  const workerId = process.env.RAE_WORKER_ID;
  // SIGTERM and SIGINT abort the poll, heartbeat and execution instead of killing mid-claim.
  const shutdown = new AbortController();
  process.once("SIGTERM", () => shutdown.abort());
  process.once("SIGINT", () => shutdown.abort());
  await runWorker({
    baseUrl,
    token,
    workerId,
    repositoryDigest: process.env.RAE_REPOSITORY_DIGEST,
    worktreeDigest: process.env.RAE_WORKTREE_DIGEST,
    allowInsecureDevelopment: process.env.RAE_PLATFORM_ALLOW_INSECURE_DEVELOPMENT === "true",
    uploadArtifacts: process.env.RAE_PLATFORM_UPLOAD_ARTIFACTS === "true",
    execute: createLocalClaimExecutor({ projectMapFile: process.env.RAE_PROJECT_MAP_FILE }),
    signal: shutdown.signal,
  });
} else {
  throw new Error("usage: rae-platform-worker <doctor|run>");
}
