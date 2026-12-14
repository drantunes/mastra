import { createTool } from '@mastra/core/tools';
import type { ResolveToolBinding } from '../../../core/contracts/governance-contracts.ts';
import { emptyInputSchema } from '../../../core/contracts/tool-input-contracts.ts';
import type { ObservabilityGovernance } from '../governance.ts';
import { fileIssue } from '../governance/downstream-issue.ts';

export function createFileIssueTool(governance: ObservabilityGovernance, resolve: ResolveToolBinding) {
  return createTool({
    id: 'observability_file_issue',
    description:
      'File one authorized downstream GitHub issue for the confirmed defect. Ambiguous writes reconcile without blind retry.',
    inputSchema: emptyInputSchema,
    execute: async (_, execution) => fileIssue(governance, await resolve(execution, 'observability_file_issue')),
  });
}
