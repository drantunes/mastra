import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { buffer } from 'node:stream/consumers';

type Request = {
  method: string;
  path: string;
  body: Buffer;
  contentType: string | undefined;
  responseClosed: boolean;
  responseStalled?: boolean;
  extract?: { input: string; instructions: { schema: unknown }; settings: unknown };
};

export const stallResponse = Symbol('send headers and stall the response body');

export function extraction(jobId: string, result: unknown = [{ ticket: 'Ticket stored in application database' }]) {
  return { response_type: 'v3_extract', job_id: jobId, usage: { num_pages: 2, credits: 0 }, result };
}

export async function startReducto(respond?: (call: Request, calls: Request[]) => unknown | Promise<unknown>) {
  const calls: Request[] = [];
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'fixture setup' }));
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const body = await buffer(request);
    const method = request.method ?? '';
    const path = request.url ?? '';
    const call: Request = {
      path,
      method,
      body,
      contentType: request.headers['content-type'],
      responseClosed: false,
      ...(path === '/extract' ? { extract: JSON.parse(body.toString()) } : {}),
    };
    calls.push(call);
    response.once('close', () => {
      call.responseClosed = true;
    });
    if (request.headers.authorization !== (path.startsWith('/results/') ? undefined : 'Bearer reducto-test-key')) {
      response.writeHead(401).end();
      return;
    }
    const result = await respond?.(call, calls);
    if (result === false) {
      response.destroy();
      return;
    }
    if (result === stallResponse) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.flushHeaders();
      response.write('{"result":');
      call.responseStalled = true;
      return;
    }
    let status = 200;
    let payload = result;
    let headers = {};
    if (result && typeof result === 'object' && 'httpStatus' in result && 'body' in result) {
      status = Number(result.httpStatus);
      payload = result.body;
      if ('headers' in result && result.headers) headers = result.headers;
    }
    if (payload === undefined) {
      if (path === '/upload') {
        payload = { file_id: `reducto://upload-${calls.filter(item => item.path === '/upload').length}.pdf` };
      } else if (path === '/extract') {
        payload = extraction(`job-${calls.filter(item => item.path === '/extract').length}`);
      } else {
        status = 404;
        payload = {};
      }
    }
    response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(payload));
  }

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The Reducto fixture did not open a TCP port.');
  return {
    calls,
    baseURL: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    },
  };
}
