import { Buffer } from 'node:buffer';
import { setTimeout } from 'node:timers/promises';
import { credential } from '@mastra/connect';
import { JWT } from 'google-auth-library';
import { z } from 'zod';
import { DocumentIssue, type DocumentIssueCode } from '../../core/issues.ts';
import { isMastraPlatform } from '../storage/database.ts';

const services = {
  drive: { origin: 'https://www.googleapis.com', scope: 'https://www.googleapis.com/auth/drive.readonly' },
  sheets: { origin: 'https://sheets.googleapis.com', scope: 'https://www.googleapis.com/auth/spreadsheets' },
} as const;

const serviceAccount = z.object({
  type: z.literal('service_account'),
  client_email: z.email(),
  private_key: z.string().min(1),
  private_key_id: z.string().optional(),
});
const refreshAheadMs = 30_000;
const maxCredentialBytes = 64 * 1024;
const maxJsonBytes = 2 * 1024 * 1024;
const accessStatuses = [401, 403, 404];
const readRetryDelays = [100, 250];
const maxReadRetryDelayMs = 1000;
const sheetReadRetryDelays = [1000, 4000, 60_000];
const maxSheetReadWaitMs = 65_000;
const rateLimitResponse = z.object({
  error: z.object({ errors: z.array(z.object({ reason: z.string() })) }),
});
export const googleRequestTimeoutMs = 30_000;

export interface GoogleClientOptions {
  readonly connectionId?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Trusted server-side transport override. Provider URLs are built by the adapter. */
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
}

type AccessToken = { value: string; expiresAt: number };

interface GoogleRequestOptions {
  params?: URLSearchParams;
  json?: object;
  /** Enables quota retries only for read-only Sheets requests holding a writer lease. */
  renewSheetReadLease?: (waitMs?: number) => Promise<void>;
}

export class GoogleClient {
  private readonly service: keyof typeof services;
  private readonly issue: 'source_unavailable' | 'destination_unavailable';
  private readonly accessIssue: 'source_access_unavailable' | 'destination_unavailable';
  private readonly fetch: typeof globalThis.fetch;
  private readonly loadToken: () => Promise<AccessToken>;
  private cachedToken?: AccessToken;
  private refreshing?: Promise<AccessToken>;

  constructor(service: keyof typeof services, options: GoogleClientOptions) {
    const {
      env = process.env,
      connectionId,
      fetch: transport = globalThis.fetch,
      timeoutMs = googleRequestTimeoutMs,
    } = options;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
      throw new Error('Google requests require a timeout between 1 and 120000 milliseconds.');
    }
    this.service = service;
    this.issue = service === 'drive' ? 'source_unavailable' : 'destination_unavailable';
    this.accessIssue = service === 'drive' ? 'source_access_unavailable' : 'destination_unavailable';
    this.fetch = (input, init) => {
      const timeout = AbortSignal.timeout(timeoutMs);
      return transport(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
        redirect: 'error',
      });
    };
    const credentialFetch: typeof globalThis.fetch = async (input, init) => {
      const response = await this.fetch(input, init);
      if (!response.ok) await discardBody(response);
      const body = response.ok ? await readGoogleBody(response, maxCredentialBytes, this.accessIssue) : null;
      return new Response(body, { status: response.status, headers: response.headers });
    };
    this.loadToken = isMastraPlatform(env)
      ? async () => {
          const id = connectionId?.trim();
          const accessToken = env.MASTRA_PLATFORM_ACCESS_TOKEN?.trim() || env.MASTRA_PLATFORM_SECRET_KEY?.trim();
          if (!id || !accessToken) throw new DocumentIssue(this.accessIssue);
          const region = env.MASTRA_PLATFORM_REGION?.trim().toLowerCase();
          const baseUrl =
            region === 'us' || region === 'eu'
              ? `https://integrations.${region}.mastra.ai`
              : 'https://integrations.mastra.ai';
          const options = {
            client: {
              accessToken,
              baseUrl,
              orgId: env.MASTRA_ORG_ID,
              projectId: env.MASTRA_PROJECT_ID,
              fetch: credentialFetch,
            },
          };
          let result = await credential(id, options);
          if (result.type === 'oauth2' && result.expiresAt !== null && Date.parse(result.expiresAt) <= Date.now()) {
            result = await credential(id, options);
          }
          if (result.type !== 'oauth2') throw new DocumentIssue(this.accessIssue);
          return {
            value: result.accessToken,
            expiresAt: result.expiresAt === null ? Date.now() + refreshAheadMs : Date.parse(result.expiresAt),
          };
        }
      : async () => {
          const account = serviceAccount.parse(JSON.parse(env.DOCUMENT_GOOGLE_SERVICE_ACCOUNT_JSON ?? 'null'));
          const jwt = new JWT({
            email: account.client_email,
            key: account.private_key,
            keyId: account.private_key_id,
            scopes: [services[service].scope],
            transporterOptions: { fetchImplementation: credentialFetch, retry: false },
          });
          const result = await jwt.authorize();
          return { value: result.access_token ?? '', expiresAt: result.expiry_date ?? 0 };
        };
  }

  async request(path: string, options: GoogleRequestOptions = {}): Promise<Response> {
    const url = new URL(services[this.service].origin + path);
    if (options.params) url.search = options.params.toString();
    try {
      let token = await this.token();
      let response = await this.sendWithReadRetries(url, token, options);
      if (response.status === 401) {
        this.invalidate(token);
        await discardBody(response);
        token = await this.token();
        response = await this.sendWithReadRetries(url, token, options);
      }
      if (response.ok) return response;
      await discardBody(response);
      if (accessStatuses.includes(response.status)) {
        this.invalidate(token);
        throw new DocumentIssue(this.accessIssue);
      }
      throw new DocumentIssue(this.issue);
    } catch (error) {
      if (error instanceof DocumentIssue) throw error;
      throw new DocumentIssue(this.issue);
    }
  }

  async json(path: string, options?: Parameters<GoogleClient['request']>[1]): Promise<unknown> {
    const response = await this.request(path, options);
    let body: Buffer;
    try {
      body = await readGoogleBody(response, maxJsonBytes, this.issue);
    } catch (error) {
      if (error instanceof DocumentIssue) throw error;
      throw new DocumentIssue(this.service === 'drive' ? 'source_retry_pending' : this.issue);
    }
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      throw new DocumentIssue(this.issue);
    }
  }

  private async sendWithReadRetries(url: URL, token: AccessToken, options: GoogleRequestOptions): Promise<Response> {
    const { json, renewSheetReadLease } = options;
    if (this.service === 'sheets' && renewSheetReadLease) {
      return this.readSheetsWithQuotaRetries(url, token, renewSheetReadLease, json);
    }
    if (this.service !== 'drive' || json) return this.send(url, token, json);
    for (let attempt = 0; ; attempt++) {
      const response = await this.send(url, token, json).catch(() => undefined);
      if (response && !(await isTransientDriveRead(response))) return response;
      if (response) await discardBody(response);
      const delay = readRetryDelays[attempt];
      const wait = retryAfterMs(response?.headers.get('Retry-After')) ?? delay;
      if (delay === undefined || wait === undefined || wait > maxReadRetryDelayMs) {
        throw new DocumentIssue('source_retry_pending');
      }
      if (wait > 0) await setTimeout(wait);
    }
  }

  private async readSheetsWithQuotaRetries(
    url: URL,
    token: AccessToken,
    renew: NonNullable<GoogleRequestOptions['renewSheetReadLease']>,
    json?: object,
  ): Promise<Response> {
    let remainingWait = maxSheetReadWaitMs;
    for (let attempt = 0; ; attempt++) {
      const response = await this.send(url, token, json);
      if (response.status !== 429) return response;
      const fallback = sheetReadRetryDelays[attempt];
      const wait = retryAfterMs(response.headers.get('Retry-After')) ?? fallback;
      await discardBody(response);
      if (fallback === undefined || wait === undefined || wait > remainingWait) {
        throw new DocumentIssue('destination_unavailable');
      }
      remainingWait -= wait;
      await renew(wait);
      if (wait > 0) await setTimeout(wait);
      await renew();
    }
  }

  private send(url: URL, token: AccessToken, json?: object) {
    return this.fetch(url, {
      method: json ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token.value}`, ...(json && { 'Content-Type': 'application/json' }) },
      body: json && JSON.stringify(json),
    });
  }

  private invalidate(token: AccessToken) {
    if (this.cachedToken === token) this.cachedToken = undefined;
  }

  private async token(): Promise<AccessToken> {
    if (this.cachedToken && this.cachedToken.expiresAt > Date.now() + refreshAheadMs) return this.cachedToken;
    this.refreshing ??= this.loadToken()
      .then(token => {
        if (!/^[\x21-\x7e]+$/.test(token.value) || !(token.expiresAt > Date.now())) {
          throw new DocumentIssue(this.accessIssue);
        }
        this.cachedToken = token;
        return token;
      })
      .catch(() => {
        throw new DocumentIssue(this.accessIssue);
      })
      .finally(() => {
        this.refreshing = undefined;
      });
    return this.refreshing;
  }
}

export async function readGoogleBody(response: Response, limit: number, code: DocumentIssueCode) {
  const reader = response.body?.getReader();
  if (!reader) throw new DocumentIssue(code);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limit) {
        await reader.cancel().catch(() => {});
        throw new DocumentIssue(code);
      }
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks, length);
  } finally {
    reader.releaseLock();
  }
}

async function discardBody(response: Response) {
  await response.body?.cancel().catch(() => {});
}

async function isTransientDriveRead(response: Response): Promise<boolean> {
  if (response.status === 408 || response.status === 429 || response.status >= 500) return true;
  if (response.status !== 403) return false;
  try {
    const body = await readGoogleBody(response, maxCredentialBytes, 'source_access_unavailable');
    const parsed = rateLimitResponse.safeParse(JSON.parse(body.toString('utf8')));
    return (
      parsed.success &&
      parsed.data.error.errors.some(
        ({ reason }) => reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded',
      )
    );
  } catch {
    return false;
  }
}

function retryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  if (Number.isFinite(at)) return Math.max(at - Date.now(), 0);
}
