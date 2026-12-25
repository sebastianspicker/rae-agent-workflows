/** Purpose: transactional PostgreSQL and in-memory control-plane primitives. */
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { createLogger } from "./observability.js";

const require = createRequire(import.meta.url);

const id = () => crypto.randomUUID();
const json = (value: unknown) => JSON.stringify(value);
export const MAX_ENVELOPE_BYTES = 256 * 1024;
export const MAX_RUN_NODES = 1000;
export const RUN_STATE = Object.freeze({
  QUEUED: "queued",
  RUNNING: "running",
  SUCCEEDED: "succeeded",
  FAILED: "failed",
  CANCELLED: "cancelled",
});
export const NODE_STATE = Object.freeze({
  QUEUED: "queued",
  LEASED: "leased",
  SUCCEEDED: "succeeded",
  FAILED: "failed",
  CANCELLED: "cancelled",
});
export const TERMINAL_RUN_STATES: readonly RunState[] = Object.freeze([
  RUN_STATE.SUCCEEDED,
  RUN_STATE.FAILED,
  RUN_STATE.CANCELLED,
]);
export const TERMINAL_NODE_STATES: readonly NodeState[] = Object.freeze([
  NODE_STATE.SUCCEEDED,
  NODE_STATE.FAILED,
  NODE_STATE.CANCELLED,
]);
const ACTIVE_RUN_STATES: readonly RunState[] = Object.freeze([RUN_STATE.QUEUED, RUN_STATE.RUNNING]);
const MAX_LONG_POLL_SECONDS = 25;
const MIGRATION_LOCK_KEY = 726_165_001;
/** A pinned worker unseen for this many leases no longer counts as serving its runs. */
const STALE_WORKER_LEASES = 3;
/**
 * A worker's local lease deadline starts when it sends the claim, so a grant late in the poll must
 * still leave time for two heartbeats.
 */
function claimWaitSeconds(
  requested: number,
  { leaseSeconds, heartbeatSeconds }: Required<LeaseTiming>,
) {
  return Math.min(
    MAX_LONG_POLL_SECONDS,
    Math.max(0, leaseSeconds - 2 * heartbeatSeconds),
    Math.max(0, requested || 0),
  );
}
/** Claims a node may use before an expired lease fails it with "attempts exhausted". */
export const MAX_NODE_ATTEMPTS = 3;
const ATTEMPTS_EXHAUSTED = { message: "attempts exhausted", code: "attempts_exhausted" };
/** Claim and report idempotency rows are pruned by the reconciler after this many hours. */
export const IDEMPOTENCY_RETENTION_HOURS = 24;
const PRUNED_IDEMPOTENCY_SCOPES = ["claim", "report"];
/** Rejects a submission that repeats a node key, as the database's (run_id,node_key) key would. */
function assertUniqueNodeKeys(nodes: readonly { key: string }[]) {
  const seen = new Set<string>();
  for (const { key } of nodes) {
    if (seen.has(key))
      throw Object.assign(new Error(`duplicate node key "${key}"`), { statusCode: 400 });
    seen.add(key);
  }
}
/** Rejects project IDs and node keys a worker would refuse to claim, so they fail at submission. */
function assertClaimableIds(projectId: unknown, nodes: readonly { key: unknown }[]) {
  const invalid = (value: unknown) => typeof value !== "string" || !CLAIM_ID_PATTERN.test(value);
  const message = "must match [A-Za-z0-9._-]{1,128}";
  if (invalid(projectId))
    throw Object.assign(new Error(`projectId ${message}`), { statusCode: 400 });
  if (nodes.some(({ key }) => invalid(key)))
    throw Object.assign(new Error(`node keys ${message}`), { statusCode: 400 });
}
/** Maps a PostgreSQL unique violation (23505) from a racing submission to a 409 without driver text. */
function submissionConflict(error: unknown): never {
  if ((error as { code?: unknown } | null)?.code === "23505")
    throw Object.assign(new Error("run submission conflicts with an existing record"), {
      statusCode: 409,
    });
  throw error;
}
function storeClosedError() {
  return Object.assign(new Error("store is shutting down"), { statusCode: 503 });
}
export { WORKER_UNREGISTERED };
function errorText(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}
/** One message for every unusable rebind target, so it cannot be used to enumerate workers. */
function rebindRefused() {
  return Object.assign(new Error("the worker cannot be bound to this run"), { statusCode: 409 });
}
function unregisteredWorkerError() {
  return Object.assign(new Error("worker must register before claiming"), {
    statusCode: 409,
    errorCode: WORKER_UNREGISTERED,
  });
}
function assertSameRequest(stored: string | null | undefined, actual: string | null) {
  if (stored && actual && stored !== actual)
    throw Object.assign(new Error("Idempotency-Key was reused with a different request"), {
      statusCode: 422,
      errorCode: "idempotency_key_reused",
    });
}
/** Digests the JSON form of a request so retries with the same key must repeat the same input. */
export function requestDigest(value: Record<string, unknown>) {
  return digest(JSON.parse(json(value)));
}
async function readIdempotent<T>(client: PgQuery, key: string, expected: string) {
  const prior = await client.query<{ response: T; request_digest: string | null }>(
    "SELECT response,request_digest FROM idempotency_keys WHERE key=$1",
    [key],
  );
  if (!prior.rowCount) return null;
  assertSameRequest(prior.rows[0].request_digest, expected);
  return { response: prior.rows[0].response };
}
async function insertIdempotent(
  client: PgQuery,
  key: string,
  scope: string,
  response: unknown,
  requestDigestValue: string,
) {
  await client.query(
    "INSERT INTO idempotency_keys (key,scope,response,request_digest) VALUES ($1,$2,$3::jsonb,$4)",
    [key, scope, json(response), requestDigestValue],
  );
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Value is not JSON serializable");
  return encoded;
}
export function digest(value: unknown) {
  return crypto.createHash("sha256").update(canonical(value)).digest("hex");
}

export type SchemaStatus = "ready" | "stale" | "not-migrated";
const REQUIRED_MIGRATIONS = [
  "001_initial.sql",
  "002_artifact_fencing.sql",
  "003_hosted_v2.sql",
  "004_artifact_verification_claims.sql",
  "005_idempotency_namespaces.sql",
  "006_idempotency_digests.sql",
  "007_drop_outbox.sql",
];

/** Lease and heartbeat durations in seconds; defaults match the worker protocol (60 and 20). */
export interface LeaseTiming {
  leaseSeconds?: number;
  heartbeatSeconds?: number;
}

export class PostgresStore {
  pool: PgPool;
  workWaiters = new Set<(wake: WorkWake) => void>();
  workSubscribers = new Set<(wake: WorkWake) => void>();
  notificationClient: PgClient | null = null;
  notificationClientPromise: Promise<PgClient> | null = null;
  releasedNotificationClients = new WeakSet<PgClient>();
  closed = false;
  closePromise: Promise<void> | null = null;
  private artifactStore: PostgresArtifactStore;
  leaseSeconds: number;
  heartbeatSeconds: number;
  logger: NonNullable<PoolSettings["logger"]>;

  constructor(
    pool: PgPool,
    { leaseSeconds = 60, heartbeatSeconds = 20 }: LeaseTiming = {},
    logger: NonNullable<PoolSettings["logger"]> = () => {},
  ) {
    this.logger = logger;
    this.artifactStore = new PostgresArtifactStore(this);
    this.leaseSeconds = leaseSeconds;
    this.heartbeatSeconds = heartbeatSeconds;
    this.pool = pool;
    this.workWaiters = new Set();
    this.workSubscribers = new Set();
    this.notificationClient = null;
    this.notificationClientPromise = null;
    this.releasedNotificationClients = new WeakSet();
    this.closed = false;
    this.closePromise = null;
  }
  static connect(
    url: string,
    timing: LeaseTiming = {},
    {
      max = 20,
      idleTimeoutMillis = 30_000,
      statementTimeoutMs = 30_000,
      logger = createLogger({ service: "rae-platform" }),
    }: PoolSettings = {},
  ) {
    const { Pool } = require("pg") as {
      Pool: new (options: {
        connectionString: string;
        connectionTimeoutMillis: number;
        max: number;
        idleTimeoutMillis: number;
        options?: string;
      }) => PgPool;
    };
    const pool = new Pool({
      connectionString: url,
      connectionTimeoutMillis: 5000,
      max,
      idleTimeoutMillis,
      // A startup option is rejected by PgBouncer and RDS Proxy; 0 leaves the server default.
      ...(statementTimeoutMs > 0 ? { options: `-c statement_timeout=${statementTimeoutMs}` } : {}),
    });
    // Idle client failures are emitted on the pool; an unhandled "error" would end the process.
    pool.on?.("error", (error) =>
      logger("error", "idle PostgreSQL client failed", { error: error.message }),
    );
    // pg-pool drops its listener while a client is checked out; the pending query still rejects.
    pool.on?.("connect", (client) =>
      client.on("error", (error) =>
        logger("error", "PostgreSQL client connection failed", { error: error.message }),
      ),
    );
    return new PostgresStore(pool, timing, logger);
  }
  async close() {
    if (this.closePromise) return this.closePromise;
    this.beginShutdown();
    this.closePromise = (async () => {
      try {
        await this.closeNotificationListener();
      } finally {
        await this.pool.end();
      }
    })();
    return this.closePromise;
  }

  beginShutdown() {
    if (this.closed) return;
    this.closed = true;
    this.signalLocalWork({ cancelled: true });
  }

  signalLocalWork(message: WorkWake = { notified: true, expired: 0 }) {
    for (const wake of [...this.workWaiters]) wake(message);
    for (const subscriber of [...this.workSubscribers]) subscriber(message);
  }

  async ensureNotificationListener() {
    if (this.closed) throw storeClosedError();
    if (this.notificationClient) return this.notificationClient;
    if (!this.notificationClientPromise) {
      const starting = (async () => {
        const client = await this.pool.connect();
        if (this.closed) {
          this.releaseNotificationClient(client);
          throw storeClosedError();
        }
        const onNotification = () => this.signalLocalWork({ notified: true, expired: 0 });
        const onError = (error: Error) => {
          if (this.notificationClient === client) this.notificationClient = null;
          this.notificationClientPromise = null;
          this.releaseNotificationClient(client, error);
          this.signalLocalWork({ notified: true, expired: 0 });
        };
        client.on("notification", onNotification);
        client.on("error", onError);
        try {
          await client.query("LISTEN rae_platform_work");
        } catch (error) {
          client.off("notification", onNotification);
          client.off("error", onError);
          // A connection lost during LISTEN was already released by onError.
          this.releaseNotificationClient(client, error as Error);
          throw error;
        }
        client.__raeNotificationHandlers = { onNotification, onError };
        if (this.closed) {
          this.releaseNotificationClient(client);
          throw storeClosedError();
        }
        this.notificationClient = client;
        return client;
      })();
      const guarded = starting.catch((error) => {
        if (this.notificationClientPromise === guarded) this.notificationClientPromise = null;
        throw error;
      });
      this.notificationClientPromise = guarded;
    }
    return this.notificationClientPromise;
  }

  releaseNotificationClient(client: PgClient | null, error?: Error) {
    if (!client || this.releasedNotificationClients.has(client)) return;
    this.releasedNotificationClients.add(client);
    const handlers = client.__raeNotificationHandlers;
    if (handlers) {
      client.off("notification", handlers.onNotification);
      client.off("error", handlers.onError);
    }
    client.release(error || undefined);
  }

  async closeNotificationListener() {
    const starting = this.notificationClientPromise;
    let client = this.notificationClient;
    if (!client && starting) {
      try {
        client = await starting;
      } catch {
        client = null;
      }
    }
    this.notificationClient = null;
    this.notificationClientPromise = null;
    if (!client) return;
    try {
      await client.query("UNLISTEN rae_platform_work");
    } catch {
      /* A broken listener is still released and the pool is closed. */
    } finally {
      this.releaseNotificationClient(client);
    }
  }

  createWorkWaiter(timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout>;
    let settled = false;
    let resolveWait!: (wake: WorkWake) => void;
    const promise = new Promise<WorkWake>((resolve) => {
      resolveWait = resolve;
    });
    const finish = (message: WorkWake) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.workWaiters.delete(finish);
      resolveWait(message);
    };
    this.workWaiters.add(finish);
    timer = setTimeout(() => finish({ notified: false, expired: 0 }), Math.max(0, timeoutMs));
    return { promise, cancel: () => finish({ cancelled: true }) };
  }
  async transaction<T>(fn: (client: PgClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let released = false;
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        // A client that cannot roll back is discarded by the pool instead of being reused.
        released = true;
        client.release(
          rollbackError instanceof Error ? rollbackError : new Error("ROLLBACK failed"),
        );
      }
      throw error;
    } finally {
      if (!released) client.release();
    }
  }
  async idempotentTransaction<T>(
    scope: string,
    idempotencyKey: string,
    operation: (client: PgClient) => Promise<T>,
    requestDigestValue: string,
  ): Promise<T> {
    if (!idempotencyKey)
      throw Object.assign(new Error("Idempotency-Key is required"), { statusCode: 400 });
    const composite = operationKey(scope, idempotencyKey);
    return this.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [composite]);
      const prior = await readIdempotent<T>(client, composite, requestDigestValue);
      if (prior) return prior.response;
      const response = await operation(client);
      await insertIdempotent(client, composite, scope, response, requestDigestValue);
      return response;
    });
  }
  async query<Row = Record<string, unknown>>(text: string, values?: unknown[]) {
    return this.pool.query<Row>(text, values);
  }
  private async managementQuery<Row>(
    signal: AbortSignal | undefined,
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<Row>> {
    if (!signal) return this.query<Row>(text, values);
    signal.throwIfAborted();
    const client = await this.pool.connect();
    let released = false;
    const abort = () => {
      if (!released) {
        released = true;
        client.release(new Error("Management query aborted"));
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout='2000ms'");
      const result = await client.query<Row>(text, values);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      abort();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
      if (!released) client.release();
    }
  }
  /** Reports "not-migrated" when schema_migrations is absent, "stale" when migrations are missing. */
  async schemaStatus(signal?: AbortSignal): Promise<SchemaStatus> {
    let result: QueryResult<Record<string, unknown>>;
    try {
      result = await this.managementQuery<Record<string, unknown>>(
        signal,
        "SELECT version FROM schema_migrations",
      );
    } catch (error) {
      if ((error as { code?: string }).code === "42P01") return "not-migrated";
      throw error;
    }
    return REQUIRED_MIGRATIONS.every((version) =>
      result.rows.some((row) => row.version === version),
    )
      ? "ready"
      : "stale";
  }
  async isReady(signal?: AbortSignal) {
    return (await this.schemaStatus(signal)) === "ready";
  }
  async migrate(version: string, sql: string) {
    await this.transaction(async (client) => {
      // Explicit migrations may legitimately exceed the pooled statement timeout.
      await client.query("SET LOCAL statement_timeout=0");
      // Concurrent migrate processes wait here and then see the version as applied.
      await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
      await client.query(
        "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
      );
      const applied = await client.query("SELECT 1 FROM schema_migrations WHERE version=$1", [
        version,
      ]);
      if (!applied.rowCount) {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
      }
    });
  }
  async createRun({
    projectId,
    revision,
    nodes = [],
    request,
    idempotencyKey,
    traceparent,
    repositoryDigest = null,
    worktreeDigest = null,
  }: CreateRunInput) {
    if (!Array.isArray(nodes) || nodes.length > MAX_RUN_NODES)
      throw Object.assign(new Error("run node count exceeds 1000"), { statusCode: 400 });
    if (nodes.length === 0)
      throw Object.assign(new Error("run requires at least one node"), { statusCode: 400 });
    assertClaimableIds(projectId, nodes);
    assertUniqueNodeKeys(nodes);
    if (!idempotencyKey)
      throw Object.assign(new Error("Idempotency-Key is required"), { statusCode: 400 });
    if (Buffer.byteLength(JSON.stringify({ revision, nodes, request })) > MAX_ENVELOPE_BYTES)
      throw Object.assign(new Error("run envelope exceeds 256 KiB"), { statusCode: 413 });
    const expected = requestDigest({
      projectId,
      revision,
      nodes,
      request,
      repositoryDigest,
      worktreeDigest,
    });
    return this.transaction(async (client) => {
      const scope = operationKey(operationKey("run", projectId), idempotencyKey);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [scope]);
      const prior = await readIdempotent<{ id: string; state: RunState }>(client, scope, expected);
      if (prior) return prior.response;
      const actualDigest = digest(revision.definition);
      if (actualDigest !== revision.digest)
        throw Object.assign(new Error("run revision digest mismatch"), { statusCode: 409 });
      const revisionId = id();
      const runId = id();
      await client.query(
        "INSERT INTO revisions (id, project_id, digest, definition) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (project_id,digest) DO NOTHING",
        [revisionId, projectId, revision.digest, json(revision.definition)],
      );
      const revisionRow = await client.query(
        "SELECT id FROM revisions WHERE project_id=$1 AND digest=$2",
        [projectId, revision.digest],
      );
      await client.query(
        "INSERT INTO runs (id,project_id,revision_id,state,request,traceparent,repository_digest,worktree_digest) VALUES ($1,$2,$3,'queued',$4::jsonb,$5,$6,$7)",
        [
          runId,
          projectId,
          revisionRow.rows[0].id,
          json(request),
          traceparent,
          repositoryDigest,
          worktreeDigest,
        ],
      );
      if (nodes.length)
        await client.query(
          "INSERT INTO run_nodes (id,run_id,node_key,state,payload,access) SELECT id,run_id,node_key,'queued',payload,access FROM jsonb_to_recordset($1::jsonb) AS node(id uuid,run_id uuid,node_key text,payload jsonb,access text)",
          [
            json(
              nodes.map((node) => ({
                id: id(),
                run_id: runId,
                node_key: node.key,
                payload: node.payload ?? {},
                access: node.access ?? "read",
              })),
            ),
          ],
        );
      const response = { id: runId, state: "queued" };
      await client.query(
        "INSERT INTO events (run_id,type,payload,traceparent) VALUES ($1,'run.queued',$2::jsonb,$3)",
        [runId, json({ runId, ...response }), traceparent],
      );
      await client.query("SELECT pg_notify('rae_platform_work','work')");
      await insertIdempotent(client, scope, "run", response, expected);
      return response;
    }).catch(submissionConflict);
  }
  async uploadRevision({
    projectId,
    kind,
    document,
    expectedDigest,
    idempotencyKey,
  }: UploadRevisionInput) {
    const actual = digest(document);
    if (actual !== expectedDigest)
      throw Object.assign(new Error("revision digest mismatch"), { statusCode: 409 });
    const validation = {
      valid:
        kind === "profile" ||
        (document !== null &&
          typeof document === "object" &&
          "nodes" in document &&
          Array.isArray(document.nodes)),
      errors:
        kind === "profile" ||
        (document !== null &&
          typeof document === "object" &&
          "nodes" in document &&
          Array.isArray(document.nodes))
          ? []
          : ["workflow.nodes must be an array"],
    };
    if (!validation.valid)
      throw Object.assign(new Error(validation.errors[0]), { statusCode: 400 });
    return this.idempotentTransaction(
      operationKey("revision", projectId, kind),
      idempotencyKey,
      async (client) => {
        const revisionId = id();
        const result = await client.query(
          "INSERT INTO platform_revisions (id,project_id,kind,digest,document,validation) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb) ON CONFLICT (project_id,kind,digest) DO UPDATE SET digest=EXCLUDED.digest RETURNING id,digest,validation",
          [revisionId, projectId, kind, actual, json(document), json(validation)],
        );
        return result.rows[0];
      },
      requestDigest({ projectId, kind, document, expectedDigest }),
    );
  }
  async getRevision(id: string): Promise<PlatformRevision | null> {
    const result = await this.query<PlatformRevision>(
      'SELECT id,project_id AS "projectId",kind,digest,document,validation FROM platform_revisions WHERE id=$1',
      [id],
    );
    return result.rows[0] || null;
  }
  async diffRevisions({ fromId, toId }: DiffInput) {
    const [from, to] = await Promise.all([this.getRevision(fromId), this.getRevision(toId)]);
    if (!from || !to || from.kind !== to.kind || from.projectId !== to.projectId)
      throw Object.assign(new Error("comparable revisions not found"), { statusCode: 404 });
    return {
      from: from.digest,
      to: to.digest,
      changed: canonical(from.document) !== canonical(to.document),
    };
  }
  async activateRevision({
    projectId,
    kind,
    revisionId,
    expectedDigest,
    idempotencyKey,
  }: ActivateRevisionInput) {
    return this.idempotentTransaction(
      operationKey("activate", projectId, kind),
      idempotencyKey,
      async (client) => {
        const found = await client.query(
          'SELECT id,project_id AS "projectId",kind,digest FROM platform_revisions WHERE id=$1',
          [revisionId],
        );
        const revision = found.rows[0];
        if (
          !revision ||
          revision.projectId !== projectId ||
          revision.kind !== kind ||
          revision.digest !== expectedDigest
        )
          throw Object.assign(new Error("exact revision digest confirmation required"), {
            statusCode: 409,
          });
        await client.query(
          "INSERT INTO active_revisions (project_id,kind,revision_id,digest) VALUES ($1,$2,$3,$4) ON CONFLICT (project_id,kind) DO UPDATE SET revision_id=EXCLUDED.revision_id,digest=EXCLUDED.digest,activated_at=now()",
          [projectId, kind, revisionId, expectedDigest],
        );
        return { revisionId, digest: expectedDigest };
      },
      requestDigest({ projectId, kind, revisionId, expectedDigest }),
    );
  }
  /** Marks the run terminal once every node is terminal; the caller holds the run's row lock. */
  private async settleRun(client: PgClient, runId: string) {
    const aggregate = await client.query(
      "SELECT count(*) FILTER (WHERE state NOT IN ('succeeded','failed','cancelled'))::int AS active, bool_or(state='failed') AS failed FROM run_nodes WHERE run_id=$1",
      [runId],
    );
    let runState: RunState = RUN_STATE.RUNNING;
    if (aggregate.rows[0].active === 0) {
      runState = aggregate.rows[0].failed ? RUN_STATE.FAILED : RUN_STATE.SUCCEEDED;
      const terminal = await client.query(
        "UPDATE runs SET state=$2,updated_at=now() WHERE id=$1 AND state IN ('queued','running') RETURNING updated_at AS \"completedAt\"",
        [runId, runState],
      );
      if (terminal.rowCount !== 1)
        throw Object.assign(new Error("run completion lost its active state"), {
          statusCode: 409,
        });
      const terminalPayload = {
        runId,
        state: runState,
        completedAt: terminal.rows[0].completedAt,
      };
      await client.query("INSERT INTO events (run_id,type,payload) VALUES ($1,$2,$3::jsonb)", [
        runId,
        `run.${runState}`,
        json(terminalPayload),
      ]);
    } else {
      await client.query("UPDATE runs SET updated_at=now() WHERE id=$1", [runId]);
    }
    return runState;
  }
  async reclaimExpired(client: PgClient) {
    // Runs are locked with SKIP LOCKED too, so reclaim never waits on (or deadlocks with) a report.
    const expired = await client.query(
      `WITH expired AS (
         SELECT l.node_id
         FROM leases l
         JOIN run_nodes n ON n.id=l.node_id
         JOIN runs r ON r.id=n.run_id
         WHERE l.expires_at <= clock_timestamp()
         ORDER BY l.expires_at,l.node_id
         FOR UPDATE OF l, r SKIP LOCKED
         LIMIT 100
       )
       DELETE FROM leases l USING expired e
       WHERE l.node_id=e.node_id
       RETURNING l.node_id`,
    );
    const nodeIds = expired.rows.map((row) => row.node_id);
    if (!nodeIds.length) return 0;
    await client.query(
      "UPDATE attempts SET state='expired',finished_at=now() WHERE state='running' AND node_id = ANY($1::uuid[])",
      [nodeIds],
    );
    await client.query(
      "UPDATE run_nodes SET state='queued' WHERE state='leased' AND attempt_count < $2 AND id = ANY($1::uuid[])",
      [nodeIds, MAX_NODE_ATTEMPTS],
    );
    const exhausted = await client.query<{
      id: string;
      run_id: string;
      node_key: string;
      attempt_count: number;
    }>(
      "UPDATE run_nodes SET state='failed' WHERE state='leased' AND attempt_count >= $2 AND id = ANY($1::uuid[]) RETURNING id,run_id,node_key,attempt_count",
      [nodeIds, MAX_NODE_ATTEMPTS],
    );
    for (const node of exhausted.rows) {
      const payload = json({
        runId: node.run_id,
        nodeId: node.id,
        nodeKey: node.node_key,
        fence: node.attempt_count,
        result: ATTEMPTS_EXHAUSTED,
      });
      await client.query("INSERT INTO events (run_id,type,payload) VALUES ($1,$2,$3::jsonb)", [
        node.run_id,
        "node.failed",
        payload,
      ]);
    }
    for (const runId of new Set(exhausted.rows.map((node) => node.run_id)))
      await this.settleRun(client, runId);
    await client.query("SELECT pg_notify('rae_platform_work','reclaimed')");
    return nodeIds.length;
  }
  async reconcile() {
    const expired = await this.transaction((client) => this.reclaimExpired(client));
    // A pruning failure must not hide the lease expiries that were already committed.
    try {
      await this.pruneIdempotencyKeys();
    } catch (error) {
      this.logger("error", "idempotency key pruning failed", { error: errorText(error) });
    }
    return expired;
  }
  /** Deletes a bounded batch of claim and report replies older than the retention window. */
  async pruneIdempotencyKeys() {
    const result = await this.query(
      `DELETE FROM idempotency_keys WHERE key IN (
         SELECT key FROM idempotency_keys
         WHERE scope = ANY($1::text[]) AND created_at < now() - ($2::integer * interval '1 hour')
         ORDER BY created_at
         LIMIT 1000
         FOR UPDATE SKIP LOCKED
       )`,
      [PRUNED_IDEMPOTENCY_SCOPES, IDEMPOTENCY_RETENTION_HOURS],
    );
    return result.rowCount ?? 0;
  }
  /** Reconciles at half the lease duration, bounded to between one and thirty seconds. */
  reconcileIntervalMs() {
    return Math.max(1000, Math.min(30_000, this.leaseSeconds * 500));
  }
  async startReconciler(onWake: (wake: WorkWake) => void = () => {}) {
    await this.ensureNotificationListener();
    this.workSubscribers.add(onWake);
    let running = false;
    const timer = setInterval(async () => {
      // A slow tick must not stack more reconciliations on the pool.
      if (running) return;
      running = true;
      try {
        const expired = await this.reconcile();
        onWake({ notified: false, expired });
      } catch (error) {
        this.logger("error", "lease reconciliation failed", { error: errorText(error) });
        onWake({ notified: false, expired: 0, failed: true });
      } finally {
        running = false;
      }
    }, this.reconcileIntervalMs());
    timer.unref?.();
    return async () => {
      clearInterval(timer);
      this.workSubscribers.delete(onWake);
    };
  }
  async registerWorker({
    workerId,
    repositoryDigest,
    worktreeDigest,
    capabilities = {},
    projects = [],
    idempotencyKey,
  }: RegisterWorkerInput) {
    const effective = { ...capabilities, repositoryDigest, worktreeDigest, projects };
    // A retried key replays its reply; a worker returning to an earlier digest uses a new key.
    return this.idempotentTransaction(
      operationKey("register", workerId),
      idempotencyKey,
      async (client) => {
        await client.query(
          "INSERT INTO workers (id,capabilities) VALUES ($1,$2::jsonb) ON CONFLICT (id) DO UPDATE SET capabilities=EXCLUDED.capabilities,last_seen_at=now()",
          [workerId, json(effective)],
        );
        return { workerId, repositoryDigest, worktreeDigest, projects };
      },
      requestDigest({ workerId, repositoryDigest, worktreeDigest, capabilities }),
    );
  }
  async signalRun({ runId, kind, payload, idempotencyKey }: SignalInput) {
    return this.idempotentTransaction(
      operationKey("signal", runId),
      idempotencyKey,
      async (client) => {
        const locked = await client.query<{ state: RunState }>(
          "SELECT state FROM runs WHERE id=$1 FOR UPDATE",
          [runId],
        );
        if (!locked.rowCount) throw Object.assign(new Error("run not found"), { statusCode: 404 });
        if (!ACTIVE_RUN_STATES.includes(locked.rows[0].state))
          throw Object.assign(new Error("run is no longer active"), { statusCode: 409 });
        await client.query(
          "INSERT INTO signals (id,run_id,kind,payload) VALUES ($1,$2,$3,$4::jsonb)",
          [id(), runId, kind, json(payload)],
        );
        // The reply is the appended event, in the shape MemoryStore returns and event pages use.
        const event = await client.query<StoredEvent>(
          `INSERT INTO events (run_id,type,payload) VALUES ($1,$2,$3::jsonb)
           RETURNING id::text AS id,type,payload,traceparent,
             to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"`,
          [runId, `signal.${kind}`, json(payload)],
        );
        // A claim that skipped the locked run row probes again.
        await client.query("SELECT pg_notify('rae_platform_work','signalled')");
        return event.rows[0];
      },
      requestDigest({ runId, kind, payload }),
    );
  }
  async cancelRun({ runId, idempotencyKey }: CancelInput) {
    return this.idempotentTransaction(
      operationKey("cancel", runId),
      idempotencyKey,
      async (client) => {
        const locked = await client.query<{ id: string; state: RunState }>(
          "SELECT id,state FROM runs WHERE id=$1 FOR UPDATE",
          [runId],
        );
        if (
          !locked.rowCount ||
          !([RUN_STATE.QUEUED, RUN_STATE.RUNNING] as readonly RunState[]).includes(
            locked.rows[0].state,
          )
        )
          throw Object.assign(new Error("run cannot be cancelled"), { statusCode: 409 });
        const result = await client.query(
          "UPDATE runs SET state='cancelled',cancelled_at=now(),updated_at=now() WHERE id=$1 RETURNING id,state,cancelled_at AS \"cancelledAt\"",
          [runId],
        );
        const cancelledLeases = await client.query(
          "DELETE FROM leases WHERE node_id IN (SELECT id FROM run_nodes WHERE run_id=$1) RETURNING node_id",
          [runId],
        );
        const nodeIds = cancelledLeases.rows.map((row) => row.node_id);
        if (nodeIds.length) {
          await client.query(
            "UPDATE attempts SET state='expired',finished_at=now() WHERE state='running' AND node_id = ANY($1::uuid[])",
            [nodeIds],
          );
        }
        await client.query(
          "UPDATE run_nodes SET state='cancelled' WHERE run_id=$1 AND state IN ('queued','leased')",
          [runId],
        );
        const payload = {
          runId,
          state: RUN_STATE.CANCELLED,
          completedAt: result.rows[0].cancelledAt,
        };
        await client.query(
          "INSERT INTO events (run_id,type,payload) VALUES ($1,'run.cancelled',$2::jsonb)",
          [runId, json(payload)],
        );
        await client.query("SELECT pg_notify('rae_platform_work','cancelled')");
        return result.rows[0];
      },
      requestDigest({ runId }),
    );
  }
  async rebindRun({
    runId,
    workerId,
    repositoryDigest,
    worktreeDigest,
    idempotencyKey,
  }: RebindInput) {
    return this.idempotentTransaction(
      operationKey("rebind", runId),
      idempotencyKey,
      async (client) => {
        const run = await client.query<{
          project_id: string;
          state: RunState;
          repository_digest: string | null;
          worktree_digest: string | null;
        }>(
          "SELECT project_id,state,repository_digest,worktree_digest FROM runs WHERE id=$1 FOR UPDATE",
          [runId],
        );
        if (!run.rowCount) throw Object.assign(new Error("run not found"), { statusCode: 404 });
        const worker = await client.query<{ capabilities: WorkerCapabilities }>(
          "SELECT capabilities FROM workers WHERE id=$1",
          [workerId],
        );
        const identity = worker.rows[0]?.capabilities;
        const projects = identity?.projects ?? [];
        const { project_id, state } = run.rows[0];
        // Project membership comes first and every mismatch answers alike, so a rebind cannot be
        // used to learn which workers other tenants have registered.
        if (
          !identity ||
          (!projects.includes("*") && !projects.includes(project_id)) ||
          identity.repositoryDigest !== repositoryDigest ||
          identity.worktreeDigest !== worktreeDigest ||
          // Runs submitted without digests (NULL columns) accept any matching worker.
          (run.rows[0].repository_digest != null &&
            run.rows[0].repository_digest !== repositoryDigest) ||
          (run.rows[0].worktree_digest != null && run.rows[0].worktree_digest !== worktreeDigest)
        )
          throw rebindRefused();
        if (!ACTIVE_RUN_STATES.includes(state))
          throw Object.assign(new Error("terminal runs cannot be rebound"), { statusCode: 409 });
        const leased = await client.query(
          "SELECT 1 FROM leases l JOIN run_nodes n ON n.id=l.node_id WHERE n.run_id=$1 AND l.expires_at > clock_timestamp() LIMIT 1",
          [runId],
        );
        if (leased.rowCount)
          throw Object.assign(new Error("run has an unexpired lease"), { statusCode: 409 });
        const result = await client.query<{ runId: string; workerId: string }>(
          'UPDATE runs SET pinned_worker_id=$2 WHERE id=$1 RETURNING id AS "runId", pinned_worker_id AS "workerId"',
          [runId, workerId],
        );
        await client.query("SELECT pg_notify('rae_platform_work','rebound')");
        return result.rows[0];
      },
      requestDigest({ runId, workerId, repositoryDigest, worktreeDigest }),
    );
  }
  async getRun(runId: string): Promise<RunView | null> {
    const result = await this.query<RunView>(
      'SELECT id,project_id AS "projectId",state,request,traceparent,created_at AS "createdAt",updated_at AS "updatedAt",cancelled_at AS "cancelledAt",pinned_worker_id AS "pinnedWorkerId",repository_digest AS "repositoryDigest",worktree_digest AS "worktreeDigest",(SELECT COALESCE(json_agg(json_build_object(\'id\',n.id,\'key\',n.node_key,\'state\',n.state) ORDER BY n.node_key COLLATE "C"), \'[]\') FROM run_nodes n WHERE n.run_id=runs.id) AS nodes FROM runs WHERE id=$1',
      [runId],
    );
    return result.rows[0] || null;
  }
  listRunEvents(runId: string, options: Parameters<typeof pageRunEvents>[2] = {}) {
    return pageRunEvents(this, runId, options);
  }
  async listRunEventsAfter(
    runId: string,
    afterId: string | number = 0,
    limit = 100,
  ): Promise<StoredEvent[]> {
    const cursor = streamEventCursor(afterId),
      boundedLimit = eventLimit(limit);
    // Database JSON text can include formatting spaces. Bound transfer independently of the final transport encoding.
    const transferBudget = MAX_EVENT_PAGE_BYTES * 2 + 1024;
    const result = await this.query<{ id: string; oversized: boolean; document: string | null }>(
      `
      WITH RECURSIVE page AS (
        (SELECT e.id,encoded.document,octet_length(encoded.document)::bigint AS total,1 AS count
          FROM (SELECT * FROM events WHERE run_id=$1 AND id>$2 ORDER BY id LIMIT 1) e
          CROSS JOIN LATERAL (SELECT json_build_object('id',e.id::text,'type',e.type,'payload',e.payload,'traceparent',e.traceparent,
            'createdAt',to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text AS document) encoded)
        UNION ALL
        SELECT e.id,encoded.document,p.total+octet_length(encoded.document),p.count+1
          FROM page p
          CROSS JOIN LATERAL (SELECT * FROM events WHERE run_id=$1 AND id>p.id AND p.total<$4 AND p.count<$3 ORDER BY id LIMIT 1) e
          CROSS JOIN LATERAL (SELECT json_build_object('id',e.id::text,'type',e.type,'payload',e.payload,'traceparent',e.traceparent,
            'createdAt',to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text AS document) encoded
      ) SELECT id::text,octet_length(document)>$4 AS oversized,
          CASE WHEN octet_length(document)<=$4 THEN document ELSE NULL END AS document
        FROM page WHERE total<=$4 OR count=1 ORDER BY id`,
      [runId, cursor, boundedLimit, transferBudget],
    );
    return result.rows.map((row) => {
      if (row.oversized) return { id: row.id, oversized: true };
      if (typeof row.document !== "string") throw new Error("Invalid stored event document");
      const value: unknown = JSON.parse(row.document);
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        !("id" in value) ||
        value.id !== row.id
      )
        throw new Error("Invalid stored event ID");
      return value as StoredEvent;
    });
  }
  async metricsSnapshot(signal?: AbortSignal) {
    const result = await this.managementQuery<Record<string, number>>(
      signal,
      'SELECT (SELECT count(*) FROM run_nodes WHERE state=\'queued\')::int AS "queueDepth", 0::int AS "activeWaits", COALESCE(EXTRACT(EPOCH FROM now()-max(last_seen_at)),0)::float AS "workerFreshnessSeconds", (SELECT count(*) FROM run_nodes n JOIN runs r ON r.id=n.run_id JOIN workers p ON p.id=r.pinned_worker_id WHERE n.state=\'queued\' AND p.last_seen_at < now() - ($1::integer * interval \'1 second\'))::int AS "staleWorkerQueueDepth" FROM workers',
      [STALE_WORKER_LEASES * this.leaseSeconds],
    );
    const snapshot = result.rows[0] || {};
    snapshot.activeWaits = this.workWaiters.size;
    snapshot.poolTotal = this.pool.totalCount ?? 0;
    snapshot.poolIdle = this.pool.idleCount ?? 0;
    snapshot.poolWaiting = this.pool.waitingCount ?? 0;
    return snapshot;
  }
  async claimOnce({
    workerId,
    projects,
    idempotencyKey,
  }: {
    workerId: string;
    projects: string[];
    idempotencyKey: string;
  }): Promise<{ found: boolean; response: Claim | null }> {
    if (this.closed) throw storeClosedError();
    const scope = operationKey(operationKey("claim", workerId), idempotencyKey);
    const expected = requestDigest({ workerId });
    return this.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [scope]);
      const workerResult = await client.query<{ capabilities: WorkerCapabilities }>(
        "SELECT capabilities FROM workers WHERE id=$1 FOR UPDATE",
        [workerId],
      );
      if (!workerResult.rowCount) throw unregisteredWorkerError();
      // An idle worker only polls, so claims count as a sign of life too.
      await client.query("UPDATE workers SET last_seen_at=now() WHERE id=$1", [workerId]);
      const worker = workerResult.rows[0].capabilities;
      const membership = worker.projects ?? [];
      const wildcard = projects.includes("*") && membership.includes("*");
      const permittedProjects = projects.includes("*")
        ? membership
        : membership.includes("*")
          ? projects
          : projects.filter((project) => membership.includes(project));
      const prior = await readIdempotent<Claim | null>(client, scope, expected);
      if (prior) {
        const response = prior.response;
        if (response) requireMembership(response.projectId, projects, membership);
        return { found: true, response };
      }
      // Empty results are never persisted: a retried key may still claim newly queued work.
      if (!wildcard && !permittedProjects.length) return { found: false, response: null };
      // Skip-locked, bounded reclaim matches the in-memory store without stalling on locked leases.
      await this.reclaimExpired(client);
      const candidate = await client.query<{
        id: string;
        run_id: string;
        node_key: string;
        payload: unknown;
        attempt_count: number;
        access: "read" | "write";
      }>(
        `
        SELECT n.id,n.run_id,n.node_key,n.payload,n.attempt_count,n.access
        FROM run_nodes n
        JOIN runs r ON r.id=n.run_id
        WHERE n.state='queued'
          AND r.state IN ('queued','running')
          AND ($2::boolean OR r.project_id = ANY($3::text[]))
          AND (r.pinned_worker_id IS NULL OR r.pinned_worker_id=$1)
          AND (r.repository_digest IS NULL OR r.repository_digest=$4)
          AND (r.worktree_digest IS NULL OR r.worktree_digest=$5)
          AND NOT EXISTS (
            SELECT 1 FROM leases l JOIN run_nodes active ON active.id=l.node_id
            WHERE active.run_id=n.run_id AND l.expires_at > clock_timestamp() AND (
              n.access='write' OR active.access='write' OR
              (SELECT count(*) FROM leases readers JOIN run_nodes reader_node ON reader_node.id=readers.node_id WHERE reader_node.run_id=n.run_id AND reader_node.access='read' AND readers.expires_at > clock_timestamp()) >= 4
            )
          )
        ORDER BY r.created_at,r.id,n.node_key COLLATE "C" FOR UPDATE OF r SKIP LOCKED LIMIT 1`,
        [workerId, wildcard, permittedProjects, worker.repositoryDigest, worker.worktreeDigest],
      );
      if (!candidate.rowCount) return { found: false, response: null };
      const node = candidate.rows[0];
      const fence = Number(node.attempt_count) + 1;
      const leased = await client.query(
        "UPDATE run_nodes SET state='leased',attempt_count=$2 WHERE id=$1 AND state='queued' RETURNING id",
        [node.id, fence],
      );
      if (!leased.rowCount) return { found: false, response: null };
      const lease = await client.query<{ expiresAt: Date | string }>(
        "INSERT INTO leases (node_id,worker_id,fence,expires_at) VALUES ($1,$2,$3,now() + ($4::integer * interval '1 second')) RETURNING expires_at AS \"expiresAt\"",
        [node.id, workerId, fence, this.leaseSeconds],
      );
      const attemptId = id();
      await client.query(
        "INSERT INTO attempts (id,node_id,worker_id,fence,state) VALUES ($1,$2,$3,$4,'running')",
        [attemptId, node.id, workerId, fence],
      );
      const pin = await client.query(
        "UPDATE runs SET state='running',updated_at=now(),pinned_worker_id=COALESCE(pinned_worker_id,$2) WHERE id=$1 AND state IN ('queued','running') AND (pinned_worker_id IS NULL OR pinned_worker_id=$2)",
        [node.run_id, workerId],
      );
      if (pin.rowCount !== 1)
        throw Object.assign(new Error("run is pinned to another worker"), { statusCode: 409 });
      const run = await client.query<{ project_id: string }>(
        "SELECT project_id FROM runs WHERE id=$1",
        [node.run_id],
      );
      const response: Claim = {
        attemptId,
        nodeId: node.id,
        runId: node.run_id,
        projectId: run.rows[0].project_id,
        nodeKey: node.node_key,
        access: node.access,
        payload: node.payload,
        fence,
        leaseSeconds: this.leaseSeconds,
        heartbeatSeconds: this.heartbeatSeconds,
        workerId,
        expiresAt: new Date(lease.rows[0].expiresAt).toISOString(),
      };
      await insertIdempotent(client, scope, "claim", response, expected);
      return { found: true, response };
    });
  }
  async claim({
    workerId,
    longPollSeconds = 0,
    projects = [],
    idempotencyKey,
    signal,
  }: ClaimInput) {
    if (!idempotencyKey)
      throw Object.assign(new Error("Idempotency-Key is required"), { statusCode: 400 });
    if (this.closed) throw storeClosedError();
    const waitSeconds = claimWaitSeconds(longPollSeconds, this);
    const deadline = Date.now() + waitSeconds * 1000;
    while (true) {
      const remainingMs = Math.max(0, deadline - Date.now());
      if (remainingMs > 0) await this.ensureNotificationListener();
      const waiter = remainingMs > 0 ? this.createWorkWaiter(remainingMs) : null;
      try {
        if (this.closed) {
          waiter?.cancel();
          throw storeClosedError();
        }
        // A caller that hung up must not receive a lease it will never see.
        if (signal?.aborted) {
          waiter?.cancel();
          return null;
        }
        const attempt = await this.claimOnce({ workerId, projects, idempotencyKey });
        if (attempt.found) {
          waiter?.cancel();
          return attempt.response;
        }
        if (!waiter || signal?.aborted) {
          waiter?.cancel();
          return null;
        }
        signal?.addEventListener("abort", waiter.cancel, { once: true });
        const wake = await waiter.promise;
        signal?.removeEventListener("abort", waiter.cancel);
        if (signal?.aborted) return null;
        if (wake.cancelled || this.closed) throw storeClosedError();
      } catch (error) {
        waiter?.cancel();
        throw error;
      }
    }
  }
  async heartbeat({ workerId, nodeId, fence, projects }: HeartbeatInput) {
    const result = await this.transaction(async (client) => {
      const owned = await client.query(
        "SELECT l.node_id FROM leases l JOIN run_nodes n ON n.id=l.node_id JOIN runs r ON r.id=n.run_id JOIN workers w ON w.id=l.worker_id WHERE l.node_id=$1 AND l.worker_id=$2 AND l.fence=$3 AND (((w.capabilities->'projects') ? '*') OR ((w.capabilities->'projects') ? r.project_id)) AND ($4::text[] IS NULL OR '*'=ANY($4) OR r.project_id=ANY($4)) FOR UPDATE OF l",
        [nodeId, workerId, fence, projects ?? null],
      );
      if (!owned.rowCount)
        throw Object.assign(new Error("lease missing, expired, or fenced"), { statusCode: 409 });
      const renewed = await client.query(
        "UPDATE leases SET heartbeat_at=clock_timestamp(),expires_at=clock_timestamp() + ($2::integer * interval '1 second') WHERE node_id=$1 AND expires_at > clock_timestamp() RETURNING expires_at AS \"expiresAt\"",
        [nodeId, this.leaseSeconds],
      );
      if (!renewed.rowCount)
        throw Object.assign(new Error("lease missing, expired, or fenced"), { statusCode: 409 });
      return renewed.rows[0];
    });
    await this.query("UPDATE workers SET last_seen_at=now() WHERE id=$1", [workerId]);
    return result;
  }
  async report({
    workerId,
    nodeId,
    fence,
    projects,
    outcome,
    result = {},
    idempotencyKey,
  }: ReportInput) {
    if (!idempotencyKey)
      throw Object.assign(new Error("Idempotency-Key is required"), { statusCode: 400 });
    const expected = requestDigest({ outcome, result });
    return this.transaction(async (client) => {
      const scope = operationKey(
        operationKey("report", nodeId, workerId, String(fence)),
        idempotencyKey,
      );
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [scope]);
      const membershipRun = await client.query<{
        projectId: string;
        capabilities: WorkerCapabilities;
      }>(
        'SELECT r.project_id AS "projectId",w.capabilities FROM run_nodes n JOIN runs r ON r.id=n.run_id JOIN workers w ON w.id=$2 WHERE n.id=$1',
        [nodeId, workerId],
      );
      if (!membershipRun.rows[0])
        throw Object.assign(new Error("worker project membership is unavailable"), {
          statusCode: 403,
        });
      requireMembership(
        membershipRun.rows[0].projectId,
        projects,
        membershipRun.rows[0].capabilities.projects ?? [],
      );
      const prior = await readIdempotent<ReportResult>(client, scope, expected);
      if (prior) return prior.response;
      const runResult = await client.query<{ id: string; state: RunState }>(
        "SELECT r.id,r.state FROM run_nodes n JOIN runs r ON r.id=n.run_id WHERE n.id=$1 FOR UPDATE OF r",
        [nodeId],
      );
      if (
        !runResult.rowCount ||
        !([RUN_STATE.QUEUED, RUN_STATE.RUNNING] as readonly RunState[]).includes(
          runResult.rows[0].state,
        )
      )
        throw Object.assign(new Error("run is no longer active"), { statusCode: 409 });
      const runId = runResult.rows[0].id;
      const ownedLease = await client.query(
        "SELECT l.node_id FROM leases l JOIN run_nodes n ON n.id=l.node_id JOIN runs r ON r.id=n.run_id JOIN workers w ON w.id=l.worker_id WHERE l.node_id=$1 AND l.worker_id=$2 AND l.fence=$3 AND (((w.capabilities->'projects') ? '*') OR ((w.capabilities->'projects') ? r.project_id)) AND ($4::text[] IS NULL OR '*'=ANY($4) OR r.project_id=ANY($4)) FOR UPDATE OF l",
        [nodeId, workerId, fence, projects ?? null],
      );
      if (!ownedLease.rowCount)
        throw Object.assign(new Error("lease missing, expired, or fenced"), { statusCode: 409 });
      const lease = await client.query(
        "DELETE FROM leases WHERE node_id=$1 AND expires_at > clock_timestamp() RETURNING node_id",
        [nodeId],
      );
      if (!lease.rowCount)
        throw Object.assign(new Error("lease missing, expired, or fenced"), { statusCode: 409 });
      const state = outcome === RUN_STATE.SUCCEEDED ? NODE_STATE.SUCCEEDED : NODE_STATE.FAILED;
      const nodeUpdate = await client.query(
        "UPDATE run_nodes SET state=$2 WHERE id=$1 AND state='leased' RETURNING run_id,node_key",
        [nodeId, state],
      );
      const attemptUpdate = await client.query(
        "UPDATE attempts SET state=$4,finished_at=now(),result=$5::jsonb WHERE node_id=$1 AND worker_id=$2 AND fence=$3 AND state='running' RETURNING id",
        [nodeId, workerId, fence, state, json(result)],
      );
      if (nodeUpdate.rowCount !== 1 || attemptUpdate.rowCount !== 1)
        throw Object.assign(new Error("attempt completion lost its fence"), { statusCode: 409 });
      await client.query("INSERT INTO events (run_id,type,payload) VALUES ($1,$2,$3::jsonb)", [
        runId,
        `node.${state}`,
        json({ runId, nodeId, nodeKey: nodeUpdate.rows[0].node_key, fence, result }),
      ]);
      const runState = await this.settleRun(client, runId);
      await client.query("SELECT pg_notify('rae_platform_work','reported')");
      const response = { state, runState };
      await insertIdempotent(client, scope, "report", response, expected);
      return response;
    });
  }
  reserveArtifact = (request: Parameters<ArtifactStore["reserveArtifact"]>[0]) =>
    this.artifactStore.reserveArtifact(request);
  abandonArtifactReservation = (
    request: Parameters<ArtifactStore["abandonArtifactReservation"]>[0],
  ) => this.artifactStore.abandonArtifactReservation(request);
  claimArtifactVerification = (
    request: Parameters<ArtifactStore["claimArtifactVerification"]>[0],
  ) => this.artifactStore.claimArtifactVerification(request);
  verifyArtifact = (request: Parameters<ArtifactStore["verifyArtifact"]>[0]) =>
    this.artifactStore.verifyArtifact(request);
  rejectArtifactVerification = (
    request: Parameters<ArtifactStore["rejectArtifactVerification"]>[0],
  ) => this.artifactStore.rejectArtifactVerification(request);
  releaseArtifactVerification = (
    request: Parameters<ArtifactStore["releaseArtifactVerification"]>[0],
  ) => this.artifactStore.releaseArtifactVerification(request);
  async getArtifact(artifactId: string): Promise<ArtifactRecord | null> {
    const result = await this.query<ArtifactRecord>(
      'SELECT id,run_id AS "runId",object_key AS "objectKey",object_version_id AS "objectVersionId",state,expected_sha256 AS "expectedSha256",expected_size_bytes AS "expectedSizeBytes" FROM artifacts WHERE id=$1',
      [artifactId],
    );
    return result.rows[0] || null;
  }
}

export class MemoryStore {
  runs = new Map<string, MemoryRun>();
  nodes = new Map<string, MemoryNode>();
  leases = new Map<string, MemoryLease>();
  workers = new Map<string, MemoryWorker>();
  events = new Map<string, MemoryEvent[]>();
  revisions = new Map<string, PlatformRevision>();
  active = new Map<string, PlatformRevision>();
  keys = new Map<string, MemoryIdempotencyRecord>();
  pendingKeys = new Map<string, { promise: Promise<unknown>; requestDigest: string | null }>();
  runLocks = new Map<string, Promise<void>>();
  artifacts = new Map<string, MemoryArtifact>();
  workWaiters = new Set<(wake: WorkWake) => void>();
  now: () => number;
  closed = false;
  schemaCurrent = true;
  leaseSeconds: number;
  heartbeatSeconds: number;
  constructor({
    now = () => Date.now(),
    leaseSeconds = 60,
    heartbeatSeconds = 20,
  }: { now?: () => number } & LeaseTiming = {}) {
    this.leaseSeconds = leaseSeconds;
    this.heartbeatSeconds = heartbeatSeconds;
    this.runs = new Map();
    this.nodes = new Map();
    this.leases = new Map();
    this.artifacts = new Map();
    this.keys = new Map();
    this.pendingKeys = new Map();
    this.events = new Map();
    this.revisions = new Map();
    this.active = new Map();
    this.workers = new Map();
    this.workWaiters = new Set();
    this.runLocks = new Map();
    this.now = now;
    this.closed = false;
    this.schemaCurrent = true;
  }
  beginShutdown() {
    if (this.closed) return;
    this.closed = true;
    this.notifyWork({ cancelled: true });
  }
  async close() {
    this.beginShutdown();
  }
  async isReady() {
    return this.schemaCurrent;
  }
  async idempotent<T>(
    scope: string,
    key: string,
    operation: () => Promise<T>,
    {
      requestDigest: expected = null,
      retain = () => true,
    }: { requestDigest?: string | null; retain?: (result: T) => boolean } = {},
  ): Promise<T> {
    if (!key) throw Object.assign(new Error("Idempotency-Key is required"), { statusCode: 400 });
    const composite = operationKey(scope, key);
    const prior = this.keys.get(composite);
    if (prior) {
      assertSameRequest(prior.requestDigest, expected);
      return prior.response as T;
    }
    const inFlight = this.pendingKeys.get(composite);
    if (inFlight) {
      assertSameRequest(inFlight.requestDigest, expected);
      return inFlight.promise as Promise<T>;
    }
    const pending = (async () => {
      const result = await operation();
      if (retain(result)) this.keys.set(composite, { response: result, requestDigest: expected });
      return result;
    })();
    this.pendingKeys.set(composite, { promise: pending, requestDigest: expected });
    try {
      return await pending;
    } finally {
      this.pendingKeys.delete(composite);
    }
  }
  async withRunLock<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.runLocks.get(runId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.runLocks.set(runId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.runLocks.get(runId) === current) this.runLocks.delete(runId);
    }
  }
  timestamp() {
    return new Date(this.now()).toISOString();
  }
  appendEvent(
    runId: string,
    type: string,
    payload: unknown,
    traceparent: string | null = null,
    createdAt = this.timestamp(),
  ) {
    const events = this.events.get(runId);
    if (!events) return null;
    const event = {
      id: (events.at(-1)?.id || 0) + 1,
      type,
      payload,
      traceparent,
      createdAt,
    };
    events.push(event);
    return event;
  }
  notifyWork(message: WorkWake = { notified: true, expired: 0 }) {
    for (const wake of [...this.workWaiters]) wake(message);
  }
  createWorkWaiter(timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout>;
    let settled = false;
    let resolveWait!: (wake: WorkWake) => void;
    const promise = new Promise<WorkWake>((resolve) => {
      resolveWait = resolve;
    });
    const finish = (message: WorkWake) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.workWaiters.delete(finish);
      resolveWait(message);
    };
    this.workWaiters.add(finish);
    timer = setTimeout(() => finish({ notified: false, expired: 0 }), Math.max(0, timeoutMs));
    return { promise, cancel: () => finish({ cancelled: true }) };
  }
  async createRun({
    projectId,
    revision,
    nodes = [],
    request,
    idempotencyKey,
    traceparent,
    repositoryDigest = null,
    worktreeDigest = null,
  }: CreateRunInput) {
    if (!Array.isArray(nodes) || nodes.length > MAX_RUN_NODES)
      throw Object.assign(new Error("run node count exceeds 1000"), { statusCode: 400 });
    if (nodes.length === 0)
      throw Object.assign(new Error("run requires at least one node"), { statusCode: 400 });
    assertClaimableIds(projectId, nodes);
    assertUniqueNodeKeys(nodes);
    if (Buffer.byteLength(JSON.stringify({ revision, nodes, request })) > MAX_ENVELOPE_BYTES)
      throw Object.assign(new Error("run envelope exceeds 256 KiB"), { statusCode: 413 });
    if (digest(revision.definition) !== revision.digest)
      throw Object.assign(new Error("run revision digest mismatch"), { statusCode: 409 });
    const expected = requestDigest({
      projectId,
      revision,
      nodes,
      request,
      repositoryDigest,
      worktreeDigest,
    });
    // The scope matches PostgresStore, which namespaces run submissions as "run".
    return this.idempotent(
      operationKey("run", projectId),
      idempotencyKey,
      async () => {
        const run: MemoryRun = {
          id: id(),
          projectId,
          state: RUN_STATE.QUEUED,
          request,
          revision,
          traceparent,
          repositoryDigest,
          worktreeDigest,
          pinnedWorkerId: null,
          createdAt: this.timestamp(),
          updatedAt: this.timestamp(),
        };
        this.runs.set(run.id, run);
        this.events.set(run.id, []);
        const queued = { runId: run.id, id: run.id, state: run.state };
        this.appendEvent(run.id, "run.queued", queued, traceparent);
        for (const node of nodes)
          this.nodes.set(id(), {
            runId: run.id,
            key: node.key,
            payload: node.payload || {},
            access: node.access || "read",
            state: NODE_STATE.QUEUED,
            attempts: 0,
          });
        this.notifyWork();
        return { id: run.id, state: run.state };
      },
      { requestDigest: expected },
    );
  }
  async getRun(runId: string): Promise<(MemoryRun & { nodes: RunNodeView[] }) | null> {
    const run = this.runs.get(runId);
    if (!run) return null;
    const nodes = [...this.nodes]
      .filter(([, node]) => node.runId === runId)
      .map(([nodeId, { key, state }]) => ({ id: nodeId, key, state }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return { ...run, nodes };
  }
  listRunEvents(runId: string, options: Parameters<typeof pageRunEvents>[2] = {}) {
    return pageRunEvents(this, runId, options);
  }
  async listRunEventsAfter(
    runId: string,
    afterId: string | number = 0,
    limit = 100,
  ): Promise<StoredEvent[]> {
    const cursor = BigInt(streamEventCursor(afterId)),
      boundedLimit = eventLimit(limit);
    const events = this.events.get(runId) ?? [];
    let low = 0,
      high = events.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (BigInt(events[middle].id) <= cursor) low = middle + 1;
      else high = middle;
    }
    return events.slice(low, low + boundedLimit);
  }
  async metricsSnapshot() {
    const lastSeen = [...this.workers.values()]
      .map((worker) => Date.parse(worker.lastSeenAt))
      .filter(Number.isFinite);
    return {
      queueDepth: [...this.nodes.values()].filter((node) => node.state === NODE_STATE.QUEUED)
        .length,
      activeWaits: this.workWaiters.size,
      staleWorkerQueueDepth: [...this.nodes.values()].filter((node) => {
        const pinned = this.runs.get(node.runId)?.pinnedWorkerId;
        const worker = pinned ? this.workers.get(pinned) : undefined;
        return (
          node.state === NODE_STATE.QUEUED &&
          worker !== undefined &&
          Date.now() - Date.parse(worker.lastSeenAt) >
            STALE_WORKER_LEASES * this.leaseSeconds * 1000
        );
      }).length,
      workerFreshnessSeconds: lastSeen.length
        ? Math.max(0, (Date.now() - Math.max(...lastSeen)) / 1000)
        : 0,
    };
  }
  async uploadRevision({
    projectId,
    kind,
    document,
    expectedDigest,
    idempotencyKey,
  }: UploadRevisionInput) {
    const actual = digest(document);
    if (actual !== expectedDigest)
      throw Object.assign(new Error("revision digest mismatch"), { statusCode: 409 });
    const valid =
      kind === "profile" ||
      (document !== null &&
        typeof document === "object" &&
        "nodes" in document &&
        Array.isArray(document.nodes));
    if (!valid)
      throw Object.assign(new Error("workflow.nodes must be an array"), { statusCode: 400 });
    return this.idempotent(
      operationKey("revision", projectId, kind),
      idempotencyKey,
      async () => {
        const record = {
          id: id(),
          projectId,
          kind,
          digest: actual,
          document,
          validation: { valid, errors: [] },
        };
        // The reply has the shape PostgresStore returns: the stored document stays internal.
        const reply = ({ id, digest, validation }: PlatformRevision) => ({
          id,
          digest,
          validation,
        });
        for (const revision of this.revisions.values())
          if (
            revision.projectId === projectId &&
            revision.kind === kind &&
            revision.digest === actual
          )
            return reply(revision);
        this.revisions.set(record.id, record);
        return reply(record);
      },
      { requestDigest: requestDigest({ projectId, kind, document, expectedDigest }) },
    );
  }
  async getRevision(revisionId: string) {
    return this.revisions.get(revisionId) || null;
  }
  async diffRevisions({ fromId, toId }: DiffInput) {
    const from = await this.getRevision(fromId);
    const to = await this.getRevision(toId);
    if (!from || !to || from.projectId !== to.projectId || from.kind !== to.kind)
      throw Object.assign(new Error("comparable revisions not found"), { statusCode: 404 });
    return {
      from: from.digest,
      to: to.digest,
      changed: canonical(from.document) !== canonical(to.document),
    };
  }
  async activateRevision({
    projectId,
    kind,
    revisionId,
    expectedDigest,
    idempotencyKey,
  }: ActivateRevisionInput) {
    return this.idempotent(
      operationKey("activate", projectId, kind),
      idempotencyKey,
      async () => {
        const revision = await this.getRevision(revisionId);
        if (
          !revision ||
          revision.projectId !== projectId ||
          revision.kind !== kind ||
          revision.digest !== expectedDigest
        )
          throw Object.assign(new Error("exact revision digest confirmation required"), {
            statusCode: 409,
          });
        this.active.set(`${projectId}:${kind}`, revision);
        return { revisionId, digest: expectedDigest };
      },
      { requestDigest: requestDigest({ projectId, kind, revisionId, expectedDigest }) },
    );
  }
  async registerWorker({
    workerId,
    repositoryDigest,
    worktreeDigest,
    capabilities = {},
    projects = [],
    idempotencyKey,
  }: RegisterWorkerInput) {
    return this.idempotent(
      operationKey("register", workerId),
      idempotencyKey,
      async () => {
        const worker = {
          workerId,
          repositoryDigest,
          worktreeDigest,
          capabilities,
          projects,
          lastSeenAt: new Date().toISOString(),
        };
        this.workers.set(workerId, worker);
        return { workerId, repositoryDigest, worktreeDigest, projects };
      },
      {
        requestDigest: requestDigest({ workerId, repositoryDigest, worktreeDigest, capabilities }),
      },
    );
  }
  reclaimExpired() {
    let reclaimed = 0;
    for (const [nodeId, lease] of this.leases) {
      if (lease.expiresAt > this.now()) continue;
      this.leases.delete(nodeId);
      const node = this.nodes.get(nodeId);
      const run = node && this.runs.get(node.runId);
      if (node?.state === NODE_STATE.LEASED && run && !TERMINAL_RUN_STATES.includes(run.state)) {
        if (node.attempts < MAX_NODE_ATTEMPTS) node.state = NODE_STATE.QUEUED;
        else this.failExhausted(nodeId, node, run);
        reclaimed += 1;
      }
    }
    if (reclaimed) this.notifyWork({ notified: true, expired: reclaimed });
    return reclaimed;
  }
  /** Fails a node that used all its attempts, then settles the run like a reported failure. */
  private failExhausted(nodeId: string, node: MemoryNode, run: MemoryRun) {
    node.state = NODE_STATE.FAILED;
    const payload = {
      runId: run.id,
      nodeId,
      nodeKey: node.key,
      fence: node.attempts,
      result: ATTEMPTS_EXHAUSTED,
    };
    const completedAt = this.timestamp();
    this.appendEvent(run.id, "node.failed", payload, null, completedAt);
    this.settleRun(run, completedAt);
  }
  /** Marks the run terminal once every node is terminal; otherwise it stays running. */
  private settleRun(run: MemoryRun, completedAt: string) {
    const runNodes = [...this.nodes.values()].filter((candidate) => candidate.runId === run.id);
    if (runNodes.every((candidate) => TERMINAL_NODE_STATES.includes(candidate.state))) {
      run.state = runNodes.some((candidate) => candidate.state === NODE_STATE.FAILED)
        ? RUN_STATE.FAILED
        : RUN_STATE.SUCCEEDED;
      run.updatedAt = completedAt;
      const terminalPayload = { runId: run.id, state: run.state, completedAt: run.updatedAt };
      this.appendEvent(run.id, `run.${run.state}`, terminalPayload, null, completedAt);
    } else {
      run.state = RUN_STATE.RUNNING;
      run.updatedAt = this.timestamp();
    }
  }
  claimOnce({ workerId, projects }: { workerId: string; projects: string[] }): Claim | null {
    if (this.closed) throw storeClosedError();
    const worker = this.workers.get(workerId);
    if (!worker) throw unregisteredWorkerError();
    worker.lastSeenAt = new Date().toISOString();
    this.reclaimExpired();
    const wildcard = projects.includes("*") && worker.projects.includes("*");
    const permitted = projects.includes("*")
      ? worker.projects
      : worker.projects.includes("*")
        ? projects
        : projects.filter((project) => worker.projects.includes(project));
    // Same order as PostgresStore: older runs first, then node keys byte-wise.
    const runOrder = new Map([...this.runs.keys()].map((runId, index) => [runId, index]));
    const queued = [...this.nodes].sort(
      ([, a], [, b]) =>
        (runOrder.get(a.runId) ?? 0) - (runOrder.get(b.runId) ?? 0) ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
    for (const [nodeId, node] of queued) {
      if (node.state !== NODE_STATE.QUEUED) continue;
      const run = this.runs.get(node.runId);
      if (
        !run ||
        !([RUN_STATE.QUEUED, RUN_STATE.RUNNING] as readonly RunState[]).includes(run.state)
      )
        continue;
      if (!wildcard && !permitted.includes(run.projectId)) continue;
      const active = [...this.leases.values()].filter((lease) => lease.runId === run.id);
      const hasWriter = active.some((lease) => this.nodes.get(lease.nodeId)?.access === "write");
      if (
        (run.pinnedWorkerId && run.pinnedWorkerId !== workerId) ||
        (run.repositoryDigest && run.repositoryDigest !== worker.repositoryDigest) ||
        (run.worktreeDigest && run.worktreeDigest !== worker.worktreeDigest) ||
        (node.access === "write" && active.length) ||
        (node.access !== "write" &&
          (hasWriter ||
            active.filter((lease) => this.nodes.get(lease.nodeId)?.access !== "write").length >= 4))
      )
        continue;
      node.state = NODE_STATE.LEASED;
      const fence = ++node.attempts;
      run.pinnedWorkerId ||= workerId;
      run.state = RUN_STATE.RUNNING;
      run.updatedAt = this.timestamp();
      const lease: MemoryLease = {
        attemptId: id(),
        nodeId,
        runId: node.runId,
        projectId: run.projectId,
        nodeKey: node.key,
        access: node.access,
        payload: node.payload,
        fence,
        leaseSeconds: this.leaseSeconds,
        heartbeatSeconds: this.heartbeatSeconds,
        workerId,
        expiresAt: this.now() + this.leaseSeconds * 1000,
      };
      this.leases.set(nodeId, lease);
      // The reply is a detached copy so later heartbeats never mutate a cached idempotent result.
      return { ...lease, expiresAt: new Date(lease.expiresAt).toISOString() };
    }
    return null;
  }
  async claim({
    workerId,
    longPollSeconds = 0,
    projects = [],
    idempotencyKey,
    signal,
  }: ClaimInput) {
    if (this.closed) throw storeClosedError();
    const response = await this.idempotent(
      operationKey("claim", workerId),
      idempotencyKey,
      async () => {
        const waitSeconds = claimWaitSeconds(longPollSeconds, this);
        const deadline = this.now() + waitSeconds * 1000;
        while (true) {
          const remainingMs = Math.max(0, deadline - this.now());
          const waiter = remainingMs > 0 ? this.createWorkWaiter(remainingMs) : null;
          if (this.closed) {
            waiter?.cancel();
            throw storeClosedError();
          }
          if (signal?.aborted) {
            waiter?.cancel();
            return null;
          }
          const claim = this.claimOnce({ workerId, projects });
          if (claim) {
            waiter?.cancel();
            return claim;
          }
          if (!waiter) return null;
          signal?.addEventListener("abort", waiter.cancel, { once: true });
          const wake = await waiter.promise;
          signal?.removeEventListener("abort", waiter.cancel);
          if (signal?.aborted) return null;
          if (wake.cancelled || this.closed) throw storeClosedError();
        }
      },
      // Empty results are never persisted: a retried key may still claim newly queued work.
      { requestDigest: requestDigest({ workerId }), retain: (claim) => claim !== null },
    );
    const worker = this.workers.get(workerId);
    if (!worker) throw unregisteredWorkerError();
    if (response) requireMembership(response.projectId, projects, worker.projects);
    return response;
  }
  async heartbeat({ workerId, nodeId, fence, projects }: HeartbeatInput) {
    const lease = this.leases.get(nodeId);
    const worker = this.workers.get(workerId);
    const node = this.nodes.get(nodeId);
    const projectId = node ? this.runs.get(node.runId)?.projectId : null;
    if (
      !lease ||
      !worker ||
      !projectId ||
      (!worker.projects.includes("*") && !worker.projects.includes(projectId)) ||
      (projects !== undefined && !projects.includes("*") && !projects.includes(projectId)) ||
      lease.workerId !== workerId ||
      lease.fence !== fence ||
      lease.expiresAt <= this.now()
    )
      throw Object.assign(new Error("lease missing, expired, or fenced"), { statusCode: 409 });
    lease.expiresAt = this.now() + this.leaseSeconds * 1000;
    worker.lastSeenAt = new Date().toISOString();
    return { expiresAt: new Date(lease.expiresAt).toISOString() };
  }
  async report({
    workerId,
    nodeId,
    fence,
    projects,
    outcome,
    result = {},
    idempotencyKey,
  }: ReportInput) {
    const projectId = this.runs.get(this.nodes.get(nodeId)?.runId ?? "")?.projectId;
    const worker = this.workers.get(workerId);
    if (!projectId || !worker)
      throw Object.assign(new Error("worker project membership is unavailable"), {
        statusCode: 403,
      });
    requireMembership(projectId, projects, worker.projects);
    return this.idempotent(
      operationKey("report", nodeId, workerId, String(fence)),
      idempotencyKey,
      async () => {
        const node = this.nodes.get(nodeId);
        if (!node)
          throw Object.assign(new Error("lease missing, expired, or fenced"), { statusCode: 409 });
        return this.withRunLock(node.runId, async () => {
          const run = this.runs.get(node.runId);
          if (
            !run ||
            !([RUN_STATE.QUEUED, RUN_STATE.RUNNING] as readonly RunState[]).includes(run.state)
          )
            throw Object.assign(new Error("run is no longer active"), { statusCode: 409 });
          await this.heartbeat({ workerId, nodeId, fence, projects });
          const state = outcome === RUN_STATE.SUCCEEDED ? NODE_STATE.SUCCEEDED : NODE_STATE.FAILED;
          node.state = state;
          this.leases.delete(nodeId);
          const eventPayload = { runId: run.id, nodeId, nodeKey: node.key, fence, result };
          const completedAt = this.timestamp();
          this.appendEvent(run.id, `node.${state}`, eventPayload, null, completedAt);
          this.settleRun(run, completedAt);
          this.notifyWork();
          return { state, runState: run.state };
        });
      },
      { requestDigest: requestDigest({ outcome, result }) },
    );
  }
  async signalRun({ runId, kind, payload, idempotencyKey }: SignalInput) {
    return this.idempotent(
      operationKey("signal", runId),
      idempotencyKey,
      async () =>
        this.withRunLock(runId, async () => {
          const run = this.runs.get(runId);
          if (!run) throw Object.assign(new Error("run not found"), { statusCode: 404 });
          if (!ACTIVE_RUN_STATES.includes(run.state))
            throw Object.assign(new Error("run is no longer active"), { statusCode: 409 });
          const event = this.appendEvent(runId, `signal.${kind}`, payload);
          if (!event) throw Object.assign(new Error("run not found"), { statusCode: 404 });
          this.notifyWork();
          return { ...event, id: String(event.id) };
        }),
      { requestDigest: requestDigest({ runId, kind, payload }) },
    );
  }
  async cancelRun({ runId, idempotencyKey }: CancelInput) {
    return this.idempotent(
      operationKey("cancel", runId),
      idempotencyKey,
      async () => {
        return this.withRunLock(runId, async () => {
          const run = this.runs.get(runId);
          if (!run) throw Object.assign(new Error("run not found"), { statusCode: 404 });
          if (!([RUN_STATE.QUEUED, RUN_STATE.RUNNING] as readonly RunState[]).includes(run.state))
            throw Object.assign(new Error("run cannot be cancelled"), { statusCode: 409 });
          run.state = RUN_STATE.CANCELLED;
          run.cancelledAt = this.timestamp();
          run.updatedAt = run.cancelledAt;
          for (const [nodeId, node] of this.nodes) {
            if (
              node.runId !== runId ||
              !([NODE_STATE.QUEUED, NODE_STATE.LEASED] as readonly NodeState[]).includes(node.state)
            )
              continue;
            node.state = NODE_STATE.CANCELLED;
            this.leases.delete(nodeId);
          }
          const payload = { runId, state: run.state, completedAt: run.cancelledAt };
          this.appendEvent(runId, "run.cancelled", payload, null, run.cancelledAt);
          this.notifyWork();
          return { id: runId, state: run.state, cancelledAt: run.cancelledAt };
        });
      },
      { requestDigest: requestDigest({ runId }) },
    );
  }
  async rebindRun({
    runId,
    workerId,
    repositoryDigest,
    worktreeDigest,
    idempotencyKey,
  }: RebindInput) {
    const expected = requestDigest({ runId, workerId, repositoryDigest, worktreeDigest });
    return this.idempotent(
      operationKey("rebind", runId),
      idempotencyKey,
      async () => {
        const run = this.runs.get(runId);
        if (!run) throw Object.assign(new Error("run not found"), { statusCode: 404 });
        const worker = this.workers.get(workerId);
        // Project membership comes first and every mismatch answers alike (see PostgresStore).
        if (
          !worker ||
          (!worker.projects.includes("*") && !worker.projects.includes(run.projectId)) ||
          worker.repositoryDigest !== repositoryDigest ||
          worker.worktreeDigest !== worktreeDigest ||
          (run.repositoryDigest != null && run.repositoryDigest !== repositoryDigest) ||
          (run.worktreeDigest != null && run.worktreeDigest !== worktreeDigest)
        )
          throw rebindRefused();
        if (!ACTIVE_RUN_STATES.includes(run.state))
          throw Object.assign(new Error("terminal runs cannot be rebound"), { statusCode: 409 });
        const now = this.now();
        if (
          [...this.leases.values()].some((lease) => lease.runId === runId && lease.expiresAt > now)
        )
          throw Object.assign(new Error("run has an unexpired lease"), { statusCode: 409 });
        run.pinnedWorkerId = workerId;
        this.notifyWork();
        return { runId, workerId };
      },
      { requestDigest: expected },
    );
  }
  private artifactOwner(request: ArtifactOwner): { lease: MemoryLease; node: MemoryNode } {
    const lease = this.leases.get(request.nodeId),
      node = this.nodes.get(request.nodeId),
      worker = this.workers.get(request.workerId);
    const run = node && this.runs.get(node.runId);
    if (
      !lease ||
      !node ||
      !worker ||
      !run ||
      node.state !== "leased" ||
      !["queued", "running"].includes(run.state) ||
      run.cancelledAt ||
      lease.workerId !== request.workerId ||
      String(lease.fence) !== String(request.fence) ||
      lease.expiresAt <= this.now() ||
      (!worker.projects.includes("*") && !worker.projects.includes(run.projectId)) ||
      (request.projects !== undefined &&
        !request.projects.includes("*") &&
        !request.projects.includes(run.projectId))
    )
      artifactConflict();
    return { lease, node };
  }
  private artifactReservation(request: VerificationRequest): MemoryArtifact {
    const { lease } = this.artifactOwner(request);
    const artifact = this.artifacts.get(request.id);
    if (
      artifact?.state !== "reserved" ||
      artifact.attemptId !== lease.attemptId ||
      artifact.workerId !== request.workerId ||
      artifact.nodeId !== request.nodeId ||
      String(artifact.fence) !== String(request.fence) ||
      artifact.expectedSha256 !== request.sha256 ||
      Number(artifact.expectedSizeBytes) !== request.sizeBytes
    )
      artifactConflict();
    return artifact;
  }
  async reserveArtifact(
    request: Parameters<ArtifactStore["reserveArtifact"]>[0],
  ): Promise<ArtifactRecord> {
    const { lease, node } = this.artifactOwner(request);
    const existing = this.artifacts.get(request.artifactId);
    if (existing) {
      if (
        existing.attemptId !== lease.attemptId ||
        existing.workerId !== request.workerId ||
        existing.nodeId !== request.nodeId ||
        String(existing.fence) !== String(request.fence)
      )
        artifactConflict();
      assertSameRequest(
        requestDigest({
          objectKey: existing.objectKey,
          sha256: existing.expectedSha256,
          sizeBytes: Number(existing.expectedSizeBytes),
        }),
        requestDigest({
          objectKey: request.objectKey,
          sha256: request.expectedSha256,
          sizeBytes: request.expectedSizeBytes,
        }),
      );
      if (existing.state !== "reserved") artifactConflict();
      return { ...existing };
    }
    const artifact: MemoryArtifact = {
      id: request.artifactId,
      runId: node.runId,
      nodeId: request.nodeId,
      workerId: request.workerId,
      fence: request.fence,
      attemptId: lease.attemptId,
      objectKey: request.objectKey,
      expectedSha256: request.expectedSha256,
      expectedSizeBytes: request.expectedSizeBytes,
      state: "reserved",
      verificationAttempts: 0,
    };
    this.artifacts.set(artifact.id, artifact);
    return { ...artifact };
  }
  async getArtifact(artifactId: string): Promise<ArtifactRecord | null> {
    const artifact = this.artifacts.get(artifactId);
    return artifact ? { ...artifact } : null;
  }
  async abandonArtifactReservation(request: ArtifactOwner & { id: string }): Promise<void> {
    const artifact = this.artifacts.get(request.id);
    if (
      artifact &&
      artifact.state === "reserved" &&
      !artifact.claimId &&
      artifact.workerId === request.workerId &&
      artifact.nodeId === request.nodeId &&
      String(artifact.fence) === String(request.fence)
    )
      artifact.state = "rejected";
  }
  async claimArtifactVerification(
    request: Parameters<ArtifactStore["claimArtifactVerification"]>[0],
  ) {
    if (
      !Number.isSafeInteger(request.claimSeconds) ||
      request.claimSeconds < 1 ||
      request.claimSeconds > 300
    )
      throw new Error("Invalid verification claim duration");
    const { lease } = this.artifactOwner(request);
    const done = this.artifacts.get(request.id);
    // A retry after a lost reply finds the artifact already verified: return it unchanged.
    if (
      done?.state === "verified" &&
      done.attemptId === lease.attemptId &&
      done.workerId === request.workerId &&
      done.nodeId === request.nodeId &&
      String(done.fence) === String(request.fence) &&
      done.expectedSha256 === request.sha256 &&
      Number(done.expectedSizeBytes) === request.sizeBytes
    )
      return { ...done, claimId: request.claimId };
    const artifact = this.artifactReservation(request);
    if (artifact.claimId && (artifact.claimExpiresAt ?? 0) > this.now()) throw verificationBusy();
    artifact.claimId = request.claimId;
    artifact.claimExpiresAt = this.now() + request.claimSeconds * 1000;
    artifact.verificationAttempts++;
    return { ...artifact, claimId: request.claimId };
  }
  private activeArtifactClaim(request: VerificationRequest & { claimId: string }): MemoryArtifact {
    const artifact = this.artifactReservation(request);
    if (artifact.claimId !== request.claimId || (artifact.claimExpiresAt ?? 0) <= this.now())
      artifactConflict();
    return artifact;
  }
  async verifyArtifact(
    request: Parameters<ArtifactStore["verifyArtifact"]>[0],
  ): Promise<ArtifactRecord> {
    const artifact = this.activeArtifactClaim(request);
    if (!request.objectVersionId) artifactConflict();
    Object.assign(artifact, {
      state: "verified",
      sha256: request.sha256,
      sizeBytes: request.sizeBytes,
      objectVersionId: request.objectVersionId,
    });
    delete artifact.claimId;
    delete artifact.claimExpiresAt;
    return { ...artifact };
  }
  async rejectArtifactVerification(
    request: Parameters<ArtifactStore["rejectArtifactVerification"]>[0],
  ): Promise<void> {
    const artifact = this.activeArtifactClaim(request);
    artifact.state = "rejected";
    artifact.quarantineKey = request.quarantineKey;
    delete artifact.claimId;
    delete artifact.claimExpiresAt;
  }
  async releaseArtifactVerification(
    request: Parameters<ArtifactStore["releaseArtifactVerification"]>[0],
  ): Promise<void> {
    const artifact = this.artifacts.get(request.id);
    if (artifact?.state === "reserved" && artifact.claimId === request.claimId) {
      delete artifact.claimId;
      delete artifact.claimExpiresAt;
    }
  }
}

import { CLAIM_ID_PATTERN, WORKER_UNREGISTERED } from "./store-types.js";
import type {
  PgPool,
  PgClient,
  PgQuery,
  WorkWake,
  CreateRunInput,
  RegisterWorkerInput,
  UploadRevisionInput,
  DiffInput,
  ActivateRevisionInput,
  SignalInput,
  CancelInput,
  RebindInput,
  ClaimInput,
  HeartbeatInput,
  ReportInput,
  MemoryRun,
  MemoryNode,
  MemoryLease,
  MemoryWorker,
  MemoryEvent,
  PlatformRevision,
  RunView,
  RunNodeView,
  Claim,
  ReportResult,
  WorkerCapabilities,
  RunState,
  NodeState,
  QueryResult,
} from "./store-types.js";
import { PostgresArtifactStore, verificationBusy } from "./artifact-store.js";
import type {
  ArtifactStore,
  ArtifactRecord,
  ArtifactOwner,
  VerificationRequest,
} from "./artifacts.js";
interface MemoryIdempotencyRecord {
  response: unknown;
  requestDigest: string | null;
}
interface PoolSettings {
  max?: number;
  idleTimeoutMillis?: number;
  statementTimeoutMs?: number;
  logger?: (level: string, message: string, fields?: Record<string, unknown>) => unknown;
}
interface MemoryArtifact extends ArtifactRecord {
  attemptId: string;
  verificationAttempts: number;
  quarantineKey?: string | null;
  nodeId: string;
  workerId: string;
  fence: number | string;
  claimId?: string;
  claimExpiresAt?: number;
}

function artifactConflict(): never {
  throw Object.assign(
    new Error("artifact reservation is not owned by an active fenced attempt or claim"),
    { statusCode: 409 },
  );
}

import {
  pageRunEvents,
  streamEventCursor,
  eventLimit,
  MAX_EVENT_PAGE_BYTES,
  type StoredEvent,
} from "./event-pages.js";

export function operationKey(...components: string[]): string {
  return JSON.stringify(components);
}
function requireMembership(
  project: string,
  requested: readonly string[] | undefined,
  registered: readonly string[],
): void {
  if (
    (!registered.includes("*") && !registered.includes(project)) ||
    (requested !== undefined && !requested.includes("*") && !requested.includes(project))
  )
    throw Object.assign(new Error("worker is not authorized for this project"), {
      statusCode: 403,
    });
}
