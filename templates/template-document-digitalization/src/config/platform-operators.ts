import { MastraAuthStudio, type StudioUser } from '@mastra/auth-studio';
import { getWebRequest, type MastraAuthRequest } from '@mastra/core/server';
import { bearerToken, operatorId } from './operators.ts';

const roles = new Set(['owner', 'admin', 'member', 'viewer']);

function grantsWorkflowAccess(user: StudioUser, action: 'read' | 'execute') {
  const scope = user.apiKey?.scope;
  if (!scope) return true;
  const allowed = ['*', '*:*', 'workflows:*', `*:${action}`, `workflows:${action}`];
  return scope.permissions.some(permission => allowed.includes(permission));
}

export class PlatformOperators extends MastraAuthStudio {
  private readonly requests = new WeakMap<Request, Promise<StudioUser | null>>();

  constructor(env: NodeJS.ProcessEnv) {
    const organizationId = env.MASTRA_ORGANIZATION_ID?.trim();
    if (!organizationId) throw new Error('Set MASTRA_ORGANIZATION_ID to the organization that owns this deployment.');
    super({
      organizationId,
      projectId: env.MASTRA_PROJECT_ID?.trim(),
      secureCookies: true,
      authorizeUser(user, request) {
        const raw = getWebRequest(request);
        if (!raw) return false;
        const { pathname } = new URL(raw.url);
        if (!pathname.startsWith('/api/')) return true; // Document handlers check each action separately.
        if (!['GET', 'HEAD'].includes(raw.method)) return false;
        if (!user.apiKey?.scope) return true;
        return /^\/api\/workflows(?:\/|$)/.test(pathname) && grantsWorkflowAccess(user, 'read');
      },
    });
  }

  override authenticateToken(_token: string, request: MastraAuthRequest) {
    const raw = getWebRequest(request);
    if (!raw) return Promise.resolve(null);
    let pending = this.requests.get(raw);
    if (!pending) {
      pending = this.verifyOperator(raw);
      this.requests.set(raw, pending);
    }
    return pending;
  }

  override getCurrentUser(request: Request) {
    return this.authenticateToken('', request);
  }

  private async verifyOperator(request: Request) {
    const token = bearerToken(request);
    if (request.headers.has('Authorization') && !token) return null;
    const user = await super.authenticateToken(token ?? '', request);
    if (!user || !operatorId.safeParse(user.id).success || user.organizationId !== this.pinnedOrganizationId)
      return null;
    if (!user.role || !roles.has(user.role)) return null;
    return user;
  }

  permits(user: StudioUser, action: 'read' | 'scan' | 'review', request: Request) {
    // A key can narrow the operator's rights, never elevate their organization role.
    if (action === 'read') return grantsWorkflowAccess(user, 'read');
    if (user.role === 'viewer') return false;
    if (action === 'review' && user.role !== 'admin' && user.role !== 'owner') return false;
    if (this.getSessionIdFromRequest(request)) {
      if (request.headers.get('sec-fetch-site') !== 'same-origin') return false;
      if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return false;
    }
    return grantsWorkflowAccess(user, 'execute');
  }
}
