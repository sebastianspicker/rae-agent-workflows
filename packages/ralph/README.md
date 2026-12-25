# Ralph audit loop

Ralph is a story-driven repository loop with three modes:

- `audit` performs read-only repository inspection
- `linting` performs read-only static analysis
- `fixing` applies one story's changes through a recoverable filesystem
  transaction

Stories and acceptance criteria are read from `prd.json`. The runtime uses the
Codex CLI for story execution and validates its own configuration, report
paths, state transitions, deadlines, output limits, and fixing transactions.

## Requirements

- Node.js 24 or newer and npm for the TypeScript runtime
- the repository-built `@rae/fs-bridge` native module
- Codex CLI resolved to an absolute executable outside the target repository
- optional `git` for root discovery and branch synchronization

## Setup

For package development, copy the example PRD:

```bash
cp prd.json.example prd.json
npm run build
node dist/src/cli.js --validate-prd
node dist/src/cli.js --check
```

`prd.json` is local runtime state and is ignored by Git. Embedded installations
use:

```bash
node dist/src/helper-cli.js bootstrap /path/to/target-repository
```

The canonical embedded path is `.claude/ralph-audit/`. The bootstrap command
copies a self-contained Node runtime and the compiled native bridge (no CMake
build files), refuses symlinked or invalid destination parents, and verifies
the copied payload. The install records the build platform and architecture in
`.ralph-install.json`; the embedded CLI refuses to run on a different one, so
re-run bootstrap there. `--force` checks the build inputs first, then replaces
only the installed payload (`dist`, `node_modules`, `package.json`, the receipt
and the embedded documents); `prd.json`, `.runtime/`, reports and an existing
`learnings.md` are kept. A changed `INSTRUCTIONS.md` is kept as
`INSTRUCTIONS.md.bak`; `--force` refuses if that file holds another version, or
while a run holds the lock. The install gets a `.gitignore` for its payload and
local state unless one exists.

`node dist/src/helper-cli.js archive` accepts `--repo-root` to resolve
`defaults.report_dir`; an embedded install uses its repository by default.

## Usage

Process up to a fixed number of stories:

```bash
node dist/src/cli.js --mode audit 20
node dist/src/cli.js --mode linting 10
node dist/src/cli.js --mode fixing 5
```

`MODE=audit`, `MODE=linting`, or `MODE=fixing` is equivalent to `--mode`.
When the story count is omitted, Ralph processes the remaining open stories up
to `defaults.max_stories_default`.

Common read-only commands:

```bash
node dist/src/cli.js --validate-prd
node dist/src/cli.js --validate-config
node dist/src/cli.js --check
node dist/src/cli.js --doctor
node dist/src/cli.js --status
node dist/src/cli.js --list-stories
```

These commands and `--export-state` create no runtime files and write no logs.
Commands that change state (`--import-state`, `--reset-story`,
`--retry-failed`) take the run lock and recover a pending fixing transaction
first. `--doctor` and `--discard-transaction` also work when `prd.json` is
missing or invalid.

`--check` and `--validate-config` probe the PRD, the Node version and the
native fs bridge; `--check` also resolves `codex` with the runner's resolver and
exits non-zero, naming the failed check, when it is missing or unsafe
(`--validate-config` only reports it); it also names a pending fixing
transaction. `--doctor` reports the real fs bridge status, the pending
transaction and the containment sentinel.

`--dry-run [N]` previews up to N open stories (report paths only) without
invoking Codex, archiving, switching branches, or recovering transactions. It
is read-only: it takes no run lock, creates no runtime directory, and writes no
logs, and it never prints `<promise>COMPLETE</promise>`.

```bash
node dist/src/cli.js --dry-run 3
```

State-management commands:

```bash
node dist/src/cli.js --export-state > state.json
node dist/src/cli.js --import-state state.json
node dist/src/cli.js --reset-story FIX-001
node dist/src/cli.js --retry-failed
node dist/src/cli.js --discard-transaction <journal-id> [--force]
node dist/src/cli.js --aggregate-reports
```

Run `node dist/src/cli.js --help` for the complete command syntax. Value flags
accept `--flag value` and `--flag=value`; only one action is allowed per run.

The process exit codes are stable: `0` success, `1` configuration or general
failure, `2` invalid PRD or state input, `3` scope or confinement failure, `4`
provider failure, `5` lock failure, and `6` security-preflight failure.

A failed story names the provider's status. Ralph's own values are `41` (report
has no `## External References` section), `42` (no source link), `43` (no ISO
access date), `44` (no report), `124` (deadline) and `125` (output limit).

## Contracts

- `prd.json` is the story source of truth.
- Stories are selected by numeric `priority`, then `id`.
- Exactly one `Created <path>.md ...` acceptance criterion selects the report
  path.
- The report path is validated before directory creation and again before
  replacement. Two stories cannot share a report path, compared without case,
  and `<report_dir>/summary.md` is reserved.
- Scope patterns support `*`, `**` and `?`. Brackets are ordinary characters, so
  `app/[id]/**` matches the directory `app/[id]`. Braces and a trailing slash are
  rejected; use separate patterns, and `dir/**` for a directory.
- Before each status write Ralph reads `prd.json` again and changes only that
  story's status fields, so other edits made during a run are kept. It writes
  nothing if the story itself was changed or removed.
- Strict mode requires the path to remain under `defaults.report_dir`. Without it,
  an existing file outside that folder is refused, unless it is the recorded
  report of a finished story. Move or delete that report before `--reset-story`.
- `INSTRUCTIONS.md` supplies the task rules used for every story.
- Optional `learnings.md` updates can be required after successful fixing
  stories.
- A fixing story may write only paths matching its `scope`, its report path,
  and (when required) `learnings.md`. Every other path inside the Ralph package
  (`prd.json`, `INSTRUCTIONS.md`, `prd.schema.json`, `dist/`, `node_modules/`) is
  never writable, whatever the scope says.
- New untracked paths outside the scope that a `.gitignore` covers, such as test
  caches, are left out of the result and named in a warning. Changes to ignored
  files that existed before still fail the story, and so does everything outside
  the scope when Git cannot be asked. Hard-linked files stay unsupported.
- A fixed denylist applies at any depth, independent of story scope:
  `.github/`, `.claude/`, `.codex/`, `.husky/`, `.git/`, `AGENTS.md`,
  `CLAUDE.md`, `.gitignore`, `.gitattributes`, `.gitmodules`, `package.json` and
  dependency lockfiles. Only the story's own report path is exempt.
- Promoted symlinks must be relative and resolve inside the repository.
- Story titles, scope patterns and step titles must be single lines. The prompt
  puts `INSTRUCTIONS.md` and the mode guardrails first and passes the story as a
  delimited JSON data block.
- `<promise>COMPLETE</promise>` is printed only when every story in the mode
  passed; skipped stories are reported as "N stories skipped" instead.
- Under the umbrella CLI the target repository is the Git top level of the
  calling directory; a bootstrapped install targets its parent repository.
  Without either, Ralph uses a working directory that holds `prd.json` and
  `INSTRUCTIONS.md`, then the Git top level of the working directory. Set
  `RALPH_REPO_ROOT` to override.
- When the Ralph package lies outside the target repository (for example
  `npm run rae -- ralph` from another checkout), Ralph reads `prd.json` and
  `INSTRUCTIONS.md` from the working directory, which must be inside the target
  repository, and keeps runtime state in `<repo>/.runtime/ralph`.

See `prd.json.example` and `prd.schema.json` for the supported fields.

## Configuration

Command flags override environment values where both are available.

Execution:

- `MODE`: `audit`, `linting`, or `fixing`
- `RALPH_REPO_ROOT`: explicit target root
- `RALPH_STATE_DIR`: runtime state directory, absolute or relative to the target
  root; it must resolve inside the target repository. Default: the package
  `.runtime/` when the package is inside the target repository, otherwise
  `<repo>/.runtime/ralph`
- `RALPH_MODEL`: model identifier; overrides `defaults.model_default`. When
  neither is set, Ralph passes no `-m` and Codex uses its own configured
  default model; to choose one, set `RALPH_MODEL`, `--model`, or
  `defaults.model_default` in `prd.json`
- `RALPH_REASONING_EFFORT`: reasoning setting; overrides
  `defaults.reasoning_effort_default`, which falls back to `high` when omitted
- `RALPH_TIMEOUT_SECONDS`: deadline for each attempt, 1 to 2147483; default
  `900`
- `RALPH_MAX_ATTEMPTS_PER_STORY`: transient-failure attempt count; default `1`
- `RALPH_SKIP_AFTER_FAILURES`: skip a story after this many failed runs,
  including runs rejected for scope; default `0` (never)
- `RALPH_SEARCH_ENABLED_BY_DEFAULT`: enable search; default `false`
- `RALPH_REQUIRE_EXTERNAL_REFERENCES_ON_SEARCH`: require an External References
  section when search is enabled; default `true`
- `RALPH_MODEL_PREFLIGHT`: run a lightweight provider check in an empty
  temporary directory with a read-only sandbox; default `false`

Safety and state:

- `RALPH_SECURITY_PREFLIGHT`: scan the forwarded provider environment for
  sensitive variable names and for credentials in values (user:password in
  proxy URLs, token-shaped values); default `true`. `OPENAI_API_KEY` is
  forwarded on purpose and logged as a note. Sensitive variables that exist
  only in the parent environment are reported as information.
- `RALPH_SECURITY_PREFLIGHT_FAIL_ON_RISK`: fail when the forwarded environment
  has a risk; default `false`
- `RALPH_STRICT_REPORT_DIR`: confine reports to `defaults.report_dir`; default
  `true`
- `RALPH_TRANSACTION_METADATA_ROOT`: absolute private directory for fixing
  journals and baselines; default `~/.local/state/ralph-fs-transactions`
- `RALPH_STALE_LOCK_NO_PID_SECONDS`: age before a lock without a valid process
  ID is considered stale; default `30`
- `RALPH_AUTO_ARCHIVE_ON_PROJECT_CHANGE`: archive state when the PRD project
  changes (the previous run's PRD copy, kept in the state directory, and its
  reports under `defaults.report_dir`); default `false`
- `RALPH_REQUIRE_LEARNING_ENTRY_FOR_FIXING`: require a learning entry after a
  successful fixing story; default `false`
- `RALPH_SYNC_BRANCH_FROM_PRD`: synchronize the current branch from the PRD;
  default `false`
- `RALPH_AUTO_PROGRESS_LOG_APPEND`: append completion entries to
  `progress.log.md`; default `true`
- `RALPH_AUTO_SYNC_AGENTS_FROM_LEARNINGS`: synchronize repository instructions
  from the latest learning after fixing; default `false`
- `RALPH_AUTO_PROGRESS_REFRESH`: refresh derived progress state; default `true`

Output:

- `RALPH_CAPTURE_TOOL_OUTPUT`: persist redacted provider output; default
  `false`. When it is off, a failed attempt logs the exit code and a short
  redacted excerpt of stderr.
- `RALPH_VERBOSITY`: `normal`, `quiet`, or `verbose`
- `RALPH_OUTPUT_FORMAT`: `text` or `json`
- `RALPH_STATUS_FORMAT`: `full`, `compact`, or `json`
- `RALPH_LIST_STORIES_FORMAT`: `full`, `ids`, `id+title`, or `json`

Boolean settings accept `true` or `false`. Use `--json`, `--status-format`, and
`--list-stories-format` for per-command machine-readable output.

## Fixing transaction

Fixing mode creates an external writable workspace and a separate immutable
baseline. Private identity, journal, quarantine, and recovery data remain under
`RALPH_TRANSACTION_METADATA_ROOT`, outside provider-writable workspace and
temporary roots. The fixing sandbox also excludes `/tmp` and `$TMPDIR` from the
provider's writable roots. A provider check that needs a temporary directory
may therefore fail. The provider runs with `PYTHONDONTWRITEBYTECODE=1`, and the
suggested pytest command disables its cache, so that check runs do not create
files outside the story's scope.

The copy is taken into the baseline store first and the workspace is filled from
it. A file that changes while it is copied is copied again; if it keeps
changing, the run stops and names it. A retry starts from a new workspace.

On success, Ralph stages the desired entries. Existing entries are moved to a
journaled quarantine with a native no-clobber rename, checked against the
baseline, and replaced with another no-clobber rename. New entries use the
no-clobber install directly. Read-only directory roots use journaled hidden
staging and backup siblings so macOS can perform same-parent renames without
changing the live directory mode. A concurrent entry at the destination is
preserved.

Recovery validates the repository and runtime identities before applying the
same journaled protocol. Multi-path promotion is recoverable but is not
globally atomic. `prd.json` is promoted last. macOS and Linux provide the required native no-clobber
primitive; other platforms fail closed. Hard links, special files, nested
repositories, and submodules are rejected.

## Runtime Files

- `.runtime/events.log`: lifecycle events
- `.runtime/run.log`: optional redacted provider output
- `.runtime/.run.lock`: single-run lock (PID, host name, process start time; a
  lock from another host is never reclaimed automatically, a recycled PID is
  detected by its start time, and PID 0 or 1 is treated as PID-less)
- `.runtime/.fixing-quarantine/`: live entries moved aside during promotion
- `progress.log.md`: optional local completion log
- `~/.local/state/ralph-fs-transactions/`: default private fixing journals,
  pointers, and immutable baselines

These files are local state and must not be committed.

## Deadlines and output limits

At the per-story deadline, Ralph sends an interrupt, waits 15 seconds, then
kills the process group and records status `124`. Raw provider output is capped
at 16 MiB and the final report at 2 MiB. Overflow uses internal status `125`,
is returned as Ralph exit code `4`, and does not mark the story successful.
Cleanup waits for the process group even when the parent exits first. If group
absence cannot be confirmed after the hard kill, internal status `126` stops
retries, reports uncertain containment, and retains the attempt directory.
Provider outputs use no-follow descriptor reads and byte limits; invalid report
paths are rejected before their contents are read.
PRDs require valid UTF-8. Hidden control and bidirectional characters are
rejected in decoded JSON strings, including characters written as JSON escapes.
SIGINT and SIGTERM use the same awaited cleanup before releasing the run lock;
they stop retries and story promotion, then exit with status `130` or `143`.
SIGHUP does the same with status `129`.

## Verification

Run the repository verifier:

```bash
npm --prefix ../.. run verify -- --skip-install
```

## Troubleshooting

- If root discovery is ambiguous, set `RALPH_REPO_ROOT` to the canonical target
  directory.
- If `--check` reports an invalid story, compare `prd.json` with
  `prd.json.example` and the JSON schema.
- If report confinement fails, use one `Created <path>.md ...` criterion below
  `defaults.report_dir`.
- If a lock has no live process ID, wait for
  `RALPH_STALE_LOCK_NO_PID_SECONDS` or inspect the lock with `--doctor`.
- If a fixing run stops during promotion, the next run recovers the journaled
  transaction automatically. If recovery reports a conflict with concurrent live
  changes, or a provider stopped with uncertain containment (automatic cleanup
  is then refused, also while the recorded provider process group still runs),
  find the journal id with `--doctor` or in the recovery
  error, inspect the evidence paths, then run
  `--discard-transaction <journal-id>`. It moves the mirror, external quarantine
  and journal (journal first) under `<state dir>/discarded/` and removes the
  pointer; pieces that are already missing (for example a mirror reaped by the
  OS) are skipped and reported, so the command can be repeated safely. If the
  journal could not be marked uncertain, `<state dir>/containment-uncertain`
  blocks automatic recovery until `--discard-transaction <id> --force` clears it.
  It is refused once promotion has started unless `--force` is added; with
  `--force`, sibling backups stay where they are in the live tree and Ralph
  prints every live path that may be half-promoted. Ralph never restores live
  files during a discard. With `--force` it also goes on when the stored baseline
  copy is damaged or a parent folder was replaced; backups in a replaced folder
  are then not listed, only the path that was being changed.
- If a transaction pointer references a missing journal, Ralph warns and keeps
  the pointer; remove it with `--discard-transaction <journal-id> --force`.
- If provider output is needed for diagnosis, enable
  `RALPH_CAPTURE_TOOL_OUTPUT=true`; review `.runtime/run.log` for private data
  before sharing it.

## Security considerations

Ralph launches the provider with an empty environment plus a fixed allowlist.
Unrelated credential variables are not inherited. Audit and linting use a
read-only provider sandbox. Fixing uses an external workspace plus the
transaction described above.

Do not include secrets in `prd.json`, `INSTRUCTIONS.md`, reports, or captured
output. Keep transaction state private. See [`SECURITY.md`](SECURITY.md) and
the repository [`SECURITY.md`](../../SECURITY.md).

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for package guidance and the repository
[`CONTRIBUTING.md`](../../CONTRIBUTING.md) for the full contribution workflow.
