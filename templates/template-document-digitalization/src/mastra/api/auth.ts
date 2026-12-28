import { createHash, timingSafeEqual } from 'node:crypto';
import { getWebRequest, type IMastraAuthProvider } from '@mastra/core/server';
import { z } from 'zod';
import { PlatformOperators } from '../../config/platform-operators.ts';
import { bearerToken, configuredOperators, operatorId, type TrustedOperatorResolver } from '../../config/operators.ts';
import { isMastraPlatform } from '../storage/database.ts';

const tokenFormat = /^[A-Za-z0-9._~-]{32,512}$/;
const localHosts = new Set(['127.0.0.1', '::1']);
const deployments = [
  'MASTRA_CLOUD_API_ENDPOINT',
  'MASTRA_PLATFORM_PROJECT_ID',
  'VERCEL',
  'NETLIFY',
  'AWS_EXECUTION_ENV',
  'AWS_LAMBDA_FUNCTION_NAME',
  'K_SERVICE',
  'RENDER',
  'FLY_APP_NAME',
  'RAILWAY_ENVIRONMENT_ID',
  'WEBSITE_INSTANCE_ID',
  'CF_PAGES',
];

export type Permission = Parameters<PlatformOperators['permits']>[1];
export type DocumentAuth = ReturnType<typeof createDocumentAuth>;

export function createDocumentAuth(env: NodeJS.ProcessEnv = process.env, hostedIdentity?: TrustedOperatorResolver) {
  const platform = isMastraPlatform(env) ? new PlatformOperators(env) : undefined;
  const hosted =
    Boolean(platform) ||
    deployments.some(key => Boolean(env[key])) ||
    (env.NODE_ENV === 'production' && env.MASTRA_DEV !== 'true' && env.DOCUMENT_AUTH_MODE !== 'local');
  const configuredHost = env.MASTRA_HOST || env.HOST;
  const host = configuredHost === 'localhost' ? '127.0.0.1' : configuredHost || (hosted ? undefined : '127.0.0.1');
  const external = platform ? undefined : (hostedIdentity ?? configuredOperators(env.DOCUMENT_OPERATOR_AUTH));
  const local = !hosted && !external && localHosts.has(host ?? '');
  const resolveOperator = local ? localOperators(env.DOCUMENT_OPERATOR_TOKENS) : external;

  const requests = new WeakMap<Request, ReturnType<TrustedOperatorResolver>>();
  function authenticate(request: Request) {
    if (platform) return platform.authenticateToken('', request);
    let resolved = requests.get(request);
    if (!resolved) {
      resolved = (async () => {
        const token = bearerToken(request);
        if (!token || !resolveOperator) return null;
        try {
          const candidate = await resolveOperator(request, token);
          const parsed = operatorId.safeParse(candidate?.id);
          return parsed.success ? { id: parsed.data } : null;
        } catch {
          return null;
        }
      })();
      requests.set(request, resolved);
    }
    return resolved;
  }
  const auth: IMastraAuthProvider<{ id: string }> = {
    // Studio checks the current user after saving the local Authorization header.
    ...(local && { getCurrentUser: authenticate }),
    async authenticateToken(_token, request) {
      const raw = getWebRequest(request);
      return raw ? authenticate(raw) : null;
    },
    authorizeUser(_user, request) {
      const raw = getWebRequest(request);
      if (!raw) return false;
      const { pathname } = new URL(raw.url);
      return !pathname.startsWith('/api/') || ['GET', 'HEAD'].includes(raw.method);
    },
  };

  async function authorize(request: Request, ...permissions: Permission[]) {
    const operator = await authenticate(request);
    if (!operator) return Response.json({ error: 'operator_required' }, { status: 401 });
    if (platform && !permissions.every(permission => platform.permits(operator, permission, request))) {
      return Response.json({ error: 'forbidden' }, { status: 403 });
    }
    return operator;
  }

  return { host, provider: platform ?? auth, platform: Boolean(platform), authorize };
}

function localOperators(configuration: string | undefined): TrustedOperatorResolver {
  const users: { id: string; digest: Buffer }[] = [];
  if (configuration?.trim()) {
    try {
      const mapping = z.record(operatorId, z.string().regex(tokenFormat)).parse(JSON.parse(configuration));
      const seen = new Set<string>();
      for (const [id, token] of Object.entries(mapping)) {
        const digest = sha256(token);
        const identity = digest.toString('hex');
        if (seen.has(identity)) throw new Error();
        seen.add(identity);
        users.push({ id, digest });
      }
    } catch {
      throw new Error(
        'DOCUMENT_OPERATOR_TOKENS requires an operator-to-token JSON object with distinct bearer tokens.',
      );
    }
  }
  return async (_request, token) => {
    if (!tokenFormat.test(token)) return null;
    const digest = sha256(token);
    let operator: { id: string } | null = null;
    for (const user of users) {
      if (timingSafeEqual(user.digest, digest)) operator = { id: user.id };
    }
    return operator;
  };
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest();
}
