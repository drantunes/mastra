import { randomUUID } from 'node:crypto';
import type { JsonObject, JsonValue, ValidationIssue } from '../../core/contracts.ts';
import type { RevisionClaim } from './registry.ts';
import type { RegistryDatabase, SqlSession } from './sql.ts';

export interface ReviewRecord {
  readonly version: number;
  readonly values: JsonObject;
  readonly issues: readonly ValidationIssue[];
  readonly destinationId: string | null;
}

export interface ReviewCorrection {
  readonly path: string;
  readonly value: JsonValue;
}

export type ReviewAction =
  | { readonly action: 'correct'; readonly corrections: readonly ReviewCorrection[] }
  | { readonly action: 'acknowledge' | 'reject' };

export interface ReviewDecision {
  readonly version: number;
  readonly operatorId: string;
  readonly action: ReviewAction['action'];
  readonly correctedPaths: readonly string[];
  readonly issueCode?: 'validation_unavailable';
  readonly decidedAt: string;
}
export interface ReviewBinding {
  readonly revisionId: string;
  readonly runId: string;
  readonly version: number;
}

type DecisionIdentity = ReviewBinding & {
  readonly id: string;
  readonly operatorId: string;
  readonly decidedAt: string;
};
export type StagedDecision = DecisionIdentity & ReviewAction;

export type ReviewTransition =
  | { status: 'review'; values: JsonObject; issues: readonly ValidationIssue[]; issueCode?: 'validation_unavailable' }
  | { status: 'rejected'; values: JsonObject; issues: readonly ValidationIssue[] }
  | { status: 'validated'; values: JsonObject; issues: readonly ValidationIssue[]; destinationId: string };

export interface DocumentReviewStore {
  reviewVersions(runIds: string[]): Promise<Map<string, number>>;
  getReview(revisionId: string): Promise<ReviewRecord | undefined>;
  listReviewDecisions(revisionId: string): Promise<ReviewDecision[]>;
  getStagedDecision(revisionId: string): Promise<StagedDecision | undefined>;
  stageDecision(binding: ReviewBinding, operatorId: string, input: ReviewAction): Promise<string | undefined>;
  saveInitialReview(revision: RevisionClaim, transition: ReviewTransition): Promise<boolean>;
  flagReviewReconciliation(revision: RevisionClaim): Promise<void>;
  applyStagedDecision(decision: StagedDecision, transition: ReviewTransition): Promise<boolean>;
  beginDelivery(revision: RevisionClaim, destinationId: string): Promise<boolean>;
  deferDelivery(revision: RevisionClaim, destinationId: string, code: string): Promise<void>;
  completeDelivery(revision: RevisionClaim, destinationId: string, reference: string): Promise<boolean>;
}

export class SqlDocumentReviewStore implements DocumentReviewStore {
  protected readonly sql: RegistryDatabase;

  constructor(sql: RegistryDatabase) {
    this.sql = sql;
  }

  async reviewVersions(runIds: string[]) {
    const versions = new Map<string, number>();
    for (let offset = 0; offset < runIds.length; offset += 500) {
      const ids = runIds.slice(offset, offset + 500);
      const rows = await this.sql.query<{ runId: string; version: number }>(
        `SELECT r.run_id AS "runId", d.review_version AS version
         FROM document_revisions r JOIN document_review_records d ON r.id = d.revision_id
         WHERE r.status = 'review' AND r.run_id IN (${ids.map((_, i) => '$' + (i + 1)).join(', ')})`,
        ids,
      );
      for (const row of rows) versions.set(row.runId, row.version);
    }
    return versions;
  }

  async getReview(revisionId: string): Promise<ReviewRecord | undefined> {
    const [row] = await this.sql.query<{
      version: number;
      values: string;
      issues: string;
      destinationId: string | null;
    }>(
      `SELECT review_version AS version, values_json AS "values", issues_json AS issues, destination_id AS "destinationId"
       FROM document_review_records WHERE revision_id = $1`,
      [revisionId],
    );
    return row && { ...row, values: JSON.parse(row.values), issues: JSON.parse(row.issues) };
  }

  async listReviewDecisions(revisionId: string): Promise<ReviewDecision[]> {
    const rows = await this.sql.query<
      Omit<ReviewDecision, 'correctedPaths' | 'issueCode'> & { paths: string | null; issueCode: string | null }
    >(
      `SELECT review_version AS version, reviewer_id AS "operatorId", action,
         corrections_json AS paths, decided_at AS "decidedAt", issue_code AS "issueCode"
       FROM document_review_decisions WHERE revision_id = $1 ORDER BY review_version`,
      [revisionId],
    );
    return rows.map(({ paths, issueCode, ...row }) => {
      const stored: unknown = paths === null ? null : JSON.parse(paths);
      const correctedPaths = Array.isArray(stored)
        ? stored.filter((path): path is string => typeof path === 'string')
        : [];
      return { ...row, correctedPaths, ...(issueCode === 'validation_unavailable' && { issueCode }) };
    });
  }

  async getStagedDecision(revisionId: string): Promise<StagedDecision | undefined> {
    const [row] = await this.sql.query<DecisionIdentity & { action: ReviewAction['action']; corrections: string }>(
      `SELECT id, revision_id AS "revisionId", run_id AS "runId", review_version AS version,
         reviewer_id AS "operatorId", action, corrections_json AS corrections, decided_at AS "decidedAt"
       FROM document_staged_decisions WHERE revision_id = $1`,
      [revisionId],
    );
    if (!row) return undefined;
    const { corrections, ...decision } = row;
    return decision.action === 'correct'
      ? { ...decision, action: 'correct', corrections: JSON.parse(corrections) }
      : { ...decision, action: decision.action };
  }

  async stageDecision(binding: ReviewBinding, operatorId: string, input: ReviewAction) {
    return this.sql.write(async tx => {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO document_staged_decisions
         (revision_id, run_id, review_version, id, reviewer_id, action, corrections_json, decided_at)
       SELECT r.id, r.run_id, d.review_version, $4, $5, $6, $7, $8
       FROM document_revisions r JOIN document_review_records d ON r.id = d.revision_id
       WHERE r.id = $1 AND r.run_id = $2 AND d.review_version = $3 AND r.status = 'review'
       ON CONFLICT (revision_id) DO NOTHING RETURNING id`,
        [
          binding.revisionId,
          binding.runId,
          binding.version,
          randomUUID(),
          operatorId,
          input.action,
          input.action === 'correct' ? JSON.stringify(input.corrections) : null,
          new Date().toISOString(),
        ],
      );
      return row?.id;
    });
  }

  async saveInitialReview(revision: RevisionClaim, transition: ReviewTransition) {
    return this.sql.write(async tx => {
      const issueCode = transition.status === 'review' ? (transition.issueCode ?? null) : null;
      const [updated] = await tx.query<{ id: string }>(
        `UPDATE document_revisions SET status = $3, issue_code = $4
         WHERE id = $1 AND run_id = $2 AND status = 'validation_pending' RETURNING id`,
        [revision.id, revision.runId, transition.status, issueCode],
      );
      if (!updated) return false;
      await tx.query(
        `INSERT INTO document_review_records (revision_id, review_version, values_json, issues_json, destination_id)
         VALUES ($1, 0, $2, $3, $4)`,
        [revision.id, ...reviewFields(transition)],
      );
      await reserveValidatedReceipt(tx, revision.id, transition);
      return true;
    });
  }

  async flagReviewReconciliation(revision: RevisionClaim) {
    await this.sql.query(
      `UPDATE document_revisions SET issue_code = 'workflow_reconciliation_required'
       WHERE id = $1 AND run_id = $2 AND worker_version = $3 AND status = $4
         AND status IN ('validation_pending', 'review', 'validated', 'exporting')`,
      [revision.id, revision.runId, revision.workerVersion, revision.status],
    );
  }

  async applyStagedDecision(decision: StagedDecision, transition: ReviewTransition) {
    return this.sql.write(async tx => {
      const { id, revisionId, runId, version, operatorId, action, decidedAt } = decision;
      const issueCode = transition.status === 'review' ? (transition.issueCode ?? null) : null;
      const [consumed] = await tx.query<{ id: string }>(
        `DELETE FROM document_staged_decisions
         WHERE id = $1 AND revision_id = $2 AND run_id = $3 AND review_version = $4 AND reviewer_id = $5
         RETURNING id`,
        [id, revisionId, runId, version, operatorId],
      );
      if (!consumed) return false;
      const [updated] = await tx.query<{ id: string }>(
        `UPDATE document_revisions SET status = $3, issue_code = $4
         WHERE id = $1 AND run_id = $2 AND status = 'review' RETURNING id`,
        [revisionId, runId, transition.status, issueCode],
      );
      const [review] = await tx.query<{ revision_id: string }>(
        `UPDATE document_review_records
         SET review_version = review_version + 1, values_json = $3, issues_json = $4, destination_id = $5
         WHERE revision_id = $1 AND review_version = $2 RETURNING revision_id`,
        [revisionId, version, ...reviewFields(transition)],
      );
      if (!updated || !review) throw new Error('Review transition lost its stored version.');
      await tx.query(
        `INSERT INTO document_review_decisions
         (revision_id, review_version, reviewer_id, action, corrections_json, decided_at, issue_code)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          revisionId,
          version,
          operatorId,
          action,
          action === 'correct' && !issueCode ? JSON.stringify(decision.corrections.map(({ path }) => path)) : null,
          decidedAt,
          issueCode,
        ],
      );
      await reserveValidatedReceipt(tx, revisionId, transition);
      return true;
    });
  }

  async beginDelivery(revision: RevisionClaim, destinationId: string) {
    return this.sql.write(async tx => {
      const [row] = await tx.query<{ id: string }>(
        `UPDATE document_revisions SET status = 'exporting', issue_code = NULL
         WHERE id = $1 AND run_id = $2 AND status IN ('validated', 'exporting')
           AND EXISTS (SELECT 1 FROM document_review_records
             WHERE revision_id = $1 AND destination_id = $3) RETURNING id`,
        [revision.id, revision.runId, destinationId],
      );
      if (!row) return false;
      const [pending] = await tx.query<{ revision_id: string }>(
        `UPDATE document_delivery_receipts SET attempts = CASE
           WHEN $3 = 'exporting' THEN attempts + 1 ELSE attempts END
         WHERE revision_id = $1 AND destination_id = $2 AND status = 'pending' RETURNING revision_id`,
        [revision.id, destinationId, revision.status],
      );
      if (!pending) throw new Error('Validated revision requires its pending receipt.');
      return true;
    });
  }

  async deferDelivery(revision: RevisionClaim, destinationId: string, code: string) {
    await this.sql.query(
      `UPDATE document_revisions SET issue_code = $4
       WHERE id = $1 AND run_id = $2 AND status = 'exporting' AND EXISTS (
         SELECT 1 FROM document_delivery_receipts WHERE revision_id = $1 AND destination_id = $3 AND status = 'pending')`,
      [revision.id, revision.runId, destinationId, code],
    );
  }

  async completeDelivery(revision: RevisionClaim, destinationId: string, reference: string) {
    return this.sql.write(async tx => {
      const [row] = await tx.query<{ id: string }>(
        `UPDATE document_revisions SET status = 'completed', issue_code = NULL
         WHERE id = $1 AND run_id = $2 AND status = 'exporting'
           AND EXISTS (SELECT 1 FROM document_review_records
             WHERE revision_id = $1 AND destination_id = $3) RETURNING id`,
        [revision.id, revision.runId, destinationId],
      );
      if (!row) return false;
      const [confirmed] = await tx.query<{ revision_id: string }>(
        `UPDATE document_delivery_receipts SET status = 'confirmed', destination_reference = $3
         WHERE revision_id = $1 AND destination_id = $2 AND status = 'pending' RETURNING revision_id`,
        [revision.id, destinationId, reference],
      );
      if (!confirmed) throw new Error('Could not confirm the pending delivery receipt.');
      return true;
    });
  }
}

function reviewFields(transition: ReviewTransition) {
  return [
    JSON.stringify(transition.values),
    JSON.stringify(transition.issues),
    transition.status === 'validated' ? transition.destinationId : null,
  ] as const;
}

async function reserveValidatedReceipt(tx: SqlSession, revisionId: string, transition: ReviewTransition) {
  if (transition.status !== 'validated') return;
  await tx.query(
    `INSERT INTO document_delivery_receipts (revision_id, destination_id, status, attempts)
     VALUES ($1, $2, 'pending', 1)`,
    [revisionId, transition.destinationId],
  );
}
