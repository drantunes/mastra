import { DocumentIssue, type DocumentIssueCode } from './issues.ts';

export async function readBoundedBody(response: Response, limit: number, code: DocumentIssueCode) {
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
