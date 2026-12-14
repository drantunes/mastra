import type { Bound } from '../../../core/contracts/governance-contracts.ts';
import type { Investigation } from '../../../core/contracts/investigation-contracts.ts';
import { githubRepository, githubResourceNumber } from '../../../helpers/github-repository.ts';
import { identity } from '../../../helpers/observability-identity.ts';
import { redact } from '../../../helpers/redact-sensitive-text.ts';
import { actionable } from '../approval-policy.ts';
import type { ObservabilityGovernance } from '../governance.ts';
import { githubRequest, GitHubResponseError, repositoryAccess } from '../repository.ts';
import { currentReportFor } from './investigation-evidence.ts';

export async function fileIssue(governance: ObservabilityGovernance, bound: Bound) {
  const app = bound.incident.application!;
  const repository = githubRepository(app.repository);
  if (
    bound.card.stages[0] !== 'investigating' ||
    app.remediation !== 'issue-driven' ||
    !app.issueCreationAuthorized ||
    !governance.context
  )
    throw new Error('Downstream issue creation is not configured and authorized');
  const report = await currentReportFor(governance, bound);
  if (!actionable(report) || !report.findings || report.bindingId !== bound.binding.id)
    throw new Error('Current confirmed defect required');
  const token = await repositoryAccess(governance.context, governance.github, app);
  const marker = `<!-- observability-incident:${identity(app.orgId, app.factoryProjectId, bound.incident.id)} -->`;
  const intent = await governance.store.updateInvestigation<{
    issue: NonNullable<Investigation['issue']>;
    authorizedReport?: Investigation;
  }>(bound.connection, bound.incident.id, bound.incident.version, current => {
    if (
      !current ||
      current.version !== report.version ||
      current.bindingId !== report.bindingId ||
      current.workItemId !== report.workItemId ||
      !actionable(current) ||
      !current.findings
    )
      throw new Error('Investigation changed');
    if (current.issue && current.issue.status !== 'rejected')
      return { value: current, result: { issue: current.issue, authorizedReport: undefined } };
    const issue = { status: 'intent' as const, marker };
    return { value: { ...current, issue }, result: { issue, authorizedReport: current } };
  });
  if (intent.issue.status === 'complete') return intent.issue;
  const { authorizedReport } = intent;
  if (!authorizedReport) {
    // A lost response or restart might have created the issue. Positive
    // reconciliation is safe; absence in this bounded listing cannot prove no write.
    const slug = governance.env.GITHUB_APP_SLUG?.trim();
    const botId = governance.env.OBSERVABILITY_GITHUB_BOT_ID?.trim();
    let match: { number: number; html_url: string } | undefined;
    for (let page = 1; page <= 5; page++) {
      const issues = await githubRequest(
        token,
        `/repos/${repository}/issues?state=all&sort=created&direction=desc&per_page=100&page=${page}`,
      );
      if (!Array.isArray(issues)) throw new Error('Issue reconciliation unavailable');
      for (const issue of issues) {
        if (issue.pull_request || typeof issue.body !== 'string' || !issue.body.includes(marker)) continue;
        // A marker can be quoted in any issue. Trust only the configured App's bot.
        const trusted =
          issue.user?.type === 'Bot' &&
          (botId
            ? /^[1-9]\d*$/.test(botId) && String(issue.user.id) === botId
            : slug &&
              typeof issue.user.login === 'string' &&
              issue.user.login.toLowerCase() === slug.toLowerCase() + '[bot]');
        if (!trusted || issue.body.split(/\r?\n/, 1)[0] !== marker)
          throw new Error('Issue provenance uncertain; operator reconciliation required');
        if (match) throw new Error('Ambiguous duplicate issue references need operator reconciliation');
        match = issue;
      }
      if (issues.length < 100) break;
    }
    if (match) return completeIssue(governance, bound, match);
    throw new Error(
      'Issue creation is ambiguous. Reconcile the stored marker with an operator; no new issue was sent.',
    );
  }
  try {
    const issue = await githubRequest(token, `/repos/${repository}/issues`, 'POST', {
      title: redact(bound.incident.signal.summary).slice(0, 200),
      body: `${marker}\n\n${redact(authorizedReport.findings)}\n\nUncertainty: ${redact(authorizedReport.uncertainty)}\n\nEvidence:\n${authorizedReport.citations.map(citation => `- ${citation}`).join('\n')}`,
    });
    return await completeIssue(governance, bound, issue);
  } catch (error) {
    const rejected = error instanceof GitHubResponseError && [403, 410, 422].includes(error.status);
    const known = await governance.store.updateInvestigation(
      bound.connection,
      bound.incident.id,
      'incident-lifetime',
      current => {
        if (current?.issue?.marker !== marker) throw new Error('Issue intent unavailable');
        if (current.issue.status === 'complete') return { value: current, result: current.issue };
        return {
          value: { ...current, issue: { ...current.issue, status: rejected ? 'rejected' : 'ambiguous' } },
          result: undefined,
        };
      },
    );
    if (known) return known;
    if (rejected)
      throw new Error('GitHub rejected the issue request. Correct the issue input or repository settings and retry.');
    throw new Error('Issue creation result is ambiguous; reconcile before retrying.');
  }
}

async function completeIssue(governance: ObservabilityGovernance, bound: Bound, issue: any) {
  const app = bound.incident.application!;
  const repository = githubRepository(app.repository);
  if (
    !Number.isSafeInteger(issue.number) ||
    issue.number < 1 ||
    githubResourceNumber(issue.html_url, repository, 'issues') !== String(issue.number)
  )
    throw new Error('Issue reference scope mismatch');
  return governance.store.updateInvestigation(bound.connection, bound.incident.id, 'incident-lifetime', current => {
    if (!current?.issue) throw new Error('Issue intent unavailable');
    const value = {
      ...current.issue,
      status: 'complete' as const,
      url: issue.html_url as string,
      number: issue.number as number,
    };
    return { value: { ...current, issue: value }, result: value };
  });
}
