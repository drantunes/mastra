export function storageUnavailable() {
  return Response.json({ error: 'storage_unavailable' }, { status: 503 });
}

export async function readJson(request: Request): Promise<unknown> {
  if (request.headers.get('Content-Type')?.toLowerCase().split(';', 1)[0]?.trim() !== 'application/json') return;
  const body = request.body?.getReader();
  if (!body) return;
  const maximumBytes = 64 * 1024;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await body.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) {
        await body.cancel();
        return;
      }
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return undefined;
  } finally {
    body.releaseLock();
  }
}

export function workflowStreamResponse(reader: ReadableStreamDefaultReader<unknown>) {
  const encoder = new TextEncoder();
  // Mastra's workflow client reads record-separated JSON, including subsequent suspensions.
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read();
      if (chunk.done) return controller.close();
      controller.enqueue(encoder.encode(JSON.stringify(chunk.value) + '\x1e'));
    },
    cancel: reason => reader.cancel(reason),
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
}
