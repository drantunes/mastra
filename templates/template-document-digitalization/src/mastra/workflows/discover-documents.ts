import { randomUUID } from 'node:crypto';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import type { ResolvedPipeline } from '../../core/contracts.ts';
import { DocumentIssue } from '../../core/issues.ts';
import type { DatabaseResources } from '../storage/database.ts';
import type { DocumentRegistry, RevisionClaim } from '../storage/registry.ts';
import {
  extractStepId,
  isUnfinishedWork,
  matchesPipeline,
  nativeState,
  type createExtractDocumentWorkflow,
} from './extract-document.ts';

export const SCAN_WORKFLOW_ID = 'discover-documents';

const scanInput = z.strictObject({});
const scanCounts = z.object({ scanned: z.int(), queued: z.int(), skipped: z.int(), failed: z.int() });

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

  async function reconcile(pipeline: ResolvedPipeline, counts: z.infer<typeof scanCounts>) {
    const profile = {
      pipelineId: pipeline.id,
      sourceId: pipeline.source.id,
      schemaVersion: pipeline.documentType.version,
    };
    const [now] = times();
    for (const claim of await registry.listForReconciliation(profile, now)) {
      try {
        if (!matchesPipeline(claim, pipeline)) {
          if (claim.holdsCapacity) {
            const state = await nativeState(storage, claim.runId);
            const dormantDispatch =
              isUnprocessedDispatch(claim) &&
              claim.leaseExpiresAt <= now &&
              (state === 'missing' || state === 'pre-start');
            if (state === 'terminal' || state === 'suspended' || state === 'dispatch-deferred' || dormantDispatch) {
              // Preserve the old revision and any paid attempt for the restored profile.
              await registry.releaseCapacity(claim);
            }
          }
          continue;
        }
        const status = claim.status;
        if (status === 'duplicate' || status === 'failed' || status === 'extracted' || status === 'held') {
          if (claim.holdsCapacity && (await nativeState(storage, claim.runId)) === 'terminal') {
            await registry.releaseCapacity(claim);
          }
          if (status === 'held' && claim.leaseExpiresAt <= times()[0]) {
            await reconcileHeld(registry, pipeline, claim, times());
          }
          continue;
        }
        const state = await nativeState(storage, claim.runId);
        if (state === 'terminal') await registry.closeTerminalRun(claim);
        if (state === 'suspended') await registry.releaseCapacity(claim);
        const deferred = state === 'dispatch-deferred' && isUnfinishedWork(claim);
        const abandoned = (state === 'missing' || state === 'pre-start') && claim.status !== 'processing';
        if (deferred || abandoned) {
          const recovered = await registry.reserveRecovery(claim, ...times(), pipeline.limits.maxConcurrentRuns);
          if (!recovered) continue;
          if (deferred) {
            const run = await extractDocument.createRun({ runId: recovered.runId });
            await run.resumeAsync({ step: extractStepId });
            counts.queued++;
          } else if (await dispatch(recovered)) {
            counts.queued++;
          }
        }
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
      const counts = { scanned: 0, queued: 0, skipped: 0, failed: 0 };
      for (const pipeline of pipelines.values()) {
        if (!pipeline.enabled) continue;
        try {
          await reconcile(pipeline, counts);
        } catch {
          counts.failed++;
        }

        try {
          let cursor: string | undefined;
          const seenCursors = new Set<string>();
          do {
            const page = await pipeline.source.listPage(cursor);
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
        } catch {
          counts.failed++;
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
    if (result) await registry.finishWork(lease, { result }, 'held');
  } catch (error) {
    if (error instanceof DocumentIssue && error.code === 'provider_rejected') {
      await registry.finishWork(lease, { issueCode: error.code, hold: false }, 'held');
      return;
    }
    throw new DocumentIssue('provider_outcome_unknown');
  }
}

function isUnprocessedDispatch(claim: RevisionClaim) {
  return claim.status === 'dispatching' && claim.workerVersion === 0;
}
