import { timingSafeEqual, randomUUID } from 'node:crypto';
import { run as errorScenario } from '../scenarios/error.mjs';
import { run as latencyScenario } from '../scenarios/latency.mjs';
import { run as dependencyScenario } from '../scenarios/external-dependency.mjs';
import { json, readJson, inputFailure } from './http.mjs';
import { InputError } from './store.mjs';

const operations = { error: errorScenario, latency: latencyScenario, 'external-dependency': dependencyScenario };
/** @typedef {keyof typeof operations} Scenario */
/** @param {string} value @returns {value is Scenario} */
export function isScenario(value) {
  return Object.hasOwn(operations, value);
}

/** @typedef {{ scenario: Scenario, requestId: string, workload: number }} ScenarioContext */
/** @typedef {{ eventId?: string, traceId?: string, spanId?: string, status: string, durationMs: number, result?: unknown }} Observation */
/** @typedef {{ observe: (context: ScenarioContext, operation: () => Promise<unknown>) => Promise<Observation> }} Telemetry */

/** @param {{ enabled?: string, token?: string, telemetry: Telemetry, now?: () => number }} config */
export function createScenarioHandler(config) {
  let windowStart = 0;
  let requests = 0;
  let active = 0;
  const now = config.now ?? Date.now;
  /** @param {Request} request @param {string} scenario */
  return async function handle(request, scenario) {
    if (config.enabled !== 'true' || !config.token || Buffer.byteLength(config.token) < 32) {
      return json({ error: 'Scenarios are disabled.' }, 404);
    }
    const actual = Buffer.from(request.headers.get('authorization') ?? '');
    const expected = Buffer.from(`Bearer ${config.token}`);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return json({ error: 'Operator authorization required.' }, 401);
    }
    if (!isScenario(scenario)) return json({ error: 'Unknown scenario.' }, 404);
    if (now() - windowStart >= 60_000) {
      windowStart = now();
      requests = 0;
    }
    if (requests >= 6 || active >= 1) return json({ error: 'Scenario limit reached. Retry in one minute.' }, 429);
    requests += 1;
    active += 1;
    try {
      const input = await readJson(request);
      const workload = input?.workload;
      if (!Number.isInteger(workload) || workload < 1 || workload > 6) {
        throw new InputError('Workload must be a whole number from 1 to 6.');
      }
      const context = { scenario, workload, requestId: randomUUID() };
      const observation = await config.telemetry.observe(context, () => operations[scenario](workload));
      return json({ ...context, ...observation });
    } catch (error) {
      const failure = inputFailure(error);
      if (failure) return failure;
      throw error;
    } finally {
      active -= 1;
    }
  };
}
