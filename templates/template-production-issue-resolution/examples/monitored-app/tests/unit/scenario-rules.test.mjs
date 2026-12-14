import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { validateItem, InputError } from '../../src/lib/store.mjs';
import { readJson } from '../../src/lib/http.mjs';
import { createScenarioHandler } from '../../src/lib/scenarios.mjs';
import { isolatedApp, initializeRepository, git, replaceFault, restore, operatorToken } from '../helpers/real-app.mjs';

test('list input rejects empty names and invalid quantities before persistence', () => {
  for (const value of [
    null,
    {},
    { name: '', quantity: 1 },
    { name: ' '.repeat(4), quantity: 1 },
    { name: 'x'.repeat(81), quantity: 1 },
    ...[0, 100, 1.5, '2', NaN].map(quantity => ({ name: 'Apples', quantity })),
  ]) {
    assert.throws(() => validateItem(value), InputError);
  }
  assert.deepEqual(validateItem({ name: '  Apples  ', quantity: 99 }), { name: 'Apples', quantity: 99 });
});

test('scenario authorization rejects disabled, weak and unauthorized requests before executing any fault', async () => {
  // A guard test must never reach the effect boundary. This sentinel does not
  // substitute for the separate real-SDK emission integration proof.
  const telemetry = { observe: () => assert.fail('Unauthorized scenario operation executed') };
  const makeRequest = authorization =>
    new Request('http://localhost/api/scenarios/error', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
      body: '{"workload":6}',
    });
  for (const config of [{}, { enabled: 'false', token: operatorToken }, { enabled: 'true', token: 'too-short' }]) {
    const handler = createScenarioHandler({ ...config, telemetry });
    assert.equal((await handler(makeRequest(`Bearer ${operatorToken}`), 'error')).status, 404);
  }
  const handler = createScenarioHandler({ enabled: 'true', token: operatorToken, telemetry });
  for (const authorization of [undefined, 'Basic abc', 'Bearer incorrect', `Bearer ${operatorToken}extra`]) {
    assert.equal((await handler(makeRequest(authorization), 'error')).status, 401);
  }
  assert.equal((await handler(makeRequest(`Bearer ${operatorToken}`), 'unknown')).status, 404);
  for (const workload of [0, 7, 1.5, '6', null]) {
    assert.equal(
      (
        await handler(
          new Request('http://localhost/api/scenarios/error', {
            method: 'POST',
            headers: { authorization: `Bearer ${operatorToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ workload }),
          }),
          'error',
        )
      ).status,
      400,
    );
  }
});

test('JSON request parsing rejects malformed, wrong media type and oversized streamed input', async () => {
  for (const [body, headers] of [
    ['{broken', { 'content-type': 'application/json' }],
    ['{}', { 'content-type': 'text/plain' }],
    [JSON.stringify({ name: 'x'.repeat(1100) }), { 'content-type': 'application/json' }],
  ]) {
    await assert.rejects(
      readJson(new Request('http://localhost/api/items', { method: 'POST', body, headers })),
      InputError,
    );
  }
  const streamed = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('{"name":"' + 'x'.repeat(600)));
      controller.enqueue(Buffer.from('y'.repeat(500) + '"}'));
      controller.close();
    },
  });
  await assert.rejects(
    readJson(
      new Request('http://localhost/api/items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: streamed,
        duplex: 'half',
      }),
    ),
    /exceeds 1024 bytes/,
  );
  assert.deepEqual(
    await readJson(
      new Request('http://localhost/api/items', {
        method: 'POST',
        body: '{"name":"Apples","quantity":2}',
        headers: { 'content-type': 'application/json; charset=utf-8' },
      }),
    ),
    { name: 'Apples', quantity: 2 },
  );
});

test('a timed-out scenario body releases the execution slot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const handler = createScenarioHandler({
    enabled: 'true',
    token: operatorToken,
    telemetry: { observe: async () => ({ status: 'ok', durationMs: 0 }) },
  });
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${operatorToken}` };
  let cancelled = false;
  const pending = handler(
    new Request('http://localhost/api/scenarios/error', {
      method: 'POST',
      headers,
      duplex: 'half',
      body: new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
    }),
    'error',
  );
  const valid = () =>
    new Request('http://localhost/api/scenarios/error', {
      method: 'POST',
      headers,
      body: '{"workload":1}',
    });
  assert.equal((await handler(valid(), 'error')).status, 429);
  t.mock.timers.tick(5000);
  assert.equal((await pending).status, 400);
  assert.equal(cancelled, true);
  assert.equal((await handler(valid(), 'error')).status, 200);
});

test('replay refuses ambiguous or uncommitted fault regions without mutating source or fixed refs', async t => {
  const root = await isolatedApp(t);
  initializeRepository(root);
  const file = join(root, 'src/scenarios/error.mjs');
  const baseline = await readFile(file, 'utf8');
  await replaceFault(root, 'error', "  return items.map(item => item.name).join(', ');");
  const fixed = await readFile(file, 'utf8');
  const assertRefused = async () => {
    const before = await readFile(file, 'utf8');
    const refs = git(root, 'for-each-ref', 'refs/demo/fixes');
    assert.throws(() => restore(root, 'error'), { status: 1 });
    assert.equal(await readFile(file, 'utf8'), before);
    assert.equal(git(root, 'for-each-ref', 'refs/demo/fixes'), refs);
  };
  await assertRefused(); // Uncommitted working-tree repair.
  git(root, 'add', 'src/scenarios/error.mjs');
  await assertRefused(); // Staged repair has not been committed.
  git(root, 'commit', '-m', 'fix: repair summary mapping');
  await writeFile(file, `${fixed}\n  // demo-fault:error:start\n`);
  await assertRefused();
  await writeFile(file, fixed.replace('  // demo-fault:error:end', '// removed marker'));
  await assertRefused();
  await writeFile(file, fixed);
  assert.throws(() => restore(root, 'unknown'), { status: 1 });
  assert.throws(() => restore(root, 'error', 'missing-baseline'), { status: 1 });
  git(root, 'config', 'demo.monitoredApp', 'false');
  await assertRefused();
  git(root, 'config', 'demo.monitoredApp', 'true');
  const outside = '// operator note with unchanged line ending\n';
  const working = outside + fixed.replace(/\r?\n/g, '\r\n');
  await writeFile(file, working);
  assert.equal(restore(root, 'error').changed, true);
  assert.equal(await readFile(file, 'utf8'), outside + baseline.replace(/\r?\n/g, '\r\n'));
  assert.equal(restore(root, 'error').changed, false);
  const target = join(root, 'operator-copy.mjs');
  await writeFile(target, baseline);
  await unlink(file);
  await symlink(target, file);
  await assertRefused();
  assert.equal(await readFile(target, 'utf8'), baseline);
});
