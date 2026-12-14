import type { ToolExecutionContext } from '@mastra/core/tools';
import type { Run } from '../../../core/contracts/github-contracts.ts';
import type { Bound } from '../../../core/contracts/governance-contracts.ts';
import type { Investigation } from '../../../core/contracts/investigation-contracts.ts';
import type { ObservabilityGovernance } from '../governance.ts';
import { repositoryAccess } from '../repository.ts';
import { comparisonBase, mappedComparisonTarget } from '../review-diff.ts';
import { withCheckout } from '../session-checkout.ts';
import { currentReportFor } from './investigation-evidence.ts';

export async function verifyHead(
  governance: ObservabilityGovernance,
  bound: Bound,
  execution: ToolExecutionContext,
  requireComparison = false,
) {
  if (!(await governance.buildAuthorized(bound))) throw new Error('Human build authorization required');
  const report = await currentReportFor(governance, bound);
  return withCheckout(bound, execution, async ({ run }) => {
    const head = await run('git', ['rev-parse', 'HEAD']);
    const dirty = await run('git', ['status', '--porcelain', '--untracked-files=normal']);
    if (!report.verification || report.verification.commit !== head || dirty)
      throw new Error('Verify the final clean commit before publishing');
    if (requireComparison) {
      await comparisonFor(governance, bound, head, run, 'review');
      if (
        head !== (await run('git', ['rev-parse', 'HEAD'])) ||
        (await run('git', ['status', '--porcelain', '--untracked-files=normal']))
      )
        throw new Error('Reviewed commit changed');
    }
    return head;
  });
}

export async function comparisonFor(
  governance: ObservabilityGovernance,
  bound: Bound,
  head: string,
  run: Run,
  mode: 'patch' | 'building' | 'review',
) {
  const app = bound.incident.application!;
  const access = () => repositoryAccess(governance.context!, governance.github, app);
  const currentReport = (current: Investigation | undefined) => {
    if (
      !current ||
      current.version !== bound.incident.version ||
      current.workItemId !== bound.card.id ||
      (bound.card.stages[0] === 'review' && current.verification?.commit !== head)
    )
      throw new Error('Current bound investigation required');
    return current;
  };
  let report = currentReport(await governance.store.investigation(bound.incident.id));
  if (!report.comparisonBase && !report.comparisonTarget) {
    // Older verification receipts may have retained an unchecked provider release.
    const target = await mappedComparisonTarget(app, run, access);
    report = await governance.store.updateInvestigation(
      bound.connection,
      bound.incident.id,
      bound.incident.version,
      current => {
        const latest = currentReport(current);
        const value = { ...latest, comparisonTarget: latest.comparisonTarget ?? target };
        return { value, result: value };
      },
    );
  }
  const pinned = report.comparisonBase;
  if (pinned && mode === 'patch') return pinned;
  // A successful Building check permits push even when the work SHA is still private.
  // Review can resolve the divergence against the same target after publication.
  const allowPending = mode === 'building';
  const reference = { commit: pinned ?? report.comparisonTarget!, pinned: Boolean(pinned) };
  const base = await comparisonBase(app, head, reference, run, access, allowPending);
  if (!base || pinned) return base;
  const savedBase = await governance.store.updateInvestigation(
    bound.connection,
    bound.incident.id,
    bound.incident.version,
    current => {
      const latest = currentReport(current);
      const selected = latest.comparisonBase ?? base;
      return { value: { ...latest, comparisonBase: selected }, result: selected };
    },
  );
  if (mode !== 'patch' && savedBase !== base)
    return comparisonBase(app, head, { commit: savedBase, pinned: true }, run, access, allowPending);
  return savedBase;
}
