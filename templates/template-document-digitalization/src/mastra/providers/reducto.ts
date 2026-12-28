import { setTimeout } from 'node:timers/promises';
import Reducto, { APIConnectionError, APIError, toFile, type ClientOptions } from 'reductoai';
import { z } from 'zod';
import type {
  DocumentContent,
  ExtractionExecution,
  ExtractionProvider,
  ExtractionResult,
  FieldEvidence,
  JsonObject,
  JsonValue,
} from '../../core/contracts.ts';
import { checkReductoExtractionSchema } from '../../core/reducto-schema.ts';
import { readBoundedBody } from '../../core/response.ts';
import { pointerSegment } from '../../core/json.ts';
import { DocumentIssue } from '../../core/issues.ts';

const mimeExtensions = new Map([
  ['application/pdf', 'pdf'],
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/tiff', 'tiff'],
  ['image/gif', 'gif'],
]);

const jobReference = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const jobSchema = z.object({
  type: z.literal('Extract').nullish(),
  status: z.enum(['Pending', 'Idle', 'InProgress', 'Completing', 'Completed', 'Failed']),
  result: z.unknown().optional(),
});
const resultOrigin = 'https://storage.reducto.ai';
const maxResultBytes = 32 * 1024 * 1024;
const unitRange = z.number().min(0).max(1);
const citationSchema = z.object({
  bbox: z.object({
    page: z.int().positive(),
    original_page: z.int().positive().nullish(),
    left: unitRange,
    top: unitRange,
    width: unitRange,
    height: unitRange,
  }),
  content: z.string().nullish(),
  parentBlock: z.object({ content: z.string().nullish() }).nullish(),
  confidence: z.enum(['high', 'low']).nullish(),
  granular_confidence: z.object({ extract_confidence: unitRange.nullish() }).nullish(),
});
const citationsSchema = z.array(citationSchema).nullish();
const envelopeSchema = z.object({
  job_id: jobReference.nullish(),
  response_type: z.enum(['extract', 'v3_extract']).optional(),
  result: z.json(),
  usage: z
    .object({ num_pages: z.int().nonnegative().nullish(), credits: z.number().nonnegative().nullish() })
    .nullish(),
});

type CitationContextSelector = (path: string, passage: string, parentBlock: string) => string | undefined;

export class ReductoProvider implements ExtractionProvider {
  readonly id: string;
  readonly checkExtractionSchema = checkReductoExtractionSchema;
  private readonly client: Reducto;
  private readonly timeoutMs: number;
  private readonly selectCitationContext?: CitationContextSelector;

  constructor(
    id: string,
    options: Pick<ClientOptions, 'apiKey' | 'baseURL' | 'timeout'> & {
      readonly selectCitationContext?: CitationContextSelector;
    },
  ) {
    const { selectCitationContext, ...clientOptions } = options;
    this.id = id;
    this.selectCitationContext = selectCitationContext;
    this.timeoutMs = clientOptions.timeout ?? 120_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 2_147_483_647) {
      throw new Error('The Reducto timeout must be a positive duration in milliseconds supported by Node.');
    }
    this.client = new Reducto({
      baseURL: 'https://platform.reducto.ai',
      ...clientOptions,
      timeout: this.timeoutMs,
      maxRetries: 0,
      fetch: fetchWithoutRedirects,
    });
  }

  static fromEnvironment(id = 'reducto', selectCitationContext?: CitationContextSelector): ReductoProvider {
    const apiKey = process.env.REDUCTO_API_KEY?.trim();
    if (!apiKey) throw new Error('Configure REDUCTO_API_KEY to enable Reducto extraction.');
    return new ReductoProvider(id, { apiKey, selectCitationContext });
  }

  async extract(
    content: DocumentContent,
    schema: JsonObject,
    execution?: ExtractionExecution,
  ): Promise<ExtractionResult> {
    const extension = mimeExtensions.get(content.mimeType);
    if (!extension) throw new DocumentIssue('source_unsupported_mime');
    if (content.bytes.byteLength > 100_000_000) throw new DocumentIssue('source_too_large');
    let fileId: string;
    try {
      requirePrivateDiagnostics();
      const file = await toFile(content.bytes, `document.${extension}`, { type: content.mimeType });
      const signal = responseDeadline(this.timeoutMs, execution?.signal);
      const upload = await this.client.upload({ file }, { maxRetries: 0, signal });
      if (!/^reducto:\/\/[a-zA-Z0-9._-]+$/.test(upload.file_id)) throw new DocumentIssue('provider_upload_failed');
      fileId = upload.file_id;
    } catch {
      throw new DocumentIssue('provider_upload_failed');
    }

    const signal = responseDeadline(this.timeoutMs, execution?.signal);
    let response: unknown;
    try {
      requirePrivateDiagnostics();
      response = await this.client.extract.run(
        {
          input: fileId,
          instructions: { schema },
          settings: { citations: { enabled: true, numerical_confidence: true } },
        },
        { maxRetries: 0, signal },
      );
    } catch (error) {
      const status = error instanceof APIError ? error.status : undefined;
      const detail = error instanceof APIError ? error.error : undefined;
      const reference = isObject(detail) && isObject(detail.error) ? detail.error.job_id : undefined;
      const job = jobReference.safeParse(reference ?? (isObject(detail) ? detail.job_id : undefined));
      if (job.success) {
        await execution?.recordJobId(job.data);
        throw new DocumentIssue('provider_outcome_unknown');
      }
      if (signal.aborted) throw new DocumentIssue('provider_outcome_unknown');
      if (status !== undefined && [400, 401, 403, 404, 413, 415, 422, 429].includes(status)) {
        throw new DocumentIssue('provider_rejected');
      }
      throw new DocumentIssue('provider_outcome_unknown');
    }

    const job = jobReference.safeParse(isObject(response) ? response.job_id : undefined);
    if (job.success) await execution?.recordJobId(job.data);
    return normalizeResult(response, this.selectCitationContext, signal);
  }

  async retrieve(jobId: string, signal?: AbortSignal) {
    if (!jobReference.safeParse(jobId).success) throw new DocumentIssue('provider_invalid_response');
    requirePrivateDiagnostics();
    const timeout = Math.min(this.timeoutMs, 10_000);
    const deadline = responseDeadline(timeout, signal);
    const response = await this.readJob(jobId, timeout, deadline).catch(() => {
      throw new DocumentIssue('provider_outcome_unknown');
    });
    const job = jobSchema.safeParse(response);
    if (!job.success) throw new DocumentIssue('provider_invalid_response');
    if (job.data.status === 'Failed') throw new DocumentIssue('provider_rejected');
    if (job.data.status !== 'Completed') return undefined;
    return normalizeResult(job.data.result, this.selectCitationContext, deadline, jobId);
  }

  private async readJob(jobId: string, timeout: number, signal: AbortSignal) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.job.get(jobId, { maxRetries: 0, timeout, signal });
      } catch (error) {
        signal.throwIfAborted();
        const delay = jobRetryDelay(error, attempt);
        if (attempt === 2 || delay === undefined) throw error;
        await setTimeout(Math.min(delay, timeout), undefined, { signal });
      }
    }
  }
}

function responseDeadline(timeout: number, parent?: AbortSignal): AbortSignal {
  // The SDK's internal timer stops at response headers. This signal also covers
  // the response body and the waits between job reads.
  const deadline = AbortSignal.timeout(timeout);
  return parent ? AbortSignal.any([parent, deadline]) : deadline;
}

function jobRetryDelay(error: unknown, attempt: number): number | undefined {
  const backoff = 250 * 2 ** attempt;
  if (error instanceof APIConnectionError) return backoff;
  if (!(error instanceof APIError)) return undefined;
  const status = error.status;
  const advise = error.headers?.['x-should-retry'];
  if (advise === 'false') return undefined;
  if (advise !== 'true' && !(status && ([408, 409, 429].includes(status) || status >= 500))) return undefined;
  const milliseconds = error.headers?.['retry-after-ms'];
  const retryAfter = error.headers?.['retry-after'];
  if (milliseconds !== undefined && Number.isFinite(Number(milliseconds))) return Math.max(0, Number(milliseconds));
  if (retryAfter === undefined) return backoff;
  const delay = Number.isFinite(Number(retryAfter)) ? 1000 * Number(retryAfter) : Date.parse(retryAfter) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : backoff;
}

const fetchWithoutRedirects = ((url, options) => {
  // The Node SDK's encoded multipart body is a stream. Its runtime also accepts native responses.
  const init = { ...options, duplex: 'half', redirect: 'error' } as RequestInit;
  return fetch(String(url), init);
}) satisfies NonNullable<ClientOptions['fetch']>;

function requirePrivateDiagnostics() {
  // This SDK logs HTTP headers and bodies when DEBUG is exactly "true".
  if (process.env.DEBUG === 'true') throw new DocumentIssue('provider_rejected');
}

function isSignedResult(result: JsonValue): result is JsonObject & { type: 'url'; result_id: string; url: string } {
  // An extracted business record can itself have type and url fields.
  return (
    isJsonObject(result) &&
    result.type === 'url' &&
    typeof result.result_id === 'string' &&
    typeof result.url === 'string'
  );
}

async function downloadResult(address: string, signal: AbortSignal): Promise<JsonValue> {
  try {
    const url = new URL(address);
    if (url.origin !== resultOrigin || url.protocol !== 'https:' || url.username || url.password)
      throw new DocumentIssue('provider_invalid_response');
    // The signed URL is the only credential. Never send SDK headers or follow redirects.
    const response = await fetch(url, { signal, redirect: 'manual', credentials: 'omit' });
    if (response.status !== 200 || Number(response.headers.get('content-length')) > maxResultBytes) {
      await response.body?.cancel().catch(() => {});
      throw new DocumentIssue('provider_invalid_response');
    }
    const body = await readBoundedBody(response, maxResultBytes, 'provider_invalid_response');
    const data = z.json().parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
    if (isSignedResult(data)) throw new DocumentIssue('provider_invalid_response');
    return data;
  } catch {
    throw new DocumentIssue(signal.aborted ? 'provider_outcome_unknown' : 'provider_invalid_response');
  }
}

async function normalizeResult(
  response: unknown,
  selectCitationContext: CitationContextSelector | undefined,
  signal: AbortSignal,
  expectedJobId?: string,
): Promise<ExtractionResult> {
  const parsed = envelopeSchema.safeParse(response);
  if (!parsed.success) throw new DocumentIssue('provider_invalid_response');
  const { job_id, usage } = parsed.data;
  if (expectedJobId && job_id && expectedJobId !== job_id) throw new DocumentIssue('provider_invalid_response');
  if (expectedJobId && parsed.data.response_type === undefined) throw new DocumentIssue('provider_invalid_response');
  const result = isSignedResult(parsed.data.result)
    ? await downloadResult(parsed.data.result.url, signal)
    : parsed.data.result;
  const record = Array.isArray(result) && result.length === 1 ? result[0] : result;
  if (record === undefined || !isJsonObject(record)) throw new DocumentIssue('provider_invalid_response');

  const evidence: Record<string, FieldEvidence[]> = Object.create(null);
  const values = unwrapObject(record, '', evidence, selectCitationContext);
  const providerJobId = job_id ?? expectedJobId;
  const pages = usage?.num_pages ?? undefined;
  const credits = usage?.credits ?? undefined;
  return {
    values,
    evidence,
    ...(providerJobId ? { providerJobId } : {}),
    ...(pages === undefined && credits === undefined
      ? {}
      : {
          usage: { ...(pages === undefined ? {} : { pages }), ...(credits === undefined ? {} : { credits }) },
        }),
  };
}

function unwrap(
  value: JsonValue,
  path: string,
  evidence: Record<string, FieldEvidence[]>,
  selectCitationContext: CitationContextSelector | undefined,
): JsonValue {
  if (Array.isArray(value)) {
    return value.map((item, index) => unwrap(item, `${path}/${index}`, evidence, selectCitationContext));
  }
  if (!isJsonObject(value)) return value;
  if (isCitationWrapper(value)) {
    const citations = citationsSchema.safeParse(value.citations);
    if (!citations.success) throw new DocumentIssue('provider_invalid_response');
    if (citations.data?.length) {
      (evidence[path] ??= []).push(
        ...citations.data.map(({ bbox, content, parentBlock, confidence, granular_confidence }) => {
          const context =
            content && parentBlock?.content ? selectCitationContext?.(path, content, parentBlock.content) : undefined;
          return {
            page: bbox.page,
            ...(bbox.original_page == null ? {} : { originalPage: bbox.original_page }),
            bounds: { x: bbox.left, y: bbox.top, width: bbox.width, height: bbox.height },
            ...(content == null ? {} : { text: content }),
            ...(context ? { context } : {}),
            confidence: {
              ...(confidence == null ? {} : { label: confidence }),
              score: granular_confidence?.extract_confidence ?? null,
            },
          };
        }),
      );
    }
    return unwrap(value.value!, path, evidence, selectCitationContext);
  }
  return unwrapObject(value, path, evidence, selectCitationContext);
}

function unwrapObject(
  value: JsonObject,
  path: string,
  evidence: Record<string, FieldEvidence[]>,
  selectCitationContext: CitationContextSelector | undefined,
): JsonObject {
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      unwrap(field, `${path}/${pointerSegment(key)}`, evidence, selectCitationContext),
    ]),
  );
}

function isCitationWrapper(value: JsonObject) {
  return (
    Object.hasOwn(value, 'value') &&
    Object.hasOwn(value, 'citations') &&
    (Array.isArray(value.citations) || value.citations === null) &&
    Object.keys(value).length === 2
  );
}

function isObject<T>(value: T): value is T & Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return isObject(value);
}
