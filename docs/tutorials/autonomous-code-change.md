---
status: stable
owner: orchestration
last_reviewed: 2026-10-07
source_of_truth: packages/engine/src/cli/autonomous.ts
evidence_links: ../reference/cli/umbrella.md
---

# First Autonomous Code Change

In this tutorial you run RAE as a real coding-agent orchestrator: it plans,
writes code and tests, checks documentation, validates structured artifacts, and
leaves a reviewable change in an isolated Git worktree.

## Prerequisites

- the target is a Git repository with at least one commit and enabled
  HEAD/current-branch reflogs
- Node.js 24 or newer, plus the target repository's normal verification
  tools
- Codex CLI is installed and authenticated
- RAE was prepared with `npm ci --ignore-scripts` and `npm run build`

Check the agent-specific runtime contract:

```bash
npm run rae -- agent doctor
```

The command must report authentication, workspace sandboxing, structured
output, JSON event streaming, and ephemeral phase sessions. The broader
`npm run rae -- doctor` intentionally does not require a model runner because
deterministic tools and benchmarks can run without one.

## Run one task

```bash
npm run rae -- agent run \
  --project-root /path/to/target-repo \
  --checkpoint-policy before-mutation-and-ship \
  --graph-memory off \
  --task "Add a tested health endpoint and document its response contract"
```

With `before-mutation-and-ship` the run pauses before the first writable node
and again at the `release-checkpoint` node before completion. Without the flag
the CLI uses `before-mutation`, which pauses only before the first writable
node; `none` never pauses.

Resolve a pause in the operator console or on the command line. `agent status`
lists the checkpoint; `--decision-id` is any new identifier of yours, and
repeating a command with the same one changes nothing:

```bash
npm run rae -- agent status --project-root /path/to/target-repo --run-id <run-id>

npm run rae -- agent resolve-checkpoint \
  --project-root /path/to/target-repo \
  --run-id <run-id> \
  --checkpoint-id <checkpoint-id-from-status> \
  --decision approved \
  --decision-id first-approval \
  --actor "$USER" \
  --rationale "The plan stays within the health endpoint"

npm run rae -- agent resume --project-root /path/to/target-repo --run-id <run-id>
```

`--decision` also accepts `rejected` and `escalated`; both end the run. The
release checkpoint is resolved the same way with its own checkpoint ID.

RAE creates a `pipeline/<run-id>` branch in a worktree under the target's Git
metadata directory (`.git/rae-worktrees/<run-id>`) by default. The target's
tracked checkout and `git status` remain unchanged, and dirty uncommitted
changes are not copied into the new worktree. Use `--in-place` only when you
deliberately want to modify a clean target checkout.

## Follow the result

The command prints:

- `run_id`
- `workspace`
- changed-file count
- `.pipeline/runs/<run-id>/run-report.md`

Inspect the implementation and evidence:

```bash
git -C "/path/from/the-workspace-output" diff
sed -n '1,240p' "/path/from-the-report-output"
```

The run report lists one row per node envelope of the workflow, the actual
changed files, documentation status, and residual release conditions. (A
`--legacy-linear` run reports its ten phase gates instead.)

The plan must explicitly decide whether documentation is required and name its
owned paths. In graph mode the report only states whether the documentation
paths changed; only the legacy pipeline blocks the build gate when a required
path does not change.

RAE exposes no commit, push, publish, or deploy action, and supported Codex
runs reject protected Git-state changes after every phase. A completed run
therefore ends in `implemented-awaiting-human-release-review`.

Graph retrieval is explicitly optional. `--graph-memory read` adds bounded,
source-backed repository and admitted memory context. `read-write` also records
verified completed-run outcomes and quarantines model-proposed candidates. The
default `off` mode performs no graph read or memory write. Graph context cannot
broaden the plan's owned paths or change a gate or checkpoint.

`npm run rae -- agent --help` lists all options and ends with the safety
defaults: an isolated worktree, provider sandboxes, the prohibited actions, and
the explicit opt-in for the test-only `command` provider.

Provider-backed Codex runs also write a redacted JSONL event log for each phase
under `agent-outputs/`. In graph mode the writer evidence check accepts any
successful captured `command_execution` event from Codex; a writer result with
no such command event cannot pass. Only the legacy pipeline requires command
evidence specifically in its build and quality phases.

For a visual view of the same durable run state, start the local console in a
second terminal:

```bash
npm run rae -- operator serve --project /path/to/target-repo
```

Open the printed loopback URL. The session token stays in browser memory, and
the console receives only projected operator events rather than raw provider
traces.

- A checkpoint approval requires a rationale; reject and escalate are terminal
  for that checkpoint.
- Stop is applied at a phase boundary.
- Interrupt is available only for the exact process started by that console and
  records a durable interrupted state before resume. Its response also reports
  `containment_uncertain`: a POSIX process group cannot prove that a
  deliberately detached descendant stopped, so inspect provider activity and
  the worktree before resuming.

In a terminal, the first Ctrl-C (SIGINT) or SIGTERM during a graph-native
`agent run` or `agent resume` requests the same stop as `agent stop`: the
scheduler aborts, the provider process group is killed, the run is recorded as
stopped with a report, and the lock is released. A second signal exits
immediately (130 or 143) and may leave a stale lock.

## Plan without changing code

```bash
npm run rae -- agent run \
  --project-root /path/to/target-repo \
  --through plan \
  --task "Describe and plan the requested migration"
```

Every phase through `plan` uses a read-only agent sandbox. Resume later from
the workspace printed by the command:

```bash
npm run rae -- agent resume \
  --project-root /path/from/the-workspace-output \
  --run-id <run-id>
```

## Failure behavior

The workflow stops when a schema, traceability check, plan ownership rule,
documentation audit, security audit, or release condition fails. It keeps
the worktree and writes a blocked run report so the failure can be inspected or
resumed. In particular, a builder changing a file absent from
`plan.file_ownership` cannot pass the build gate.

Verification is bound to the plan, not executed by the engine. The plan lists
the commands to run in `verification_commands`. A Codex writer must show
provider-reported, exit-0 evidence from the workspace root for every entry. The
engine never runs these commands itself; the critics judge the remaining
evidence.

A writer that reports a blocking finding does not stop the run. The default
workflow passes the build envelope to `diagnose` over a `context` edge, and its
guidance tells diagnosis to treat those findings as blocking until the current
round's critic evidence shows them resolved. Whether a repair follows depends on
the diagnostician's output; the engine does not enforce it. In workflows where
a writer feeds neither a gate nor a judge, its findings are not acted on.

Either way, the run report lists every blocking finding in a writer's latest
envelope under "Writer-reported blocking findings", the deterministic record the
release review sees.

Only one autonomous process may own a run at a time. A concurrent `resume`
fails against `.pipeline/runs/<run-id>/autonomous.lock`. After a host crash,
resume reconciles the external `.pipeline` byte guard before reading run state
and removes only the stale lock associated with that recovered run. If the
guard owner may still be active, repository identity changed, or restoration
cannot be verified, resume fails closed. Do not delete guard state to bypass
that result.

## Interpretation limits

- a passing local run is evidence about the executed task and checks, not proof
  of universal agent reliability
- unavailable project tools remain explicit verification gaps
- the custom command-provider protocol is a test/integration surface, always
  fails `agent doctor`, receives a sanitized environment, and cannot run unless
  its operator explicitly passes `--allow-unsafe-command-provider`; resume must
  repeat the provider, command, at least one argument, and unsafe flag; it does
  not supply filesystem, network, or adversarial Git-metadata sandbox guarantees

## Source note

- [Anthropic effective agents](../reference/claims/bibliography.md#src-anthropic-effective-agents)
- [NIST GenAI Profile](../reference/claims/bibliography.md#src-nist-genai-profile)
- [IEEE 1012](../reference/claims/bibliography.md#src-ieee-1012)
- [Model Cards](../reference/claims/bibliography.md#src-model-cards)
- [Datasheets](../reference/claims/bibliography.md#src-datasheets)
- [OpenAI evals guidance](../reference/claims/bibliography.md#src-openai-evals)
- [Pineau reproducibility report](../reference/claims/bibliography.md#src-pineau-reproducibility)
