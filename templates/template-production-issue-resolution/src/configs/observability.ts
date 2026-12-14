import type {
  ConnectionInput,
  ObservabilityConfigurationInput,
  PollingOrigin,
} from '../core/contracts/observability-config-contracts.ts';
import { environmentString } from '../helpers/environment-values.ts';

/** Edit this configuration to add connections or specialize their policies. */
export function observabilityConfiguration(env: NodeJS.ProcessEnv): ObservabilityConfigurationInput {
  const project = env.SENTRY_PROJECT_ID?.trim();
  const application = {
    service: environmentString(env, 'APPLICATION.SERVICE', project || 'unknown'),
    orgId: env.FACTORY_ORG_ID?.trim() || environmentString(env, 'APPLICATION.ORG_ID', 'local'),
    userId: environmentString(env, 'APPLICATION.USER_ID', 'local'),
    factoryProjectId: env.FACTORY_PROJECT_ID?.trim() || undefined,
    repository: env.APPLICATION_REPOSITORY?.trim() || undefined,
    branch: environmentString(env, 'APPLICATION.BRANCH', 'main'),
    language: environmentString(env, 'APPLICATION.LANGUAGE', 'unknown'),
    applicationType: environmentString(env, 'APPLICATION.APPLICATION_TYPE', 'unknown'),
  };

  const connections: ConnectionInput[] = [];
  // A blank project disables only this optional Sentry connection.
  if (project) {
    connections.push({
      id: environmentString(env, 'CONNECTION.ID', 'sentry'),
      provider: 'sentry',
      orgId: application.orgId,
      installation: env.SENTRY_INSTALLATION_ID?.trim() || undefined,
      projects: [project],
      secretEnv: environmentString(env, 'CONNECTION.SECRET_ENV', 'SENTRY_CLIENT_SECRET'),
      applications: [{ ...application, project }],
      ...(env.SENTRY_WRITES_ENABLED === 'true' && env.SENTRY_ORGANIZATION?.trim()
        ? {
            reconciliation: {
              origin: environmentString(env, 'POLLING.ORIGIN', 'https://us.sentry.io') as PollingOrigin,
              organization: env.SENTRY_ORGANIZATION.trim(),
              writeTokenEnv: 'SENTRY_WRITE_TOKEN',
              resolve: true,
              archive: true,
              archivePolicy: { kind: 'forever' as const },
            },
          }
        : {}),
      ...(env.SENTRY_ORGANIZATION?.trim()
        ? {
            polling: {
              organization: env.SENTRY_ORGANIZATION.trim(),
              origin: environmentString(env, 'POLLING.ORIGIN', 'https://us.sentry.io') as PollingOrigin,
              tokenEnv: environmentString(env, 'POLLING.TOKEN_ENV', 'SENTRY_AUTH_TOKEN'),
            },
          }
        : {}),
    });
  }

  // Add other connections here, independently of the Sentry project setting.
  return { connections };
}
