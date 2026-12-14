import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { IssueAction } from '../../src/core/contracts/reconciliation-contracts.ts';
import { providerRegistry } from '../../src/extensions/observability/providers/index.ts';
import { ReconciliationWorker } from '../../src/extensions/observability/workers/reconciliation-worker.ts';
import { investigationRuntime } from './investigation-runtime.ts';
import { investigationWire, repositoryResponse, type WireRequest } from './investigation-wire.ts';
import { issue, json } from './sentry-server.ts';

export type StoredIssueAction = { id: string; incident: string | null; data: IssueAction };
export async function fixture(
  backend: 'libsql' | 'postgres',
  t: TestContext,
  hybridSentry = false,
  transition?: NonNullable<Parameters<typeof investigationRuntime>[0]>['transition'],
) {
  const wire = await investigationWire();
  let closeRuntime: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await closeRuntime?.();
    } finally {
      await wire.close();
    }
  });
  const runtime = await investigationRuntime({ backend, reconciliation: true, hybridSentry, transition });
  closeRuntime = () => runtime.close();
  const receiver = await runtime.sentryReceiver();
  const issues = new Map<string, ReturnType<typeof issue>>();
  const mutations: string[] = [];
  let fault = (_request: WireRequest, _id: string): boolean => false;
  wire.handle(request => {
    if (request.url.hostname === 'api.github.com') return repositoryResponse(request);
    if (
      request.authorization === 'Bearer fixture-scoped-token' &&
      request.url.pathname === '/api/0/organizations/checkout/issues/'
    ) {
      assert.deepEqual(request.url.searchParams.getAll('environment'), ['production']);
      json(
        request.response,
        [...issues.values()].map(current => ({ ...current, firstSeen: current.lastSeen, count: '1' })),
      );
      return;
    }
    if (hybridSentry && request.authorization === 'Bearer fixture-scoped-token') assert.equal(request.method, 'GET');
    else assert.equal(request.authorization, 'Bearer fixture-write-token');
    const id =
      request.method === 'PUT'
        ? request.url.searchParams.get('id')!
        : request.url.pathname.split('/').filter(Boolean).at(-1)!;
    const current = issues.get(id);
    assert.ok(current, 'Only exact recorded issue IDs cross the provider boundary');
    if (fault(request, id)) return;
    if (request.method === 'PUT') {
      assert.equal(request.url.pathname, '/api/0/projects/checkout/checkout/issues/');
      assert.deepEqual(request.url.searchParams.getAll('id'), [id]);
      current.status = request.body.status;
      Object.assign(current, { substatus: request.body.substatus, statusDetails: request.body.statusDetails });
      mutations.push(id);
      json(request.response, []);
    } else {
      assert.equal(request.url.pathname, `/api/0/organizations/checkout/issues/${id}/`);
      json(request.response, current);
    }
  });
  const worker = (registry = providerRegistry()) =>
    new ReconciliationWorker(
      runtime.integration.store,
      runtime.config,
      registry,
      { SENTRY_WRITE: 'fixture-write-token' },
      runtime.ctx,
    );
  async function deliver(id: string, classification = 'confirmed_defect') {
    const snapshot = issue(id);
    issues.set(id, snapshot);
    assert.equal(
      (
        await receiver.send(
          { installation: { uuid: 'installation' }, action: 'created', data: { issue: snapshot } },
          randomUUID(),
        )
      ).status,
      202,
    );
    return investigate(classification);
  }
  async function investigate(classification = 'confirmed_defect') {
    const admitted = await runtime.forward(receiver.connection);
    await runtime.worker().tick();
    const binding = await runtime.integration.store.cardBinding(admitted.incidentId);
    assert.ok(binding);
    const card = await runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: binding.cardId });
    assert.ok(card);
    const bound = await runtime.bind(card);
    const evidence = await bound.call('observability_evidence', { kind: 'summary' });
    const citations = [evidence.citation];
    if (classification === 'confirmed_defect')
      citations.push((await bound.call('observability_repository', { path: 'checkout.cjs' })).citation);
    await bound.call('observability_record_investigation', {
      classification,
      findings:
        classification === 'confirmed_defect'
          ? 'The valid quantity is rejected; the same repair covers the recorded group.'
          : 'The cited behavior is expected and needs no remediation.',
      uncertainty: 'Reviewed against the scoped application evidence.',
      citations,
    });
    const incident = await runtime.integration.store.incident(admitted.incidentId);
    assert.ok(incident);
    return {
      id: incident.signal.incidentId,
      incidentId: incident.id,
      cardId: card.id,
      version: incident.version,
      bound,
    };
  }
  async function prepareResolution(group: Awaited<ReturnType<typeof deliver>>[]) {
    const source = group[0]!;
    assert.equal((await runtime.move(source.cardId, 'closed')).status, 'accepted');
    const card = await runtime.ctx.runtime!.workItems.get({ orgId: 'local', id: source.cardId });
    assert.ok(card);
    return {
      orgId: 'local',
      factoryProjectId: runtime.project.id,
      workItemId: card.id,
      expectedRevision: card.revision,
      ingressId: randomUUID(),
      actor: { type: 'human' as const, id: 'local' },
      disposition: 'resolved' as const,
      rationale: 'A person reviewed the shared repair and confirmed recovery for these exact linked issues.',
      members: group.map(({ incidentId, cardId, version }) => ({ incidentId, cardId, version })),
    };
  }
  async function resolve(group: Awaited<ReturnType<typeof deliver>>[]) {
    const input = await prepareResolution(group);
    assert.equal((await runtime.integration.governance.requestDisposition(input)).status, 'accepted');
  }
  async function actions() {
    const snapshot = await runtime.integration.store.snapshot(receiver.connection.id);
    return (snapshot.issueActions as { data: IssueAction }[]).map(row => row.data);
  }
  return {
    runtime,
    wire,
    receiver,
    issues,
    mutations,
    worker,
    deliver,
    investigate,
    prepareResolution,
    resolve,
    actions,
    fault(fn: typeof fault) {
      fault = fn;
    },
  };
}
