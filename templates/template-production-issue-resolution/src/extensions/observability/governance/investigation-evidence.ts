import type { RequestContext } from '@mastra/core/request-context';
import { findSessionRunBinding } from '@mastra/factory/rules/binding-context';
import type { Bound } from '../../../core/contracts/governance-contracts.ts';
import type { Investigation } from '../../../core/contracts/investigation-contracts.ts';
import type { ObservabilityGovernance } from '../governance.ts';

export async function currentReportFor(governance: ObservabilityGovernance, bound: Bound): Promise<Investigation> {
  const report = await governance.store.investigation(bound.incident.id);
  if (!report || report.workItemId !== bound.card.id || report.version !== bound.incident.version)
    throw new Error('Current bound investigation required');
  return report;
}

export async function recheckReviewBinding(
  governance: ObservabilityGovernance,
  bound: Bound,
  requestContext?: RequestContext,
) {
  const current = await governance.bound(requestContext);
  if (
    current.binding.id !== bound.binding.id ||
    current.card.id !== bound.card.id ||
    current.card.stages[0] !== 'review' ||
    current.incident.version !== bound.incident.version
  )
    throw new Error('Review binding or incident version changed');
  return current;
}

export async function recordEvidence(
  governance: ObservabilityGovernance,
  bound: Bound,
  citation: string,
  status: string,
  requestContext?: RequestContext,
) {
  await governance.store.updateInvestigation(
    bound.connection,
    bound.incident.id,
    bound.incident.version,
    async current => {
      // Recheck under the same connection guard used for the evidence write.
      // Calling bound() here would also read the guarded connection.
      const runtime = governance.context?.runtime;
      const active = runtime && (await findSessionRunBinding(requestContext, runtime.workItems));
      if (active?.id !== bound.binding.id) throw new Error('Evidence session binding changed');
      return {
        value: {
          incidentId: bound.incident.id,
          workItemId: bound.card.id,
          version: bound.incident.version,
          bindingId: bound.binding.id,
          classification: 'insufficient_evidence',
          findings: '',
          uncertainty: 'Investigation pending',
          citations: [],
          recordedAt: new Date().toISOString(),
          ...(current?.version === bound.incident.version ? current : {}),
          ...(current?.issue ? { issue: current.issue } : {}),
          capabilityStatuses: {
            ...(current?.version === bound.incident.version && current.evidence?.bindingId === bound.binding.id
              ? current.capabilityStatuses
              : {}),
            [citation]: status,
          },
          evidence: {
            bindingId: bound.binding.id,
            citations: [
              ...new Set([
                ...(current?.version === bound.incident.version && current?.evidence?.bindingId === bound.binding.id
                  ? current.evidence.citations
                  : []),
                citation,
              ]),
            ].slice(-40),
            statuses: [
              ...new Set([
                ...(current?.version === bound.incident.version && current?.evidence?.bindingId === bound.binding.id
                  ? current.evidence.statuses
                  : []),
                `${citation}:${status}`,
              ]),
            ].slice(-40),
          },
        },
        result: undefined,
      };
    },
  );
}
