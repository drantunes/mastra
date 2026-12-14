import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ResolveToolBinding } from '../../../core/contracts/governance-contracts.ts';
import { emptyInputSchema } from '../../../core/contracts/tool-input-contracts.ts';
import type { ObservabilityGovernance } from '../governance.ts';
import { comparisonFor, verifyHead } from '../governance/commit-verification.ts';
import { recheckReviewBinding } from '../governance/investigation-evidence.ts';
import { publicationPending, verdictInProgress, verdictPending } from '../governance/review-policy.ts';
import { reconcilePendingPublication } from '../governance/review-publication.ts';
import { withCheckout } from '../session-checkout.ts';

export function createVerifyTool(
  governance: ObservabilityGovernance,
  resolve: ResolveToolBinding,
  requestContext: RequestContext,
) {
  return createTool({
    id: 'observability_verify',
    description:
      'Run and record the operator-configured checks on the final clean commit. Building verification permits push. Review verification permits approval of the tested SHA.',
    inputSchema: emptyInputSchema,
    execute: async (_, execution) => {
      const bound = await resolve(execution, 'observability_verify');
      if (!(await governance.buildAuthorized(bound))) throw new Error('Human build authorization required');
      const attemptId = bound.card.stages[0] === 'review' ? randomUUID() : undefined;
      const commands = structuredClone(bound.incident.application!.verificationCommands || []);
      if (attemptId) await reconcilePendingPublication(governance, bound, execution.requestContext || requestContext);
      // Make the latest attempt durable before touching the checkout. Any failure or interruption
      // leaves the previous receipt readable, but publication only accepts the latest attempt.
      const reviewedHead = attemptId
        ? await governance.store.updateInvestigation(
            bound.connection,
            bound.incident.id,
            bound.incident.version,
            report => {
              if (
                !report?.verification ||
                report.version !== bound.incident.version ||
                report.workItemId !== bound.card.id
              )
                throw new Error('Current bound Building verification required');
              if (verdictInProgress(report)) throw new Error(verdictPending);
              if (report.reviewPublication) throw new Error(publicationPending);
              return {
                value: { ...report, reviewVerificationAttemptId: attemptId },
                result: report.verification.commit,
              };
            },
          )
        : undefined;
      if (!commands.length) throw new Error('Operator verification commands are required');
      return withCheckout(bound, execution, async ({ run }) => {
        const head = await run('git', ['rev-parse', 'HEAD']);
        if (await run('git', ['status', '--porcelain', '--untracked-files=normal'])) {
          if (attemptId) throw new Error('Verify the final clean commit before publishing');
          throw new Error('Commit the final change before verification');
        }
        if (attemptId && head !== reviewedHead) throw new Error('Review must check the verified commit');
        for (const command of commands) await run(command.command, command.args, true, [], true);
        if (
          head !== (await run('git', ['rev-parse', 'HEAD'])) ||
          (await run('git', ['status', '--porcelain', '--untracked-files=normal']))
        )
          throw new Error('Verification changed the tested checkout');
        await comparisonFor(governance, bound, head, run, attemptId ? 'review' : 'building');
        if (attemptId) {
          if (head !== (await verifyHead(governance, bound, execution))) throw new Error('Reviewed commit changed');
          const reviewer = await recheckReviewBinding(governance, bound, execution.requestContext || requestContext);
          await governance.store.updateInvestigation(
            reviewer.connection,
            reviewer.incident.id,
            reviewer.incident.version,
            report => {
              if (
                report?.reviewVerificationAttemptId !== attemptId ||
                report.version !== reviewer.incident.version ||
                report.workItemId !== reviewer.card.id ||
                report.verification?.commit !== head ||
                !isDeepStrictEqual(commands, reviewer.incident.application?.verificationCommands)
              )
                throw new Error('Review verification attempt changed');
              return {
                value: {
                  ...report,
                  reviewVerification: {
                    attemptId,
                    version: reviewer.incident.version,
                    workItemId: reviewer.card.id,
                    bindingId: reviewer.binding.id,
                    commit: head,
                    commands,
                    verifiedAt: new Date().toISOString(),
                  },
                },
                result: undefined,
              };
            },
          );
          return { verified: true, commit: head, next: 'Review this commit and record the native verdict.' };
        }
        await governance.store.updateInvestigation(
          bound.connection,
          bound.incident.id,
          bound.incident.version,
          current => {
            if (!current || current.version !== bound.incident.version || current.workItemId !== bound.card.id)
              throw new Error('Current bound investigation required');
            return {
              value: {
                ...current,
                verification: {
                  bindingId: bound.binding.id,
                  commit: head,
                  commands: commands.map(command => [command.command, ...command.args].join(' ')),
                },
              },
              result: undefined,
            };
          },
        );
        return {
          verified: true,
          commit: head,
          next: 'Push this verified commit with source_control_push_branch and report review. The reviewer publishes the approved change.',
        };
      });
    },
  });
}
