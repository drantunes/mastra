import { createTool } from '@mastra/core/tools';
import type { ResolveToolBinding } from '../../../core/contracts/governance-contracts.ts';
import { reportSchema } from '../../../core/contracts/investigation-contracts.ts';
import { redact } from '../../../helpers/redact-sensitive-text.ts';
import { actionable } from '../approval-policy.ts';
import type { ObservabilityGovernance } from '../governance.ts';

export function createRecordInvestigationTool(governance: ObservabilityGovernance, resolve: ResolveToolBinding) {
  return createTool({
    id: 'observability_record_investigation',
    description:
      'Publish a redacted cited investigation and uncertainty on this native incident. Required before a native terminal triage outcome.',
    inputSchema: reportSchema,
    execute: async (input, execution) => {
      const bound = await resolve(execution, 'observability_record_investigation');
      await governance.store.updateInvestigation(
        bound.connection,
        bound.incident.id,
        bound.incident.version,
        current => {
          if (
            !current?.evidence ||
            current.version !== bound.incident.version ||
            current.evidence.bindingId !== bound.binding.id ||
            input.citations.some(citation => !current.evidence!.citations.includes(citation))
          )
            throw new Error('Citations must come from evidence read by this bound session');
          return {
            value: {
              ...current,
              ...input,
              findings: redact(input.findings),
              uncertainty: redact(input.uncertainty),
              incidentId: bound.incident.id,
              workItemId: bound.card.id,
              version: bound.incident.version,
              bindingId: bound.binding.id,
              recordedAt: new Date().toISOString(),
            },
            result: undefined,
          };
        },
      );
      const { remediation, issueCreationAuthorized } = bound.incident.application!;
      const canFileIssue = remediation === 'issue-driven' && issueCreationAuthorized && governance.github;
      const blocked =
        remediation === 'issue-driven' && !canFileIssue
          ? 'Downstream issue filing is not configured and authorized; report only.'
          : undefined;
      let next = 'closed';
      if (actionable(input)) {
        if (remediation === 'direct') next = 'await_approval';
        else if (canFileIssue) next = 'observability_file_issue';
      }
      return { recorded: true, policy: remediation, blocked, next };
    },
  });
}
