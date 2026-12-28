import type { InputProcessor, OutputProcessor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { createTool, type ToolExecutionContext } from '@mastra/core/tools';
import { getFactoryAuthOrgId, getFactoryAuthUserFromContext } from '@mastra/factory/auth';
import { findSessionRunBinding } from '@mastra/factory/rules/binding-context';
import type { Bound } from '../../../core/contracts/governance-contracts.ts';
import {
  reviewOutcomeSchema,
  reviewOutcomeResultSchema,
  scopedSkillSchemas,
} from '../../../core/contracts/tool-input-contracts.ts';
import { githubRepository } from '../../../helpers/github-repository.ts';
import type { ObservabilityGovernance } from '../governance.ts';
import { preserveInputHistoryOrder } from '../thread-history.ts';
import { verifyHead } from './commit-verification.ts';
import { publishChange, recordReviewVerdict } from './review-publication.ts';

async function historicallyBound(
  governance: ObservabilityGovernance,
  requestContext?: RequestContext,
): Promise<boolean> {
  const controller = requestContext?.get('controller') as
    | { threadId?: string; resourceId?: string; sessionId?: string }
    | undefined;
  const orgId = getFactoryAuthOrgId(getFactoryAuthUserFromContext(requestContext));
  if (
    !controller?.threadId ||
    !controller.resourceId ||
    !controller.sessionId ||
    !orgId ||
    !governance.context?.runtime
  )
    return false;
  const binding = await governance.context.runtime.workItems.findRunBindingByThread({
    orgId,
    threadId: controller.threadId,
    resourceId: controller.resourceId,
    sessionId: controller.sessionId,
  });
  if (!binding) return false;
  const card = await governance.context.runtime.workItems.getForProject(
    binding.orgId,
    binding.factoryProjectId,
    binding.workItemId,
  );
  return Boolean(
    card?.externalSource?.integrationId === 'observability' || (await governance.store.ownsCard(binding.workItemId)),
  );
}

/** A revoked session must stay restricted even after its active binding disappears. */
async function sessionPolicy(governance: ObservabilityGovernance, requestContext?: RequestContext) {
  const runtime = governance.context?.runtime;
  if (!runtime) return 'unrelated';
  const binding = await findSessionRunBinding(requestContext, runtime.workItems);
  if (!binding) return (await historicallyBound(governance, requestContext)) ? 'revoked' : 'unrelated';
  const card = await runtime.workItems.getForProject(binding.orgId, binding.factoryProjectId, binding.workItemId);
  return card && (card.externalSource?.integrationId === 'observability' || (await governance.store.ownsCard(card.id)))
    ? 'active'
    : 'unrelated';
}

export function createToolProcessors(governance: ObservabilityGovernance): {
  input: InputProcessor[];
  output: OutputProcessor[];
} {
  return {
    input: [
      {
        id: 'observability-positive-tools',
        processInputStep: async args => {
          const policy = await sessionPolicy(governance, args.requestContext);
          if (policy === 'unrelated') return;
          if (policy === 'revoked') return { tools: {}, activeTools: [] };
          preserveInputHistoryOrder(args.messageList);
          let bound: Bound;
          try {
            bound = await governance.bound(args.requestContext);
          } catch {
            return { tools: {}, activeTools: [] };
          }
          const tools: Record<string, unknown> = {};
          for (const [name, raw] of Object.entries(args.tools || {})) {
            if (!(await governance.allowed(bound, name))) continue;
            const tool = raw as { description?: string; execute?: (...args: any[]) => any };
            if (tool.execute && (name === 'skill' || name === 'skill_read')) {
              // Return a Mastra Tool so processInputStep installs its schema validation boundary.
              tools[name] = createTool({
                ...tool,
                id: name,
                description: tool.description ?? name,
                inputSchema: scopedSkillSchemas[name],
                execute: async (input, execution) => {
                  const current = await governance.bound(execution?.requestContext);
                  if (!(await governance.allowed(current, name)))
                    throw new Error('Observability tool no longer authorized');
                  const selected = input.name ?? input.skill ?? input.skillName;
                  return tool.execute!({ ...input, [name === 'skill' ? 'name' : 'skillName']: selected }, execution);
                },
              });
              continue;
            }
            const reviewing = name === 'factory_report_outcome' && bound.card.stages[0] === 'review';
            tools[name] = tool.execute
              ? {
                  ...tool,
                  ...(reviewing ? { inputSchema: reviewOutcomeSchema, outputSchema: reviewOutcomeResultSchema } : {}),
                  execute: async (input: any, execution: ToolExecutionContext) => {
                    const current = await governance.bound(execution.requestContext);
                    if (!(await governance.allowed(current, name)))
                      throw new Error('Observability tool no longer authorized');
                    if (name === 'factory_report_outcome' && current.card.stages[0] === 'review') {
                      const decision = reviewOutcomeSchema.parse(input);
                      return recordReviewVerdict(governance, current, decision, execution, () =>
                        tool.execute!(decision, execution),
                      );
                    }
                    if (name.startsWith('source_control_')) {
                      if (
                        (input.repository &&
                          input.repository !== githubRepository(current.incident.application!.repository)) ||
                        input.workItem
                      )
                        throw new Error('Source-control target denied');
                      const sourceInput = {
                        ...input,
                        repository: githubRepository(current.incident.application!.repository),
                      };
                      if (name === 'source_control_create_change_request')
                        return publishChange(
                          governance,
                          current,
                          execution,
                          head => tool.execute!({ ...sourceInput, headSha: head }, execution),
                          input.headSha,
                        );
                      await verifyHead(governance, current, execution);
                      return tool.execute!(sourceInput, execution);
                    }
                    return tool.execute!(input, execution);
                  },
                }
              : raw;
          }
          return { tools, activeTools: Object.keys(tools) };
        },
      },
    ],
    output: [
      {
        id: 'observability-tool-enforcement',
        processOutputStep: async args => {
          const policy = await sessionPolicy(governance, args.requestContext);
          if (policy === 'revoked' && args.toolCalls?.length)
            args.abort('Observability session binding is no longer active');
          if (policy !== 'active') return args.messages;
          for (const call of args.toolCalls || [])
            if (!(await governance.allowed(await governance.bound(args.requestContext), call.toolName)))
              args.abort('Tool denied by observability execution policy');
          return args.messages;
        },
      },
    ],
  };
}
