import './investigation-environment.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { json } from './sentry-server.ts';

const require = createRequire(import.meta.url);
// This is the already-installed HTTP transport, not a substitute for fetch.
const { Agent, getGlobalDispatcher, setGlobalDispatcher } = require('undici');
type Dispatch = { matches: (origin: URL) => boolean; dispatch: (options: any, handler: any) => boolean };
const wireDispatchers: Dispatch[] = [];
let baseDispatcher: ReturnType<typeof getGlobalDispatcher>;

export type WireRequest = { url: URL; method: string; body: any; authorization: string; response: ServerResponse };
const fixtureCommit = 'a'.repeat(40);
const fixtureTree = 'b'.repeat(40);
export const fixtureBlob = 'c'.repeat(40);
const repositoryEndpoint = '/repos/example/checkout';
export function isRepositoryObject(path: string) {
  return path.startsWith(repositoryEndpoint + '/git/');
}
export function repositoryResponse(request: WireRequest, commit = fixtureCommit, extraFiles = 0) {
  assert.equal(request.authorization, 'Bearer fixture-installation-token');
  switch (request.url.pathname) {
    case repositoryEndpoint + '/git/ref/heads/main':
      return json(request.response, { ref: 'refs/heads/main', object: { type: 'commit', sha: commit } });
    case repositoryEndpoint + '/git/commits/' + commit:
      return json(request.response, { sha: commit, tree: { sha: fixtureTree } });
    case repositoryEndpoint + '/git/trees/' + fixtureTree:
      return json(request.response, {
        sha: fixtureTree,
        truncated: false,
        tree: [
          { path: 'checkout.cjs', type: 'blob', mode: '100644', sha: fixtureBlob },
          { path: 'secrets', type: 'blob', mode: '100644', sha: fixtureBlob },
          { path: 'linked.cjs', type: 'blob', mode: '120000', sha: fixtureBlob },
          ...Array.from({ length: extraFiles }, (_, i) => ({
            path: `file-${i}`,
            type: 'blob',
            mode: '100644',
            sha: fixtureBlob,
          })),
        ],
      });
    case repositoryEndpoint + '/git/blobs/' + fixtureBlob: {
      const content = Buffer.from('module.exports = quantity => quantity > 1;');
      return json(request.response, {
        sha: fixtureBlob,
        encoding: 'base64',
        size: content.length,
        content: content.toString('base64'),
      });
    }
    default:
      assert.fail(`Unexpected repository endpoint: ${request.url.pathname}`);
  }
}

export function investigationModel(request: WireRequest, checkScopedSkills = false) {
  const body = request.body;
  const messages = body.messages;
  const results = messages.filter((message: any) => message.role === 'tool');
  const steps = [
    ...(checkScopedSkills
      ? [
          { name: 'skill', args: () => ({ name: 'factory-triage', skill: 'observability-review' }) },
          { name: 'skill', args: () => ({ skill: 'factory-triage' }) },
          { name: 'skill', args: () => ({ skillName: 'observability-investigation' }) },
          { name: 'skill_read', args: () => ({ name: 'observability-investigation', path: 'references/missing.md' }) },
        ]
      : [
          { name: 'skill', args: () => ({ name: 'factory-triage' }) },
          { name: 'skill', args: () => ({ name: 'observability-investigation' }) },
        ]),
    { name: 'observability_evidence', args: () => ({ kind: 'summary' }) },
    {
      name: 'observability_record_investigation',
      args: () => {
        const evidence = JSON.parse(results.at(-1).content);
        const text = JSON.stringify(messages);
        return {
          classification: text.includes('expected-validation')
            ? 'expected_behavior'
            : /insufficient-evidence|misleading-log/.test(text)
              ? 'insufficient_evidence'
              : 'external_dependency',
          findings: 'Provider observations establish the reported symptom and do not establish an application defect.',
          uncertainty: 'Provider facts alone cannot establish repository cause.',
          citations: [evidence.citation],
        };
      },
    },
    {
      name: 'factory_report_outcome',
      args: () => ({ outcome: 'closed', reason: 'Reported provider observations; no repository change' }),
    },
  ];
  const step = steps[results.length];
  const name = step?.name;
  const args = step?.args();
  const message = name
    ? {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: `call-${results.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
        ],
      }
    : { role: 'assistant', content: 'Reported with uncertainty; no change.' };
  if (body.stream) {
    request.response.writeHead(200, { 'content-type': 'text/event-stream' });
    request.response.end(
      `data: ${JSON.stringify({ id: randomUUID(), object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: name ? { role: 'assistant', tool_calls: [{ index: 0, ...message.tool_calls![0] }] } : message, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: randomUUID(), object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: name ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
    );
  } else
    json(request.response, {
      id: randomUUID(),
      object: 'chat.completion',
      created: 0,
      model: body.model,
      choices: [{ index: 0, message, finish_reason: name ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
}
export async function investigationWire(options: { modelOnly?: boolean; pretriageEndpoint?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'investigation-wire-'));
  const ca = join(root, 'cert.pem');
  const key = join(root, 'key.pem');
  const listeners: ReturnType<typeof httpServer>[] = [];
  async function cleanup() {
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
        'subjectAltName=DNS:de.sentry.io,DNS:api.github.com',
      ],
      { stdio: 'ignore' },
    );
    const requests: WireRequest[] = [];
    const failures: unknown[] = [];
    let handler: (request: WireRequest) => void | Promise<void> = request => json(request.response, []);
    const receive: import('node:http').RequestListener = async (req, response) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString();
        const request = {
          url: new URL(req.url!, `https://${req.headers.host}`),
          method: req.method!,
          body: text ? JSON.parse(text) : undefined,
          authorization: req.headers.authorization || '',
          response,
        };
        requests.push(request);
        await handler(request);
      } catch (error) {
        failures.push(error);
        if (!response.destroyed && !response.writableEnded) {
          if (response.headersSent) response.destroy();
          else response.writeHead(500).end();
        }
      }
    };
    const server = httpsServer({ key: await readFile(key), cert: await readFile(ca) }, receive);
    const model = httpServer(receive);
    listeners.push(model, server);
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    const modelAddress = model.address();
    assert.ok(modelAddress && typeof modelAddress === 'object');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const certificate = await readFile(ca);
    // The connector cannot use an origin's host/port: its only TCP destination
    // is this fixture's literal loopback address and allocated port.
    const agent = new Agent({
      connect(_options: unknown, callback: (error: Error | null, socket?: any) => void) {
        const socket = tlsConnect({
          host: '127.0.0.1',
          port: address.port,
          servername: 'de.sentry.io',
          ca: certificate,
        });
        socket.once('secureConnect', () => callback(null, socket));
        socket.once('error', (error: Error) => callback(error));
      },
    });
    // Deny unknown destinations before the transport can open a socket. The
    // scripted Factory model has a literal loopback URL, never a public origin.
    const modelOnly = options.modelOnly === true;
    const pretriageOrigin = options.pretriageEndpoint && new URL(options.pretriageEndpoint).origin;
    const modelOrigin = `http://127.0.0.1:${modelAddress.port}`;
    const local = (origin: URL) =>
      origin.origin === modelOrigin || (origin.hostname === '127.0.0.1' && origin.origin === pretriageOrigin);
    const dispatch: Dispatch = {
      matches: origin =>
        local(origin) ||
        (!modelOnly &&
          ['https://de.sentry.io', 'https://api.github.com', 'https://monitor.example.test'].includes(origin.origin)),
      dispatch: (options, handler) =>
        (local(new URL(String(options.origin))) ? baseDispatcher : agent).dispatch(options, handler),
    };
    if (!wireDispatchers.length) {
      baseDispatcher = getGlobalDispatcher();
      setGlobalDispatcher({
        dispatch(options: any, handler: any) {
          const origin = new URL(String(options.origin));
          const route = wireDispatchers.findLast(route => route.matches(origin));
          if (route) return route.dispatch(options, handler);
          handler.onError(new Error(`Network destination outside local fixtures: ${options.origin}`));
          return false;
        },
        close: () => Promise.resolve(),
        destroy: () => Promise.resolve(),
      });
    }
    wireDispatchers.push(dispatch);
    return {
      modelEndpoint: `http://127.0.0.1:${modelAddress.port}/v1`,
      requests,
      handle(fn: typeof handler) {
        handler = fn;
      },
      async close() {
        const index = wireDispatchers.indexOf(dispatch);
        if (index < 0) return;
        wireDispatchers.splice(index, 1);
        if (!wireDispatchers.length) setGlobalDispatcher(baseDispatcher);
        try {
          await agent.destroy();
        } finally {
          await cleanup();
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'Investigation requests failed');
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
