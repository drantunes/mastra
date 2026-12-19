import { randomUUID } from 'node:crypto';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import type { ResolvedPipeline } from '../../core/contracts.ts';
import { deferredSourceIssueCodes, DocumentIssue, isDeferredSourceIssue } from '../../core/issues.ts';
import type { DatabaseResources } from '../storage/database.ts';
import type { DocumentRegistry, RevisionClaim } from '../storage/registry.ts';
import {
  canReconcileReview,
  extractStepId,
  isUnfinishedWork,
  matchesPipeline,
  nativeState,
  deferredDocumentRuns,
  type createExtractDocumentWorkflow,
} from './extract-document.ts';

import { isReviewPhase } from './review.ts';

export const SCAN_WORKFLOW_ID = 'discover-documents';

const scanInput = z.strictObject({});
const scanCounts = z.object({
  scanned: z.int(),
  queued: z.int(),
  skipped: z.int(),
  failed: z.int(),
  issues: z
    .array(z.object({ pipelineId: z.string(), code: z.enum([...deferredSourceIssueCodes, 'source_unavailable']) }))
    .optional(),
});

export function createDiscoverDocumentsWorkflow({
  pipelines,
  registry,
  storage,
  extractDocument,
  cron,
  times,
}: {
  pipelines: ReadonlyMap<string, ResolvedPipeline>;
  registry: DocumentRegistry;
  storage: DatabaseResources['storage'];
  extractDocument: ReturnType<typeof createExtractDocumentWorkflow>;
  cron: string;
  times: () => readonly [string, string];
}) {
  async function dispatch(claim: RevisionClaim) {
    const run = await extractDocument.createRun({ runId: claim.runId });
    try {
      await run.startAsync({ inputData: { revisionId: claim.id, leaseVersion: claim.leaseVersion } });
      return true;
    } catch (error) {
      if (error instanceof DocumentIssue && error.code === 'stale_dispatch') return false;
      throw error;
    }
  }

  async function recover(
    claim: RevisionClaim,
    limit: number,
    resume: boolean,
    counts: z.infer<typeof scanCounts>,
    sourceRetry = false,
  ) {
    const recovered = await registry.reserveRecovery(claim, ...times(), limit, sourceRetry);
    if (!recovered) return false;
    if (resume) {
      const run = await extractDocument.createRun({ runId: recovered.runId });
      await run.resumeAsync({ step: extractStepId });
    } else if (!(await dispatch(recovered))) {
      return false;
    }
    counts.queued++;
    return true;
  }

  async function reconcile(
    pipeline: ResolvedPipeline,
    counts: z.infer<typeof scanCounts>,
    additionalClaims: readonly RevisionClaim[],
    sourceRetries: RevisionClaim[],
  ) {
    const profile = {
      pipelineId: pipeline.id,
      sourceId: pipeline.source.id,
      schemaVersion: pipeline.documentType.version,
    };
    const [now] = times();
    const due = await registry.listForReconciliation(profile, now);
    const alreadyListed = new Set(due.map(claim => claim.id));
    for (const claim of [...due, ...additionalClaims.filter(revision => !alreadyListed.has(revision.id))]) {
      try {
        if (!matchesPipeline(claim, pipeline)) {
          if (claim.holdsCapacity) {
            const { status: state } = await nativeState(storage, claim.runId);
            const dormantDispatch =
              isUnprocessedDispatch(claim) &&
              claim.leaseExpiresAt <= now &&
              (state === 'missing' || state === 'pre-start');
            if (
              state === 'terminal' ||
              state === 'suspended' ||
              state === 'dispatch-deferred' ||
              state === 'provider-deferred' ||
              state === 'review-deferred' ||
              state === 'storage-deferred' ||
              state === 'source-deferred' ||
              dormantDispatch
            ) {
              // Preserve the old revision and any paid attempt for the restored profile.
              await registry.releaseCapacity(claim);
            }
          }
          continue;
        }
        const status = claim.status;
        if (isReviewPhase(status)) {
          await reconcileReview({ storage, registry, revision: claim, extractDocument });
          continue;
        }
        if (status === 'duplicate' || status === 'failed' || status === 'extracted' || status === 'held') {
          const native = await nativeState(storage, claim.runId);
          const state = native.status;
          if (state === 'storage-deferred' && native.revisionId === claim.id) {
            const run = await extractDocument.createRun({ runId: claim.runId });
            await run.resumeAsync({ step: extractStepId });
            continue;
          }
          const providerDeferred = state === 'provider-deferred' && native.revisionId === claim.id;
          if (claim.holdsCapacity && (state === 'terminal' || providerDeferred)) {
            await registry.releaseCapacity(claim);
          }
          if (status === 'failed' && providerDeferred) {
            const run = await extractDocument.createRun({ runId: claim.runId });
            await run.resumeAsync({ step: extractStepId });
          }
          if (status === 'held' && claim.leaseExpiresAt <= times()[0]) {
            const recovered = await reconcileHeld(registry, pipeline, claim, times());
            if (recovered?.status === 'validation_pending') {
              await reconcileReview({ storage, registry, revision: recovered, extractDocument });
            } else if (recovered?.status === 'failed' && providerDeferred) {
              const run = await extractDocument.createRun({ runId: recovered.runId });
              await run.resumeAsync({ step: extractStepId });
            }
          }
          continue;
        }
        const native = await nativeState(storage, claim.runId);
        const state = native.status;
        if (state === 'terminal') await registry.closeTerminalRun(claim);
        if (state === 'suspended') await registry.releaseCapacity(claim);
        if (state === 'source-deferred' && native.revisionId === claim.id && isUnfinishedWork(claim)) {
          if (
            'sourceRetryPriority' in claim &&
            claim.sourceRetryPriority === 1 &&
            (await recover(claim, pipeline.limits.maxConcurrentRuns, true, counts, true))
          ) {
            continue;
          }
          sourceRetries.push(claim);
          continue;
        }
        const deferred =
          isUnfinishedWork(claim) &&
          (state === 'dispatch-deferred' || (state === 'storage-deferred' && native.revisionId === claim.id));
        const abandoned = (state === 'missing' || state === 'pre-start') && claim.status !== 'processing';
        if (deferred || abandoned) await recover(claim, pipeline.limits.maxConcurrentRuns, deferred, counts);
        // Running and waiting use Mastra's native lease and recovery loop.
      } catch {
        counts.failed++;
      }
    }
  }

  const scan = createStep({
    id: 'scan-configured-sources',
    inputSchema: scanInput,
    outputSchema: scanCounts,
    execute: async () => {
      const counts: z.infer<typeof scanCounts> = { scanned: 0, queued: 0, skipped: 0, failed: 0 };
      const deferredClaims = new Map<string, RevisionClaim[]>();
      try {
        for await (const { runId, revisionId, reason } of deferredDocumentRuns(storage)) {
          try {
            const revision = await registry.getRevision(revisionId);
            if (!revision || revision.runId !== runId) continue;
            // Known jobs still on hold remain on the existing retrieval schedule.
            if (reason === 'provider_reconciliation_pending' && revision.status !== 'failed') continue;
            const group = deferredClaims.get(revision.pipelineId) ?? [];
            group.push(revision);
            deferredClaims.set(revision.pipelineId, group);
          } catch {
            counts.failed++;
          }
        }
      } catch {
        counts.failed++;
      }
      for (const pipeline of pipelines.values()) {
        if (!pipeline.enabled) continue;
        const sourceRetries: RevisionClaim[] = [];
        try {
          await reconcile(pipeline, counts, deferredClaims.get(pipeline.id) ?? [], sourceRetries);
        } catch {
          counts.failed++;
        }

        try {
          let cursor: string | undefined;
          const seenCursors = new Set<string>();
          do {
            const page = await pipeline.source.listPage(cursor, pipeline.limits);
            for (const revision of page.revisions) {
              counts.scanned++;
              try {
                const claim = await registry.reserveDispatch(
                  {
                    ...revision,
                    pipelineId: pipeline.id,
                    sourceId: pipeline.source.id,
                    schemaVersion: pipeline.documentType.version,
                    runId: randomUUID(),
                    ownerToken: randomUUID(),
                    leaseExpiresAt: times()[1],
                  },
                  pipeline.limits.maxConcurrentRuns,
                  sourceRetries[0],
                );
                if (claim && (await dispatch(claim))) {
                  counts.queued++;
                } else {
                  counts.skipped++;
                }
              } catch {
                counts.failed++;
              }
            }
            cursor = page.continuationToken;
            if (cursor !== undefined) {
              if (seenCursors.has(cursor)) throw new DocumentIssue('source_unavailable');
              seenCursors.add(cursor);
            }
          } while (cursor !== undefined);
        } catch (error) {
          counts.failed++;
          if (
            error instanceof DocumentIssue &&
            (isDeferredSourceIssue(error.code) || error.code === 'source_unavailable')
          ) {
            (counts.issues ??= []).push({ pipelineId: pipeline.id, code: error.code });
          }
        }
        for (const claim of sourceRetries) {
          try {
            await recover(claim, pipeline.limits.maxConcurrentRuns, true, counts, true);
          } catch {
            counts.failed++;
          }
        }
      }
      return counts;
    },
  });

  try {
    return createWorkflow({
      id: SCAN_WORKFLOW_ID,
      inputSchema: scanInput,
      outputSchema: scanCounts,
      schedule: { id: 'scan-local-sources', cron, inputData: {} },
      options: { autoRestartActiveRuns: false },
    })
      .then(scan)
      .commit();
  } catch {
    throw new Error('DOCUMENT_SCAN_CRON requires a valid cron expression.');
  }
}

async function reconcileHeld(
  registry: DocumentRegistry,
  pipeline: ResolvedPipeline,
  claim: RevisionClaim,
  times: readonly [string, string],
) {
  const attempt = await registry.getAttempt(claim.id);
  if (!pipeline.provider.retrieve || !attempt?.providerJobId || attempt.providerId !== pipeline.provider.id) return;
  const lease = await registry.reserveReconciliation(claim, ...times);
  if (!lease) return;
  try {
    const result = await pipeline.provider.retrieve(attempt.providerJobId);
    if (result && (await registry.finishWork(lease, { result }, 'held'))) return registry.getRevision(claim.id);
  } catch (error) {
    if (error instanceof DocumentIssue && error.code === 'provider_rejected') {
      await registry.finishWork(lease, { issueCode: error.code, hold: false }, 'held');
      return registry.getRevision(claim.id);
    }
    throw new DocumentIssue('provider_outcome_unknown');
  }
}

function isUnprocessedDispatch(claim: RevisionClaim) {
  return claim.status === 'dispatching' && claim.workerVersion === 0;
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
