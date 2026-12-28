import type { MiddlewareHandler } from '@mastra/core/server';
import { isStudioClientTypeHeader, MASTRA_CLIENT_TYPE_HEADER } from '@mastra/server/server-adapter';
import type { DocumentAuth, Permission } from '../auth.ts';

export function requirePermission(auth: DocumentAuth, permission: Permission): MiddlewareHandler {
  return async (c, next) => {
    const operator = await auth.authorize(c.req.raw, permission);
    if (operator instanceof Response) return operator;
    c.set('documentOperatorId', operator.id);
    await next();
  };
}

export function isStudioRequest(request: Request) {
  return isStudioClientTypeHeader(request.headers.get(MASTRA_CLIENT_TYPE_HEADER) ?? undefined);
}

// An injected Studio provider would take precedence over the document policy.
export const guardStudioAuth: MiddlewareHandler = async (c, next) => {
  if (isStudioRequest(c.req.raw) && c.get('mastra').getStudio()?.auth) {
    return c.json({ error: 'Set MASTRA_PLATFORM_STUDIO_AUTH=disabled to use the template sign-in.' }, 403);
  }
  await next();
};

export function protectNativeRoutes(auth: DocumentAuth): MiddlewareHandler {
  return async (c, next) => {
    const { pathname } = new URL(c.req.url);
    if (auth.platform && isPlatformAuthRoute(pathname, c.req.method)) return next();
    if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/__restart-active-workflow-runs') {
      const operator = await auth.authorize(c.req.raw);
      if (operator instanceof Response) return operator;
      if (!['GET', 'HEAD'].includes(c.req.method)) return c.json({ error: 'document_route_required' }, 403);
    }
    await next();
  };
}

function isPlatformAuthRoute(path: string, method: string) {
  if (method === 'GET')
    return ['/api/auth/capabilities', '/api/auth/me', '/api/auth/sso/login', '/api/auth/sso/callback'].includes(path);
  return method === 'POST' && ['/api/auth/logout', '/api/auth/refresh'].includes(path);
}
