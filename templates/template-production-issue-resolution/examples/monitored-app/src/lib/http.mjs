import { InputError } from './store.mjs';

/** @param {unknown} data @param {number} [status] */
export function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** @param {Request} request */
export async function readJson(request) {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    throw new InputError('Send application/json.');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new InputError('Provide a JSON body.');
  let size = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024) {
        await reader.cancel();
        throw new InputError('Request body exceeds 1024 bytes.');
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('Provide valid JSON.');
  } finally {
    reader.releaseLock();
  }
}

/** @param {unknown} error */
export function inputFailure(error) {
  if (error instanceof InputError) return json({ error: error.message }, 400);
  return undefined;
}
