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
