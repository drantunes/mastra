import { createTool } from '@mastra/core/tools';
import type { ResolveToolBinding } from '../../../core/contracts/governance-contracts.ts';
import { finalizeInputSchema } from '../../../core/contracts/tool-input-contracts.ts';
import type { ObservabilityGovernance } from '../governance.ts';

export function createFinalizeNoRemediationTool(governance: ObservabilityGovernance, resolve: ResolveToolBinding) {
  return createTool({
    id: 'observability_finalize_no_remediation',
    description:
      'Finalize the current cited expected-behavior or duplicate finding with a reason and archive its bound provider issue. Insufficient evidence and external dependencies cannot authorize archival.',
    inputSchema: finalizeInputSchema,
    execute: async ({ rationale }, execution) => {
      const bound = await resolve(execution, 'observability_finalize_no_remediation');
      return governance.requestDisposition({
        orgId: bound.card.orgId,
        factoryProjectId: bound.card.factoryProjectId,
        workItemId: bound.card.id,
        expectedRevision: bound.card.revision,
        ingressId: `no-remediation:${bound.binding.id}:${bound.incident.version}`,
        actor: { type: 'agent', role: bound.binding.role, bindingId: bound.binding.id },
        disposition: 'no_remediation',
        rationale,
        members: [{ incidentId: bound.incident.id, cardId: bound.card.id, version: bound.incident.version }],
      });
    },
  });
}
