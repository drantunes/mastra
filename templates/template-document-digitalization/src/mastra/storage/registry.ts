import { randomUUID } from 'node:crypto';
import type { SqlSession } from './sql.ts';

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
  readonly status: 'discovered';
}

export interface DeliveryReceipt {
  readonly revisionId: string;
  readonly destinationId: string;
  readonly status: 'pending' | 'confirmed';
  readonly attempts: number;
  readonly destinationReference: string | null;
}

export interface DocumentRegistry {
  claimRevision(input: RevisionClaimInput): Promise<{ claim: RevisionClaim; acquired: boolean }>;
  findRevision(identity: RevisionIdentity): Promise<RevisionClaim | undefined>;
  reserveReceipt(revisionId: string, destinationId: string): Promise<{ receipt: DeliveryReceipt; acquired: boolean }>;
  findReceipt(revisionId: string, destinationId: string): Promise<DeliveryReceipt | undefined>;
  confirmReceipt(
    revisionId: string,
    destinationId: string,
    destinationReference: string,
  ): Promise<DeliveryReceipt | undefined>;
}

const revisionColumns = `id, pipeline_id AS "pipelineId", source_id AS "sourceId", file_id AS "fileId",
  source_revision AS "sourceRevision", schema_version AS "schemaVersion", run_id AS "runId",
  owner_token AS "ownerToken", lease_expires_at AS "leaseExpiresAt", attempts, status`;

const receiptColumns = `revision_id AS "revisionId", destination_id AS "destinationId", status, attempts,
  destination_reference AS "destinationReference"`;

export class SqlDocumentRegistry implements DocumentRegistry {
  private readonly sql: SqlSession;

  constructor(sql: SqlSession) {
    this.sql = sql;
  }

  async claimRevision(input: RevisionClaimInput): Promise<{ claim: RevisionClaim; acquired: boolean }> {
    const [inserted] = await this.sql.query<RevisionClaim>(
      `INSERT INTO document_revisions
        (pipeline_id, source_id, file_id, source_revision, schema_version, id, run_id, owner_token, lease_expires_at, attempts, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, 'discovered')
       ON CONFLICT (pipeline_id, source_id, file_id, source_revision, schema_version) DO NOTHING
       RETURNING ${revisionColumns}`,
      [...revisionKey(input), randomUUID(), input.runId, input.ownerToken, input.leaseExpiresAt],
    );
    if (inserted) return { claim: inserted, acquired: true };

    const existing = await this.findRevision(input);
    if (!existing) throw new Error('The existing document revision could not be read.');
    return { claim: existing, acquired: false };
  }

  async findRevision(identity: RevisionIdentity): Promise<RevisionClaim | undefined> {
    const [claim] = await this.sql.query<RevisionClaim>(
      `SELECT ${revisionColumns} FROM document_revisions
       WHERE pipeline_id = $1 AND source_id = $2 AND file_id = $3 AND source_revision = $4 AND schema_version = $5`,
      revisionKey(identity),
    );
    return claim;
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
