/** Fenced artifact reservations authorize and claim verification before object storage access. */
import crypto from "node:crypto";
import { Readable } from "node:stream";
import {
  CopyObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024;
export const VERIFICATION_TIMEOUT_MS = 5 * 60 * 1000;
export interface ArtifactOwner {
  projects?: readonly string[];
  workerId: string;
  nodeId: string;
  fence: number | string;
}
export interface ArtifactRecord {
  id: string;
  runId: string;
  objectKey: string;
  state: string;
  objectVersionId?: string | null;
  expectedSha256?: string;
  expectedSizeBytes?: number | string;
}
export interface VerificationRequest extends ArtifactOwner {
  id: string;
  sha256: string;
  sizeBytes: number;
}
export interface VerificationClaim extends ArtifactRecord {
  claimId: string;
}
/** Each claim/finalization is atomic and checks the live lease, attempt, worker, and reservation. */
export interface ArtifactStore {
  reserveArtifact(
    request: ArtifactOwner & {
      artifactId: string;
      objectKey: string;
      expectedSha256: string;
      expectedSizeBytes: number;
    },
  ): Promise<ArtifactRecord>;
  abandonArtifactReservation(request: ArtifactOwner & { id: string }): Promise<void>;
  claimArtifactVerification(
    request: VerificationRequest & { claimId: string; claimSeconds: number },
  ): Promise<VerificationClaim>;
  verifyArtifact(
    request: VerificationRequest & { claimId: string; objectVersionId: string },
  ): Promise<ArtifactRecord>;
  rejectArtifactVerification(
    request: VerificationRequest & { claimId: string; quarantineKey: string | null },
  ): Promise<void>;
  releaseArtifactVerification(request: VerificationRequest & { claimId: string }): Promise<void>;
}
export interface ArtifactStorage {
  uploadUrl(key: string, size: number, type: string, checksum: string): Promise<string>;
  read(
    key: string,
    signal: AbortSignal,
  ): Promise<{ body: Readable; versionId?: string; contentLength?: number }>;
  quarantine(key: string, versionId: string, target: string, signal: AbortSignal): Promise<void>;
  downloadUrl(key: string, versionId: string): Promise<string>;
}
export interface StorageConfig {
  bucket: string;
  region: string;
  endpoint?: string;
  forcePathStyle?: boolean;
}
export function s3ArtifactStorage(
  storage: StorageConfig,
  client = new S3Client(storage),
): ArtifactStorage {
  return {
    uploadUrl: (Key, ContentLength, ContentType, ChecksumSHA256) =>
      getSignedUrl(
        client,
        new PutObjectCommand({
          Bucket: storage.bucket,
          Key,
          ContentLength,
          ContentType,
          ChecksumSHA256,
        }),
        { expiresIn: 300 },
      ),
    async read(Key, signal) {
      const object = await client.send(new GetObjectCommand({ Bucket: storage.bucket, Key }), {
        abortSignal: signal,
      });
      if (!(object.Body instanceof Readable))
        throw new Error("Object storage did not return a Node byte stream");
      return {
        body: object.Body,
        versionId: object.VersionId,
        contentLength: object.ContentLength,
      };
    },
    async quarantine(key, versionId, Key, signal) {
      const source = `${encodeURIComponent(storage.bucket)}/${key.split("/").map(encodeURIComponent).join("/")}?versionId=${encodeURIComponent(versionId)}`;
      await client.send(
        new CopyObjectCommand({ Bucket: storage.bucket, Key, CopySource: source }),
        { abortSignal: signal },
      );
    },
    downloadUrl: (Key, VersionId) =>
      getSignedUrl(client, new GetObjectCommand({ Bucket: storage.bucket, Key, VersionId }), {
        expiresIn: 300,
      }),
  };
}
/**
 * Probes the bucket with HeadBucket, then requires versioning `Enabled`: verification pins the
 * object version it read and rejects unversioned uploads, so an unversioned bucket never verifies.
 */
export async function probeArtifactStorage(
  storage: StorageConfig,
  client = new S3Client({
    region: storage.region,
    ...(storage.endpoint ? { endpoint: storage.endpoint } : {}),
    forcePathStyle: storage.forcePathStyle,
  }),
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await client.send(new HeadBucketCommand({ Bucket: storage.bucket }), {
      abortSignal: AbortSignal.timeout(5000),
    });
    const versioning = await client.send(
      new GetBucketVersioningCommand({ Bucket: storage.bucket }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
    if (versioning.Status !== "Enabled")
      return {
        ok: false,
        error: `artifact bucket versioning is not enabled (status: ${versioning.Status ?? "never enabled"}); artifact verification requires S3 object versioning`,
      };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "unknown error" };
  } finally {
    client.destroy();
  }
}
function conflict(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 409 });
}
/** Derives a stable reservation UUID from its owner and Idempotency-Key, or a fresh one without a key. */
export function reservationId(owner: ArtifactOwner, idempotencyKey?: string): string {
  if (!idempotencyKey) return crypto.randomUUID();
  const hex = crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        "artifact-reservation",
        owner.workerId,
        owner.nodeId,
        String(owner.fence),
        idempotencyKey,
      ]),
    )
    .digest("hex");
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
function validate(sha256: string, sizeBytes: number): void {
  if (
    !/^[a-f0-9]{64}$/.test(sha256) ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    sizeBytes > MAX_ARTIFACT_BYTES
  )
    throw Object.assign(new Error("invalid artifact digest or size"), { statusCode: 400 });
}
/** Verifications streaming through one API process at a time; extra requests are told to retry. */
const MAX_CONCURRENT_VERIFICATIONS = 4;
export function createArtifactService({
  store,
  storage,
  objects = s3ArtifactStorage(storage),
  verificationTimeoutMs = VERIFICATION_TIMEOUT_MS,
}: {
  store: ArtifactStore;
  storage: StorageConfig;
  objects?: ArtifactStorage;
  verificationTimeoutMs?: number;
}) {
  if (
    !Number.isSafeInteger(verificationTimeoutMs) ||
    verificationTimeoutMs <= 0 ||
    verificationTimeoutMs > VERIFICATION_TIMEOUT_MS
  )
    throw new Error("Invalid artifact verification deadline");
  let verifying = 0;
  async function verifyOne(request: VerificationRequest) {
    validate(request.sha256, request.sizeBytes);
    const claimId = crypto.randomUUID();
    const claimed = { ...request, claimId };
    const artifact = await store.claimArtifactVerification({
      ...claimed,
      claimSeconds: Math.ceil(verificationTimeoutMs / 1000),
    });
    // A retry after a lost reply finds the artifact already verified.
    if (artifact.state === "verified") return artifact;
    const controller = new AbortController();
    let body: Readable | undefined;
    let terminal = false;
    let timedOut = false;
    let primaryError: unknown;
    const deadline = setTimeout(() => {
      timedOut = true;
      controller.abort();
      body?.destroy();
    }, verificationTimeoutMs);
    deadline.unref();
    try {
      const object = await objects.read(artifact.objectKey, controller.signal);
      body = object.body;
      if (controller.signal.aborted) throw conflict("artifact verification deadline exceeded");
      const hash = crypto.createHash("sha256");
      let actualSize = 0;
      let oversized =
        object.contentLength !== undefined && object.contentLength > request.sizeBytes;
      if (!oversized) {
        for await (const chunk of body) {
          if (!(chunk instanceof Uint8Array))
            throw new Error("Object storage returned non-byte data");
          actualSize += chunk.byteLength;
          if (actualSize > request.sizeBytes || actualSize > MAX_ARTIFACT_BYTES) {
            oversized = true;
            break;
          }
          hash.update(chunk);
          if (controller.signal.aborted) throw conflict("artifact verification deadline exceeded");
        }
      }
      if (oversized) {
        controller.abort();
        body.destroy();
        await store.rejectArtifactVerification({ ...claimed, quarantineKey: null });
        terminal = true;
        throw conflict("uploaded artifact exceeds its reserved size");
      }
      if (controller.signal.aborted) throw conflict("artifact verification deadline exceeded");
      if (
        actualSize !== request.sizeBytes ||
        hash.digest("hex") !== request.sha256 ||
        !object.versionId
      ) {
        let quarantineKey: string | null = null;
        if (object.versionId) {
          quarantineKey = `quarantine/${artifact.id}/${claimId}`;
          await objects.quarantine(
            artifact.objectKey,
            object.versionId,
            quarantineKey,
            controller.signal,
          );
        }
        await store.rejectArtifactVerification({ ...claimed, quarantineKey });
        terminal = true;
        throw conflict("uploaded artifact checksum, size, or immutable version is invalid");
      }
      const verified = await store.verifyArtifact({
        ...claimed,
        objectVersionId: object.versionId,
      });
      terminal = true;
      return verified;
    } catch (error) {
      primaryError =
        timedOut && !terminal
          ? conflict("artifact verification deadline exceeded")
          : error instanceof Error
            ? error
            : new Error("Artifact verification failed", { cause: error });
      throw primaryError;
    } finally {
      clearTimeout(deadline);
      controller.abort();
      body?.destroy();
      if (!terminal) {
        try {
          await store.releaseArtifactVerification(claimed);
        } catch {
          if (primaryError instanceof Error) Object.assign(primaryError, { cleanupFailed: true });
        }
      }
    }
  }
  return {
    async reserve({
      idempotencyKey,
      ...request
    }: ArtifactOwner & {
      sha256: string;
      sizeBytes: number;
      contentType?: string;
      idempotencyKey?: string;
    }) {
      validate(request.sha256, request.sizeBytes);
      // A retried key maps to the same (workerId, nodeId, fence, key) reservation.
      const artifactId = reservationId(request, idempotencyKey);
      const objectKey = `reservations/${artifactId}/${request.sha256}`;
      const artifact = await store.reserveArtifact({
        ...request,
        artifactId,
        objectKey,
        expectedSha256: request.sha256,
        expectedSizeBytes: request.sizeBytes,
      });
      try {
        const uploadUrl = await objects.uploadUrl(
          objectKey,
          request.sizeBytes,
          request.contentType ?? "application/octet-stream",
          Buffer.from(request.sha256, "hex").toString("base64"),
        );
        return { ...artifact, objectKey, uploadUrl, expiresInSeconds: 300 };
      } catch (error) {
        // A keyed retry maps to this reservation, so only an unkeyed one is abandoned.
        if (!idempotencyKey)
          try {
            await store.abandonArtifactReservation({ ...request, id: artifactId });
          } catch {
            if (error instanceof Error) Object.assign(error, { cleanupFailed: true });
          }
        throw error;
      }
    },
    async verify(request: VerificationRequest) {
      if (verifying >= MAX_CONCURRENT_VERIFICATIONS)
        throw Object.assign(new Error("too many artifact verifications in progress"), {
          statusCode: 503,
        });
      verifying += 1;
      try {
        return await verifyOne(request);
      } finally {
        verifying -= 1;
      }
    },
    async download({ artifact }: { artifact: ArtifactRecord }) {
      if (artifact.state !== "verified" || !artifact.objectVersionId)
        throw conflict("artifact is not verified with an immutable version");
      return {
        downloadUrl: await objects.downloadUrl(artifact.objectKey, artifact.objectVersionId),
        expiresInSeconds: 300,
      };
    },
  };
}
