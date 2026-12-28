import { createHash, randomUUID } from 'node:crypto';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import type { ResolvedPipeline } from '../../core/contracts.ts';
import { deferredSourceIssueCodes, DocumentIssue, isDeferredSourceIssue } from '../../core/issues.ts';
import type { DatabaseResources } from '../storage/database.ts';
import type { DocumentRegistry, RevisionClaim } from '../storage/registry.ts';
import {
  reconcileReview,
  extractStepId,
  isUnfinishedWork,
  matchesPipeline,
  nativeState,
  deferredDocumentRuns,
} from './document-state.ts';
import type { createExtractDocumentWorkflow } from './extract-document.ts';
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

type ScanCounts = z.infer<typeof scanCounts>;

const fullScanIntervalMs = 24 * 60 * 60_000;
const overlapMs = 2 * 60_000;

function revisionProfile(pipeline: ResolvedPipeline) {
  return {
    pipelineId: pipeline.id,
    sourceId: pipeline.source.id,
    schemaVersion: pipeline.documentType.version,
  };
}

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

  async function resumeExtraction(runId: string) {
    const run = await extractDocument.createRun({ runId });
    await run.resumeAsync({ step: extractStepId });
  }

  async function recover(
    claim: RevisionClaim,
    limit: number,
    mode: 'dispatch' | 'resume' | 'retry-source',
    counts: ScanCounts,
  ) {
    const recovered = await registry.reserveRecovery(claim, ...times(), limit, mode === 'retry-source');
    if (!recovered) return false;
    if (mode === 'dispatch') {
      if (!(await dispatch(recovered))) return false;
    } else {
      await resumeExtraction(recovered.runId);
    }
    counts.queued++;
    return true;
  }

  async function releaseInactiveClaim(claim: RevisionClaim, now: string) {
    if (!claim.holdsCapacity) return;
    const { status } = await nativeState(storage, claim.runId);
    if (status === 'owned') return;
    if (status === 'missing' || status === 'pre-start') {
      if (claim.status !== 'dispatching' || claim.workerVersion !== 0 || claim.leaseExpiresAt > now) return;
    }
    // Keep the old revision and any paid attempt for the restored profile.
    await registry.releaseCapacity(claim);
  }

  async function reconcileExtraction(pipeline: ResolvedPipeline, claim: RevisionClaim) {
    const state = await nativeState(storage, claim.runId);
    if (state.status === 'storage-deferred' && state.revisionId === claim.id) {
      return resumeExtraction(claim.runId);
    }
    const providerDeferred = state.status === 'provider-deferred' && state.revisionId === claim.id;
    if (claim.holdsCapacity && (state.status === 'terminal' || providerDeferred)) {
      await registry.releaseCapacity(claim);
    }
    if (claim.status === 'failed' && providerDeferred) return resumeExtraction(claim.runId);
    if (claim.status !== 'held') return;
    const window = times();
    if (claim.leaseExpiresAt > window[0]) return;
    const recovered = await reconcileHeld(registry, pipeline, claim, window);
    if (recovered?.status === 'validation_pending') {
      await reconcileReview({ storage, registry, revision: recovered, extractDocument });
    } else if (recovered?.status === 'failed' && providerDeferred) {
      await resumeExtraction(recovered.runId);
    }
  }

  async function reconcile(
    pipeline: ResolvedPipeline,
    counts: ScanCounts,
    additionalClaims: readonly RevisionClaim[],
    sourceRetries: RevisionClaim[],
  ) {
    const profile = revisionProfile(pipeline);
    const [now] = times();
    const due = await registry.listForReconciliation(profile, now);
    const alreadyListed = new Set(due.map(claim => claim.id));
    for (const claim of [...due, ...additionalClaims.filter(revision => !alreadyListed.has(revision.id))]) {
      try {
        if (!matchesPipeline(claim, pipeline)) {
          await releaseInactiveClaim(claim, now);
          continue;
        }
        if (isReviewPhase(claim.status)) {
          await reconcileReview({ storage, registry, revision: claim, extractDocument });
          continue;
        }
        if (!isUnfinishedWork(claim) && claim.status !== 'discovered') {
          await reconcileExtraction(pipeline, claim);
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
            (await recover(claim, pipeline.limits.maxConcurrentRuns, 'retry-source', counts))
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
        if (deferred || abandoned)
          await recover(claim, pipeline.limits.maxConcurrentRuns, deferred ? 'resume' : 'dispatch', counts);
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
      const counts: ScanCounts = { scanned: 0, queued: 0, skipped: 0, failed: 0 };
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
          const profile = revisionProfile(pipeline);
          const { incrementalScope } = pipeline.source;
          const scope =
            incrementalScope &&
            createHash('sha256')
              .update(JSON.stringify([profile, incrementalScope, pipeline.limits.maxBytes]))
              .digest('hex');
          const checkpoint = scope ? await registry.getCheckpoint(scope) : undefined;
          const [startedAt] = times();
          const since =
            checkpoint && Date.parse(startedAt) - Date.parse(checkpoint.lastFullScan) < fullScanIntervalMs
              ? new Date(Date.parse(checkpoint.lastScan) - overlapMs)
              : undefined;
          let complete = true;
          let cursor: string | undefined;
          const seenCursors = new Set<string>();
          do {
            const page = await pipeline.source.listPage(cursor, pipeline.limits, since);
            counts.scanned += page.revisions.length;
            const unseen = await registry.unseenRevisions(profile, page.revisions);
            counts.skipped += page.revisions.length - unseen.length;
            for (const revision of unseen) {
              try {
                const claim = await registry.reserveDispatch(
                  {
                    ...revision,
                    ...profile,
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
                  // No capacity or a concurrent claim. Retry the same window next time.
                  complete = false;
                  counts.skipped++;
                }
              } catch {
                complete = false;
                counts.failed++;
              }
            }
            cursor = page.continuationToken;
            if (cursor !== undefined) {
              if (seenCursors.has(cursor)) throw new DocumentIssue('source_unavailable');
              seenCursors.add(cursor);
            }
          } while (cursor !== undefined);
          if (scope && complete) {
            await registry.saveCheckpoint(scope, {
              lastScan: startedAt,
              lastFullScan: since && checkpoint ? checkpoint.lastFullScan : startedAt,
            });
          }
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
            await recover(claim, pipeline.limits.maxConcurrentRuns, 'retry-source', counts);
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
