import './investigation-environment.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { IssueAction } from '../../src/core/contracts/reconciliation-contracts.ts';
import { createPretriageAgent } from '../../src/extensions/observability/pretriage-agent.ts';
import { providerRegistry } from '../../src/extensions/observability/providers/index.ts';
import { PretriageWorker } from '../../src/extensions/observability/workers/pretriage-worker.ts';
import { ReconciliationWorker } from '../../src/extensions/observability/workers/reconciliation-worker.ts';
import { fixtureModel, until } from './intake-runtime.ts';
import { investigationRuntime } from './investigation-runtime.ts';
import { investigationWire, repositoryResponse, type WireRequest } from './investigation-wire.ts';
import { issue, json } from './sentry-server.ts';

export function terminalRecurrence(overlap: boolean, backend: 'libsql' | 'postgres' = 'libsql') {
  return async (t: TestContext) => {
    const cleanup: (() => Promise<unknown>)[] = [];
    t.after(async () => {
      const failures: unknown[] = [];
      for (const close of cleanup.reverse()) {
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length) throw new AggregateError(failures, 'Terminal recurrence fixtures failed to close');
    });
    const model = await fixtureModel();
    cleanup.push(() => model.close());
    const wire = await investigationWire({ pretriageEndpoint: model.endpoint });
    cleanup.push(() => wire.close());
    const runtime = await investigationRuntime({
      backend,
      hybridSentry: true,
      reconciliation: true,
      sentryRemediation: 'direct',
    });
    let poll = runtime.polling();
    let triage: PretriageWorker | undefined;
    cleanup.push(
      () => runtime.close(),
      () => poll.stop(),
      async () => triage?.stop(),
    );
    let receiver = await runtime.sentryReceiver();
    const { connection } = receiver;
    const store = () => runtime.integration.store;
    const workItems = runtime.ctx.runtime!.workItems;
    const card = (id: string) => workItems.get({ orgId: 'local', id });
    const baseline = issue('checkout-recurrence');
    const control = issue('checkout-control');
    const issues = new Map([
      [baseline.id, baseline],
      [control.id, control],
    ]);
    const requests: WireRequest[] = [];
    const providerWrites: string[] = [];
    wire.handle(request => {
      if (request.method === 'PUT') {
        providerWrites.push(request.url.searchParams.get('id')!);
        return json(request.response, []);
      }
      if (request.url.hostname === 'api.github.com') return repositoryResponse(request);
      if (request.url.pathname === '/api/0/organizations/checkout/issues/') {
        assert.equal(request.authorization, 'Bearer fixture-scoped-token');
        assert.deepEqual(request.url.searchParams.getAll('environment'), ['production']);
        requests.push(request);
        return;
      }
      const id = request.url.pathname.split('/').filter(Boolean).at(-1)!;
      assert.ok(issues.has(id));
      json(request.response, issues.get(id));
    });
    const send = (
      snapshot: typeof baseline,
      event: string,
      receipt: string = randomUUID(),
      observedAt = snapshot.lastSeen,
    ) =>
      receiver.send(
        {
          installation: { uuid: 'installation' },
          action: 'updated',
          data: {
            issue: snapshot,
            event: {
              event_id: event,
              datetime: observedAt,
              environment: 'production',
              release: 'checkout-1.0.0',
            },
          },
        },
        receipt,
      );
    async function admit(snapshot: typeof baseline) {
      const delivery = await send(snapshot, `${snapshot.id}-first`);
      assert.equal(delivery.status, 202);
      const { incidentId } = await runtime.forward(connection);
      await runtime.worker().tick();
      const binding = await store().cardBinding(incidentId);
      assert.ok(binding);
      const item = await card(binding.cardId);
      assert.ok(item);
      return { incidentId, item };
    }
    async function report(item: NonNullable<Awaited<ReturnType<typeof card>>>, findings: string) {
      const bound = await runtime.bind(item);
      const summary = await bound.call('observability_evidence', { kind: 'summary' });
      const source = await bound.call('observability_repository', { path: 'checkout.cjs' });
      await bound.call('observability_record_investigation', {
        classification: 'confirmed_defect',
        findings,
        uncertainty: 'Verified against the scoped checkout source.',
        citations: [summary.citation, source.citation],
      });
    }
    const original = await admit(baseline);
    const unrelated = overlap ? await admit(control) : undefined;
    const incident = () => store().incident(original.incidentId);
    await report(original.item, 'The original release rejects a valid checkout.');
    const earlier = (await store().investigation(original.incidentId))!;
    assert.equal((await runtime.move(original.item.id, 'awaiting-approval')).status, 'accepted');
    assert.equal((await runtime.move(original.item.id, 'closed')).status, 'accepted');
    const closed = (await card(original.item.id))!;
    assert.equal(
      (
        await runtime.integration.governance.requestDisposition({
          orgId: 'local',
          factoryProjectId: runtime.project.id,
          workItemId: closed.id,
          expectedRevision: closed.revision,
          ingressId: randomUUID(),
          actor: { type: 'human', id: 'local' },
          disposition: 'resolved',
          rationale: 'A person confirmed recovery for the recorded checkout issue.',
          members: [{ incidentId: original.incidentId, cardId: closed.id, version: earlier.version }],
        })
      ).status,
      'accepted',
    );
    const terminal = (await card(original.item.id))!;
    assert.deepEqual(terminal.stages, ['resolved']);
    const terminalAt = Date.parse(terminal.stageHistory.at(-1)!.enteredAt);
    const scopedCount = overlap ? 2 : 3;
    const fresh = {
      ...baseline,
      count: String(Number(baseline.count) + scopedCount - 1),
      lastSeen: new Date(terminalAt + 1).toISOString(),
    };
    await until(
      async () => Date.now(),
      now => now > Date.parse(fresh.lastSeen),
      'Occurrence follows resolution',
    );
    issues.set(fresh.id, fresh);
    const reconciliation = () =>
      new ReconciliationWorker(
        store(),
        runtime.config,
        providerRegistry(),
        { SENTRY_WRITE: 'fixture-write-token' },
        runtime.ctx,
      );
    const actions = async () =>
      (await store().detail(connection.id, 'issueActions')).rows.map(row => row.data as IssueAction);
    await reconciliation().tick();
    const retired = (await actions())[0]!;
    assert.equal(retired.status, 'retired');
    assert.equal(retired.observed?.lastSeen, fresh.lastSeen, 'Action readback can already see the new occurrence');
    assert.deepEqual(providerWrites, []);

    if (!overlap) {
      const beforeTerminal = new Date(terminalAt - 1).toISOString();
      const older = await send(fresh, 'checkout-recurrence-before-terminal', randomUUID(), beforeTerminal);
      assert.equal(older.status, 202);
      assert.equal(older.body.duplicate, false);
      assert.equal((await incident())?.signal.observedAt, beforeTerminal);
      assert.equal((await incident())?.signal.lastSeen, fresh.lastSeen);
      assert.equal((await incident())?.version, earlier.version);
      assert.deepEqual((await card(terminal.id))?.stageHistory, terminal.stageHistory);
    }

    let expectedCursor: string | undefined;
    async function page(
      index: number,
      snapshots: (typeof baseline)[],
      more = false,
      waitForOverlap?: () => Promise<void>,
    ) {
      const request = await until(async () => requests[index], Boolean, 'The polling worker reaches the fixture page');
      assert.deepEqual(
        request.url.searchParams.getAll('cursor'),
        expectedCursor ? [expectedCursor] : [],
        'The poll request must use the cursor from the previous Link header',
      );
      await waitForOverlap?.();
      const nextCursor = more ? randomUUID() : undefined;
      json(
        request.response,
        snapshots,
        nextCursor
          ? {
              Link: `<https://de.sentry.io/api/0/organizations/checkout/issues/?cursor=${nextCursor}>; rel="next"; results="true"; cursor="${nextCursor}"`,
            }
          : {},
      );
      expectedCursor = nextCursor;
      await until(
        () => store().pollSchedule(connection),
        schedule => (schedule?.pages ?? 0) >= index + 1,
        'The real polling worker commits each fixture page',
      );
    }
    await poll.start();
    const stale = {
      ...baseline,
      firstSeen: new Date(Date.parse(baseline.firstSeen) - 2000).toISOString(),
      lastSeen: new Date(Date.parse(baseline.lastSeen) - 1000).toISOString(),
      count: '1',
    };
    if (overlap) {
      await page(
        0,
        [
          { ...baseline, count: '1' },
          { ...control, count: '1' },
        ],
        true,
      );
      await page(
        1,
        [
          stale,
          {
            ...baseline,
            lastSeen: new Date(terminalAt - 1).toISOString(),
            count: '1',
          },
        ],
        true,
      );
      assert.equal((await incident())?.version, earlier.version);
      assert.deepEqual((await card(terminal.id))?.stageHistory, terminal.stageHistory);
    }
    const freshPage = { ...fresh, count: String(scopedCount) };
    await page(
      overlap ? 2 : 0,
      [freshPage],
      overlap,
      overlap
        ? async () => {
            const response = await send(fresh, 'checkout-recurrence-second', 'fresh-webhook');
            assert.equal(response.status, 202);
            assert.equal(response.body.duplicate, false);
          }
        : undefined,
    );

    const forwardedVersion = earlier.version + 1;
    assert.equal(
      (await incident())?.version,
      forwardedVersion,
      'A same-release occurrence after native resolution advances the incident even after action retirement',
    );
    assert.equal((await incident())?.signal.release, 'checkout-1.0.0');
    assert.equal((await incident())?.count, scopedCount);
    assert.deepEqual((await card(terminal.id))?.stages, ['resolved'], 'Only a forward decision can reopen the card');

    if (overlap) {
      await poll.stop();
      await runtime.restartObservability();
      receiver = await runtime.sentryReceiver();
      poll = runtime.polling();
      const replay = await send(fresh, 'checkout-recurrence-second', 'fresh-webhook');
      assert.equal(replay.status, 202);
      assert.equal(replay.body.duplicate, true);
      requests.length = 3;
      await poll.start();
      await page(3, [freshPage, { ...control, count: '1' }], true);
      await page(4, [stale]);
      await poll.stop();
      assert.equal((await incident())?.version, forwardedVersion);
      assert.equal((await incident())?.count, scopedCount);
      assert.deepEqual((await card(terminal.id))?.stageHistory, terminal.stageHistory);
    }

    const settings = {
      ...runtime.config.pretriage,
      model: 'openai/gpt-5-mini',
      fallbackModel: null,
      endpoint: model.endpoint,
      intervalMs: 50,
    };
    triage = new PretriageWorker(
      store(),
      { ...runtime.config, pretriage: settings },
      createPretriageAgent(settings, 'fixture-key'),
    );
    await triage.start();
    await until(
      () => incident(),
      current => current?.decision?.version === forwardedVersion && current.decision.brief.disposition === 'forward',
      'The actual pre-triage model forwards the fresh version',
    );
    await triage.stop();
    await runtime.worker().tick();
    const reopened = (await card(terminal.id))!;
    assert.deepEqual(reopened.stages, ['investigating']);
    assert.deepEqual(
      reopened.stageHistory.map(entry => entry.stage),
      ['received', 'investigating', 'awaiting-approval', 'closed', 'resolved', 'investigating'],
    );
    assert.deepEqual(reopened.stageHistory.slice(0, -2), terminal.stageHistory.slice(0, -1));
    assert.equal(reopened.stageHistory.at(-2)?.enteredAt, terminal.stageHistory.at(-1)?.enteredAt);
    assert.equal((await store().cardBinding(original.incidentId))?.cardId, terminal.id);
    assert.equal(model.requests.length, 1);

    if (overlap) {
      const replay = await send(fresh, 'checkout-recurrence-second');
      assert.equal(replay.status, 202);
      assert.equal(replay.body.duplicate, true);
      await runtime.worker().tick();
      assert.equal((await incident())?.version, forwardedVersion);
      assert.equal((await incident())?.count, scopedCount);
      assert.deepEqual((await card(terminal.id))?.stageHistory, reopened.stageHistory);
      assert.deepEqual((await card(unrelated!.item.id))?.stageHistory, unrelated!.item.stageHistory);
      assert.deepEqual(await store().investigation(original.incidentId), earlier);
      const handoffs = (await store().detail(connection.id, 'handoffs')).rows.filter(
        row => row.id === original.incidentId,
      );
      assert.equal(handoffs.length, 1);
      assert.equal((handoffs[0]?.data as { version: number }).version, forwardedVersion);
    } else {
      const matching = await send(fresh, 'checkout-recurrence-second');
      assert.equal(matching.status, 202);
      assert.equal((await incident())?.version, forwardedVersion);
      assert.equal(
        (await incident())?.count,
        scopedCount,
        'The signed event and polling snapshot cover the same occurrence',
      );
      assert.equal((await runtime.move(terminal.id, 'building')).status, 'rejected');
      const findings = 'The renewed checkout exception reproduces on the same release.';
      await report(reopened, findings);
      const currentReport = await store().investigation(original.incidentId);
      assert.equal(currentReport?.version, forwardedVersion);
      assert.equal(currentReport?.findings, findings);
      const { rows } = await store().detail(connection.id, 'investigationHistory');
      assert.deepEqual(
        rows.map(row => row.data),
        [earlier],
      );
    }

    await reconciliation().tick();
    assert.deepEqual(await actions(), [retired], 'The retired action retains its authorization, evidence and attempts');
    assert.deepEqual(providerWrites, []);
    assert.deepEqual((await store().detail(connection.id, 'buildIntents')).rows, []);
    assert.equal(model.requests.length, 1);
  };
}

if (import.meta.main)
  test('Overlap, replay and restart preserve one native investigation', { timeout: 30000 }, terminalRecurrence(true));
