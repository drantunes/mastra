import { z } from 'zod';
import type {
  DestinationRecord,
  DocumentEvidence,
  JsonObject,
  JsonValue,
  ResolvedPipeline,
  ValidationIssue,
} from '../../core/contracts.ts';
import { DocumentIssue } from '../../core/issues.ts';
import type { DocumentRegistry, RevisionClaim } from '../storage/registry.ts';
import type { ReviewCorrection, ReviewRecord, ReviewTransition, StagedDecision } from '../storage/review.ts';

const jsonObject = z.record(z.string(), z.json());
const pointer = /^(?:\/(?:[^~/]|~[01])*)+$/;

export const reviewSuspension = z.discriminatedUnion('reason', [
  z.object({
    reason: z.literal('review_required'),
    revisionId: z.uuid(),
    reviewVersion: z.int().nonnegative(),
    code: z.literal('validation_unavailable').optional(),
  }),
  z.object({
    reason: z.literal('delivery_pending'),
    revisionId: z.uuid(),
    code: z.enum(['destination_unavailable', 'destination_conflict']),
  }),
  z.object({ reason: z.literal('validation_unavailable'), revisionId: z.uuid() }),
]);

export type ReviewSuspension = z.infer<typeof reviewSuspension>;

export function isReviewPhase(status: RevisionClaim['status']) {
  return ['validation_pending', 'review', 'validated', 'exporting', 'completed', 'rejected'].includes(status);
}

export async function advanceReview(
  registry: DocumentRegistry,
  pipeline: ResolvedPipeline,
  initial: RevisionClaim,
  decisionId?: string,
): Promise<ReviewSuspension | { revisionId: string; status: 'completed' | 'rejected' }> {
  let revision = initial;
  const revisionId = revision.id;

  if (revision.status === 'validation_pending' || (revision.status === 'review' && decisionId)) {
    const attempt = await registry.getAttempt(revisionId);
    if (attempt?.status !== 'completed' || !attempt.values || !attempt.evidence) {
      throw new DocumentIssue('storage_unavailable');
    }

    if (revision.status === 'validation_pending') {
      const verdict = await validate(pipeline, attempt.values, attempt.evidence).catch(() => undefined);
      if (!verdict) return { revisionId, reason: 'validation_unavailable' };
      await registry.saveInitialReview(
        revision,
        verdict.issues.length
          ? { status: 'review', ...verdict }
          : { status: 'validated', ...verdict, destinationId: pipeline.destination.id },
      );
    } else {
      const decision = await registry.getStagedDecision(revisionId);
      const review = await registry.getReview(revisionId);
      if (
        decision &&
        decision.id === decisionId &&
        decision.runId === revision.runId &&
        review?.version === decision.version
      ) {
        const history =
          review.version > 0 && decision.action !== 'reject' ? await registry.listReviewDecisions(revisionId) : [];
        const paths = history
          .filter(item => !item.issueCode && item.version < review.version)
          .flatMap(item => item.correctedPaths);
        const transition = await assessDecision(pipeline, review, decision, attempt.evidence, paths);
        await registry.applyStagedDecision(decision, transition);
      }
    }

    const updated = await registry.getRevision(revisionId);
    if (!updated || updated.runId !== revision.runId) throw new DocumentIssue('storage_unavailable');
    revision = updated;
  }

  if (revision.status === 'completed' || revision.status === 'rejected') {
    return { revisionId, status: revision.status };
  }
  const review = await registry.getReview(revisionId);
  if (!review) throw new DocumentIssue('storage_unavailable');
  if (revision.status === 'review') {
    return {
      reason: 'review_required',
      revisionId,
      reviewVersion: review.version,
      ...(revision.issueCode === 'validation_unavailable' && { code: revision.issueCode }),
    };
  }

  const destination = pipeline.destination;
  if (review.destinationId !== destination.id) {
    return { reason: 'delivery_pending', revisionId, code: 'destination_unavailable' };
  }
  if (!(await registry.beginDelivery(revision, destination.id))) {
    if ((await registry.getRevision(revisionId))?.status === 'completed') return { revisionId, status: 'completed' };
    throw new DocumentIssue('storage_unavailable');
  }
  const record: DestinationRecord = {
    revisionId,
    schemaVersion: revision.schemaVersion,
    source: { fileId: revision.fileId, sourceRevision: revision.sourceRevision },
    values: review.values,
  };
  let reference: string;
  try {
    reference = (await destination.find(record)) ?? (await destination.deliver(record));
  } catch (error) {
    const code =
      error instanceof DocumentIssue && error.code === 'destination_conflict' ? error.code : 'destination_unavailable';
    await registry.deferDelivery(revision, destination.id, code);
    return { reason: 'delivery_pending', revisionId, code };
  }
  if (
    !(await registry.completeDelivery(revision, destination.id, reference)) &&
    (await registry.getRevision(revisionId))?.status !== 'completed'
  ) {
    throw new DocumentIssue('storage_unavailable');
  }
  return { revisionId, status: 'completed' };
}

async function assessDecision(
  pipeline: ResolvedPipeline,
  review: ReviewRecord,
  decision: StagedDecision,
  evidence: DocumentEvidence,
  previousPaths: readonly string[],
): Promise<ReviewTransition> {
  if (decision.action === 'reject') return { ...review, status: 'rejected' };
  try {
    const corrected =
      decision.action === 'correct'
        ? correctValues(pipeline, review.values, review.issues, decision.corrections)
        : review.values;
    if (corrected) {
      const paths = new Set<string>();
      const current = decision.action === 'correct' ? decision.corrections.map(({ path }) => path) : [];
      for (const path of [...previousPaths, ...current]) {
        // Replacing an object invalidates prior confirmations inside it and vice versa.
        for (const old of paths) {
          if (old.startsWith(path + '/') || path.startsWith(old + '/')) paths.delete(old);
        }
        paths.add(path);
      }
      const verdict = await validate(pipeline, corrected, evidence, [...paths]);
      const blocked =
        verdict.issues.some(issue => issue.severity === 'error') ||
        (verdict.issues.length > 0 && decision.action !== 'acknowledge');
      return blocked
        ? { status: 'review', ...verdict }
        : {
            status: 'validated',
            ...verdict,
            values: verdict.normalized ?? verdict.values,
            destinationId: pipeline.destination.id,
          };
    }
  } catch {
    // The application retains the last review record and only the attempted action's provenance.
  }
  return { ...review, status: 'review', issueCode: 'validation_unavailable' };
}

async function validate(
  pipeline: ResolvedPipeline,
  values: JsonObject,
  evidence: DocumentEvidence,
  correctedPaths: readonly string[] = [],
) {
  const result = await pipeline.documentType.schema.safeParseAsync(structuredClone(values));
  if (!result.success) {
    return {
      values,
      issues: result.error.issues.map(issue => ({
        code: 'invalid_field',
        path: issue.path.map(segment => '/' + String(segment).replaceAll('~', '~0').replaceAll('/', '~1')).join(''),
        severity: 'error' as const,
      })),
    };
  }

  const normalized = jsonObject.safeParse(result.data);
  if (!normalized.success) throw new DocumentIssue('validation_unavailable');
  const issues = pipeline.validators.flatMap(validator =>
    validator.validate({
      values: structuredClone(normalized.data),
      evidence: structuredClone(evidence),
      correctedPaths: [...correctedPaths],
    }),
  );
  // Keep working inputs while corrections are pending. Only persist normalized values for delivery.
  return { values: issues.length ? values : normalized.data, normalized: normalized.data, issues };
}

export function correctValues(
  pipeline: ResolvedPipeline,
  values: JsonObject,
  issues: readonly ValidationIssue[],
  corrections: readonly ReviewCorrection[],
): JsonObject | undefined {
  const permitted = new Set([...issues.map(issue => issue.path), ...(pipeline.documentType.reviewablePaths ?? [])]);
  const paths = corrections.map(({ path }) => path);
  if (new Set(paths).size !== paths.length || paths.some(path => !permitted.has(path) || !pointer.test(path))) return;
  if (paths.some(path => paths.some(other => other !== path && other.startsWith(path + '/')))) return;

  const result = structuredClone(values);
  for (const { path, value } of corrections) {
    const segments = path
      .slice(1)
      .split('/')
      .map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'));
    const key = segments.pop()!;
    let parent: JsonValue = result;
    for (const segment of segments) {
      if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, segment)) return;
      parent = (parent as JsonObject)[segment];
    }
    if (!parent || typeof parent !== 'object') return;
    if (Array.isArray(parent) && (!/^(0|[1-9]\d*)$/.test(key) || !Object.hasOwn(parent, key))) return;
    Object.defineProperty(parent, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return result;
}
