import assert from 'node:assert/strict';
import { DOCUMENT_WORKFLOW_ID } from '../../src/mastra/workflows/index.ts';
import { localSource, openIntake, until } from './intake-runtime.ts';

const [root, baseURL, timeout, checkpoint, profileId, resumeRunId, time] = process.argv.slice(2);
if (!root || !baseURL) throw new Error('The isolated intake fixture requires a folder and a provider endpoint.');

function pauseForTermination() {
  assert.ok(process.send);
  process.send(checkpoint);
  // Keep the process alive at a durable write boundary until the parent kills it.
  return new Promise<never>(() => process.on('message', () => {}));
}

const source = localSource(root);
const app = await openIntake({
  env: process.env,
  root,
  baseURL,
  profileId,
  source:
    checkpoint === 'download'
      ? { id: source.id, listPage: token => source.listPage(token), download: pauseForTermination }
      : source,
  now: time ? () => Number(time) : undefined,
  limit: checkpoint ? 1 : undefined,
  providerTimeout: timeout ? Number(timeout) : undefined,
});
try {
  const store = await app.database.storage.getStore('workflows');
  assert.ok(store);
  if (checkpoint === 'waiting') {
    const save = store.persistWorkflowSnapshot.bind(store);
    store.persistWorkflowSnapshot = async input => {
      const result = await save(input);
      if (input.workflowName === DOCUMENT_WORKFLOW_ID && input.snapshot.status === 'waiting') {
        await pauseForTermination();
      }
      return result;
    };
  }
  if (checkpoint === 'known') {
    const recordJob = app.registry.recordJobId.bind(app.registry);
    app.registry.recordJobId = async (...args) => {
      const recorded = await recordJob(...args);
      if (recorded) await pauseForTermination();
      return recorded;
    };
  }
  if (checkpoint === 'export') {
    app.registry.completeDelivery = pauseForTermination;
  }
  if (checkpoint === 'resume') {
    const reserveRecovery = app.registry.reserveRecovery.bind(app.registry);
    app.registry.reserveRecovery = async (...args) => {
      const reservation = await reserveRecovery(...args);
      if (reservation?.runId === resumeRunId) await pauseForTermination();
      return reservation;
    };
  }

  const result = await app.scan();
  if (checkpoint) {
    assert.equal(result.queued, 1);
    await new Promise<never>(() => process.on('message', () => {}));
  } else {
    assert.equal(result.queued, 2);
    await until(async () => {
      const [settled, deferred] = await Promise.all([
        app.worker.listWorkflowRuns({ status: 'success' }),
        app.worker.listWorkflowRuns({ status: 'suspended' }),
      ]);
      return settled.total + deferred.total === 2 ? true : undefined;
    }, 'both ambiguous runs to persist their holds');
  }
} finally {
  await app.close();
}
