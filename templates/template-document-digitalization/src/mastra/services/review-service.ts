import type { ResolvedPipeline } from '../../core/contracts.ts';
import type { ReviewSubmission } from '../api/schemas.ts';
import type { DatabaseResources } from '../storage/database.ts';
import type { DocumentRegistry } from '../storage/registry.ts';
import { canReconcileReview, matchesPipeline, nativeState, reconcileReview } from '../workflows/document-state.ts';
import { correctValues } from '../workflows/review.ts';
import { type createDocumentWorkflows, DOCUMENT_WORKFLOW_ID } from '../workflows/index.ts';

export type DocumentRuntime = {
  pipelines: ReadonlyMap<string, ResolvedPipeline>;
  registry: DocumentRegistry;
  storage: DatabaseResources['storage'];
  workflows: ReturnType<typeof createDocumentWorkflows>;
};

export type ReviewService = ReturnType<typeof createReviewService>;

export function createReviewService({ registry, storage, pipelines, workflows }: DocumentRuntime) {
  async function readReview(revisionId: string) {
    const revision = await registry.getRevision(revisionId);
    if (!revision) return;
    const extraction = await registry.getAttempt(revision.id);
    const review = await registry.getReview(revision.id);
    const decisions = await registry.listReviewDecisions(revision.id);
    return {
      revisionId: revision.id,
      runId: revision.runId,
      source: { fileId: revision.fileId, sourceRevision: revision.sourceRevision },
      status: revision.status,
      ...(revision.issueCode && { issueCode: revision.issueCode }),
      original:
        extraction?.values && extraction.evidence
          ? { values: extraction.values, evidence: extraction.evidence }
          : undefined,
      review: review && { version: review.version, values: review.values, issues: review.issues },
      decisions,
    };
  }

  async function stage(revisionId: string, operatorId: string, action: ReviewSubmission) {
    const { runId, reviewVersion, ...input } = action;
    const revision = await registry.getRevision(revisionId);
    if (!revision || revision.runId !== runId) return failure('revision_not_found', 404);
    const review = await registry.getReview(revision.id);
    if (revision.status !== 'review' || review?.version !== reviewVersion) {
      return failure('review_version_conflict', 409);
    }
    if (!canReconcileReview(await nativeState(storage, runId), revision.id)) {
      return failure('workflow_reconciliation_required', 409);
    }
    const pipeline = pipelines.get(revision.pipelineId);
    if (!pipeline?.enabled || !matchesPipeline(revision, pipeline)) {
      return failure('pipeline_unavailable', 409);
    }
    if (input.action === 'correct' && !correctValues(pipeline, review.values, review.issues, input.corrections)) {
      return failure('correction_path_not_allowed', 400);
    }
    const decisionId = await registry.stageDecision(
      { revisionId: revision.id, runId, version: reviewVersion },
      operatorId,
      input,
    );
    if (!decisionId) return failure('review_version_conflict', 409);

    return { revision, decisionId };
  }

  async function decide(revisionId: string, operatorId: string, action: ReviewSubmission) {
    const result = await stage(revisionId, operatorId, action);
    if ('error' in result) return result;
    const { revision, decisionId } = result;
    // A later discovery pass can reconcile the staged decision if the workflow is interrupted.
    await reconcileReview({
      storage,
      registry,
      revision,
      extractDocument: workflows[DOCUMENT_WORKFLOW_ID],
    }).catch(() => {});

    return { decisionId, revisionId: revision.id, runId: revision.runId };
  }

  return { readReview, stage, decide };
}

function failure(error: string, status: 400 | 404 | 409) {
  return { error, status };
}
