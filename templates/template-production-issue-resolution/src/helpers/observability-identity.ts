import { createHash } from 'node:crypto';
import type { Application, Connection } from '../core/contracts/observability-config-contracts.ts';
import type { PollCompatibility } from '../core/contracts/polling-contracts.ts';
import type { Signal } from '../core/contracts/signal-contracts.ts';
import { githubRepository } from './github-repository.ts';

export function identity(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${JSON.stringify(key)}:${canonical(value)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

export function configurationIdentity(connection: Connection): string {
  return identity(canonical(connection));
}

export function pollQuotaIdentity(connection: Connection): string {
  const { origin, quotaIdentity } = connection.polling!;
  return identity(connection.provider, origin, 'organization-issues', quotaIdentity || 'shared-caller');
}

export function pollCompatibility(connection: Connection): PollCompatibility {
  const { origin, organization, pageSize, tokenEnv, interval } = connection.polling!;
  const projects = connection.projects;
  const environments = connection.policy.environments;
  const selection = (values: string[]) => [...new Set(values)].sort();
  return {
    scope: identity(
      connection.orgId,
      connection.installation,
      connection.provider,
      origin,
      organization,
      canonical(selection(projects)),
      canonical(selection(environments)),
    ),
    // Provider cursors belong to the request shape and credential binding.
    cursorKey: identity(canonical(projects), canonical(environments), String(pageSize), tokenEnv),
    retryKey: identity(pollQuotaIdentity(connection), tokenEnv),
    interval,
  };
}

function applicationAuthority(application: Application) {
  const { issueCreationAuthorized, verificationCommands, ...base } = application;
  return {
    ...base,
    ...(issueCreationAuthorized ? { issueCreationAuthorized } : {}),
    ...(verificationCommands?.length ? { verificationCommands } : {}),
  };
}

export function destinationIdentity(application: Application): string {
  return identity(canonical(applicationAuthority(application)));
}

export function sameApplication(left: Application, right: Application): boolean {
  const normalize = (value: Application) => ({
    ...applicationAuthority(value),
    repository: githubRepository(value.repository),
  });
  try {
    return canonical(normalize(left)) === canonical(normalize(right));
  } catch {
    return false;
  }
}

export function applicationFor(connection: Connection, signal: Pick<Signal, 'project' | 'service'>) {
  return connection.applications.find(app => app.project === signal.project && app.service === signal.service);
}

export function matchesDestination(application: Application, destination: string): boolean {
  const base = applicationAuthority(application);
  const repositories = new Set([application.repository]);
  try {
    const slug = githubRepository(application.repository);
    repositories.add(slug);
    repositories.add(`https://github.com/${slug}`);
    repositories.add(`https://github.com/${slug}.git`);
  } catch {
    /* Intake can retain an unresolved mapping without using credentials. */
  }
  return [...repositories].some(repository =>
    [
      { ...base, repository },
      {
        ...base,
        repository,
        issueCreationAuthorized: application.issueCreationAuthorized ?? false,
        verificationCommands: application.verificationCommands || [],
      },
    ].some(candidate => identity(canonical(candidate)) === destination),
  );
}
