# Experimental hosted platform

This package is an experimental RAE hosted control-plane vertical slice. The
package is not a production deployment. Its `/api/v2` and `/mcp` surfaces
are not connected to the loopback operator, whose remote relay allows only the
operator `/api/v1` contract.

It owns PostgreSQL control-plane state, OIDC-protected REST endpoints, fenced
worker leases, S3-compatible artifact storage, and a narrow Streamable HTTP MCP
surface. It has a separate lockfile and is not part of the root npm workspace.
From the repository root:

```bash
npm ci --prefix apps/platform --ignore-scripts
npm run build
npm --prefix apps/platform run build
```

Control commands are `migrate`, `doctor`, and `serve`. Worker commands are
`doctor` and `run`. Control commands require a TOML file named by
`RAE_PLATFORM_CONFIG` and a reachable PostgreSQL database; `doctor` and `serve`
also require migrated tables, so run `migrate` first. Worker commands read
neither: they use the worker environment described below and reach the control
plane over HTTP. The development stack below shows the complete order.

An intentionally local-only insecure configuration is useful for unit and
manual experiments. Hosted use must supply the `oidc` section instead; see the
commented `dev/platform.hosted.example.toml`.

```toml
[server]
host = "127.0.0.1"
port = 8080
publicBaseUrl = "http://127.0.0.1:8080"

[database]
url = "postgres://rae:rae-dev-only@127.0.0.1:5432/rae_platform"
# Milliseconds for the connection's statement_timeout; 0 omits it (PgBouncer, RDS Proxy).
# statementTimeoutMs = 30000

[platform]
development = true
allowInsecureAuth = true
allowInsecureHttp = true
# Lease duration and worker heartbeat interval in seconds (defaults shown).
# heartbeatSeconds must be less than half of leaseSeconds.
leaseSeconds = 60
heartbeatSeconds = 20

[storage]
bucket = "rae-artifacts"
region = "us-east-1"
endpoint = "http://127.0.0.1:9000"
forcePathStyle = true
```

For hosted use, remove `allowInsecureAuth`, bind the service behind HTTPS, and
configure an exact issuer, audience, JWKS URL, and allowed asymmetric JWS
algorithms. With OIDC:

- The JWT `typ` header is not constrained unless `oidc.tokenType` is set (for
  example `tokenType = "at+jwt"` for RFC 9068 access tokens). Leave it unset for
  issuers such as Keycloak, Auth0 and Azure AD that send `typ: JWT`.
- `oidc.audience` must be a dedicated API identifier (resource indicator), not
  an application `client_id`: ID tokens are issued to the client_id and would
  otherwise be accepted.
- When `tokenType` is unset, tokens carrying `nonce` or `at_hash` claims
  (ID-token markers) are rejected. Set `tokenType` when your issuer marks access
  tokens with a distinct `typ`.
- Issuer, audience, algorithms and expiry are always enforced.
- Tokens must carry an unexpired `exp`, a numeric `iat` (or, without `iat`, an
  `nbf`) that is at most 60 seconds in the future, a subject, scopes, and a
  `projects` or `project_ids` claim.
- `exp - iat` must not exceed `auth.maxTokenLifetimeSeconds` (default 86400,
  maximum 604800).
- A present `projects` claim is authoritative even when empty or invalid;
  `project_ids` is consulted only when `projects` is absent.
- The `Bearer` scheme is matched case-insensitively.
- When the JWKS endpoint times out, is unreachable, or does not answer `200`,
  requests fail with `503` rather than `401`.
- A rejected token logs one `bearer token rejected` line with the jose error
  `code` (and the failing claim name where there is one), never the token; the
  `401` body stays `invalid bearer token`.
- With OIDC, `database.url` must use `sslmode=verify-full` unless
  `database.allowInsecure = true` is set explicitly.
- The worker identifier must equal the OIDC token subject. Artifact
  reservations and final verification are bound to that worker's active node
  and lease fence.

The `[storage]` bucket must have S3 object versioning `Enabled`. Verification
pins the object version it read and quarantines a mismatched upload by copying
that exact version; an upload without a version ID is rejected with `409` and
nothing is quarantined. `rae-platform doctor` runs `HeadBucket` and
`GetBucketVersioning` and fails with `artifact bucket versioning is not enabled`
unless the status is `Enabled`. Only the development `minio-init` service
enables versioning for you; enable it yourself on any other bucket (for
example `aws s3api put-bucket-versioning --bucket <name>
--versioning-configuration Status=Enabled`).

`server.publicBaseUrl` must be an origin without path, query, fragment or
credentials; a trailing slash is removed.

Every route except `/healthz` and `/readyz` is checked against the Host
allowlist (`server.host` and the host of `server.publicBaseUrl`). With
`allowInsecureAuth = true` that allowlist must be non-empty and loopback-only,
or the control process refuses to start.

### Local development stack

Change to `apps/platform` for the following development commands.
For an isolated cleartext development stack, review `dev/platform.toml` and set
`RAE_DEV_MINIO_ACCESS_KEY` and `RAE_DEV_MINIO_SECRET_KEY` to disposable local
values. Start only the loopback-published dependencies with `docker compose -f
compose.yaml up -d --wait postgres` (it returns once PostgreSQL accepts
connections) and `docker compose -f compose.yaml up -d minio minio-init`, then
export the configuration and the same MinIO credentials for the host-run control
process. Its S3 client uses the default AWS credential chain, so artifact
operations fail unless `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` are set.
Run the migration,
diagnostics and control process on the host so its anonymous development
surface remains bound to the host loopback interface:

```bash
export RAE_DEV_MINIO_ACCESS_KEY=<disposable-access-key>
export RAE_DEV_MINIO_SECRET_KEY=<disposable-secret-key>
docker compose -f compose.yaml up -d --wait postgres
docker compose -f compose.yaml up -d minio minio-init
export RAE_PLATFORM_CONFIG="$PWD/dev/platform.toml"
export AWS_ACCESS_KEY_ID="$RAE_DEV_MINIO_ACCESS_KEY"
export AWS_SECRET_ACCESS_KEY="$RAE_DEV_MINIO_SECRET_KEY"
npm run control -- migrate
npm run control -- doctor
npm run control -- serve
```

`curl http://127.0.0.1:8080/readyz` must then return `{"status":"ready"}`.
Production deployments require HTTPS and must not use this development compose
file or its development credentials.

### Worker environment

- `RAE_PLATFORM_URL`: control-plane base URL (an HTTPS origin with no path).
- `RAE_PLATFORM_ALLOW_INSECURE_DEVELOPMENT=true`: permits plain `http` to a
  loopback control plane; otherwise HTTPS to a public address is required.
- `RAE_PLATFORM_TOKEN`: bearer token, read once at start-up. It needs an
  unexpired `exp` and an `iat` (or `nbf`) with `exp - iat` at most
  `auth.maxTokenLifetimeSeconds` (default 86400), so it must outlive the
  worker run but not exceed that bound.
- `RAE_WORKER_ID`: must equal the token subject. With
  `allowInsecureAuth = true` the fixed principal is `local-experiment`, so use
  that value.
- `RAE_REPOSITORY_DIGEST` and `RAE_WORKTREE_DIGEST`: exactly 64 hex characters
  (a sha256), not a 40-character git SHA. They are the operator's statement about
  the mapped roots: the worker never computes or checks them, and write nodes
  change a root without changing its registered digest.
- `RAE_PROJECT_MAP_FILE`: see below.
- `RAE_PLATFORM_UPLOAD_ARTIFACTS=true`: upload each successful attempt's
  published artifacts (`output.json`, `events.jsonl`, at most 20 MiB each) to
  the control plane's object storage. Off by default, which keeps the worker
  from calling the artifact routes at all; enable it only when the control
  plane has `[storage]` configured.

With `RAE_PLATFORM_UPLOAD_ARTIFACTS=true`, after a successful execution and
before its report the worker, for each published artifact:

1. computes its SHA-256 and size;
2. calls `POST /api/v2/artifacts/reserve` (idempotency key
   `artifact:<attemptId>:<fence>:<name>`) through its pinned control-plane
   client;
3. PUTs exactly those bytes with `Content-Length` and `Content-Type` and no
   credentials to the returned presigned URL;
4. calls `POST /api/v2/artifacts/verify`.

Upload rules:

- The presigned URL must be HTTPS (loopback HTTP only with
  `RAE_PLATFORM_ALLOW_INSECURE_DEVELOPMENT=true`), and redirects are refused.
- Each PUT and verify times out after 120 seconds.
- Transient reserve and verify failures are retried at most four times.
- The claim's lease signal aborts all of it while heartbeats keep running. If
  the lease is lost during uploads, the claim is abandoned without a report.
- Upload failures never turn a successful execution into a failure.
- Neither the presigned URL nor its signature is logged or reported.

The success report gains `artifactUploads`: one entry per artifact with `name`,
`sha256`, `sizeBytes` and either `id` with `state: "verified"` or a bounded,
redacted `error` (for example `verification rejected (409): ...` or `control plane has no artifact
storage configured (404)`, after which that attempt's remaining artifacts are
skipped).

#### Worker control-plane endpoint rules

The worker sends its bearer token only to a control plane it can trust, so it
checks `RAE_PLATFORM_URL` at start-up and again before every request:

- Accepted: an `https://` origin with no user name, password, path, query or
  fragment whose host is a public DNS name (not `localhost`, `*.localhost`,
  `*.local` or `*.internal`) or a public IP literal, and whose DNS answers are
  all public (globally routable) addresses. The connection is pinned to the
  first checked address, TLS verifies the host name, and redirects are refused.
- Accepted for development only: `http://` or `https://` to `localhost`,
  `127.0.0.1` or `::1` with `RAE_PLATFORM_ALLOW_INSECURE_DEVELOPMENT=true`;
  every resolved address must then be loopback.
- Refused: any other plain `http` URL, credentials in the URL, and any host
  that is or resolves to a private, LAN, VPC, CGNAT (`100.64.0.0/10`),
  link-local or cloud-metadata (`169.254.169.254`), loopback (outside the
  development mode), unique-local IPv6, documentation or multicast address.
  This includes Docker Compose service names and Kubernetes `*.svc` names,
  which resolve to private addresses.

The rule applies to the control-plane origin: a worker configuration or DNS
answer that points at an internal service must not receive the worker token or
act as a probe of the private network. It is not configurable.

Artifact upload URLs come from the authenticated control plane and may point at
private object storage (for example self-hosted MinIO); the worker resolves the
upload host once and pins the connection to that address. Upload failures are
reported to the control plane only as `upload failed` or `upload aborted`; the
detail (storage status, connect error) is logged locally.

Supported topologies:

- A control plane behind a public HTTPS ingress or reverse proxy with a public
  DNS name (workers may run anywhere that reaches it).
- The loopback development setup with the worker on the same host as the
  control process.

A worker inside the same Compose network or Kubernetes cluster must still use
the public HTTPS name.

`rae-platform-worker doctor` reports one problem per failed check and exits
non-zero. The checks are:

- unset variables;
- digests that are not 64 lowercase hex characters;
- a token that is empty or contains whitespace (never printed);
- a control plane that is untrusted under the worker's endpoint rules or does
  not answer `200` to an unauthenticated `GET /healthz` within 5 seconds.

When those checks pass, `doctor` also loads the project map. A map that cannot
be loaded, a missing profile, or a `.pipeline` directory in a mapped root that is
not owned by the worker user with mode `0700` is reported as a problem. A local
`rae` run can create `.pipeline` with mode `0755`; every hosted claim on that
root fails until the mode is `0700`.

A failed worker registration includes the control plane's status, error code and
a bounded, redacted message.

`platform.leaseSeconds` sets the lease duration and
`platform.heartbeatSeconds` the heartbeat interval handed to workers in each
claim; `platform.heartbeatSeconds` must be below half of
`platform.leaseSeconds`. Defaults are 60
and 20. Workers never extend the server's lease locally and lower an
out-of-bounds heartbeat so it fits at least twice into the lease.

The worker maps every response with one table for registration, claims,
heartbeats and reports:

- `401`/`403` end the worker.
- `5xx`, `408`, `429` and network failures are retried with capped exponential
  backoff and jitter (the first delay is 0.5 to 1 second, the cap 30 seconds)
  and never end it.
- A claim `409` with `code: "worker_unregistered"` registers again, and any
  other claim `409` backs off.
- A `200` reply that is not valid JSON or fails schema validation is treated as
  a transient failure; only a valid claim response resets claim retry backoff.
- A result the control plane rejects with `400` or `413` is replaced by a
  minimal failure report with code `result_rejected`.

Lease handling on the worker:

- The worker keeps a local lease deadline (`last renewal + leaseSeconds`). The
  deadline starts when the claim request is sent.
- A claim whose reply was lost is repeated with the same idempotency key, which
  returns the same lease. If the first send is then too old for a regular
  heartbeat to arrive in time, the worker sends one before executing.
- A heartbeat `409`, `401` or `403`, or a passed deadline, aborts the claim
  immediately; transient heartbeat failures are retried until the deadline.
- Heartbeat requests time out after `heartbeatSeconds`.
- A finished result is still reported when the abort came from shutdown but the
  deadline has not passed: the shutdown signal only stops registration, claims,
  heartbeats and execution, never a result report.
- `rae-platform-worker run` aborts its poll, heartbeat and execution on
  `SIGTERM` or `SIGINT`.

Before sending a request the worker replaces U+0000 and unpaired surrogates
with U+FFFD, because the control plane refuses them.

When the executor throws, the worker logs the error and stack locally and
reports only the first line of the message, at most 500 characters, with tokens,
absolute paths (including `file://` URLs and UNC paths), `key=value` secrets and
long secret-like strings scrubbed (`worker execution failed` if nothing usable
remains). Failure messages are visible to everyone who can read the run, so
executors should not put sensitive data in error messages.

Workers require `RAE_PROJECT_MAP_FILE` to name an owner-only TOML file mapping
each logical project ID to a canonical local Git root and a snapshotted
execution-profile v2 file. See `dev/projects.toml.example`. Absolute roots and
profile paths stay on the worker and are never reported to the control plane.
Each entry's optional `writeNodes` lists the node keys this worker accepts
write claims for; every other node is read-only, and a write claim for it is
refused and reported as a failure. The execution-profile v2 contract has no
write field, so this policy lives in the worker's project map.

Integration tests are intentionally skipped unless
`RAE_PLATFORM_DATABASE_URL` is configured. To run them against the development
database, from `apps/platform` (the compose file requires the two MinIO
variables to be set even when only PostgreSQL starts):

```bash
docker compose -f compose.yaml up -d --wait postgres
RAE_PLATFORM_DATABASE_URL=postgres://rae:rae-dev-only@127.0.0.1:5432/rae_platform npm run test:integration
```

Claim waiting and reconciliation:

- Worker claims wait through a shared PostgreSQL notification listener. Each
  claim probe opens a short transaction and releases every row and advisory
  lock before waiting.
- Run creation, cancellation, reports, signals, rebind and expired-lease
  reconciliation wake waiters; the wait is at most 25 seconds, and at most
  `leaseSeconds - 2 * heartbeatSeconds`.
- `LISTEN` needs a direct connection or a pooler in session mode. PgBouncer in
  transaction mode drops the notifications, and new work then waits for the end
  of a poll.
- A successful claim is persisted with its idempotency key in the claiming
  transaction; empty results are never persisted, so a retried key can still
  claim newly queued work. Claims from both stores include `workerId` and an
  ISO `expiresAt`.
- A dropped notification connection is discarded and re-established before the
  worker waits again.
- Expiry cleanup uses bounded, skip-locked batches, both in each claim probe and
  in the periodic reconciler, so a locked expired lease cannot stall unrelated
  claims.
- The reconciler runs every `leaseSeconds / 2` seconds, bounded to between 1 and
  30 seconds, and also deletes `claim` and `report` idempotency rows older than
  24 hours, oldest first; a pruning failure is logged and does not stop lease
  reconciliation.
- Store shutdown cancels pending claim waiters and waits for an in-flight
  notification connection before releasing its client, so no poll retries
  against an ended pool.

The PostgreSQL pool uses at most 20 connections, closes idle clients after 30
seconds, sets a 30-second `statement_timeout` (migrations lift it), and logs
idle client errors instead of crashing. A failed `ROLLBACK` discards the
client. The management metrics include the pool's total, idle and waiting
client counts and the number of active event streams.
`rae_platform_stale_worker_queue_depth` counts queued nodes of runs pinned to a
worker that has not claimed or sent a heartbeat for three lease durations; such
a run waits until that worker returns or an operator rebinds it.
Readiness depends only on the database and schema check; if the metrics query
fails, the last values are kept.

Concurrent `migrate` processes wait for each other on an advisory lock.

The statement timeout is sent as the `-c statement_timeout` connection startup option,
which PgBouncer and RDS Proxy reject. Behind either of them set
`database.statementTimeoutMs = 0` to omit the option (and configure the timeout
on the server or role instead), or change the value in milliseconds.

A node gets at most 3 claim attempts (`MAX_NODE_ATTEMPTS`). When a lease
expires on a node that has used them all, reclaim fails the node with the
result `{message: "attempts exhausted", code: "attempts_exhausted"}`, appends
`node.failed`, and settles the run like any failed node instead of requeueing
it; earlier expiries requeue the node. Reclaim locks the run with `SKIP
LOCKED`, so a run busy with a report is reclaimed on the next probe.

Run submission and nodes:

- `projectId` and node `key`s must match `[A-Za-z0-9._-]{1,128}`, the pattern
  workers enforce on claims (`400` at submission otherwise).
- How to compute the revision `digest` and a node's `profileDigest` is described
  in [the hosted API guide](../../docs/how-to/hosted-api.md#identifiers-and-digests).
- Node `key`s must be unique within a run (`400` otherwise, in both stores and
  the MCP submit tool); a PostgreSQL unique violation from a racing submission
  answers `409`.
- Nodes are independent, unordered work items: no dependencies, all queued at
  once, and a failed node does not cancel its siblings.
- Claims are deterministic: older runs first, then node `key` byte-wise, in both
  stores. This is not an execution-order guarantee.

Reports, cancellation and event streams:

- Node reports lock the owning run and commit the fenced attempt, node state,
  and immutable event together.
- The run becomes terminal only after every node is terminal. Any failed node
  makes the run failed; otherwise it succeeds.
- Cancellation uses the same run lock and cannot be overwritten by a concurrent
  report.
- Event streams read bounded pages after their cursor, honor response
  backpressure, stop on disconnect, and drain committed terminal events before
  closing.
- The non-streaming event response returns `{events, nextCursor}`, paged at 100
  events by default (maximum 1000); follow `nextCursor` for further pages.
- Graceful control-process shutdown aborts tracked event streams before waiting
  for connections and force-closes remaining sockets after a bounded grace
  period.

The documented HTTP surface begins at `/api/v2`. All mutations require an
`Idempotency-Key`; scopes are `rae.*`. Run envelopes are limited to 256 KiB.

`POST /api/v2/runs` accepts an `Idempotency-Key`; the control plane commits the
revision, run, queued nodes, and event in one PostgreSQL
transaction. Each key is stored with a digest of its request: a retry with the
same key and request replays the reply, while the same key with a different
request returns `422` (`code: "idempotency_key_reused"`). Worker registration
and artifact reservations honour their keys too; a reservation is deduplicated
on `(workerId, nodeId, fence, key)` and stays usable for a retry when signing
the upload URL fails.

Scopes by route:

- Worker claim and heartbeat routes require `rae.work.claim`.
- Worker reports require `rae.work.report`.
- Run reads require `rae.run.read`.
- Run creation requires `rae.run.submit`.
- Signals require `rae.run.signal` and an active run.
- `POST /api/v2/runs/{id}/rebind` requires `rae.run.rebind`. Rebind is rejected
  with `409` while the run is terminal or has an unexpired lease.

Other route behavior:

- The action scope is checked before the run is read.
- Path identifiers must be UUIDs (`400` otherwise).
- Runs in projects the caller cannot access return `404`, as do artifacts,
  revision diffs and MCP runs in such projects.
- Rebind answers an unknown worker, a worker of another project and a digest
  mismatch with one identical `409`.
- A run read lists `nodes` (`{id, key, state}`) with the two digests, but not the
  assigned worker; `node.*` events carry `nodeKey`.
- A request body with U+0000 or an unpaired surrogate, and a request target that
  cannot be parsed or contains a backslash, answer `400`.
- Signals reply with the appended event (`id`, `type`, `payload`, `traceparent`,
  `createdAt`) and rebind with `{runId, workerId}`, in both stores.
- Event streams are capped at 256 globally and 8 per token subject (`503` above
  the cap) and send a `: ping` comment after 15 idle seconds.
- A stream of a still active run ends after 30 minutes with `event: reconnect`;
  `Last-Event-ID` resumes it when `from` is absent. A client that accepts no
  data for 30 seconds is disconnected.

`/mcp` is an allowlisted JSON-RPC MCP compatibility endpoint exposing run data
and immutable events. It accepts one message per `POST` (arrays answer `400`);
`GET` and `DELETE` answer `405`. MCP tool and resource (`rae-run`, `rae-events`) failures
follow REST: client errors (status below 500, validation) keep their message,
and any other failure returns `internal error` while the real error is logged
server-side. It is implemented with the MCP SDK's stateless Streamable HTTP
transport and publishes OAuth protected-resource metadata at
`/.well-known/oauth-protected-resource`.

The operator's separate remote mode can relay a compatible hosted operator
service without exposing its upstream token to browser code, but it cannot relay
this platform API without a version translation adapter.

`npm run build` compiles only `src` and `bin`, so the container image ships
`dist/src` and `dist/bin` without tests; `npm test` compiles
`tsconfig.test.json` first. `src/attempt-runtime.ts` and
`src/hosted-staging.ts` import `@rae/fs-bridge` directly for descriptor-relative
filesystem access. That is the only allowed exception to the engine-facade
rule, and `test/engine-boundary.test.ts` rejects any other `@rae/*` import.

See the [platform architecture
reference](../../docs/reference/architecture/experimental-hosted-platform.md),
and [local deployment experiment](../../docs/how-to/deploy-experimental-platform.md).
