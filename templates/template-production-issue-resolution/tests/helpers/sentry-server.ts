import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import type { ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type ProviderRequest = { url: URL; authorization: string; at: number; response: ServerResponse };
export async function sentryServer() {
  const root = await mkdtemp(join(tmpdir(), 'sentry-wire-'));
  const ca = join(root, 'cert.pem');
  const key = join(root, 'key.pem');
  const listeners: ReturnType<typeof httpServer>[] = [];
  const sockets = new Set<import('node:stream').Duplex>();
  async function cleanup() {
    for (const socket of sockets) socket.destroy();
    await Promise.all(
      listeners.map(
        server =>
          new Promise<void>(resolve => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    );
    await rm(root, { recursive: true, force: true });
  }
  try {
    // A local HTTPS proxy routes the configured regional host to a controlled wire
    // endpoint. Product fetch, origin validation, TLS and API parsing remain real.
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        ca,
        '-days',
        '1',
        '-subj',
        '/CN=de.sentry.io',
        '-addext',
        'subjectAltName=DNS:de.sentry.io',
      ],
      { stdio: 'ignore' },
    );
    const requests: ProviderRequest[] = [];
    const failures: unknown[] = [];
    let handler: (request: ProviderRequest) => void | Promise<void> = request => json(request.response, []);
    const server = httpsServer({ key: await readFile(key), cert: await readFile(ca) }, async (req, response) => {
      try {
        const request = {
          url: new URL(req.url!, 'https://de.sentry.io'),
          authorization: req.headers.authorization || '',
          at: Date.now(),
          response,
        };
        requests.push(request);
        await handler(request);
      } catch (error) {
        failures.push(error);
        if (response.headersSent) response.destroy();
        else response.writeHead(500).end();
      }
    });
    listeners.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const proxy = httpServer((_req, res) => {
      res.writeHead(502);
      res.end();
    });
    proxy.on('connect', (req, client, head) => {
      if (req.url !== 'de.sentry.io:443') {
        failures.push(new Error(`Unexpected Sentry CONNECT target: ${req.url}`));
        client.destroy();
        return;
      }
      const upstream = connect(address.port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
      sockets.add(client);
      sockets.add(upstream);
      client.on('close', () => {
        sockets.delete(client);
        upstream.destroy();
      });
      upstream.on('close', () => sockets.delete(upstream));
    });
    listeners.push(proxy);
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const proxyAddress = proxy.address();
    assert.ok(proxyAddress && typeof proxyAddress === 'object');
    return {
      proxy: `http://127.0.0.1:${proxyAddress.port}`,
      ca,
      requests,
      handle(fn: typeof handler) {
        handler = fn;
      },
      async close() {
        await cleanup();
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, 'Sentry fixture requests failed');
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
export function json(response: ServerResponse, body: unknown, headers: Record<string, string> = {}, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}
export function issue(id = 'checkout-defect', overrides: Record<string, unknown> = {}) {
  const observed = new Date(Date.now() - 10000).toISOString();
  return {
    id,
    project: { id: 'checkout', slug: 'checkout' },
    title: 'Checkout application exception',
    status: 'unresolved',
    level: 'error',
    count: '7',
    environment: 'production',
    firstSeen: observed,
    lastSeen: observed,
    ...overrides,
  };
}
