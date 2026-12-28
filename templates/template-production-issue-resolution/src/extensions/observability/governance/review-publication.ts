import type { RequestContext } from '@mastra/core/request-context';
import type { ToolExecutionContext } from '@mastra/core/tools';
import { randomUUID } from 'node:crypto';
import type { Bound, ReviewLease } from '../../../core/contracts/governance-contracts.ts';
import type { Connection } from '../../../core/contracts/observability-config-contracts.ts';
import { reviewOutcomeResultSchema } from '../../../core/contracts/tool-input-contracts.ts';
import { githubRepository } from '../../../helpers/github-repository.ts';
import type { ObservabilityGovernance } from '../governance.ts';
import { verifyHead } from './commit-verification.ts';
import { currentReportFor, recheckReviewBinding } from './investigation-evidence.ts';
import { changeScope, findPublishedChange, readPublishedChange } from './published-change.ts';
import {
  matchesReviewOutcome,
  approvedReview,
  currentReviewVerification,
  publicationPending,
  reviewLeaseMs,
  reviewVerificationRequired,
  verdictInProgress,
  verdictPending,
} from './review-policy.ts';

async function changeReviewLease(
  governance: ObservabilityGovernance,
  bound: Bound,
  operation: ReviewLease,
  token: string,
  leaseUntil?: number,
) {
  await governance.store.updateInvestigation(bound.connection, bound.incident.id, bound.incident.version, report => {
    const reservation = report?.[operation];
    if (!report || reservation?.token !== token || (leaseUntil && reservation.leaseUntil <= Date.now()))
      throw new Error('Review reservation changed');
    return {
      value: {
        ...report,
        [operation]: leaseUntil === undefined ? undefined : { ...reservation, leaseUntil },
      },
      result: undefined,
    };
  });
}

function renewReviewLease(governance: ObservabilityGovernance, bound: Bound, operation: ReviewLease, token: string) {
  return setInterval(() => {
    void changeReviewLease(governance, bound, operation, token, Date.now() + reviewLeaseMs).catch(() => {});
  }, reviewLeaseMs / 4).unref();
}

export async function recordReviewVerdict(
  governance: ObservabilityGovernance,
  bound: Bound,
  input: { outcome: 'approve' | 'request-changes'; headSha: string },
  execution: ToolExecutionContext,
  record: () => Promise<unknown>,
) {
  const { outcome, headSha: head } = input;
  const approving = outcome === 'approve';
  const previous = await currentReportFor(governance, bound);
  if (previous.verification?.commit !== head) throw new Error('Review must cover the verified commit');
  if (verdictInProgress(previous)) throw new Error(verdictPending);
  if (previous.reviewPublication) {
    if (approving) throw new Error(publicationPending + '. Run verification to reconcile the previous publication.');
    await reconcilePendingPublication(governance, bound, execution.requestContext);
  }
  if (approving && (await verifyHead(governance, bound, execution, true)) !== head)
    throw new Error(reviewVerificationRequired);
  const reviewer = await recheckReviewBinding(governance, bound, execution.requestContext);
  const token = randomUUID();
  const receipt = await governance.store.updateInvestigation(
    reviewer.connection,
    reviewer.incident.id,
    reviewer.incident.version,
    report => {
      if (
        report?.verification?.commit !== head ||
        report.version !== reviewer.incident.version ||
        report.workItemId !== reviewer.card.id
      )
        throw new Error('Verified report changed');
      if (verdictInProgress(report)) throw new Error(verdictPending);
      if (report.reviewPublication) throw new Error(publicationPending);
      const receipt = approving ? currentReviewVerification(reviewer, reviewer.binding.id, report) : undefined;
      if (approving && !receipt) throw new Error(reviewVerificationRequired);
      return {
        value: {
          ...report,
          reviewApproval: undefined,
          reviewVerdict: {
            token,
            leaseUntil: Date.now() + reviewLeaseMs,
            bindingId: reviewer.binding.id,
            commit: head,
            verificationAttemptId: receipt?.attemptId,
          },
        },
        result: receipt,
      };
    },
  );
  const heartbeat = renewReviewLease(governance, reviewer, 'reviewVerdict', token);
  let completed = false;
  try {
    const result = reviewOutcomeResultSchema.parse(await record());
    const latest = await recheckReviewBinding(governance, reviewer, execution.requestContext);
    if (result.outcome !== outcome || !matchesReviewOutcome(latest.card, latest.binding.id, head, outcome))
      throw new Error('The current native verdict does not match the recorded verdict');
    await governance.store.updateInvestigation(
      latest.connection,
      latest.incident.id,
      latest.incident.version,
      report => {
        const pending = report?.reviewVerdict;
        if (
          !report ||
          pending?.token !== token ||
          pending.leaseUntil <= Date.now() ||
          pending.bindingId !== latest.binding.id ||
          pending.commit !== head ||
          pending.verificationAttemptId !== receipt?.attemptId ||
          report.verification?.commit !== head ||
          report.workItemId !== latest.card.id ||
          report.version !== latest.incident.version ||
          report.reviewPublication
        )
          throw new Error('Review verdict reservation changed');
        if (receipt && currentReviewVerification(latest, latest.binding.id, report)?.attemptId !== receipt.attemptId)
          throw new Error(reviewVerificationRequired);
        return {
          value: {
            ...report,
            reviewVerdict: undefined,
            reviewApproval: receipt && {
              bindingId: receipt.bindingId,
              commit: receipt.commit,
              verificationAttemptId: receipt.attemptId,
            },
          },
          result: undefined,
        };
      },
    );
    completed = true;
    return approving
      ? {
          ...result,
          note: 'Call source_control_create_change_request on this verified head before ending the run. Human review requires a confirmed open change request.',
        }
      : result;
  } finally {
    clearInterval(heartbeat);
    if (!completed) await changeReviewLease(governance, reviewer, 'reviewVerdict', token).catch(() => {});
  }
}

export async function publishChange(
  governance: ObservabilityGovernance,
  bound: Bound,
  execution: ToolExecutionContext,
  create: (head: string) => Promise<{ url?: unknown }>,
  requestedHead?: string,
) {
  const head = await verifyHead(governance, bound, execution, true);
  if (requestedHead !== undefined && requestedHead !== head)
    throw new Error('Change request must use the verified commit');
  const reviewer = await recheckReviewBinding(governance, bound, execution.requestContext);
  const scope = changeScope(reviewer, head);
  const previous = await currentReportFor(governance, reviewer);
  if (verdictInProgress(previous)) throw new Error(verdictPending);
  if (previous.reviewPublication) {
    const receipt = currentReviewVerification(reviewer, reviewer.binding.id, previous);
    if (!receipt || receipt.commit !== head) throw new Error(reviewVerificationRequired);
    if (!approvedReview(previous, receipt)) throw new Error('Current review must approve this revision');
    await reconcilePendingPublication(governance, reviewer, execution.requestContext);
  }
  const token = randomUUID();
  const { receipt, existing } = await governance.store.updateInvestigation(
    reviewer.connection,
    reviewer.incident.id,
    reviewer.incident.version,
    report => {
      if (verdictInProgress(report)) throw new Error(verdictPending);
      const receipt = currentReviewVerification(reviewer, reviewer.binding.id, report);
      if (!receipt || !report || receipt.commit !== head) throw new Error(reviewVerificationRequired);
      if (!approvedReview(report, receipt)) throw new Error('Current review must approve this revision');
      if (!matchesReviewOutcome(reviewer.card, reviewer.binding.id, head, 'approve'))
        throw new Error('Native self-review must approve the tested commit');
      if (report.reviewPublication) throw new Error(publicationPending);
      return {
        value: {
          ...report,
          reviewPublication: {
            token,
            leaseUntil: Date.now() + reviewLeaseMs,
            bindingId: reviewer.binding.id,
            verificationAttemptId: receipt.attemptId,
            commit: head,
            branch: scope.branch,
            base: scope.base,
          },
        },
        result: { receipt, existing: report.changeRequest },
      };
    },
  );
  // The lease transfers ownership of recovery. Even after expiry, the durable
  // reservation pins the verification until the provider outcome is reconciled.
  const heartbeat = renewReviewLease(governance, reviewer, 'reviewPublication', token);
  let completed = false;
  let uncertain = false;
  try {
    const active = await recheckReviewBinding(governance, reviewer, execution.requestContext);
    const known =
      existing && (await readPublishedChange(governance, active, scope, existing.url, existing.commit !== head));
    if (!known) {
      await changeReviewLease(governance, active, 'reviewPublication', token, Date.now() + reviewLeaseMs);
      // A takeover can reconcile the same approved SHA if the caller loses the response.
      uncertain = true;
    }
    const published = known ? { url: known.url, headSha: head, existing: true } : await create(head);
    if (typeof published?.url !== 'string') throw new Error('Change request scope mismatch');
    const confirmed = known ?? (await readPublishedChange(governance, active, scope, published.url));
    const { url } = confirmed;
    const closed = !confirmed.open;
    const latestHead = await verifyHead(governance, active, execution);
    const latest = await recheckReviewBinding(governance, reviewer, execution.requestContext);
    await governance.store.updateInvestigation(
      latest.connection,
      latest.incident.id,
      latest.incident.version,
      report => {
        if (
          report?.reviewPublication?.token !== token ||
          latestHead !== head ||
          currentReviewVerification(latest, latest.binding.id, report)?.attemptId !== receipt.attemptId ||
          !approvedReview(report, receipt) ||
          !matchesReviewOutcome(latest.card, latest.binding.id, head, 'approve')
        )
          throw new Error('Verified report changed');
        return {
          value: {
            ...report,
            reviewPublication: undefined,
            changeRequest: closed
              ? { url, commit: head, closed: true }
              : { url, commit: head, reviewBindingId: receipt.bindingId, verificationAttemptId: receipt.attemptId },
          },
          result: undefined,
        };
      },
    );
    completed = true;
    if (closed) throw new Error('The verified change request is closed or merged');
    return published;
  } finally {
    clearInterval(heartbeat);
    // Release ownership for retry. Preserve the pending write until a retry checks the provider.
    if (!completed)
      await changeReviewLease(governance, reviewer, 'reviewPublication', token, uncertain ? 0 : undefined).catch(
        () => {},
      );
  }
}

export async function reconcilePendingPublication(
  governance: ObservabilityGovernance,
  bound: Bound,
  requestContext?: RequestContext,
) {
  const report = await currentReportFor(governance, bound);
  const pending = report.reviewPublication;
  if (!pending) return;
  const scope = changeScope(bound, pending.commit);
  const receipt = currentReviewVerification(bound, pending.bindingId, report);
  if (
    pending.leaseUntil > Date.now() ||
    receipt?.attemptId !== pending.verificationAttemptId ||
    receipt.commit !== pending.commit ||
    scope.branch !== pending.branch ||
    scope.base !== pending.base
  )
    throw new Error(publicationPending);
  const existing = report.changeRequest;
  const confirmed =
    (existing &&
      (await readPublishedChange(governance, bound, scope, existing.url, existing.commit !== scope.commit))) ||
    (await findPublishedChange(governance, bound, scope));
  if (!confirmed)
    throw new Error(
      publicationPending +
        '. No matching PR yet. Retry reconciliation or have an administrator confirm that the provider did not create it.',
    );
  const reviewer = await recheckReviewBinding(governance, bound, requestContext);
  await governance.store.updateInvestigation(
    reviewer.connection,
    reviewer.incident.id,
    reviewer.incident.version,
    current => {
      if (
        current?.reviewPublication?.token !== pending.token ||
        current.reviewPublication.leaseUntil > Date.now() ||
        currentReviewVerification(reviewer, pending.bindingId, current)?.attemptId !== receipt.attemptId ||
        reviewer.card.sessions.work?.branch !== pending.branch ||
        reviewer.incident.application?.branch !== pending.base
      )
        throw new Error('Publication reservation changed');
      // A readback preserves the provider result without authorizing handoff.
      return {
        value: {
          ...current,
          reviewPublication: undefined,
          changeRequest: { url: confirmed.url, commit: scope.commit, ...(confirmed.open ? {} : { closed: true }) },
        },
        result: undefined,
      };
    },
  );
}

// An empty history cannot settle a write. Only an administrator who has
// independently confirmed non-creation may clear this specific expired token.
export async function clearFailedPublication(
  governance: ObservabilityGovernance,
  connection: Connection,
  input: { incidentId: string; version: number; token: string },
  operator: string,
) {
  const { incidentId, version, token } = input;
  const incident = await governance.store.incident(incidentId);
  if (
    !incident?.application ||
    incident.connection !== connection.id ||
    incident.version !== version ||
    !(await governance.store.connectionActive(connection))
  )
    throw new Error(publicationPending);
  const report = await governance.store.investigation(incidentId);
  const pending = report?.reviewPublication;
  if (!pending || report.version !== version || pending.token !== token || pending.leaseUntil > Date.now())
    throw new Error(publicationPending);
  const { branch, base, commit } = pending;
  const repository = githubRepository(incident.application.repository);
  if (await findPublishedChange(governance, { incident }, { branch, base, commit, repository }))
    throw new Error(publicationPending);
  await governance.store.updateInvestigation(connection, incidentId, version, current => {
    if (
      !current ||
      current.version !== version ||
      current.reviewPublication?.token !== token ||
      current.reviewPublication.leaseUntil > Date.now()
    )
      throw new Error(publicationPending);
    return {
      value: {
        ...current,
        reviewPublication: undefined,
        publicationClearance: { token, operator, at: new Date().toISOString() },
      },
      result: undefined,
    };
  });
}
