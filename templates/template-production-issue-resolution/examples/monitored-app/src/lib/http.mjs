import { InputError } from './store.mjs';

/** @param {unknown} data @param {number} [status] */
export function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** @param {Request} request @param {number} [timeoutMs] */
export async function readJson(request, timeoutMs = 5000) {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    throw new InputError('Send application/json.');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new InputError('Provide a JSON body.');
  let size = 0;
  const chunks = [];
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, timeoutMs);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (timedOut) throw new InputError('Request body deadline exceeded.');
      if (done) break;
      size += value.byteLength;
      if (size > 1024) {
        void reader.cancel().catch(() => {});
        throw new InputError('Request body exceeds 1024 bytes.');
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('Provide valid JSON.');
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }
}

/** @param {unknown} error */
export function inputFailure(error) {
  if (error instanceof InputError) return json({ error: error.message }, 400);
  return undefined;
}
