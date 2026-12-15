const BODY_LIMIT = 1024 * 1024;
const BODY_READ_DEADLINE_MS = 5000;
export class BodyLimitError extends Error {}
export class BodyTimeoutError extends Error {}
export async function readBounded(request: Request, deadlineMs = BODY_READ_DEADLINE_MS): Promise<Buffer> {
  const declared = request.headers.get('content-length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > BODY_LIMIT)) throw new BodyLimitError();
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    // Cancelling settles the pending read even if the source takes longer to cancel.
    void reader.cancel().catch(() => {});
  }, deadlineMs);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (timedOut) throw new BodyTimeoutError('Request body read timed out');
      if (done) break;
      size += value.byteLength;
      if (size > BODY_LIMIT) {
        void reader.cancel().catch(() => {});
        throw new BodyLimitError();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
  }
}
