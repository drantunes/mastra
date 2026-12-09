import { setTimeout } from 'node:timers/promises';

/** @param {number} workload */
export async function run(workload) {
  const items = Array.from({ length: workload }, (_, index) => index + 1);
  // demo-fault:latency:start
  // Intentional demo defect: serial 30 ms lookups increase summary latency with each item.
  // Sentry captures the slow span so Mastra Factory can investigate the repeated awaits.
  const quantities = [];
  for (const item of items) {
    await setTimeout(30);
    quantities.push(item);
  }
  return quantities.reduce((total, value) => total + value, 0);
  // demo-fault:latency:end
}
