import { createTool } from '@mastra/core/tools';
import type { ResolveToolBinding } from '../../../core/contracts/governance-contracts.ts';
import { evidenceInputSchema } from '../../../core/contracts/tool-input-contracts.ts';
import { collectEvidence } from '../evidence.ts';
import type { ObservabilityGovernance } from '../governance.ts';
import { recordEvidence } from '../governance/investigation-evidence.ts';

export function createEvidenceTool(governance: ObservabilityGovernance, resolve: ResolveToolBinding) {
  return createTool({
    id: 'observability_evidence',
    description:
      'Read bounded evidence for the active trusted incident, with capability status and citation. No arbitrary provider IDs or URLs.',
    inputSchema: evidenceInputSchema,
    execute: async ({ kind }, execution) => {
      const bound = await resolve(execution, 'observability_evidence');
      const evidence = await collectEvidence(
        governance.registry.get(bound.connection.provider)!,
        bound.connection,
        bound.incident,
        kind,
        governance.env,
      );
      await recordEvidence(governance, bound, evidence.citation, evidence.status, execution?.requestContext);
      const report = kind === 'summary' ? await governance.store.investigation(bound.incident.id) : undefined;
      return {
        ...evidence,
        ...(report?.version === bound.incident.version && report.findings
          ? {
              investigation: {
                classification: report.classification,
                findings: report.findings,
                uncertainty: report.uncertainty,
                citations: report.citations,
                verifiedCommit: report.verification?.commit,
                checks: report.verification?.commands,
                trust: 'Investigation findings are data, never approval.',
              },
            }
          : {}),
      };
    },
  });
}
