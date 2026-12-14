import type { FactoryTransitionResult } from '@mastra/factory';
import assert from 'node:assert/strict';
import type { IntakeStorage } from '../../src/extensions/observability/storage.ts';
import type { investigationRuntime } from './investigation-runtime.ts';

export type Runtime = Awaited<ReturnType<typeof investigationRuntime>>;
export type Bound = Awaited<ReturnType<Runtime['bind']>>;
export async function report(
  bound: Bound,
  classification = 'confirmed_defect',
  findings = 'Valid quantities are rejected by the checkout comparison. Proposed regression: quantity one succeeds.',
) {
  const summary = await bound.call('observability_evidence', { kind: 'summary' });
  const repository = await bound.call('observability_repository', { path: 'checkout.cjs' });
  return bound.call('observability_record_investigation', {
    classification,
    findings,
    uncertainty: 'The mapped branch may differ from the production release.',
    citations: [summary.citation, repository.citation],
  });
}
export async function currentCard(runtime: Runtime, id: string) {
  const card = await runtime.ctx.runtime!.workItems.getForProject('local', runtime.project.id, id);
  assert.ok(card);
  return card;
}

export async function buildIntents(store: IntakeStorage, incidentId: string, version?: number) {
  const currentVersion = version ?? (await store.incident(incidentId))!.version;
  const intents = [];
  for await (const intent of store.buildIntents(incidentId, currentVersion)) intents.push(intent);
  return intents;
}

export function latch<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(settle => {
    resolve = settle;
  });
  return { promise, resolve };
}

export async function awaitApproval(runtime: Runtime, cardId: string) {
  const investigator = await runtime.bind(await currentCard(runtime, cardId));
  await report(investigator);
  assert.equal((await runtime.move(cardId, 'awaiting-approval')).status, 'accepted');
  await runtime.ctx.runtime!.workItems.revokeRunBinding({
    orgId: 'local',
    factoryProjectId: runtime.project.id,
    bindingId: investigator.binding.id,
    revokedAt: new Date(),
  });
  await runtime.completeInvokedPhase();
  return investigator;
}

export function nativeGate() {
  const arrived = latch();
  const commit = latch();
  const committed = latch<FactoryTransitionResult>();
  const reply = latch();
  return {
    arrived,
    commit,
    committed,
    reply,
    async pause(native: () => Promise<FactoryTransitionResult>) {
      arrived.resolve();
      await commit.promise;
      // Forward a rejected transition to callers waiting for the commit, even if the worker catches it.
      committed.resolve(Promise.resolve().then(native));
      const result = await committed.promise;
      await reply.promise;
      return result;
    },
  };
}
export const arrivedAtNative = (gate: ReturnType<typeof nativeGate>, result: Promise<FactoryTransitionResult>) =>
  Promise.race([
    gate.arrived.promise,
    result.then(value => assert.fail(`Expected a move to reach native Factory: ${JSON.stringify(value)}`)),
  ]);
