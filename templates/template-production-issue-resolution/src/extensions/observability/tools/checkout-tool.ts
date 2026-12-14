import { createTool } from '@mastra/core/tools';
import { randomBytes } from 'node:crypto';
import type { ResolveToolBinding } from '../../../core/contracts/governance-contracts.ts';
import { checkoutInputSchema } from '../../../core/contracts/tool-input-contracts.ts';
import { redact } from '../../../helpers/redact-sensitive-text.ts';
import type { ObservabilityGovernance } from '../governance.ts';
import { comparisonFor, verifyHead } from '../governance/commit-verification.ts';
import { currentReportFor } from '../governance/investigation-evidence.ts';
import { repositoryAccess, scopedRepositoryPath } from '../repository.ts';
import { publishedPatch } from '../review-diff.ts';
import { withCheckout } from '../session-checkout.ts';

const checkoutContentKey = randomBytes(32).toString('hex');

export function createCheckoutTool(governance: ObservabilityGovernance, resolve: ResolveToolBinding) {
  return createTool({
    id: 'observability_checkout',
    description:
      'Read/write a scoped application file or commit named files. Use changes to list files, then diff for a patch. In Building range=committed compares the mapped base with HEAD; Review always compares the verified commit to its base. Follow nextOffset until null, passing the returned contentId on each read, diff or changes continuation. If incomplete is true, request separate file patches using path.',
    inputSchema: checkoutInputSchema,
    execute: async (input, execution) => {
      const bound = await resolve(execution, 'observability_checkout');
      if (bound.card.stages[0] === 'review' && !['read', 'diff', 'changes'].includes(input.operation))
        throw new Error('Review cannot change the checkout');
      if (!(await governance.buildAuthorized(bound))) throw new Error('Human build authorization required');
      return withCheckout(bound, execution, async ({ run, script, root }) => {
        const app = bound.incident.application!;
        if (input.operation === 'diff' || input.operation === 'changes') {
          const review = bound.card.stages[0] === 'review';
          const committed = review || input.range === 'committed';
          if (!committed) await currentReportFor(governance, bound);
          scopedRepositoryPath(app, input.path);
          const access = () => repositoryAccess(governance.context!, governance.github, app);
          const head = review
            ? await verifyHead(governance, bound, execution)
            : committed
              ? await run('git', ['rev-parse', 'HEAD'])
              : '';
          const base = committed ? ((await comparisonFor(governance, bound, head, run, 'patch')) ?? '') : '';
          if (committed && !base) throw new Error('Comparison base history is unavailable');
          const patch = JSON.parse(
            await run(
              'node',
              script(
                'checkout-diff',
                app.path,
                base,
                head,
                input.path,
                String(input.offset ?? 0),
                input.operation,
                input.contentId ?? '',
              ),
            ),
          );
          if (!patch.unavailable) return patch;
          if (patch.unavailable === 'changed') throw new Error('Scoped patch changed; restart at offset zero');
          if (patch.unavailable === 'launch')
            throw new Error('Git could not start. Check the sandbox Git installation and PATH.');
          if (patch.unavailable === 'history')
            return publishedPatch(
              app,
              base,
              head,
              access,
              input.operation,
              input.path,
              input.offset ?? 0,
              input.contentId,
            );
          if (patch.unavailable === 'size') throw new Error('Scoped patch exceeds the size limit; select a file');
          throw new Error('Git could not read the scoped patch');
        }
        if (input.operation === 'commit') {
          const files = input.files!.map(path => scopedRepositoryPath(app, path));
          await run('git', ['add', '--', ...files], false, input.files);
          await run('git', ['commit', '-m', input.message!, '--', ...files], false, input.files);
          return { commit: await run('git', ['rev-parse', 'HEAD']) };
        }
        scopedRepositoryPath(app, input.path);
        const output = await run(
          'node',
          script(
            'checkout-file',
            root,
            app.path,
            input.path,
            input.operation,
            Buffer.from(input.content ?? '', 'utf8').toString('base64'),
            String(input.offset ?? 0),
            input.contentId ?? '',
            checkoutContentKey,
          ),
          false,
          [input.path],
        );
        if (input.operation === 'read') {
          const page = JSON.parse(output);
          if (page.unavailable === 'changed') throw new Error('Scoped file changed. Restart at offset zero.');
          return page;
        }
        return { result: redact(output) };
      });
    },
  });
}
