import type { Card } from '@mastra/factory';
import { reportedPhaseOutcome } from '@mastra/factory/boards/phase-outcomes';
import { isDeepStrictEqual } from 'node:util';
import type { Bound } from '../../../core/contracts/governance-contracts.ts';
import type { Investigation, ReviewVerification } from '../../../core/contracts/investigation-contracts.ts';

export const reviewVerificationRequired = 'Current reviewer verification is required';
export const publicationPending = 'Review publication is in progress or needs reconciliation';
export const verdictPending = 'Review verdict is in progress';
export const reviewLeaseMs = 120000;

export function currentReviewVerification(
  bound: Pick<Bound, 'incident' | 'card'>,
  bindingId: string,
  report?: Investigation,
): ReviewVerification | undefined {
  const receipt = report?.reviewVerification;
  const commands = bound.incident.application?.verificationCommands;
  if (
    receipt &&
    commands?.length &&
    receipt.attemptId === report?.reviewVerificationAttemptId &&
    receipt.version === bound.incident.version &&
    receipt.version === report?.version &&
    receipt.workItemId === bound.card.id &&
    receipt.workItemId === report?.workItemId &&
    receipt.bindingId === bindingId &&
    receipt.commit === report?.verification?.commit &&
    isDeepStrictEqual(receipt.commands, commands)
  )
    return receipt;
}

export function approvedReview(report: Investigation, receipt: ReviewVerification) {
  return (
    report.reviewApproval?.bindingId === receipt.bindingId &&
    report.reviewApproval.commit === receipt.commit &&
    report.reviewApproval.verificationAttemptId === receipt.attemptId
  );
}

export function verdictInProgress(report?: Investigation) {
  return (report?.reviewVerdict?.leaseUntil ?? 0) > Date.now();
}

/** Factory stamps the active phase visit. Earlier visits cannot authorize publication or rework. */
export function matchesReviewOutcome(
  card: Card,
  bindingId: string,
  head: string,
  decision: 'approve' | 'request-changes',
) {
  const stamp = reportedPhaseOutcome(card, 'review');
  return (
    stamp?.source === 'reported' &&
    stamp.bindingId === bindingId &&
    stamp.headSha === head &&
    stamp.outcome === decision &&
    stamp.to === (decision === 'approve' ? 'human-review' : 'building')
  );
}
