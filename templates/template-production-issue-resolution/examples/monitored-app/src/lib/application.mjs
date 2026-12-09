import { mkdirSync } from 'node:fs';
import { createStore } from './store.mjs';
import { createScenarioHandler } from './scenarios.mjs';
import { telemetry } from './telemetry.mjs';

/** @type {ReturnType<typeof createStore> | undefined} */
let store;
export function getStore() {
  if (!store) {
    const url = process.env.TURSO_DATABASE_URL || 'file:.data/shopping.db';
    if (url === 'file:.data/shopping.db') mkdirSync('.data', { recursive: true });
    store = createStore({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
  }
  return store;
}
export const handleScenario = createScenarioHandler({
  enabled: process.env.DEMO_SCENARIOS_ENABLED,
  token: process.env.DEMO_OPERATOR_TOKEN,
  telemetry,
});
