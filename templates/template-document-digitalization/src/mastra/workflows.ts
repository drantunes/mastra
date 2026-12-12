import { createHash, randomUUID } from 'node:crypto';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import type { DocumentContent, ResolvedPipeline } from '../../config/contracts.ts';
import { DocumentIssue } from './issues.ts';
import type { DatabaseResources } from './storage/database.ts';
import type { DocumentRegistry, RevisionClaim } from './storage/registry.ts';

export const SCAN_WORKFLOW_ID = 'discover-documents';
export const DOCUMENT_WORKFLOW_ID = 'extract-document';
const extractStepId = 'extract-claimed-revision';
const dispatchLeaseMs = 60_000;
const deferredDispatch = { reason: 'dispatch_capacity_unavailable' } as const;
const dispatchSuspension = z.object({ reason: z.literal(deferredDispatch.reason) });
const suspendedDispatchStep = z.object({ status: z.literal('suspended'), suspendPayload: dispatchSuspension });

const scanInput = z.strictObject({});
const scanCounts = z.object({ scanned: z.int(), queued: z.int(), skipped: z.int(), failed: z.int() });
const workInput = z.strictObject({ revisionId: z.uuid(), leaseVersion: z.int().positive() });
const workOutput = z.object({
  revisionId: z.uuid(),
  status: z.enum(['extracted', 'duplicate', 'failed', 'held', 'skipped']),
  code: z.string().optional(),
});
type WorkOutput = z.infer<typeof workOutput>;

export function createDocumentWorkflows({
  pipelines,
  registry,
  storage,
  cron = process.env.DOCUMENT_SCAN_CRON?.trim() || '*/5 * * * *',
  now = Date.now,
}: {
  pipelines: ReadonlyMap<string, ResolvedPipeline>;
  registry: DocumentRegistry;
  storage: DatabaseResources['storage'];
  cron?: string;
  now?: () => number;
}) {
  const times = () => {
    const instant = now();
    return [new Date(instant).toISOString(), new Date(instant + dispatchLeaseMs).toISOString()] as const;
  };

  const extract = createStep({
    id: extractStepId,
    inputSchema: workInput,
    outputSchema: workOutput,
    suspendSchema: dispatchSuspension,
    execute: async ({ inputData, runId, abortSignal, suspend }) => {
      try {
        const result = await processRevision(registry, pipelines, inputData.revisionId, runId, abortSignal);
        return 'reason' in result ? await suspend(result) : result;
      } catch {
        throw new DocumentIssue('storage_unavailable');
      }
    },
  });

  const extractDocument = createWorkflow({
    id: DOCUMENT_WORKFLOW_ID,
    inputSchema: workInput,
    outputSchema: workOutput,
    options: {
      onStart: async ({ runId, getInitData }) => {
        const input = workInput.parse(getInitData());
        try {
          if (
            (await registry.authorizeStart(input.revisionId, runId, input.leaseVersion, ...times())) &&
            (await nativeState(storage, runId)) === 'pre-start'
          ) {
            return;
          }
        } catch {
          throw new DocumentIssue('storage_unavailable');
        }
        throw new DocumentIssue('stale_dispatch');
      },
    },
  })
    .then(extract)
    .commit();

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
    const discoverDocuments = createWorkflow({
      id: SCAN_WORKFLOW_ID,
      inputSchema: scanInput,
      outputSchema: scanCounts,
      schedule: { id: 'scan-local-sources', cron, inputData: {} },
      options: { autoRestartActiveRuns: false },
    })
      .then(scan)
      .commit();
    return { [SCAN_WORKFLOW_ID]: discoverDocuments, [DOCUMENT_WORKFLOW_ID]: extractDocument };
  } catch {
    throw new Error('DOCUMENT_SCAN_CRON requires a valid cron expression.');
  }
}

async function nativeState(storage: DatabaseResources['storage'], runId: string) {
  const store = await storage.getStore('workflows');
  if (!store || !(await store.supportsRunFencing())) throw new DocumentIssue('storage_unavailable');

  // Read the store so a failed lookup or unreadable snapshot is never treated as a missing run.
  const run = await store.getWorkflowRunById({ runId, workflowName: DOCUMENT_WORKFLOW_ID });
  const owner = await store.getRunOwnership({ runId });
  if (owner?.live) return 'owned';
  if (!run) return 'missing';
  const snapshot = z
    .object({
      status: z.string(),
      activePaths: z.array(z.unknown()).optional(),
      context: z.record(z.string(), z.unknown()).optional(),
      startRequested: z.boolean().optional(),
    })
    .parse(typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot);
  if (
    snapshot.status === 'pending' &&
    !snapshot.startRequested &&
    !snapshot.activePaths?.length &&
    snapshot.context &&
    Object.keys(snapshot.context).length === 0
  )
    return 'pre-start';
  if (snapshot.status === 'suspended' && suspendedDispatchStep.safeParse(snapshot.context?.[extractStepId]).success)
    return 'dispatch-deferred';
  if (snapshot.status === 'suspended' || snapshot.status === 'paused') return 'suspended';
  if (['success', 'failed', 'tripwire', 'canceled', 'bailed', 'skipped'].includes(snapshot.status)) return 'terminal';
  return 'owned';
}

async function processRevision(
  registry: DocumentRegistry,
  pipelines: ReadonlyMap<string, ResolvedPipeline>,
  revisionId: string,
  runId: string,
  signal: AbortSignal,
): Promise<WorkOutput | typeof deferredDispatch> {
  const skipped = { revisionId, status: 'skipped', code: 'stale_dispatch' } as const;
  if (signal.aborted) return skipped;
  const deferOrReadResult = (existing: RevisionClaim | undefined) => {
    if (existing?.runId !== runId) return skipped;
    if (isUnfinishedWork(existing)) return deferredDispatch;
    const previous = workOutput.safeParse({
      revisionId,
      status: existing.status,
      code: existing.issueCode ?? undefined,
    });
    return previous.success ? previous.data : skipped;
  };

  const revision = await registry.getRevision(revisionId);
  if (revision?.runId !== runId) return skipped;
  const pipeline = pipelines.get(revision.pipelineId);
  if (!pipeline?.enabled || !matchesPipeline(revision, pipeline)) {
    // Native recovery owns the run now. Fence the interrupted worker's registry writes
    // while retaining the processing state and any paid attempt for the matching profile.
    if (
      revision.status === 'processing' &&
      revision.holdsCapacity &&
      !(await registry.fenceDeferredProcessing(revision))
    ) {
      return deferOrReadResult(await registry.getRevision(revisionId));
    }
    return deferOrReadResult(revision);
  }
  // Mastra has acquired the stable run by this point. The dispatch preflight may have
  // expired before native ownership was taken. Join the current row with a fresh worker fence.
  const claim = await registry.beginWork(revisionId, runId);
  if (!claim) {
    // A different profile may have released the reservation before ownership was taken.
    return deferOrReadResult(await registry.getRevision(revisionId));
  }

  const fail = async (code: string, hold = false): Promise<WorkOutput> =>
    (await registry.finishWork(claim, { issueCode: code, hold }))
      ? { revisionId, status: hold ? 'held' : 'failed', code }
      : skipped;

  const prior = await registry.getAttempt(claim.id);
  if (prior) {
    if (prior.providerJobId && prior.providerId === pipeline.provider.id) {
      try {
        const result = await pipeline.provider.retrieve?.(prior.providerJobId, signal);
        if (result && (await registry.finishWork(claim, { result }))) return { revisionId, status: 'extracted' };
      } catch (error) {
        if (error instanceof DocumentIssue && error.code === 'provider_rejected') return fail(error.code);
      }
    }
    return fail('provider_outcome_unknown', true);
  }

  let content: DocumentContent;
  try {
    content = await pipeline.source.download(
      { fileId: claim.fileId, sourceRevision: claim.sourceRevision },
      pipeline.limits,
    );
    if (content.bytes.byteLength > pipeline.limits.maxBytes) return fail('source_too_large');
  } catch (error) {
    return fail(error instanceof DocumentIssue ? error.code : 'source_unavailable');
  }

  if (signal.aborted) return skipped;
  const hash = createHash('sha256').update(content.bytes).digest('hex');
  const link = await registry.claimContent(claim, hash);
  if (link === 'duplicate') return { revisionId, status: 'duplicate' };
  if (link === 'stale' || signal.aborted || !(await registry.beginAttempt(claim, pipeline.provider.id))) return skipped;

  let result;
  try {
    signal.throwIfAborted();
    result = await pipeline.provider.extract(content, pipeline.extractionSchema, {
      signal,
      async recordJobId(jobId) {
        if (!(await registry.recordJobId(claim, jobId))) throw new DocumentIssue('stale_dispatch');
      },
    });
  } catch (error) {
    const code = error instanceof DocumentIssue ? error.code : 'provider_outcome_unknown';
    const definitive = [
      'provider_upload_failed',
      'provider_rejected',
      'source_unsupported_mime',
      'source_too_large',
    ].includes(code);
    return fail(code, !definitive);
  }

  return (await registry.finishWork(claim, { result })) ? { revisionId, status: 'extracted' } : skipped;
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

function matchesPipeline(claim: RevisionClaim, pipeline: ResolvedPipeline) {
  return claim.sourceId === pipeline.source.id && claim.schemaVersion === pipeline.documentType.version;
}

function isUnprocessedDispatch(claim: RevisionClaim) {
  return claim.status === 'dispatching' && claim.workerVersion === 0;
}

function isUnfinishedWork(claim: RevisionClaim) {
  return claim.status === 'dispatching' || claim.status === 'processing';
}
