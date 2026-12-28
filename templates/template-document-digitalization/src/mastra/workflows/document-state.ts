import { z } from 'zod';
import type { ResolvedPipeline } from '../../core/contracts.ts';
import { DocumentIssue } from '../../core/issues.ts';
import type { DatabaseResources } from '../storage/database.ts';
import type { DocumentRegistry, RevisionClaim } from '../storage/registry.ts';
import type { createExtractDocumentWorkflow } from './extract-document.ts';
import { reviewSuspension, type ReviewSuspension } from './review.ts';

export const DOCUMENT_WORKFLOW_ID = 'extract-document';
export const extractStepId = 'extract-claimed-revision';
export const deferredDispatch = { reason: 'dispatch_capacity_unavailable' } as const;
export const providerPending = 'provider_reconciliation_pending';
const providerSuspension = z.object({ reason: z.literal(providerPending), revisionId: z.uuid() });
const dispatchSuspension = z.object({ reason: z.literal(deferredDispatch.reason) });
const storageSuspension = z.object({ reason: z.literal('storage_unavailable'), revisionId: z.uuid() });
const sourceSuspension = z.union([
  z.object({ reason: z.literal('source_access_unavailable'), revisionId: z.uuid() }),
  z.object({ reason: z.literal('source_retry_pending'), revisionId: z.uuid() }),
]);
export type SourceSuspension = z.infer<typeof sourceSuspension>;
export type StorageSuspension = z.infer<typeof storageSuspension>;
export const suspendSchema = z.union([
  dispatchSuspension,
  providerSuspension,
  reviewSuspension,
  storageSuspension,
  sourceSuspension,
]);
const suspendedStep = z.object({ status: z.literal('suspended'), suspendPayload: suspendSchema });
const workflowSnapshot = z.object({
  status: z.string(),
  activePaths: z.array(z.unknown()).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
  startRequested: z.boolean().optional(),
});

export type NativeState =
  | { status: 'owned' | 'missing' | 'pre-start' | 'dispatch-deferred' | 'suspended' | 'terminal' }
  | { status: 'review-deferred'; suspension: ReviewSuspension }
  | { status: 'storage-deferred' | 'provider-deferred' | 'source-deferred'; revisionId: string };

export async function nativeState(storage: DatabaseResources['storage'], runId: string): Promise<NativeState> {
  const store = await storage.getStore('workflows');
  if (!store || !(await store.supportsRunFencing())) throw new DocumentIssue('storage_unavailable');

  // Read the store so a failed lookup or unreadable snapshot is never treated as a missing run.
  const run = await store.getWorkflowRunById({ runId, workflowName: DOCUMENT_WORKFLOW_ID });
  const owner = await store.getRunOwnership({ runId });
  if (owner?.live) return { status: 'owned' };
  if (!run) return { status: 'missing' };
  const snapshot = workflowSnapshot.parse(decodeSnapshot(run.snapshot));
  if (
    snapshot.status === 'pending' &&
    !snapshot.startRequested &&
    !snapshot.activePaths?.length &&
    snapshot.context &&
    Object.keys(snapshot.context).length === 0
  )
    return { status: 'pre-start' };
  if (snapshot.status === 'suspended') {
    const step = suspendedStep.safeParse(snapshot.context?.[extractStepId]);
    if (step.success) {
      const suspension = step.data.suspendPayload;
      if (suspension.reason === deferredDispatch.reason) return { status: 'dispatch-deferred' };
      if (suspension.reason === providerPending) {
        return { status: 'provider-deferred', revisionId: suspension.revisionId };
      }
      if (suspension.reason === 'storage_unavailable') {
        return { status: 'storage-deferred', revisionId: suspension.revisionId };
      }
      if (suspension.reason === 'source_access_unavailable' || suspension.reason === 'source_retry_pending') {
        return { status: 'source-deferred', revisionId: suspension.revisionId };
      }
      return { status: 'review-deferred', suspension };
    }
  }
  if (snapshot.status === 'suspended' || snapshot.status === 'paused') return { status: 'suspended' };
  if (['success', 'failed', 'tripwire', 'canceled', 'bailed', 'skipped'].includes(snapshot.status))
    return { status: 'terminal' };
  return { status: 'owned' };
}

export function canReconcileReview(state: NativeState, revisionId: string) {
  return (
    state.status === 'owned' ||
    (state.status === 'review-deferred' && state.suspension.revisionId === revisionId) ||
    ((state.status === 'storage-deferred' || state.status === 'provider-deferred') && state.revisionId === revisionId)
  );
}

export async function* deferredDocumentRuns(storage: DatabaseResources['storage']) {
  const store = await storage.getStore('workflows');
  if (!store) throw new DocumentIssue('storage_unavailable');

  // A terminal application row can release capacity before its native step resumes.
  // The suspension still identifies the original run when the normal registry scan omits its row.
  const perPage = 100;
  for (let page = 0; ; page++) {
    const { runs, total } = await store.listWorkflowRuns({
      workflowName: DOCUMENT_WORKFLOW_ID,
      status: 'suspended',
      perPage,
      page,
    });
    for (const { runId, snapshot: saved } of runs) {
      let decoded: unknown;
      try {
        decoded = decodeSnapshot(saved);
      } catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
      const snapshot = workflowSnapshot.safeParse(decoded);
      if (!snapshot.success || snapshot.data.status !== 'suspended') continue;
      const step = suspendedStep.safeParse(snapshot.data.context?.[extractStepId]);
      if (!step.success) continue;
      const suspension = step.data.suspendPayload;
      if (suspension.reason === 'storage_unavailable' || suspension.reason === providerPending) {
        yield { runId, ...suspension };
      }
    }
    if (!runs.length || (page + 1) * perPage >= total) return;
  }
}

function decodeSnapshot(saved: unknown): unknown {
  return typeof saved === 'string' ? JSON.parse(saved) : saved;
}

export function matchesPipeline(claim: RevisionClaim, pipeline: ResolvedPipeline) {
  return (
    claim.pipelineId === pipeline.id &&
    claim.sourceId === pipeline.source.id &&
    claim.schemaVersion === pipeline.documentType.version
  );
}

export function isUnfinishedWork(claim: RevisionClaim) {
  return claim.status === 'dispatching' || claim.status === 'processing';
}

export async function reconcileReview({
  storage,
  registry,
  revision,
  extractDocument,
}: {
  storage: DatabaseResources['storage'];
  registry: DocumentRegistry;
  revision: RevisionClaim;
  extractDocument: ReturnType<typeof createExtractDocumentWorkflow>;
}) {
  const state = await nativeState(storage, revision.runId);
  if (state.status === 'owned') return;
  if (revision.holdsCapacity) await registry.releaseCapacity(revision);
  if (!canReconcileReview(state, revision.id)) {
    if (revision.status === 'completed' || revision.status === 'rejected') return;
    await registry.flagReviewReconciliation(revision);
    throw new DocumentIssue('workflow_reconciliation_required');
  }

  const staged = revision.status === 'review' ? await registry.getStagedDecision(revision.id) : undefined;
  if (
    state.status === 'review-deferred' &&
    !staged &&
    revision.status === 'review' &&
    state.suspension.reason === 'review_required'
  ) {
    const review = await registry.getReview(revision.id);
    if (review?.version === state.suspension.reviewVersion) return;
  }
  const run = await extractDocument.createRun({ runId: revision.runId });
  await run.resumeAsync({ step: extractStepId, resumeData: staged ? { decisionId: staged.id } : {} });
}
