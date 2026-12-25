---
status: experimental
owner: orchestration
last_reviewed: 2026-12-25
source_of_truth: apps/platform
evidence_links: ../claims/claims-ledger.md
---

# Experimental Hosted Platform

The hosted platform is an experimental control-plane and worker boundary under
`apps/platform/`. It exposes `/api/v2` and `/mcp`; the loopback operator's
remote relay allows only its own `/api/v1` contract. No translation adapter
currently connects them. The platform is not a production deployment.

## Components

The control process loads TOML configuration, requires explicit database
migrations, checks readiness, and serves a raw Node HTTP surface. PostgreSQL
stores revisions, runs, nodes, leases, attempts, events, workers,
and artifact metadata. The worker polls the control plane over HTTPS, renews
its lease, maps logical projects to private canonical Git roots, verifies
local profile digests, runs the sandboxed Codex child, and reports its result.

Optional S3-compatible storage reserves immutable objects under
`reservations/<reservation id>/<sha256>`, issues five-minute upload and download URLs, and verifies the object digest and
size before marking it verified. A checksum mismatch is copied to a quarantine
key and rejected.

The platform also exposes a stateless Streamable HTTP MCP endpoint. It can
submit, read, signal, or cancel project-authorized runs and read run events. It
does not expose an arbitrary command, Git publication, or deployment action.

## Execution and recovery boundaries

Workers receive 60-second fenced leases and send heartbeats every 20 seconds.
The store accepts heartbeat, report, and artifact finalization only while the
lease is active and its worker and fence match. Expired leases are reconciled
back to queued state. Both the PostgreSQL and in-memory implementations allow
up to four read leases on a run, and a write node excludes other active nodes.
In practice a run executes one node at a time: it is pinned to the first worker
that claims it, and a worker executes one claim at a time. The four-reader
limit only matters if several processes share one worker ID.

Run pinning and explicit rebind require matching repository and worktree
digests from the run and worker. This is an implementation boundary, not proof
that a worker is otherwise isolated or trusted.

The digests are statements by the operator. The worker registers
`RAE_REPOSITORY_DIGEST` and `RAE_WORKTREE_DIGEST` from its environment once and
never compares them with the mapped project root. Write nodes run directly in
that root and change it while the registered worktree digest stays the same, so
a later run pinned to that digest executes on the changed tree, and a retried
write node starts on the previous attempt's partial edits.

## Security boundary

Hosted configuration requires OIDC unless `platform.development` and
`platform.allowInsecureAuth` are both set, which is limited to loopback
addresses. `platform.allowInsecureHttp` is needed only when
`server.publicBaseUrl` is an `http://` URL. OIDC validation checks an exact issuer,
audience, JWKS URL, configured asymmetric signing algorithms and token type,
subject, bounded issue time, and unexpired expiration. Routes also require a
named `rae.*` scope and a project claim. Worker identifiers must equal the
token subject.

The development compose file is intentionally not a hosted deployment
configuration. It uses loopback cleartext ports and development credentials
for PostgreSQL and MinIO. The checked-in image runs as `node`. It does not make
its filesystem read-only; that needs a run option such as
`docker run --read-only`. It still requires deployment-specific network,
identity, database, object-store, and operational controls.

## Evidence status

See the [Hosted API](../../how-to/hosted-api.md) and the
[experimental deployment](../../how-to/deploy-experimental-platform.md) guides.

## Source note

- [NIST GenAI Profile](../claims/bibliography.md#src-nist-genai-profile)
- [OpenAI evals guidance](../claims/bibliography.md#src-openai-evals)
- [PaperBench](../claims/bibliography.md#src-openai-paperbench)
- [IEEE 1012](../claims/bibliography.md#src-ieee-1012)
- [Diataxis](../claims/bibliography.md#src-diataxis)
