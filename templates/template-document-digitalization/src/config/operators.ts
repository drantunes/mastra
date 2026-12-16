import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';

export type TrustedOperatorResolver = (request: Request, token: string) => Promise<{ readonly id: string } | null>;

export const operatorId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/);

const credentials = /^Bearer ([A-Za-z0-9._~+\/=-]{1,4096})$/i;

export function bearerToken(request: Request) {
  return credentials.exec(request.headers.get('Authorization') ?? '')?.[1];
}

const httpsUrl = z.url({ protocol: /^https$/ }).refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash;
});

const authSchema = z.strictObject({
  issuer: httpsUrl,
  audience: z.string().trim().min(1),
  jwksUrl: httpsUrl,
  operators: z.record(operatorId, z.string().trim().min(1)).refine(mapping => {
    const subjects = Object.values(mapping);
    return subjects.length > 0 && new Set(subjects).size === subjects.length;
  }),
});

export function configuredOperators(configuration: string | undefined): TrustedOperatorResolver | undefined {
  if (!configuration?.trim()) return undefined;

  let auth: z.infer<typeof authSchema>;
  try {
    auth = authSchema.parse(JSON.parse(configuration));
  } catch {
    throw new Error(
      'Invalid DOCUMENT_OPERATOR_AUTH. Set an HTTPS issuer and jwksUrl, an audience, and an operators map with distinct subjects.',
    );
  }

  const operators = new Map(Object.entries(auth.operators).map(([id, subject]) => [subject, id]));
  const keys = createRemoteJWKSet(new URL(auth.jwksUrl));
  return async (_request, token) => {
    const { payload, protectedHeader } = await jwtVerify(token, keys, {
      issuer: auth.issuer,
      audience: auth.audience,
      algorithms: ['RS256', 'ES256'],
      requiredClaims: ['exp', 'sub'],
    });
    if (protectedHeader.typ !== undefined && !/^(?:application\/)?(?:at\+)?jwt$/i.test(protectedHeader.typ))
      return null;
    if (payload.token_use !== undefined && payload.token_use !== 'access') return null;
    if (typeof payload.sub !== 'string') return null;
    const id = operators.get(payload.sub);
    return id ? { id } : null;
  };
}
