# Trace Collector

This package validates `trace.jsonl` execution events against
`packages/contracts/v1/schemas/artifacts/execution-trace.schema.json` and
returns deterministic summary metrics. It reads one JSON request from standard
input and writes a run-result envelope to standard output.

## Usage

Build the package before invoking its compiled entry point:

```bash
echo '{ ... }' | WORKSPACE_ROOT=/path/to/repository node dist/index.js
```

`trace_path` is resolved below `WORKSPACE_ROOT`; `schema_ref` below
`RAE_TOOL_ROOT`, or `WORKSPACE_ROOT` when that is unset. Both default to
`/workspace`, the mount point of the container image. A trace that was read
exits 0 even when `valid` is false; an error envelope (`success: false`) exits 1.

## Input

- `run_id` (string)
- either `events` (an array of trace events) or `trace_path` (a JSONL path)
- optional `schema_ref`; the execution-trace schema is the default

Every event must be a JSON object. Trace files larger than 64 MiB are rejected.

## Output

- `valid` flag
- list of `issues`, including an empty trace and a `phase_start` or `phase_end`
  without its counterpart
- summary metrics for event and gate counts, phase duration, tokens, cost,
  failures, and retries

## Development

Run from the repository root after `npm ci`:

```bash
npm --prefix packages/dev-tools/trace-collector run lint
npm --prefix packages/dev-tools/trace-collector run format:check
npm --prefix packages/dev-tools/trace-collector run build
```

This package has no standalone test script; its contract is exercised by the
engine and repository verification suites.

## Locked container build and protocol checks

Build with the repository root as the context:

```bash
docker build -f packages/dev-tools/trace-collector/sandbox/Dockerfile -t rae-trace-collector .
docker run --rm rae-trace-collector --healthcheck
```

The image compiles the shared package and this tool with the root workspace
lockfile, includes the versioned schemas, and runs as the non-root
`node` user from `/opt/rae`; the repository is mounted read-only at `/workspace`.
