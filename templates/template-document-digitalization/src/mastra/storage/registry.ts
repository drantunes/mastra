import { randomUUID } from 'node:crypto';
import type { DocumentEvidence, ExtractionResult, FileRevision, JsonObject } from '../../core/contracts.ts';
import type { DeferredSourceIssueCode } from '../../core/issues.ts';
import { SqlDocumentReviewStore, type DocumentReviewStore } from './review.ts';
import type { SqlSession } from './sql.ts';

export type RevisionStatus =
  | 'discovered'
  | 'dispatching'
  | 'processing'
  | 'duplicate'
  | 'failed'
  | 'extracted'
  | 'validation_pending'
  | 'review'
  | 'validated'
  | 'exporting'
  | 'completed'
  | 'rejected'
  | 'held';

export interface RevisionIdentity {
  readonly pipelineId: string;
  readonly sourceId: string;
  readonly fileId: string;
  readonly sourceRevision: string;
  readonly schemaVersion: string;
}

export interface RevisionClaimInput extends RevisionIdentity {
  readonly runId: string;
  readonly ownerToken: string;
  readonly leaseExpiresAt: string;
}

export interface RevisionClaim extends RevisionClaimInput {
  readonly id: string;
  readonly attempts: number;
  readonly status: RevisionStatus;
  readonly leaseVersion: number;
  readonly workerVersion: number;
  readonly holdsCapacity: number;
  readonly reviewEnabled: number;
  readonly canonicalRevisionId: string | null;
  readonly issueCode: string | null;
}

interface ReconciliationClaim extends RevisionClaim {
  readonly sourceRetryPriority: number;
}

export type WorkerFence = Pick<RevisionClaim, 'id' | 'runId' | 'leaseVersion' | 'workerVersion'>;

export interface ExtractionAttempt {
  readonly providerId: string;
  readonly providerJobId: string | null;
  readonly status: 'intent' | 'completed' | 'held' | 'failed';
  readonly values: JsonObject | null;
  readonly evidence: DocumentEvidence | null;
  readonly usage: NonNullable<ExtractionResult['usage']> | null;
}

export interface DeliveryReceipt {
  readonly revisionId: string;
  readonly destinationId: string;
  readonly status: 'pending' | 'confirmed';
  readonly attempts: number;
  readonly destinationReference: string | null;
}

interface ScanCheckpoint {
  lastScan: string;
  lastFullScan: string;
}

export interface DocumentRegistry extends DocumentReviewStore {
  getCheckpoint(scope: string): Promise<ScanCheckpoint | undefined>;
  saveCheckpoint(scope: string, checkpoint: ScanCheckpoint): Promise<void>;
  unseenRevisions(profile: RevisionProfile, revisions: readonly FileRevision[]): Promise<FileRevision[]>;
  claimRevision(input: RevisionClaimInput): Promise<{ claim: RevisionClaim; acquired: boolean }>;
  findRevision(identity: RevisionIdentity): Promise<RevisionClaim | undefined>;
  getRevision(id: string): Promise<RevisionClaim | undefined>;
  reserveDispatch(
    input: RevisionClaimInput,
    limit: number,
    nextSourceRetry?: WorkerFence,
  ): Promise<RevisionClaim | undefined>;
  listForReconciliation(profile: RevisionProfile, now: string): Promise<ReconciliationClaim[]>;
  reserveRecovery(
    claim: RevisionClaim,
    now: string,
    leaseExpiresAt: string,
    limit: number,
    sourceRetry?: boolean,
  ): Promise<RevisionClaim | undefined>;
  authorizeStart(
    id: string,
    runId: string,
    leaseVersion: number,
    now: string,
    leaseExpiresAt: string,
  ): Promise<boolean>;
  reserveReconciliation(claim: RevisionClaim, now: string, leaseExpiresAt: string): Promise<RevisionClaim | undefined>;
  beginWork(id: string, runId: string): Promise<RevisionClaim | undefined>;
  fenceDeferredProcessing(claim: WorkerFence): Promise<boolean>;
  deferSourceRead(claim: WorkerFence, now: string, code: DeferredSourceIssueCode): Promise<boolean>;
  releaseCapacity(claim: RevisionClaim): Promise<void>;
  claimContent(claim: RevisionClaim, contentHash: string): Promise<'canonical' | 'duplicate' | 'stale'>;
  getAttempt(revisionId: string): Promise<ExtractionAttempt | undefined>;
  beginAttempt(claim: WorkerFence, providerId: string): Promise<boolean>;
  requeueUnsubmitted(claim: WorkerFence, now: string): Promise<boolean>;
  recordJobId(claim: WorkerFence, jobId: string): Promise<boolean>;
  finishWork(claim: WorkerFence, outcome: ExtractionOutcome, expectedStatus?: 'processing' | 'held'): Promise<boolean>;
  closeTerminalRun(claim: RevisionClaim): Promise<void>;
  reserveReceipt(revisionId: string, destinationId: string): Promise<{ receipt: DeliveryReceipt; acquired: boolean }>;
  findReceipt(revisionId: string, destinationId: string): Promise<DeliveryReceipt | undefined>;
  confirmReceipt(
    revisionId: string,
    destinationId: string,
    destinationReference: string,
  ): Promise<DeliveryReceipt | undefined>;
}

type ExtractionOutcome = { result: ExtractionResult } | { issueCode: string; hold: boolean };
type RevisionProfile = Pick<RevisionIdentity, 'pipelineId' | 'sourceId' | 'schemaVersion'>;

const revisionColumns = `id, pipeline_id AS "pipelineId", source_id AS "sourceId", file_id AS "fileId",
  source_revision AS "sourceRevision", schema_version AS "schemaVersion", run_id AS "runId",
  owner_token AS "ownerToken", lease_expires_at AS "leaseExpiresAt", attempts, status,
  lease_version AS "leaseVersion", worker_version AS "workerVersion",
  holds_capacity AS "holdsCapacity", review_enabled AS "reviewEnabled",
  canonical_revision_id AS "canonicalRevisionId", issue_code AS "issueCode"`;

const receiptColumns = `revision_id AS "revisionId", destination_id AS "destinationId", status, attempts,
  destination_reference AS "destinationReference"`;

export class SqlDocumentRegistry extends SqlDocumentReviewStore implements DocumentRegistry {
  async getCheckpoint(scope: string) {
    const [row] = await this.sql.query<ScanCheckpoint>(
      `SELECT last_scan AS "lastScan", last_full_scan AS "lastFullScan" FROM document_scan_checkpoints WHERE scope = $1`,
      [scope],
    );
    return row;
  }

  async saveCheckpoint(scope: string, checkpoint: ScanCheckpoint) {
    // Manual and scheduled scans can finish out of order. Preserve both high-water marks.
    await this.sql.query(
      `INSERT INTO document_scan_checkpoints (scope, last_scan, last_full_scan) VALUES ($1, $2, $3)
       ON CONFLICT (scope) DO UPDATE SET
         last_scan = CASE WHEN excluded.last_scan > document_scan_checkpoints.last_scan
           THEN excluded.last_scan ELSE document_scan_checkpoints.last_scan END,
         last_full_scan = CASE WHEN excluded.last_full_scan > document_scan_checkpoints.last_full_scan
           THEN excluded.last_full_scan ELSE document_scan_checkpoints.last_full_scan END`,
      [scope, checkpoint.lastScan, checkpoint.lastFullScan],
    );
  }

  async unseenRevisions(profile: RevisionProfile, revisions: readonly FileRevision[]) {
    const unseen: FileRevision[] = [];
    // Bound parameter counts for SQLite and return only page offsets, in source order.
    const batchSize = 250;
    for (let start = 0; start < revisions.length; start += batchSize) {
      const batch = revisions.slice(start, start + batchSize);
      const args = [profile.pipelineId, profile.sourceId, profile.schemaVersion];
      const values = batch.map(({ fileId, sourceRevision }, i) => {
        args.push(fileId, sourceRevision);
        return `(${i}, $${args.length - 1}, $${args.length})`;
      });
      const rows = await this.sql.query<{ idx: number }>(
        `WITH candidates(idx, file_id, source_revision) AS (VALUES ${values.join(',')})
         SELECT idx FROM candidates c WHERE NOT EXISTS (
           SELECT 1 FROM document_revisions r
           WHERE r.pipeline_id = $1 AND r.source_id = $2 AND r.schema_version = $3
             AND r.file_id = c.file_id AND r.source_revision = c.source_revision
         ) ORDER BY idx`,
        args,
      );
      for (const { idx } of rows) unseen.push(batch[idx]!);
    }
    return unseen;
  }

  async claimRevision(input: RevisionClaimInput): Promise<{ claim: RevisionClaim; acquired: boolean }> {
    const inserted = await this.insertRevision(this.sql, input, 'discovered');
    if (inserted) return { claim: inserted, acquired: true };
    const existing = await this.findRevision(input);
    if (!existing) throw new Error('The existing document revision could not be read.');
    return { claim: existing, acquired: false };
  }

  private async insertRevision(sql: SqlSession, input: RevisionClaimInput, status: 'discovered' | 'dispatching') {
    const [inserted] = await sql.query<RevisionClaim>(
      `INSERT INTO document_revisions
        (pipeline_id, source_id, file_id, source_revision, schema_version, id, run_id, owner_token, lease_expires_at, attempts, status, review_enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, $10, 1)
       ON CONFLICT (pipeline_id, source_id, file_id, source_revision, schema_version) DO NOTHING
       RETURNING ${revisionColumns}`,
      [...revisionKey(input), randomUUID(), input.runId, input.ownerToken, input.leaseExpiresAt, status],
    );
    return inserted;
  }

  async findRevision(identity: RevisionIdentity): Promise<RevisionClaim | undefined> {
    const [claim] = await this.sql.query<RevisionClaim>(
      `SELECT ${revisionColumns} FROM document_revisions
       WHERE pipeline_id = $1 AND source_id = $2 AND file_id = $3 AND source_revision = $4 AND schema_version = $5`,
      revisionKey(identity),
    );
    return claim;
  }

  async getRevision(id: string): Promise<RevisionClaim | undefined> {
    const [revision] = await this.sql.query<RevisionClaim>(
      `SELECT ${revisionColumns} FROM document_revisions WHERE id = $1`,
      [id],
    );
    return revision;
  }

  async reserveDispatch(input: RevisionClaimInput, limit: number, nextSourceRetry?: WorkerFence) {
    return this.sql.write(async tx => {
      // The unique constraint and ON CONFLICT protect against races after the batch read.
      const priority = await prioritizedSourceRetry(tx, input);
      if (!(await hasCapacity(tx, input.pipelineId, priority ? limit - 1 : limit))) return undefined;
      const inserted = await this.insertRevision(tx, input, 'dispatching');
      if (inserted && nextSourceRetry && !priority) {
        // Allocate the next source retry turn in the same transaction as a fresh admission.
        await tx.query(
          `UPDATE document_revisions SET source_retry_priority = 1
           WHERE id = $1 AND run_id = $2 AND lease_version = $3 AND worker_version = $4
             AND status = 'processing' AND holds_capacity = 0
             AND pipeline_id = $5 AND source_id = $6 AND schema_version = $7`,
          [...workerKey(nextSourceRetry), input.pipelineId, input.sourceId, input.schemaVersion],
        );
      }
      return inserted;
    });
  }

  async listForReconciliation(profile: RevisionProfile, now: string): Promise<ReconciliationClaim[]> {
    return this.sql.query<ReconciliationClaim>(
      `SELECT ${revisionColumns}, source_retry_priority AS "sourceRetryPriority" FROM document_revisions
       WHERE pipeline_id = $1 AND (
         (holds_capacity = 1 AND status IN ('duplicate', 'failed', 'extracted', 'held', 'review', 'completed', 'rejected'))
         OR (status IN ('validation_pending', 'review', 'validated', 'exporting')
           AND source_id = $3 AND schema_version = $4)
         OR (holds_capacity = 1 AND status <> 'discovered' AND (source_id <> $3 OR schema_version <> $4))
         OR (lease_expires_at <= $2 AND (status IN ('discovered', 'dispatching', 'processing')
           OR (status = 'held' AND EXISTS (
             SELECT 1 FROM document_extraction_attempts a WHERE a.revision_id = document_revisions.id
               AND a.attempt = 1 AND a.provider_job_id IS NOT NULL)))))
       ORDER BY holds_capacity DESC, lease_expires_at, id`,
      [profile.pipelineId, now, profile.sourceId, profile.schemaVersion],
    );
  }

  async reserveRecovery(claim: RevisionClaim, now: string, leaseExpiresAt: string, limit: number, sourceRetry = false) {
    return this.sql.write(async tx => {
      if (claim.status === 'discovered' || !claim.holdsCapacity) {
        const priority = sourceRetry ? await prioritizedSourceRetry(tx, claim) : undefined;
        if (!(await hasCapacity(tx, claim.pipelineId, priority && priority.id !== claim.id ? limit - 1 : limit))) {
          return undefined;
        }
      }
      const [updated] = await tx.query<RevisionClaim>(
        `UPDATE document_revisions SET status = CASE WHEN status = 'discovered' THEN 'dispatching' ELSE status END,
           lease_version = lease_version + 1, holds_capacity = 1, source_retry_priority = 0,
           owner_token = $9, lease_expires_at = $10, attempts = attempts + 1
         WHERE id = $1 AND run_id = $2 AND lease_version = $3 AND worker_version = $4 AND status = $5
           AND holds_capacity = $6 AND lease_expires_at = $7 AND lease_expires_at <= $8
           AND status IN ('discovered', 'dispatching', 'processing')
         RETURNING ${revisionColumns}`,
        [
          ...workerKey(claim),
          claim.status,
          claim.holdsCapacity,
          claim.leaseExpiresAt,
          now,
          randomUUID(),
          leaseExpiresAt,
        ],
      );
      return updated;
    });
  }

  async authorizeStart(id: string, runId: string, leaseVersion: number, now: string, leaseExpiresAt: string) {
    const [claim] = await this.sql.query<{ id: string }>(
      `UPDATE document_revisions SET lease_expires_at = $5
       WHERE id = $1 AND run_id = $2 AND lease_version = $3 AND lease_expires_at > $4 AND status = 'dispatching'
         AND holds_capacity = 1
       RETURNING id`,
      [id, runId, leaseVersion, now, leaseExpiresAt],
    );
    return Boolean(claim);
  }

  async reserveReconciliation(claim: RevisionClaim, now: string, leaseExpiresAt: string) {
    const [updated] = await this.sql.query<RevisionClaim>(
      `UPDATE document_revisions SET lease_expires_at = $6, worker_version = worker_version + 1
       WHERE id = $1 AND run_id = $2 AND lease_version = $3 AND worker_version = $4 AND status = 'held'
         AND lease_expires_at <= $5 RETURNING ${revisionColumns}`,
      [...workerKey(claim), now, leaseExpiresAt],
    );
    return updated;
  }

  async beginWork(id: string, runId: string): Promise<RevisionClaim | undefined> {
    const [claim] = await this.sql.query<RevisionClaim>(
      `UPDATE document_revisions SET status = 'processing', worker_version = worker_version + 1
       WHERE id = $1 AND run_id = $2 AND status IN ('dispatching', 'processing')
         AND holds_capacity = 1
       RETURNING ${revisionColumns}`,
      [id, runId],
    );
    return claim;
  }

  async fenceDeferredProcessing(claim: WorkerFence): Promise<boolean> {
    const [updated] = await this.sql.query<{ id: string }>(
      `UPDATE document_revisions SET worker_version = worker_version + 1 WHERE ${processingFence} RETURNING id`,
      workerKey(claim),
    );
    return Boolean(updated);
  }

  async deferSourceRead(claim: WorkerFence, now: string, code: DeferredSourceIssueCode): Promise<boolean> {
    const [updated] = await this.sql.query<{ id: string }>(
      `UPDATE document_revisions SET holds_capacity = 0, source_retry_priority = 0, lease_expires_at = $5, issue_code = $6
       WHERE ${processingFence} RETURNING id`,
      [...workerKey(claim), now, code],
    );
    return Boolean(updated);
  }

  async releaseCapacity(claim: RevisionClaim): Promise<void> {
    await this.sql.query(
      `UPDATE document_revisions SET holds_capacity = 0
       WHERE id = $1 AND run_id = $2 AND lease_version = $3 AND worker_version = $4 AND status = $5
         AND holds_capacity = 1 AND lease_expires_at = $6`,
      [...workerKey(claim), claim.status, claim.leaseExpiresAt],
    );
  }

  async claimContent(claim: RevisionClaim, contentHash: string): Promise<'canonical' | 'duplicate' | 'stale'> {
    return this.sql.write(async tx => {
      if (!(await this.isWorkerCurrent(tx, claim))) return 'stale';
      await tx.query(
        `INSERT INTO document_content_claims (pipeline_id, schema_version, content_hash, revision_id)
         VALUES ($1, $2, $3, $4) ON CONFLICT (pipeline_id, schema_version, content_hash) DO NOTHING`,
        [claim.pipelineId, claim.schemaVersion, contentHash, claim.id],
      );
      const [canonical] = await tx.query<{ id: string }>(
        `SELECT revision_id AS id FROM document_content_claims
         WHERE pipeline_id = $1 AND schema_version = $2 AND content_hash = $3`,
        [claim.pipelineId, claim.schemaVersion, contentHash],
      );
      if (!canonical) throw new Error('The canonical document revision could not be read.');
      if (canonical.id === claim.id) return 'canonical';
      await tx.query(
        `UPDATE document_revisions SET status = 'duplicate', canonical_revision_id = $5, issue_code = NULL WHERE ${processingFence}`,
        [...workerKey(claim), canonical.id],
      );
      return 'duplicate';
    });
  }

  async getAttempt(revisionId: string): Promise<ExtractionAttempt | undefined> {
    const [row] = await this.sql.query<
      Pick<ExtractionAttempt, 'providerId' | 'providerJobId' | 'status'> & {
        values: string | null;
        evidence: string | null;
        usage: string | null;
      }
    >(
      `SELECT provider_id AS "providerId", provider_job_id AS "providerJobId", status,
         values_json AS "values", evidence_json AS evidence, usage_json AS usage
       FROM document_extraction_attempts WHERE revision_id = $1 AND attempt = 1`,
      [revisionId],
    );
    return (
      row && {
        ...row,
        values: row.values === null ? null : JSON.parse(row.values),
        evidence: row.evidence === null ? null : JSON.parse(row.evidence),
        usage: row.usage === null ? null : JSON.parse(row.usage),
      }
    );
  }

  async beginAttempt(claim: WorkerFence, providerId: string): Promise<boolean> {
    return this.sql.write(async tx => {
      if (!(await this.isWorkerCurrent(tx, claim))) return false;
      const [intent] = await tx.query<{ revision_id: string }>(
        `INSERT INTO document_extraction_attempts (revision_id, attempt, provider_id, status)
         VALUES ($1, 1, $2, 'intent') ON CONFLICT (revision_id, attempt) DO NOTHING RETURNING revision_id`,
        [claim.id, providerId],
      );
      return Boolean(intent);
    });
  }

  async requeueUnsubmitted(claim: WorkerFence, now: string): Promise<boolean> {
    return this.sql.write(async tx => {
      if (!(await this.isWorkerCurrent(tx, claim))) return false;
      const [intent] = await tx.query<{ revision_id: string }>(
        `DELETE FROM document_extraction_attempts
         WHERE revision_id = $1 AND attempt = 1 AND status = 'intent' AND provider_job_id IS NULL RETURNING revision_id`,
        [claim.id],
      );
      if (!intent) return false;
      // A canceled native run is terminal. Keep the revision and its content claim for a fresh dispatch.
      const [updated] = await tx.query<{ id: string }>(
        `UPDATE document_revisions SET status = 'discovered', holds_capacity = 0, lease_expires_at = $5,
          run_id = $6, worker_version = 0, issue_code = NULL WHERE ${processingFence} RETURNING id`,
        [...workerKey(claim), now, randomUUID()],
      );
      if (!updated) throw new Error('Could not requeue the unsubmitted revision.');
      return true;
    });
  }

  async recordJobId(claim: WorkerFence, jobId: string): Promise<boolean> {
    return this.sql.write(async tx => {
      if (!(await this.isWorkerCurrent(tx, claim))) return false;
      const [updated] = await tx.query<{ revision_id: string }>(
        `UPDATE document_extraction_attempts SET provider_job_id = $2
         WHERE revision_id = $1 AND attempt = 1 AND status = 'intent'
           AND (provider_job_id IS NULL OR provider_job_id = $2) RETURNING revision_id`,
        [claim.id, jobId],
      );
      return Boolean(updated);
    });
  }

  async finishWork(
    claim: WorkerFence,
    outcome: ExtractionOutcome,
    expectedStatus: 'processing' | 'held' = 'processing',
  ): Promise<boolean> {
    return this.sql.write(async tx => {
      const status = 'result' in outcome ? 'validation_pending' : outcome.hold ? 'held' : 'failed';
      const [updated] = await tx.query<{ id: string }>(
        `UPDATE document_revisions SET status = CASE
           WHEN $5 = 'validation_pending' AND status = 'held' AND review_enabled = 0 THEN 'extracted' ELSE $5 END,
           issue_code = $6
         WHERE id = $1 AND run_id = $2 AND lease_version = $3 AND worker_version = $4 AND status = $7
           AND (status = 'held' OR holds_capacity = 1) RETURNING id`,
        [...workerKey(claim), status, 'result' in outcome ? null : outcome.issueCode, expectedStatus],
      );
      if (!updated) return false;
      if ('result' in outcome) {
        const { values, evidence, providerJobId, usage } = outcome.result;
        const [attempt] = await tx.query<{ revision_id: string }>(
          `UPDATE document_extraction_attempts SET status = 'completed', provider_job_id = COALESCE(provider_job_id, $2),
             values_json = $3, evidence_json = $4, usage_json = $5
           WHERE revision_id = $1 AND attempt = 1 AND status IN ('intent', 'held')
             AND (provider_job_id IS NULL OR CAST($2 AS TEXT) IS NULL OR provider_job_id = $2) RETURNING revision_id`,
          [
            claim.id,
            providerJobId ?? null,
            JSON.stringify(values),
            JSON.stringify(evidence),
            usage ? JSON.stringify(usage) : null,
          ],
        );
        if (!attempt) throw new Error('Could not confirm the extraction result.');
      } else {
        await tx.query(
          `UPDATE document_extraction_attempts SET status = $2
           WHERE revision_id = $1 AND attempt = 1 AND status IN ('intent', 'held')`,
          [claim.id, status],
        );
      }
      return true;
    });
  }

  async closeTerminalRun(claim: RevisionClaim): Promise<void> {
    await this.sql.write(async tx => {
      const [updated] = await tx.query<{ status: RevisionStatus }>(
        `UPDATE document_revisions SET issue_code = 'workflow_ended', holds_capacity = 0,
           status = CASE WHEN EXISTS (SELECT 1 FROM document_extraction_attempts a
              WHERE a.revision_id = document_revisions.id AND a.attempt = 1 AND a.status = 'intent')
             THEN 'held' ELSE 'failed' END
         WHERE id = $1 AND run_id = $2 AND lease_version = $3 AND worker_version = $4
           AND status = $5 AND lease_expires_at = $6 RETURNING status`,
        [...workerKey(claim), claim.status, claim.leaseExpiresAt],
      );
      if (updated?.status === 'held') {
        await tx.query(
          `UPDATE document_extraction_attempts SET status = 'held'
           WHERE revision_id = $1 AND attempt = 1 AND status = 'intent'`,
          [claim.id],
        );
      }
    });
  }

  private async isWorkerCurrent(tx: SqlSession, claim: WorkerFence): Promise<boolean> {
    // Lock the fenced row until the associated attempt or content write commits.
    const [row] = await tx.query<{ id: string }>(
      `UPDATE document_revisions SET worker_version = worker_version WHERE ${processingFence} RETURNING id`,
      workerKey(claim),
    );
    return Boolean(row);
  }

  async reserveReceipt(
    revisionId: string,
    destinationId: string,
  ): Promise<{ receipt: DeliveryReceipt; acquired: boolean }> {
    const [inserted] = await this.sql.query<DeliveryReceipt>(
      `INSERT INTO document_delivery_receipts (revision_id, destination_id, status, attempts)
       SELECT id, $2, 'pending', 1 FROM document_revisions WHERE id = $1
       ON CONFLICT (revision_id, destination_id) DO NOTHING
       RETURNING ${receiptColumns}`,
      [revisionId, destinationId],
    );
    if (inserted) return { receipt: inserted, acquired: true };

    const existing = await this.findReceipt(revisionId, destinationId);
    if (!existing) throw new Error('A delivery receipt requires an existing document revision.');
    return { receipt: existing, acquired: false };
  }

  async findReceipt(revisionId: string, destinationId: string): Promise<DeliveryReceipt | undefined> {
    const [receipt] = await this.sql.query<DeliveryReceipt>(
      `SELECT ${receiptColumns} FROM document_delivery_receipts WHERE revision_id = $1 AND destination_id = $2`,
      [revisionId, destinationId],
    );
    return receipt;
  }

  async confirmReceipt(
    revisionId: string,
    destinationId: string,
    destinationReference: string,
  ): Promise<DeliveryReceipt | undefined> {
    const [confirmed] = await this.sql.query<DeliveryReceipt>(
      `UPDATE document_delivery_receipts SET status = 'confirmed', destination_reference = $3
       WHERE revision_id = $1 AND destination_id = $2 AND status = 'pending'
       RETURNING ${receiptColumns}`,
      [revisionId, destinationId, destinationReference],
    );
    if (confirmed) return confirmed;

    const existing = await this.findReceipt(revisionId, destinationId);
    if (existing?.status === 'confirmed' && existing.destinationReference === destinationReference) return existing;
    return undefined;
  }
}

function revisionKey({ pipelineId, sourceId, fileId, sourceRevision, schemaVersion }: RevisionIdentity): string[] {
  return [pipelineId, sourceId, fileId, sourceRevision, schemaVersion];
}

const processingFence =
  "id = $1 AND run_id = $2 AND lease_version = $3 AND worker_version = $4 AND status = 'processing' AND holds_capacity = 1";

function workerKey({ id, runId, leaseVersion, workerVersion }: WorkerFence) {
  return [id, runId, leaseVersion, workerVersion];
}

async function prioritizedSourceRetry(sql: SqlSession, { pipelineId, sourceId, schemaVersion }: RevisionProfile) {
  const [priority] = await sql.query<{ id: string }>(
    `SELECT id FROM document_revisions WHERE pipeline_id = $1 AND source_id = $2 AND schema_version = $3
      AND source_retry_priority = 1 AND status = 'processing' AND holds_capacity = 0`,
    [pipelineId, sourceId, schemaVersion],
  );
  return priority;
}

async function hasCapacity(tx: SqlSession, pipelineId: string, limit: number): Promise<boolean> {
  if (limit < 1) return false;
  const [full] = await tx.query<{ id: string }>(
    `SELECT id FROM document_revisions WHERE pipeline_id = $1 AND status <> 'discovered' AND holds_capacity = 1
     LIMIT 1 OFFSET $2`,
    [pipelineId, limit - 1],
  );
  return !full;
}
