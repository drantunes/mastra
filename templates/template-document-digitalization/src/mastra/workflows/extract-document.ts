import { createHash } from 'node:crypto';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import type { DocumentContent, ResolvedPipeline } from '../../core/contracts.ts';
import { DocumentIssue, isDeferredSourceIssue } from '../../core/issues.ts';
import type { DatabaseResources } from '../storage/database.ts';
import type { DocumentRegistry, RevisionClaim } from '../storage/registry.ts';
import { advanceReview, isReviewPhase, type ReviewSuspension } from './review.ts';
import {
  DOCUMENT_WORKFLOW_ID,
  extractStepId,
  deferredDispatch,
  providerPending,
  suspendSchema,
  matchesPipeline,
  isUnfinishedWork,
  nativeState,
  type SourceSuspension,
  type StorageSuspension,
} from './document-state.ts';

// Studio renders the public fields. The server stages the decision, so only
// an opaque decisionId (or no data during recovery) reaches the engine.
export const reviewForm = z.strictObject({
  decision: z.enum(['Confirm or correct', 'Acknowledge warnings', 'Reject document']),
  confirmedValue: z.string().optional(),
  field: z.string().optional(),
});
const resumeSchema = reviewForm.partial().catchall(z.uuid()).optional();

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
    description:
      'Check the source before confirming a value. Use YYYY-MM-DD for dates. Leave Field blank for a single issue. If validation pauses again, reopen from Recent runs.',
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
        let revision = await registry.getRevision(revisionId);
        if (revision?.runId !== runId || !isReviewPhase(revision.status)) {
          // A resume carrying review inputs must join persisted review state.
          if (resumeData !== undefined) throw new DocumentIssue('storage_unavailable');
          if (revision?.runId !== runId) return { revisionId, status: 'skipped' as const, code: 'stale_dispatch' };
          const result = await processRevision(registry, pipelines, revision, abortSignal, times);
          if ('reason' in result)
            return result.reason === deferredDispatch.reason ? suspend(result) : parkDocument(result);
          if (
            result.status === 'held' &&
            revision.reviewEnabled &&
            (await registry.getAttempt(revisionId))?.providerJobId
          ) {
            return suspend({ reason: providerPending, revisionId });
          }
          if (result.status !== 'extracted') return result;
          revision = await registry.getRevision(revisionId);
          if (revision?.runId !== runId) throw new DocumentIssue('storage_unavailable');
          if (revision.status === 'extracted') return result;
          if (!isReviewPhase(revision.status)) throw new DocumentIssue('storage_unavailable');
        }
        const pipeline = pipelines.get(revision.pipelineId);
        if (!pipeline?.enabled || !matchesPipeline(revision, pipeline)) {
          return parkDocument({ reason: 'validation_unavailable', revisionId });
        }
        const reviewed = await advanceReview(
          registry,
          pipeline,
          revision,
          z.uuid().optional().parse(resumeData?.decisionId),
        );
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

async function processRevision(
  registry: DocumentRegistry,
  pipelines: ReadonlyMap<string, ResolvedPipeline>,
  revision: RevisionClaim,
  signal: AbortSignal,
  times: () => readonly [string, string],
): Promise<WorkOutput | typeof deferredDispatch | SourceSuspension> {
  const { id: revisionId, runId } = revision;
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
