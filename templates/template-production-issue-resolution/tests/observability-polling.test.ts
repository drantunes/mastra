import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectionSchema } from '../src/core/contracts/observability-config-contracts.ts';
import { createFactoryStorage } from '../src/core/storage.ts';
import { IntakeStorage } from '../src/extensions/observability/storage.ts';
import { cleanupStack } from './helpers/cleanup.ts';
import { fixtureModel, runtime, signal, until } from './helpers/intake-runtime.ts';
import { issue, json, sentryServer, type ProviderRequest } from './helpers/sentry-server.ts';

const postgresUrl = process.env.OBSERVABILITY_TEST_POSTGRES_URL;
const missingPostgres = !postgresUrl && 'Set OBSERVABILITY_TEST_POSTGRES_URL to an isolated PostgreSQL database';

test('poll_and_webhook_reuse_one_terminal_recurrence', { timeout: 40000 }, async () => {
  // The native Factory fixture imports TypeScript parameter properties. Keep
  // transformation local to that fixture under the polling gate's strip-only Node.
  const fixture = fileURLToPath(new URL('./helpers/terminal-recurrence.ts', import.meta.url));
  // Run the subprocess with a readable reporter instead of inheriting the
  // parent test runner's binary child protocol.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  await promisify(execFile)(process.execPath, ['--experimental-transform-types', fixture], { timeout: 35000, env });
});

for (const backend of ['libsql', 'postgres'] as const) {
  test(`${backend} hybrid_poll_and_webhook_share_one_incident`, { timeout: 120000 }, async t => {
    const cleanup = cleanupStack(t);
    const provider = await sentryServer();
    cleanup(() => provider.close());
    const model = await fixtureModel();
    cleanup(() => model.close());
    const snapshot = issue('checkout-defect', { count: '10' });
    const firstPage: ProviderRequest[] = [];
    let restartCheck: Promise<void> | undefined;
    provider.handle(async request => {
      if (restartCheck) await restartCheck;
      if (request.url.pathname.includes('/sentry/') && request.url.searchParams.get('project') === 'checkout') {
        if (!request.url.searchParams.has('cursor') && firstPage.length === 0) firstPage.push(request);
        else json(request.response, [snapshot]);
      } else json(request.response, []);
    });
    // The first page stays open across ten webhook commits and a real model turn.
    const app = await runtime(backend, model.endpoint, { ...provider, timeoutMs: 15000, leaseMs: 20000 });
    cleanup(() => app.close());
    await until(
      async () => firstPage.length,
      count => count === 1,
      'The first poll must reach the actual regional HTTPS endpoint',
    );
    for (let index = 0; index < 10; index++) {
      const payload = {
        installation: { uuid: 'installation' },
        action: 'created',
        data: {
          issue: snapshot,
          event: { event_id: `checkout-event-${index}`, datetime: snapshot.lastSeen, environment: 'production' },
        },
      };
      assert.equal((await app.send('sentry', payload, `event-${index}`)).status, 202);
    }
    const forwarded = await until(
      () => app.snapshot('sentry'),
      state => state.handoffs.length === 1,
      'Hybrid webhook events must reach the real pre-triage agent',
    );
    assert.equal(forwarded.incidents[0].data.count, 10);
    // A malicious Link can contribute only its cursor. Credentials and all query
    // scope must remain bound to the configured regional endpoint.
    json(firstPage[0].response, [snapshot], {
      Link: '<https://attacker.invalid/steal?project=-1&cursor=page-two>; rel="next"; results="true"; cursor="page-two"',
    });
    const complete = await until(
      () => app.snapshot('sentry'),
      state => state.polls[0]?.data.pages === 2 && !state.polls[0].data.backlog,
      'Both bounded pages must be committed',
    );
    const resumed = provider.requests.find(request => request.url.searchParams.get('cursor') === 'page-two');
    assert.ok(resumed, 'The second page must use the provider cursor');
    assert.deepEqual(resumed.url.searchParams.getAll('project'), firstPage[0].url.searchParams.getAll('project'));
    assert.equal(complete.incidents.length, 1);
    assert.equal(complete.incidents[0].data.count, 10, 'Snapshot totals cover the same webhook occurrences');
    assert.equal(complete.handoffs.length, 1);
    assert.equal(complete.tasks.filter(row => row.data.status === 'complete').length, 1);
    assert.equal(complete.occurrences.length, 11, 'Ten event IDs and one stable snapshot remain after repeated pages');
    assert.equal(
      model.requests.filter(request => JSON.stringify(request).includes('checkout-defect')).length,
      1,
      'Unchanged facts reuse the actual agent decision',
    );
    const slow = await until(
      () => app.snapshot('sentry-slow'),
      state => state.polls[0]?.data.health === 'healthy',
      'The second independent schedule must also complete',
    );
    assert.ok(slow.polls[0].data.nextDue - complete.polls[0].data.nextDue > 3500000);
    await app.stop();
    const stopped = await app.inspectPoll('sentry');
    const firstWindow = stopped.watermark!;
    const priorRequests = provider.requests.length;
    let release!: () => void;
    restartCheck = new Promise<void>(resolve => {
      release = resolve;
    });
    try {
      await app.start();
      assert.equal(
        (await app.snapshot('sentry')).polls[0].data.nextDue,
        stopped.nextDue,
        'Restart must retain the completed schedule',
      );
    } finally {
      release();
    }
    await until(
      () => app.snapshot('sentry'),
      state => Date.parse(state.polls[0].data.watermark ?? '') > Date.parse(firstWindow),
      'Only the short schedule must become due again',
      40000,
    );
    assert.equal(provider.requests.filter(request => request.url.pathname.includes('/sentry-slow/')).length, 1);
    const laterWindow = provider.requests
      .slice(priorRequests)
      .filter(
        request =>
          request.url.pathname.includes('/sentry/') &&
          request.url.searchParams.get('project') === 'checkout' &&
          !request.url.searchParams.has('cursor'),
      )
      .at(-1)!;
    assert.ok(
      Date.parse(laterWindow.url.searchParams.get('start')!) < Date.parse(firstWindow),
      'Completed windows must overlap',
    );
    for (const request of provider.requests) {
      assert.equal(
        request.authorization,
        request.url.pathname.includes('/sentry-isolated/') ? 'Bearer isolated-read-token' : 'Bearer fixture-read-token',
      );
      assert.ok(request.url.searchParams.getAll('project').length > 0);
      assert.deepEqual(request.url.searchParams.getAll('environment'), ['production']);
      assert.equal(request.url.searchParams.get('query'), '', 'Explicit all-status query reconciles closures');
      assert.equal(request.url.searchParams.get('limit'), '2');
      assert.ok(request.url.searchParams.has('start') && request.url.searchParams.has('end'));
    }
    const state = await app.snapshot('sentry');
    assert.equal(state.incidents[0].data.count, 10);
    assert.equal(state.handoffs.length, 1);
    assert.ok(!JSON.stringify(state).includes('fixture-read-token'));
    assert.ok(!app.output().includes('fixture-read-token'));
    assert.ok(
      [401, 403].includes(
        (
          await fetch(`${app.base}/observability/connections/unknown`, {
            headers: { Origin: 'https://foreign.invalid' },
          })
        ).status,
      ),
    );
  });

  const recoveryOptions = { timeout: 120000, skip: backend === 'postgres' && missingPostgres };
  test(`${backend} poll_recovery_fences_stale_workers`, recoveryOptions, async t => {
    const cleanup = cleanupStack(t);
    const provider = await sentryServer();
    cleanup(() => provider.close());
    const model = await fixtureModel();
    cleanup(() => model.close());
    const pageOne = issue('recovered-issue', { count: '3' });
    const pageTwo = issue('recovered-issue', { count: '5', lastSeen: new Date().toISOString() });
    let phase = 'throttle';
    let deadline = 0;
    let held: ProviderRequest | undefined;
    provider.handle(request => {
      if (!request.url.pathname.includes('/sentry/') || request.url.searchParams.get('project') !== 'checkout') {
        json(request.response, []);
        return;
      }
      const cursor = request.url.searchParams.get('cursor');
      if (!cursor)
        json(request.response, [pageOne], {
          Link: '<https://de.sentry.io/?cursor=resume>; rel="next"; results="true"',
        });
      else if (phase === 'throttle') {
        deadline = Math.ceil(Date.now() / 1000) * 1000 + 3000;
        phase = 'hold';
        json(request.response, {}, { 'Retry-After': '1', 'X-Sentry-Rate-Limit-Reset': String(deadline / 1000) }, 429);
      } else if (phase === 'hold') {
        held = request;
      } else if (phase === 'expired') {
        phase = 'replayed';
        json(request.response, {}, {}, 400);
      } else json(request.response, [pageTwo]);
    });
    const app = await runtime(backend, model.endpoint, provider);
    cleanup(() => app.close());
    const throttled = await until(
      () => app.snapshot('sentry'),
      state => state.polls[0]?.data.health === 'throttled',
      '429 must persist a quota deadline and committed first page',
    );
    assert.equal(throttled.polls[0].data.cursor, 'resume');
    assert.equal(throttled.incidents[0].data.count, 3);
    assert.equal(throttled.polls[0].data.retryAt, deadline);
    const oldWatermark = throttled.polls[0].data.watermark;
    const calls = provider.requests.length;
    await app.crash();
    await app.start();
    await until(
      async () => held,
      value => Boolean(value),
      'The committed cursor must resume after the later provider reset',
    );
    assert.equal(
      provider.requests.filter(
        request =>
          request.at < deadline &&
          request.url.pathname.includes('/sentry/') &&
          request.url.searchParams.get('project') === 'checkout' &&
          request.url.searchParams.get('cursor') === 'resume',
      ).length,
      1,
      'Restart must honor the persisted throttle deadline',
    );
    assert.ok(held!.at >= deadline);
    assert.equal(held!.url.searchParams.get('start'), throttled.polls[0].data.windowStart);
    assert.equal(held!.url.searchParams.get('end'), throttled.polls[0].data.windowEnd);
    assert.ok(provider.requests.length >= calls);
    await app.stop();
    const stopped = await app.inspectPoll('sentry');
    assert.equal(stopped.leaseUntil, 0, 'Graceful stop aborts the read and releases ownership');
    assert.equal(stopped.cursor, 'resume', 'Aborted page cannot advance progress');
    held = undefined;
    await app.start();
    const successor = await until(
      async () => held,
      value => Boolean(value),
      'Released ownership must be immediately recoverable',
    );
    assert.ok(successor);
    // Kill the owner while its HTTPS page is in flight. The successor must take
    // over after expiry; the old transport must never admit its late page.
    await app.crash();
    phase = 'expired';
    await app.start();
    const recovered = await until(
      () => app.snapshot('sentry'),
      state =>
        state.polls[0]?.data.health === 'healthy' &&
        !state.polls[0].data.backlog &&
        state.incidents[0]?.data.count === 5,
      'Expired cursor must restart the fixed window and deduplicate committed pages',
    );
    json(successor.response, [issue('late-owner-must-not-enter')]);
    await setTimeout(150);
    const final = await app.snapshot('sentry');
    assert.equal(final.incidents.length, 1);
    assert.equal(final.incidents[0].data.count, 5);
    assert.equal(final.occurrences.length, 2);
    assert.equal(final.handoffs.length, 1);
    assert.equal(final.polls[0].data.cursor, undefined);
    assert.notEqual(final.polls[0].data.watermark, oldWatermark);
    assert.equal(recovered.polls[0].data.leaseUntil, 0);
    assert.equal(recovered.polls[0].data.owner, undefined);
    await app.stop();
    await app.start();
    assert.equal((await app.snapshot('sentry')).incidents[0].data.count, 5);
    await app.stop();
    // Exercise the fencing and atomic admission boundary with two live owners
    // against the same persistent adapter, including a partially written page.
    const root = backend === 'libsql' ? await mkdtemp(join(tmpdir(), 'poll-fencing-')) : undefined;
    let factory: ReturnType<typeof createFactoryStorage> | undefined;
    t.after(async () => {
      try {
        await factory?.close();
      } finally {
        if (root) await rm(root, { recursive: true, force: true });
      }
    });
    factory = createFactoryStorage(
      root
        ? { provider: 'local', url: `file:${join(root, 'polls.db')}` }
        : {
            provider: 'postgres',
            connectionString: postgresUrl!,
          },
    );
    const store = new IntakeStorage(factory);
    const connection = connectionSchema.parse({
      id: `fencing-${randomBytes(6).toString('hex')}`,
      orgId: 'local',
      provider: 'sentry',
      installation: 'installation',
      mode: 'poll',
      secretEnv: 'UNUSED',
      projects: ['checkout'],
      applications: [],
      polling: {
        origin: 'https://de.sentry.io',
        organization: 'shopping',
        tokenEnv: 'TOKEN',
        timeoutMs: 100,
        leaseMs: 1000,
      },
    });
    await store.init([connection]);
    const quota = connection.id;
    await store.ensurePollQuota(quota);
    t.mock.timers.enable({ apis: ['Date'] });
    const first = await store.claimPoll(connection, 'old-owner', quota);
    assert.ok(first);
    await assert.rejects(
      store.completePoll(
        first,
        [signal('must-roll-back'), signal('invalid-scope', { project: 'foreign' })],
        'uncommitted',
      ),
    );
    let persisted = await store.snapshot(connection.id);
    assert.equal(persisted.receipts.length, 0, 'Failure after first receipt must roll back the entire page');
    assert.equal(persisted.incidents.length, 0);
    assert.equal((await store.pollSchedule(connection))!.cursor, undefined);
    assert.equal(await store.claimPoll(connection, 'contender', quota), undefined, 'A live lease cannot be stolen');
    t.mock.timers.tick(1050);
    const replacement = await store.claimPoll(connection, 'replacement', quota);
    assert.ok(replacement);
    assert.equal(await store.completePoll(first, [signal('late-owner')], 'stale-cursor'), false);
    await store.failPoll(first, 'denied');
    await store.releasePoll(first);
    assert.equal(
      (await store.pollSchedule(connection))!.owner,
      'replacement',
      'A stale worker cannot mutate or release a successor claim',
    );
    assert.equal(await store.completePoll(replacement, [signal('survives')]), true);
    persisted = await store.snapshot(connection.id);
    assert.equal(persisted.incidents.length, 1);
    assert.equal(persisted.receipts.length, 1);
    assert.equal((await store.pollSchedule(connection))!.leaseUntil, 0);
    // Administrative pause also fences an already-fetched page.
    await store.storage.ops.updateMany(
      'observability_polls',
      { id: connection.id },
      { data: { ...(await store.pollSchedule(connection))!, nextDue: 0 } },
    );
    const pausedClaim = await store.claimPoll(connection, 'shutdown-owner', quota);
    assert.ok(pausedClaim);
    await store.pause(connection, true);
    assert.equal(await store.completePoll(pausedClaim, [signal('paused-page')]), false);
    assert.equal((await store.snapshot(connection.id)).incidents.length, 1);
    const peer = { ...connection, id: `${connection.id}-peer` };
    const other = { ...connection, id: `${connection.id}-other` };
    await store.init([peer, other]);
    const quotaClaim = await store.claimPoll(peer, 'quota-owner', quota);
    assert.ok(quotaClaim);
    t.mock.timers.tick(1050);
    const quotaSuccessor = await store.claimPoll(peer, 'successor', quota);
    assert.ok(quotaSuccessor);
    const sharedDeadline = Date.now() + 5000;
    await store.failPoll(quotaClaim, 'throttled', sharedDeadline);
    assert.equal((await store.pollSchedule(peer, quota))!.owner, 'successor');
    assert.equal(await store.claimPoll(other, 'same-caller', quota), undefined);
    await store.failPoll(quotaSuccessor, 'throttled', sharedDeadline - 1000);
    assert.equal((await store.pollSchedule(peer, quota))!.quotaRetryAt, sharedDeadline);
    assert.equal(await store.completePoll(quotaClaim, [], undefined, undefined, sharedDeadline + 1000), false);
    assert.equal((await store.pollSchedule(peer, quota))!.quotaRetryAt, sharedDeadline + 1000);
    assert.equal(
      await store.claimPoll(other, 'same-caller', quota),
      undefined,
      'Different connections sharing a caller must honor one durable quota',
    );
    const separateQuota = `${quota}-isolated`;
    await store.ensurePollQuota(separateQuota);
    const isolated = await store.claimPoll(other, 'different-caller', separateQuota);
    assert.ok(isolated, 'An independent caller must progress while another is throttled');
    await store.completePoll(isolated, []);
    const reconciledConnection = { ...connection, id: `${connection.id}-status` };
    await store.init([reconciledConnection]);
    const open = signal('status-reconciliation', { countMode: 'snapshot', occurrenceId: 'snapshot-open', count: 5 });
    const closed = { ...open, occurrenceId: 'snapshot-resolved', status: 'resolved' as const };
    await store.receive(reconciledConnection, 'sentry', 'open-webhook', open);
    const beforeWebhook = await store.claimPoll(reconciledConnection, 'before-new-webhook', separateQuota);
    assert.ok(beforeWebhook);
    await store.receive(reconciledConnection, 'sentry', 'resolved-webhook', closed);
    assert.equal(await store.completePoll(beforeWebhook, [open], 'status-next'), true);
    let statusState = await store.snapshot(reconciledConnection.id);
    assert.equal(
      (statusState.incidents[0] as any).data.reconcile,
      true,
      'An older request cannot override a conflicting webhook',
    );
    const afterWebhook = await store.claimPoll(reconciledConnection, 'after-new-webhook', separateQuota);
    assert.ok(afterWebhook);
    await store.completePoll(afterWebhook, [closed]);
    statusState = await store.snapshot(reconciledConnection.id);
    assert.equal((statusState.incidents[0] as any).data.reconcile, false);
    assert.equal(
      (statusState.incidents[0] as any).data.signal.status,
      'resolved',
      'Authoritative poll reconciles status even when lastSeen did not change',
    );
    assert.equal((statusState.incidents[0] as any).data.count, 5);
  });
}

test('daily polling covers missed hours and resumes the committed page with a new owner', async t => {
  const root = await mkdtemp(join(tmpdir(), 'daily-poll-'));
  const url = 'file:' + join(root, 'poll.db');
  let db: ReturnType<typeof createFactoryStorage> | undefined;
  t.after(async () => {
    try {
      await db?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  db = createFactoryStorage({ provider: 'local', url });
  let store = new IntakeStorage(db);
  const connection = connectionSchema.parse({
    id: 'daily',
    orgId: 'local',
    provider: 'sentry',
    installation: 'installation',
    mode: 'poll',
    secretEnv: 'UNUSED',
    projects: ['checkout'],
    applications: [],
    polling: { origin: 'https://de.sentry.io', organization: 'demo', tokenEnv: 'TOKEN', interval: 'day' },
  });
  await store.init([connection]);
  await store.ensurePollQuota('daily');
  const now = t.mock.method(Date, 'now', () => Date.parse('2026-01-01T00:00:00Z'));
  const claim = async () => {
    const value = await store.claimPoll(connection, 'worker', 'daily');
    assert.ok(value);
    return value;
  };
  const first = await claim();
  const retainedFrom = new Date(Date.parse(first.state.windowStart!) + 1000).toISOString();
  await store.completePoll(first, [], undefined, retainedFrom);
  assert.deepEqual((await store.pollSchedule(connection))!.lastRetentionGap, {
    start: first.state.windowStart,
    end: retainedFrom,
    reason: 'provider_retention',
  });
  const target = Date.parse(first.state.windowEnd!) + 86400000;
  now.mock.mockImplementation(() => target);
  const occurrence = { ...signal('midday'), observedAt: new Date(target - 43200000).toISOString() };
  let watermark = first.state.windowEnd!;
  let restarted = false;
  for (let windows = 0; Date.parse(watermark) < target; windows++) {
    assert.ok(windows < 30);
    let current = await claim();
    const { windowStart, windowEnd } = current.state;
    assert.ok(Date.parse(windowStart!) <= Date.parse(watermark), 'continuous coverage');
    assert.ok(Date.parse(windowEnd!) - Date.parse(windowStart!) <= 3600000);
    if (windowStart! <= occurrence.observedAt && occurrence.observedAt <= windowEnd! && !restarted) {
      await store.completePoll(current, [occurrence], 'next');
      const interrupted = await claim();
      await store.pause(connection, true);
      await store.pause(connection, false);
      await db.close();
      db = undefined;
      db = createFactoryStorage({ provider: 'local', url });
      store = new IntakeStorage(db);
      await store.init([connection]);
      current = await claim();
      assert.equal(current.state.cursor, 'next');
      assert.equal(await store.completePoll(interrupted, [], 'obsolete'), false);
      await store.failPoll(interrupted, 'unavailable');
      await store.releasePoll(interrupted);
      restarted = true;
      assert.equal(await store.completePoll(current, [occurrence]), true);
    } else assert.equal(await store.completePoll(current, []), true);
    watermark = (await store.pollSchedule(connection))!.watermark!;
  }
  assert.ok(restarted);
  assert.equal((await store.snapshot('daily')).occurrences.length, 1);
  assert.equal(await store.claimPoll(connection, 'worker', 'daily'), undefined);
});

for (const backend of ['libsql', 'postgres'] as const) {
  const skip = backend === 'postgres' && missingPostgres;
  test(`${backend} policy_updates_preserve_compatible_polling_progress`, { skip }, async t => {
    const root = backend === 'libsql' ? await mkdtemp(join(tmpdir(), 'scoped-poll-progress-')) : undefined;
    const stores: ReturnType<typeof createFactoryStorage>[] = [];
    t.after(async () => {
      try {
        const closures = await Promise.allSettled(stores.map(storage => storage.close()));
        const failures = closures.filter(result => result.status === 'rejected');
        if (failures.length)
          throw new AggregateError(
            failures.map(result => result.reason),
            'Could not close polling stores',
          );
      } finally {
        if (root) await rm(root, { recursive: true, force: true });
      }
    });
    const storageConfig = root
      ? { provider: 'local' as const, url: `file:${join(root, 'polls.db')}` }
      : { provider: 'postgres' as const, connectionString: postgresUrl! };
    stores.push(createFactoryStorage(storageConfig));
    stores.push(createFactoryStorage(storageConfig));
    const [original, restarted] = stores.map(storage => new IntakeStorage(storage));
    let now = Date.parse('2026-01-01T00:00:00Z');
    t.mock.method(Date, 'now', () => now);
    const connection = connectionSchema.parse({
      id: `poll-progress-${randomBytes(6).toString('hex')}`,
      orgId: 'local',
      provider: 'sentry',
      installation: 'installation',
      mode: 'poll',
      secretEnv: 'UNUSED',
      projects: ['checkout'],
      applications: [],
      polling: { origin: 'https://de.sentry.io', organization: 'shopping', tokenEnv: 'TOKEN', interval: 'day' },
    });
    const quota = connection.id;
    await original.init([connection]);
    await original.ensurePollQuota(quota);
    const first = await original.claimPoll(connection, 'first-owner', quota);
    assert.ok(first);
    const retainedFrom = new Date(Date.parse(first.state.windowStart!) + 1000).toISOString();
    assert.equal(await original.completePoll(first, [], undefined, retainedFrom), true);
    const watermark = first.state.windowEnd;
    now += 86400000;

    const page = await original.claimPoll(connection, 'first-owner', quota);
    assert.ok(page);
    const { windowStart, windowEnd, catchUpThrough } = page.state;
    const occurrence = signal('scoped-progress', { observedAt: windowStart });
    assert.equal(await original.completePoll(page, [occurrence], 'committed-next'), true);
    const throttled = await original.claimPoll(connection, 'first-owner', quota);
    assert.ok(throttled);
    const retryAt = now + 60000;
    await original.failPoll(throttled, 'throttled', retryAt);

    const edited = { ...connection, configurationRevision: 1, policy: { ...connection.policy, budget: 2 } };
    await restarted.init([edited]);
    await assert.rejects(original.init([connection]), /Stale or conflicting/);
    await assert.rejects(original.init([{ ...connection, configurationRevision: 1 }]), /Stale or conflicting/);
    assert.ok(await restarted.connectionActive(edited));
    await restarted.init([edited]);
    const resumed = (await restarted.pollSchedule(edited, quota))!;
    assert.equal(resumed.watermark, watermark, 'A triage-only edit must preserve the daily watermark');
    assert.equal(resumed.cursor, 'committed-next');
    assert.equal(resumed.pages, 1);
    assert.equal(resumed.windowStart, windowStart);
    assert.equal(resumed.windowEnd, windowEnd);
    assert.equal(resumed.catchUpThrough, catchUpThrough);
    assert.equal(resumed.lastRetentionGap?.end, retainedFrom);
    assert.equal(resumed.health, 'throttled');
    assert.equal(resumed.retryAt, retryAt);
    assert.equal(resumed.quotaRetryAt, retryAt);
    assert.equal(await restarted.claimPoll(edited, 'second-owner', quota), undefined);

    now = retryAt;
    const old = await original.claimPoll(edited, 'old-owner', quota);
    assert.ok(old);
    const current = { ...edited, configurationRevision: 2, policy: { ...edited.policy, cooldownMs: 2000 } };
    await restarted.init([current]);
    const successor = await restarted.claimPoll(current, 'new-owner', quota);
    assert.ok(successor, 'A valid new configuration may claim immediately from the previous owner');
    assert.equal(successor.state.cursor, 'committed-next');
    assert.equal(await original.completePoll(old, [signal('stale-owner')]), false);
    await original.failPoll(old, 'denied', now + 60000);
    await original.releasePoll(old);
    assert.equal((await restarted.pollSchedule(current))!.owner, 'new-owner');

    let resized = { ...current, configurationRevision: 3, polling: { ...current.polling!, pageSize: 2 } };
    await restarted.init([resized]);
    const restartedPage = await restarted.claimPoll(resized, 'resized-owner', quota);
    assert.ok(restartedPage);
    assert.equal(restartedPage.state.windowStart, windowStart);
    assert.equal(restartedPage.state.windowEnd, windowEnd);
    assert.equal(restartedPage.state.catchUpThrough, catchUpThrough);
    assert.equal(restartedPage.state.watermark, watermark);
    assert.equal(restartedPage.state.cursor, undefined, 'An incompatible cursor restarts the fixed window');
    assert.equal(restartedPage.state.pages, 0);
    assert.equal(await restarted.completePoll(restartedPage, [occurrence]), true);
    assert.equal(
      (await restarted.snapshot(connection.id)).occurrences.length,
      1,
      'Restarted page redelivery deduplicates',
    );

    const initialScope = await restarted.claimPoll(resized, 'initial-scope', quota);
    assert.ok(initialScope);
    assert.equal(await restarted.completePoll(initialScope, [], 'initial-next'), true);
    let otherScope = { ...resized, configurationRevision: 4, policy: { ...resized.policy, environments: ['staging'] } };
    await restarted.init([otherScope]);
    const independent = await restarted.claimPoll(otherScope, 'other-scope', quota);
    assert.ok(independent);
    assert.equal(independent.state.watermark, undefined);
    assert.equal(independent.state.cursor, undefined);
    assert.equal(independent.state.lastRetentionGap, undefined);
    assert.notEqual(independent.state.windowStart, initialScope.state.windowStart);
    assert.equal(await restarted.completePoll(independent, [], 'other-next'), true);

    resized = { ...resized, configurationRevision: 5 };
    await restarted.init([resized]);
    const returning = await restarted.claimPoll(resized, 'returning-owner', quota);
    assert.ok(returning);
    assert.equal(returning.state.watermark, windowEnd);
    assert.equal(returning.state.windowStart, initialScope.state.windowStart);
    assert.equal(returning.state.windowEnd, initialScope.state.windowEnd);
    assert.equal(returning.state.cursor, 'initial-next');
    otherScope = { ...otherScope, configurationRevision: 6 };
    await restarted.init([otherScope]);
    const otherReturning = await restarted.claimPoll(otherScope, 'other-returning', quota);
    assert.ok(otherReturning);
    assert.equal(otherReturning.state.cursor, 'other-next');
    assert.equal(await restarted.completePoll(returning, [signal('wrong-scope')]), false);
    assert.equal((await restarted.snapshot(connection.id)).occurrences.length, 1);

    const legacy = { ...connection, id: `${connection.id}-legacy` };
    await restarted.init([legacy]);
    const legacyState = {
      nextDue: now,
      retryAt: 0,
      attempts: 0,
      leaseUntil: 0,
      pages: 1,
      backlog: true,
      health: 'healthy',
      cursor: 'legacy-next',
      watermark,
      windowStart,
      windowEnd,
      catchUpThrough,
    };
    const writeLegacy = () =>
      restarted.storage.ops.updateMany('observability_polls', { id: legacy.id }, { data: legacyState });
    await writeLegacy();
    await restarted.init([legacy]);
    assert.equal((await restarted.pollSchedule(legacy))!.cursor, 'legacy-next', 'Matching legacy guard proves scope');
    const legacyEdited = { ...legacy, configurationRevision: 1, policy: edited.policy };
    await restarted.init([legacyEdited]);
    assert.equal(
      (await restarted.pollSchedule(legacyEdited))!.cursor,
      'legacy-next',
      'Backfilled legacy scope is durable',
    );
    await writeLegacy();
    const unknownLegacy = { ...legacyEdited, configurationRevision: 2, policy: current.policy };
    await restarted.init([unknownLegacy]);
    assert.equal(
      (await restarted.pollSchedule(unknownLegacy))!.watermark,
      undefined,
      'Unproven legacy scope starts fresh',
    );

    const daily = { ...connection, id: `${connection.id}-cadence` };
    await original.init([daily]);
    const idle = await original.claimPoll(daily, 'daily-owner', quota);
    assert.ok(idle);
    assert.equal(await original.completePoll(idle, []), true);
    const completed = (await original.pollSchedule(daily))!;
    assert.equal(completed.nextDue, now + daily.polling!.interval);

    const minute = { ...daily, configurationRevision: 1, polling: { ...daily.polling!, interval: 60000 } };
    await restarted.init([minute]);
    const rescheduled = (await restarted.pollSchedule(minute))!;
    assert.equal(rescheduled.watermark, completed.watermark);
    assert.equal(rescheduled.nextDue, now + 60000, 'A shorter interval reschedules an idle completed poll');
    assert.equal(await restarted.claimPoll(minute, 'minute-owner', quota), undefined);
    now += 60000;
    const minuteClaim = await restarted.claimPoll(minute, 'minute-owner', quota);
    assert.ok(minuteClaim);
    assert.equal(minuteClaim.state.watermark, completed.watermark);
  });
}
