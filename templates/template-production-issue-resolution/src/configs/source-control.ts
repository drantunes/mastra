import { GithubIntegration } from '@mastra/factory/integrations/github/integration';
import { PlatformGithubIntegration } from '@mastra/factory/integrations/platform/github/integration';
import type { FactoryIntegration } from '@mastra/factory';

/** The same integration supplies Factory repository access and authorized issue filing. */
export function configuredGithub(env: NodeJS.ProcessEnv): FactoryIntegration | undefined {
  if (env.GITHUB_APP_ID?.trim())
    return new GithubIntegration({
      appId: env.GITHUB_APP_ID.trim(),
      privateKey: env.GITHUB_APP_PRIVATE_KEY || '',
      clientId: env.GITHUB_APP_CLIENT_ID || '',
      clientSecret: env.GITHUB_APP_CLIENT_SECRET || '',
      slug: env.GITHUB_APP_SLUG || '',
      webhookSecret: env.GITHUB_WEBHOOK_SECRET,
    });
  if (env.MASTRA_PLATFORM_ACCESS_TOKEN?.trim() || env.MASTRA_PLATFORM_SECRET_KEY?.trim())
    return new PlatformGithubIntegration();
  return undefined;
}
