import type { Card, FactoryBoardEngine } from '@mastra/factory';
import type { InvestigationRefresh } from '../../core/contracts/governance-contracts.ts';
import type { Investigation } from '../../core/contracts/investigation-contracts.ts';

export const actionable = (report?: Pick<Investigation, 'classification'>) =>
  report && ['confirmed_defect', 'performance_regression'].includes(report.classification);
export function mayRefreshDirectInvestigation({
  stage,
  direct,
  human,
  currentReport,
  currentApproval,
}: InvestigationRefresh) {
  if (!direct || !human) return false;
  if (stage === 'awaiting-approval') return !currentReport;
  return (
    (stage === 'building' || stage === 'review' || stage === 'approval-superseded') &&
    (!currentReport || !currentApproval)
  );
}

/** An initial approval establishes authority. Returning from review requires
 * the existing build approval to remain effective for this incident version. */
export function buildTransition(
  card: Card,
  request: Parameters<FactoryBoardEngine['requestMove']>[0],
  report: Investigation | undefined,
  eligibleForApproval: boolean,
) {
  if (!eligibleForApproval) return;
  const stage = card.stages[0];
  const human = request.actor.type === 'human' && request.ingress.type === 'human';
  const outcome = card.metadata?.phaseOutcome as { bindingId?: string; outcome?: string; source?: string } | undefined;
  const rework =
    stage === 'review' &&
    request.actor.type === 'agent' &&
    request.actor.role === 'review' &&
    request.ingress.type === 'agent' &&
    outcome?.bindingId === request.actor.bindingId &&
    outcome?.source === 'verdict' &&
    outcome.outcome === 'request-changes' &&
    card.metadata?.selfReviewVerdict === 'request changes' &&
    !card.metadata.selfReviewNeedsHuman &&
    report?.verification &&
    card.metadata.selfReviewedHeadSha === report.verification.commit;
  const humanRework =
    stage === 'human-review' &&
    human &&
    report?.changeRequest &&
    report.changeRequest.commit === report.verification?.commit;
  if (stage === 'awaiting-approval' && human) return 'initial-approval';
  if (rework || humanRework) return 'revision';
}
