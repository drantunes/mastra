import type { IMastraAuthProvider } from '@mastra/core/server';
import type { AuthRequest } from './contracts/factory-contracts.ts';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Give a local Factory operator a single identity without a sign-in flow.
 * Requests must target the configured loopback origin. Only the optional
 * GitHub OAuth callback can return from a different site.
 */
export function localOperatorAuth(origin: string, githubCallback = false): IMastraAuthProvider {
  const expected = new URL(origin);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(expected.hostname)) {
    throw new Error('Local operator identity requires a loopback origin.');
  }
  function accepts(input: AuthRequest): boolean {
    const request = input instanceof Request ? input : input.raw instanceof Request ? input.raw : undefined;
    if (!request) return false;
    const url = new URL(request.url);
    if (url.origin !== expected.origin || request.headers.get('host') !== expected.host) return false;
    const suppliedOrigin = request.headers.get('origin');
    if (suppliedOrigin && suppliedOrigin !== expected.origin) return false;
    if (!READ_METHODS.has(request.method) && suppliedOrigin !== expected.origin) return false;
    const site = request.headers.get('sec-fetch-site');
    if (!site || site === 'same-origin' || site === 'none') return true;
    // Factory checks the signed OAuth state against this local operator before
    // exchanging the code. Keep all other routes on the exact-origin policy.
    return (
      githubCallback &&
      request.method === 'GET' &&
      url.pathname === '/auth/github/callback' &&
      request.headers.get('sec-fetch-mode') === 'navigate' &&
      request.headers.get('sec-fetch-dest') === 'document' &&
      Boolean(url.searchParams.get('state'))
    );
  }
  return {
    name: 'local-operator',
    async authenticateToken(_token, request) {
      return accepts(request)
        ? {
            id: 'local',
            name: 'Local operator',
            organizationId: 'local',
            role: 'owner',
          }
        : null;
    },
    authorizeUser(_user, request) {
      return accepts(request);
    },
  };
}
