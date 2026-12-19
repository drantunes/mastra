import { createHash } from 'node:crypto';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import type { DocumentContent, ResolvedPipeline } from '../../core/contracts.ts';
import { DocumentIssue, isDeferredSourceIssue } from '../../core/issues.ts';
import type { DatabaseResources } from '../storage/database.ts';
import type { DocumentRegistry, RevisionClaim } from '../storage/registry.ts';
import { advanceReview, isReviewPhase, reviewSuspension, type ReviewSuspension } from './review.ts';

export const DOCUMENT_WORKFLOW_ID = 'extract-document';
export const extractStepId = 'extract-claimed-revision';
const deferredDispatch = { reason: 'dispatch_capacity_unavailable' } as const;
const providerPending = 'provider_reconciliation_pending';
const providerSuspension = z.object({ reason: z.literal(providerPending), revisionId: z.uuid() });
const dispatchSuspension = z.object({ reason: z.literal(deferredDispatch.reason) });
const storageSuspension = z.object({ reason: z.literal('storage_unavailable'), revisionId: z.uuid() });
const sourceSuspension = z.union([
  z.object({ reason: z.literal('source_access_unavailable'), revisionId: z.uuid() }),
  z.object({ reason: z.literal('source_retry_pending'), revisionId: z.uuid() }),
]);
type SourceSuspension = z.infer<typeof sourceSuspension>;
type StorageSuspension = z.infer<typeof storageSuspension>;
const suspendSchema = z.union([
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
const resumeSchema = z.strictObject({ decisionId: z.uuid().optional() }).optional();

const workInput = z.strictObject({ revisionId: z.uuid(), leaseVersion: z.int().positive() });
const workOutput = z.object({
  revisionId: z.uuid(),
  status: z.enum(['extracted', 'duplicate', 'failed', 'held', 'skipped', 'completed', 'rejected']),
  code: z.string().optional(),
});
type WorkOutput = z.infer<typeof workOutput>;

export function createExtractDocumentWorkflow({
  pipelines,
  registry,
  storage,
  times,
}: {
  pipelines: ReadonlyMap<string, ResolvedPipeline>;
  registry: DocumentRegistry;
  storage: DatabaseResources['storage'];
  times: () => readonly [string, string];
}) {
  const extract = createStep({
    id: extractStepId,
    inputSchema: workInput,
    outputSchema: workOutput,
    suspendSchema,
    resumeSchema,
    execute: async ({ inputData, runId, abortSignal, resumeData, suspend, tracingContext, mastra }) => {
      const { revisionId } = inputData;
      const parkDocument = (pending: ReviewSuspension | SourceSuspension | StorageSuspension) => {
        const code = ('code' in pending && pending.code) || pending.reason;
        const metadata = { code, revisionId, runId };
        mastra?.getLogger().info('Document processing is pending.', metadata);
        tracingContext?.currentSpan?.update({ metadata });
        return suspend(pending);
      };

      try {
        const before = await registry.getRevision(revisionId);
        const persistedReview = before?.runId === runId && isReviewPhase(before.status);
        // A resume carrying review inputs must join persisted review state.
        if (resumeData !== undefined && !persistedReview) throw new DocumentIssue('storage_unavailable');
        const result = persistedReview
          ? ({ revisionId, status: 'extracted' } as const)
          : await processRevision(registry, pipelines, revisionId, runId, abortSignal, times);
        if ('reason' in result)
          return result.reason === deferredDispatch.reason ? suspend(result) : parkDocument(result);
        if (
          result.status === 'held' &&
          before?.reviewEnabled &&
          (await registry.getAttempt(revisionId))?.providerJobId
        ) {
          return suspend({ reason: providerPending, revisionId });
        }
        if (result.status !== 'extracted') return result;

        const revision = persistedReview ? before : await registry.getRevision(revisionId);
        if (revision?.runId === runId && revision.status === 'extracted') return result;
        if (!revision || revision.runId !== runId || !isReviewPhase(revision.status)) {
          throw new DocumentIssue('storage_unavailable');
        }
        const pipeline = pipelines.get(revision.pipelineId);
        if (!pipeline?.enabled || !matchesPipeline(revision, pipeline)) {
          return parkDocument({ reason: 'validation_unavailable', revisionId });
        }
        const reviewed = await advanceReview(registry, pipeline, revision, resumeData?.decisionId);
        return 'reason' in reviewed ? parkDocument(reviewed) : reviewed;
      } catch {
        // The interrupted read or write may have committed on the application database.
        // Let discovery rejoin this run using the row that is actually persisted.
        return parkDocument({ reason: 'storage_unavailable', revisionId });
      }
    },
  });

  return createWorkflow({
    id: DOCUMENT_WORKFLOW_ID,
    inputSchema: workInput,
    outputSchema: workOutput,
    options: {
      onStart: async ({ runId, getInitData }) => {
        const input = workInput.parse(getInitData());
        try {
          if (
            (await registry.authorizeStart(input.revisionId, runId, input.leaseVersion, ...times())) &&
            (await nativeState(storage, runId)).status === 'pre-start'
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
}

type NativeState =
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
    state.status === 'review-deferred' ||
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

async function processRevision(
  registry: DocumentRegistry,
  pipelines: ReadonlyMap<string, ResolvedPipeline>,
  revisionId: string,
  runId: string,
  signal: AbortSignal,
  times: () => readonly [string, string],
): Promise<WorkOutput | typeof deferredDispatch | SourceSuspension> {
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
      let result;
      try {
        result = await pipeline.provider.retrieve?.(prior.providerJobId, signal);
      } catch (error) {
        if (error instanceof DocumentIssue && error.code === 'provider_rejected') return fail(error.code);
      }
      if (result && (await registry.finishWork(claim, { result }))) return { revisionId, status: 'extracted' };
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
    if (error instanceof DocumentIssue && isDeferredSourceIssue(error.code)) {
      return (await registry.deferSourceRead(claim, times()[0], error.code))
        ? { reason: error.code, revisionId }
        : deferOrReadResult(await registry.getRevision(revisionId));
    }
    return fail(error instanceof DocumentIssue ? error.code : 'source_unavailable');
  }

  if (signal.aborted) return skipped;
  const hash = createHash('sha256').update(content.bytes).digest('hex');
  const link = await registry.claimContent(claim, hash);
  if (link === 'duplicate') return { revisionId, status: 'duplicate' };
  if (link === 'stale' || signal.aborted || !(await registry.beginAttempt(claim, pipeline.provider.id))) return skipped;

  if (signal.aborted) {
    await registry.requeueUnsubmitted(claim, times()[0]);
    return skipped;
  }

  let result;
  try {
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

export function matchesPipeline(claim: RevisionClaim, pipeline: ResolvedPipeline) {
  return claim.sourceId === pipeline.source.id && claim.schemaVersion === pipeline.documentType.version;
}

export function isUnfinishedWork(claim: RevisionClaim) {
  return claim.status === 'dispatching' || claim.status === 'processing';
}
