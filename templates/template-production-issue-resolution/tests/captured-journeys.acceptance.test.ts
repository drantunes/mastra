import { test } from 'node:test';
import { loadCapture, verifyProviderExtension, verifyReplay, verifyReview } from './helpers/capture-validation.ts';

// These tests read operator captures only. No fixture fallback, network calls or source mutations.
const capture = await loadCapture();

test('live_error_and_performance_reach_review', t => {
  const measurement = verifyReview(capture);
  t.diagnostic(JSON.stringify(measurement));
});
test('provider_extension_and_non_actionable_acceptance', () => {
  verifyProviderExtension(capture);
});
test('restored_fault_creates_new_occurrence_on_existing_work_item', () => {
  verifyReplay(capture);
});
