# RAE loopback operator console

The operator presents durable autonomous-run state under `.pipeline/`. It binds
only to `127.0.0.1`, uses an ephemeral port by default, and does not expose raw
provider traces. The interface uses modular CSS and TypeScript under
`static/css/` and `static/js/`, compiled into `dist/static/`. Its design system
is defined by the stylesheets under `static/css/`.

## Task and evidence review

A selected run opens with its task, run ID and branch. Below it, one column shows:

- what is happening now: the pending decision with its rationale field, or the
  current step, result or failure, and the run controls that apply;
- the record of the run, newest first: steps with their gate state and evidence
  reference, and the human decisions between them;
- run details (workflow, times, gates, artifacts, tokens, cost, files) and the
  event log, both closed until opened.

The page shows recorded state only and does not estimate progress. Interface text
uses Atkinson Hyperlegible Next, recorded values such as IDs, references and
digests Atkinson Hyperlegible Mono.

Approval saves its outcome and rationale. Resume is a separate action enabled by
the server's current run controls. Draft rationale survives background updates
to the same checkpoint. Start validates the task's 32 KiB UTF-8 limit before
submission.

Completed runs retain references for local report and worktree-diff inspection.
Completion does not publish or release changes.

- Resume, Stop, Interrupt and Clean up appear when the run offers them.
- **Workflows** in the top bar opens the workflow editor. It needs no run.
- **All runs** opens the catalogue with search and a **Show** list (All, Active,
  Needs decision, Completed, Blocked). Blocked means a failure, while human holds
  are under Needs decision. A run whose process has gone shows "Not running" and
  is not listed as active.
- `Cmd+K` on macOS or `Ctrl+K` elsewhere opens run search and focuses it.
- Copy controls copy displayed references without reading local files.
- From 1024 px the catalogue stays beside the selected record.

While the tab is visible the console re-reads run summaries every 10 seconds.
A top-bar "N decisions waiting" button clears the search and lists the runs that
wait for a human decision, and the page title gains an `(N)` prefix. A failed run
list or run detail offers **Retry**.

The connection pill reports the health of the catalogue refresh and the live
event stream. The stream reconnects after the server's routine 15-second cycle
silently and after errors with capped exponential backoff. Events pause while a
run is in a write phase and return by themselves. Stop works during a write phase too.

Run controls are never disabled by event-log errors, and Stop and Interrupt stay
available from the catalogue row while run details are loading or unavailable
because the server validates them. Reject and Escalate ask for confirmation and
show the rationale that will be saved. Errors stay on screen until dismissed;
notices expire.

Without a stored choice the theme follows the operating system live; the theme
control stores a chosen light or dark preference when browser storage is
available. A pending decision comes first at every width. State is always given in
text as well as colour.

The console self-hosts Atkinson Hyperlegible Next and Mono, licensed under the SIL
Open Font License, under `static/fonts/` with its licence. The server's content security policy
allows same-origin fonts only (`font-src 'self'`); no asset is loaded from
another origin.

To run the console, start it with one or more canonical Git roots:

```bash
npm --workspace @rae/operator run build
node apps/operator/dist/server.js \
  --project /absolute/path/to/repository
```

The supported umbrella form is:

```bash
npm run rae -- operator serve --project /absolute/path/to/repository
```

Preload one or more server-owned execution profiles with repeatable
`--execution-profile <file>` arguments. Profile paths and credentials stay on
the server. The browser receives only sanitized IDs, routes, models, and
readiness.

The server prints one URL. Its 256-bit session token appears only in the URL
fragment. The app removes the fragment from browser history and keeps the token
in memory for bearer-authenticated API and event-stream requests.

Ctrl+C (SIGINT) or SIGTERM stops accepting connections, closes the server and
exits 0. Runs the console started are detached by design and keep running,
unaffected by the console's exit; their pipes are not needed. Stop one with
`npm run rae -- agent stop --project-root <workspace> --run-id <id>`, or use
**Stop** in the console after restarting it.

## Static Pages demo

The Pages demo is a real interactive browser surface using the same static UI,
but it is not the screenshot capture workflow. Its data, API responses, NDJSON
event stream, and mutations live only in the browser. It has no repository or
filesystem access, makes no backend API calls, and exposes no live or publish
controls.

The build also emits `demo/tour.html`, which shows the captures of a waiting run
at desktop and mobile widths. The demo banner links to it.

Build the static output into the safe default temporary directory:

```bash
npm --workspace @rae/operator run build:demo
```

Or provide a dedicated directory for a Pages upload or local static server:

```bash
npm --workspace @rae/operator run build
node apps/operator/dist/scripts/build-demo.js --out .runtime/operator-demo
python3 -m http.server --directory .runtime/operator-demo 8080
```

`"$TMPDIR/rae-operator-demo"` works as an alternative output directory. The
output must be a strict descendant of the real temporary directory or of
`<repo>/.runtime/`. An existing output directory must contain the marker file
`.rae-operator-demo` written by the build. Anything else is refused before any
delete happens.

The build copies the real static assets, replaces the production entry module
with the demo bootstrap, rewrites root-relative assets for a Pages subpath, and
writes `.nojekyll`. Do not commit its generated output. The regular operator
entry remains bearer-authenticated, same-origin, and loopback-only.

## Verification

```bash
npm --workspace @rae/operator run build
```

## Screenshots

The captures come from the browser-only demo with fixture data, not from a real
run. After a change to the interface, build the package and regenerate them with a
local headless Chrome:

```bash
node apps/operator/dist/scripts/screenshots.js /path/to/chrome-headless-shell
```

![Run that waits for a decision, 1440 px wide](docs/screenshots/run-decision-desktop.png)

![The same run, 390 px wide](docs/screenshots/run-decision-mobile.png)

## Remote upstream mode

To use the same local console with a separately hosted operator API, keep the
browser session on loopback and configure an upstream origin and an owner-only
credential file:

```bash
npm run rae -- operator serve \
  --remote-url https://operator.example \
  --token-file /absolute/path/to/operator-token
```

Remote mode cannot be combined with `--project`. The browser still reaches only
the ephemeral local URL and sends only its local session bearer. The server
reads the upstream bearer token from `--token-file` for every forwarded request;
it is never included in browser JavaScript, local API responses, or errors.

`--remote-url` must be an origin-only HTTPS URL. Plain HTTP is rejected,
including for loopback origins. The token file must be a regular file owned by
the current user, with no group or world permissions; symlinks and unsafe files
are rejected. Token rotation therefore takes effect on the next request without
restarting the console.

Remote mode is a fixed API relay, not a general proxy.

- An upstream exchange times out after 15 s, or 65 s for cleanup. A timed-out
  state change may still complete upstream: the 504 says that the outcome is
  unknown, so refresh the run.
- It rejects redirects and forwards only the `/api/v1` methods used by this
  console, including the listed run, event, control, and workflow-editor routes.
- Request bodies are limited to 64 KiB and upstream responses to 1 MiB.
- Upstream responses must be `application/json`; the event stream route also
  accepts `application/x-ndjson` and `text/event-stream`.
- Any other content type is answered with 502, an unreachable upstream with 502
  and an upstream timeout with 504.
- Streamed events honour local backpressure, and a stream that reaches the size
  limit ends with a `{"event":"stream_error","status":"size_limit"}` line.

## API

All `/api/v1` requests require the session bearer token and an exact loopback
`Host`. State-changing requests also require the exact loopback `Origin`.

- `GET /api/v1/projects`
- `GET /api/v1/projects/:projectId/execution-profiles`
- `GET|POST /api/v1/projects/:projectId/runs`
- `GET /api/v1/projects/:projectId/runs/:runId`
- `GET /api/v1/projects/:projectId/runs/:runId/events`
- `GET /api/v1/projects/:projectId/runs/:runId/events/stream`
- `POST .../:runId/stop`
- `POST .../:runId/resume`
- `POST .../:runId/interrupt`
- `POST .../:runId/checkpoint-decision`
- `POST .../:runId/cleanup`
- `GET /api/v1/projects/:projectId/workflows`
- `GET /api/v1/projects/:projectId/workflows/:workflowId`
- `GET|POST /api/v1/projects/:projectId/workflows/templates`
- `POST /api/v1/projects/:projectId/workflows/:workflowId/analysis`
- `POST /api/v1/projects/:projectId/workflows/:workflowId/proposals`
- `GET /api/v1/projects/:projectId/workflows/:workflowId/proposals/:jobId`
- `POST /api/v1/projects/:projectId/workflows/:workflowId/drafts`
- `GET /api/v1/projects/:projectId/workflows/:workflowId/diff`
- `POST /api/v1/projects/:projectId/workflows/:workflowId/revisions/:revision/validate`
- `POST /api/v1/projects/:projectId/workflows/:workflowId/revisions/:revision/activate`

Start accepts `task`, `checkpoint_policy`, an optional preloaded
`execution_profile_id`, an optional `provider` (`codex` by default, or
`opencode`) and an optional `model` (up to 128 characters of letters, digits and
`. _ : @ + / -`, not starting with a symbol; OpenCode requires `provider/model`).
Anything else is rejected with `400`. It never accepts a profile path.

At startup the server runs the engine's provider doctor once for the default
provider (`codex`), after printing the URL, as a child process (30 s timeout) so
requests and signals are not blocked while it runs. A failure logs one warning
line to stderr and appears as `provider_health` (`{ provider, ok, detail? }`,
`null` until probed) in the `GET /api/v1/projects` payload; the new-run dialog
shows it. Startup never fails because of it.

Other request rules:

- Interrupt and cleanup require `confirm_run_id` to exactly match the selected
  run.
- A checkpoint decision requires its opaque `checkpoint_id`, one of `approve`,
  `reject`, or `escalate`, and a non-empty `rationale`. An opaque `decision_id`
  is optional; the server generates one when it is omitted.
- The server records the actor as `rae-loopback-operator`.

The console never accepts in-place execution, command providers, environment
overrides, raw trace access, forced cleanup, commit, push, or publish controls.

Cleanup is offered only for `git-worktree` runs that are stopped, blocked,
interrupted or completed and have no live process; otherwise it returns `409`.
It delegates to the pipeline's ownership- and dirty-state-validating
worktree cleanup operation. It waits for that operation and returns `200` with
`{ "accepted": true, "run_id": "…", "exit_code": 0 }`; a non-zero exit or the
60-second timeout returns `409` with a scrubbed reason. While a cleanup is in
flight, start in the same project and resume, interrupt or cleanup of that run
return `409`.

A run counts as active (`runtime_active`, workflow edits blocked) only while the
owner recorded in its `autonomous.lock` is alive. After a crash the stale lock
no longer blocks workflow edits, and Resume is offered for `running` and
`stop-requested` runs whose owner is gone; the engine's resume clears the stop
request. A `waiting` run always counts as active. Stop on a run that has no
live process records `stopped` at once, because nothing is left to act on the
request. A task containing a NUL byte
is rejected with `400`.

Compatibility note: earlier versions answered cleanup with `202` and
`{ "pid": … }` before the operation finished. Clients that polled for completion
or read `pid` must now read `exit_code` from the `200` response instead.

Error messages returned to the browser are scrubbed: project and run workspace
roots (including their `/private` and temporary-directory spellings) and the
home directory are replaced by placeholders, and secret-like tokens are
redacted. Run ids, UUIDs, 40-hex commit SHAs and 64-hex digests stay readable.
Child and engine text is logged server-side without terminal escape sequences or
control characters.

The workflow editor provides synchronized Loop, Graph, Analyze, and JSON views.
It compiles five guided templates to workflow 2.1, exposes keyboard-operable
node and edge controls, analyzes unsaved revisions, and loads validated proposal
jobs into the unsaved editor. Saving a revision and activating its exact digest
remain separate human actions. Workflow 2.0 and experimental 2.2 stay available
through the expert JSON view. Registry mutations are rejected while any
allowlisted project run is active or waiting; a lock left by a process that has
ended does not count. Replacing unsaved edits asks first, and the
Delete key acts only in the node and edge lists.

Proposal creation is asynchronous. A request accepts only `task`, optional
`base_revision`, and optional `execution_profile_id`; task text is limited to
32 KiB and the in-memory queue holds at most 12 jobs, of which at most four run
a provider at once. Job lookups are scoped to the project and workflow that
created the job. The result is validated before it is returned to the editor. You
can stop waiting for it, and unsaved edits are kept until you choose
**Load proposal**.
The proposal endpoint does not save a revision, activate a digest, or start a
run.

Run projections include bounded graph health counts when a projection exists:
availability, validation state, node and edge counts, stale-source count, and
stale-memory and unresolved-conflict counts, which are `null` when memory state
cannot be read. The API does not expose raw graph
records, absolute paths, prompts, provider metadata, or untrusted memory text.

Only one process started by a server instance may be active at once. The console
treats a run as that process's run only when the run's `autonomous.lock` records
its PID, so a start can answer with `run_id: null`. If that process exits while
its run is still `running`, the console records `interrupted`; a `waiting` run
stays waiting. It never changes a run whose lock belongs to another live
process.

Interrupt signals that owned process group, records `interrupted` after it
exits, and removes an autonomous lock only when its recorded PID matches the
owned child. POSIX process groups cannot prove termination of a descendant that
deliberately creates a new session, so interrupt responses expose
`containment_uncertain`; inspect the workspace and provider activity before
reusing an interrupted run. A repeated interrupt restarts the SIGTERM (10 s) and
SIGKILL (20 s) escalation for the same process instead of adding a second set of
timers.

Start returns as soon as the new run is recorded and locked, or reports an early
engine exit within 2 seconds. Start defaults to checkpoints before both mutation
and release.

## Summary discovery and event replay

`GET /api/v1/projects/:projectId/runs?view=summary` returns identity, workspace
labels, status, phase, timing and a `needs_human_decision` boolean without
gates, attempts, checkpoint identities or graph-health projection. This keeps
human checkpoint holds distinct from workflow timer waits. The default
response remains the full run projection.
Run pages use opaque timestamp-and-ID keyset cursors, with pagination applied
before detail loading. The browser initially loads 100 summaries and offers
further pages without discarding the selected run. Legacy runs whose only start
timestamp is in their trace still read that trace to preserve ordering.

Summary rows carry `controls.stop` and `controls.interrupt`. The single-run
response adds `task_full`, the whole task up to 32 KiB; `task` is its first line,
up to 240 characters. For a blocked run, `blocked_reason` holds the recorded
engine error without known secret forms and local paths, up to 500 characters.

For a graph-native run, `current_phase` is the node of the newest node event, and
`phase_order` and `gates` list only the workflow's gate nodes. Both can be empty.

A run whose state files cannot be read or parsed appears with status
`unreadable` and offers no controls; the other runs stay listed.

While a write phase is guarded, the run shows the last summary read before the
phase with status `phase-active` and `null` for values that are not known. Its
events and stream requests answer `409` with code `phase_active`.

The console loads selected-run details separately. Event pages use physical
JSONL line cursors:

- Incomplete appended lines wait for their newline.
- Malformed committed lines fail closed.
- Replacement or rewritten prefixes invalidate the bounded sanitized cache.
- The 10,000-event limit still applies to the whole trace.
- Cached reads keep the guarded-workspace checks.

The browser drains every historical page before subscribing. Reconnects resume
from the last event cursor, and animation-frame batches append stable rows while
retaining complete history, keyboard focus and expanded details. The static demo
uses the same summary/detail and replay flow.

Run `node scripts/dist/benchmarks/operator.js` (after `npm run build`) for three
repetitions of the 100/1,000-run and 1,000/10,000-event workloads. It checks
equivalent projections and reports elapsed milliseconds, RSS changes, bytes read
and parse/read counts using disposable repositories. Timing is diagnostic, not a
pass threshold.
