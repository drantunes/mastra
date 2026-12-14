import {
  type PullRequestRecord,
  pullRequestHistory,
  pullRequestRecord,
} from '../../../core/contracts/github-contracts.ts';
import type { Bound, ChangeScope } from '../../../core/contracts/governance-contracts.ts';
import { githubRepository, githubResourceNumber, sameGitHubRepository } from '../../../helpers/github-repository.ts';
import type { ObservabilityGovernance } from '../governance.ts';
import { githubRequest, repositoryAccess } from '../repository.ts';

export function changeScope(bound: Pick<Bound, 'incident' | 'card'>, commit: string): ChangeScope {
  const app = bound.incident.application!;
  const branch = bound.card.sessions.work?.branch;
  if (!branch) throw new Error('Recorded work branch unavailable');
  return { repository: githubRepository(app.repository), branch, base: app.branch, commit };
}

function matchesChangeBranch(pr: PullRequestRecord, scope: ChangeScope) {
  return (
    sameGitHubRepository(pr.head.repo?.full_name, scope.repository) &&
    pr.head.ref === scope.branch &&
    sameGitHubRepository(pr.base.repo?.full_name, scope.repository) &&
    pr.base.ref === scope.base
  );
}

function matchesChangeScope(pr: PullRequestRecord, scope: ChangeScope) {
  return pr.head.sha === scope.commit && matchesChangeBranch(pr, scope);
}

export async function findPublishedChange(
  governance: ObservabilityGovernance,
  bound: Pick<Bound, 'incident'>,
  scope: ChangeScope,
) {
  const app = bound.incident.application!;
  const { repository, branch, base } = scope;
  const pageSize = 10;
  const query = new URLSearchParams({
    head: repository.split('/')[0] + ':' + branch,
    base,
    state: 'all',
    per_page: String(pageSize),
  });
  const access = await repositoryAccess(governance.context!, governance.github, app);
  let open: string | undefined;
  const closed: string[] = [];
  for (let page = 1; page <= 10; page++) {
    query.set('page', String(page));
    const response = await githubRequest(access, '/repos/' + repository + '/pulls?' + query);
    const history = pullRequestHistory.safeParse(response);
    if (!history.success || history.data.length > pageSize) throw new Error('Change request history unavailable');
    for (const pr of history.data) {
      if (!matchesChangeScope(pr, scope)) continue;
      if (pr.state === 'closed' || pr.merged) closed.push(pr.html_url);
      else {
        if (open) throw new Error('Change request history is ambiguous');
        open = pr.html_url;
      }
    }
    if (history.data.length < pageSize) {
      if (!open && closed.length > 1) throw new Error('Change request history is ambiguous');
      const url = open ?? closed[0];
      return url ? await readPublishedChange(governance, bound, scope, url) : undefined;
    }
  }
  throw new Error('Change request history exceeds the recovery limit');
}

export async function readPublishedChange(
  governance: ObservabilityGovernance,
  bound: Pick<Bound, 'incident'>,
  scope: ChangeScope,
  url: string,
): Promise<{ url: string; open: boolean }>;
export async function readPublishedChange(
  governance: ObservabilityGovernance,
  bound: Pick<Bound, 'incident'>,
  scope: ChangeScope,
  url: string,
  stale: boolean,
): Promise<{ url: string; open: boolean } | undefined>;
export async function readPublishedChange(
  governance: ObservabilityGovernance,
  bound: Pick<Bound, 'incident'>,
  scope: ChangeScope,
  url: string,
  stale = false,
) {
  const app = bound.incident.application!;
  const number = githubResourceNumber(url, scope.repository, 'pull');
  if (!number) throw new Error('Recorded change request scope mismatch');
  const token = await repositoryAccess(governance.context!, governance.github, app);
  const response = await githubRequest(token, '/repos/' + scope.repository + '/pulls/' + number);
  const pr = pullRequestRecord.safeParse(response);
  if (!pr.success || githubResourceNumber(pr.data.html_url, scope.repository, 'pull') !== number)
    throw new Error('The change request must match the verified branch, base and commit');
  const open = pr.data.state === 'open' && !pr.data.merged;
  if (!matchesChangeScope(pr.data, scope)) {
    // GitHub reuses the open PR on this branch and base. Wait for the
    // verified push to appear there. An unrelated or closed older PR
    // cannot prevent this revision from opening its own change request.
    if (stale && (!open || !matchesChangeBranch(pr.data, scope))) return;
    throw new Error('The change request must match the verified branch, base and commit');
  }
  return { url, open };
}
