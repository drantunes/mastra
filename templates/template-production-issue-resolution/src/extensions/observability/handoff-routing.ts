import type { Card } from '@mastra/factory';
import type { Handoff } from '../../core/contracts/intake-storage-contracts.ts';
import { identity } from '../../helpers/observability-identity.ts';

export function incidentSource(handoff: Handoff) {
  return {
    integrationId: 'observability',
    type: 'incident',
    workspaceId: JSON.stringify([handoff.source.provider, handoff.source.connection, handoff.source.project]),
    externalId: handoff.incidentId,
  };
}

export function investigationIngress(
  { orgId, factoryProjectId }: Pick<Handoff['application'], 'orgId' | 'factoryProjectId'>,
  incidentId: string,
  version: number,
) {
  return `observability:investigation:${identity(orgId, factoryProjectId, incidentId, String(version))}`;
}

export function terminalCardEntry(card: Pick<Card, 'stages' | 'stageHistory'>) {
  const [stage] = card.stages;
  if (card.stages.length === 1 && ['closed', 'resolved', 'archived'].includes(stage!))
    return card.stageHistory.findLast(entry => entry.stage === stage && !entry.exitedAt)?.enteredAt;
}
