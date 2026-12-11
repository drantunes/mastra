import { test } from 'node:test';
import { loadCapture, verifyProviderExtension, verifyReplay, verifyReview } from './helpers/capture-validation.ts';

// These tests read operator captures only. No fixture fallback, network calls or source mutations.
test('live_error_and_performance_reach_review', async t => {
  const measurement = verifyReview(await loadCapture());
  t.diagnostic(JSON.stringify(measurement));
});
test('provider_extension_and_non_actionable_acceptance', async () => {
  verifyProviderExtension(await loadCapture());
});
test('restored_fault_creates_new_occurrence_on_existing_work_item', async () => {
  verifyReplay(await loadCapture());
});
