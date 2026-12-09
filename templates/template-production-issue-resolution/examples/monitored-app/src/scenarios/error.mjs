/** @param {number} workload */
export async function run(workload) {
  const items = Array.from({ length: workload }, (_, index) => ({ name: `Item ${index + 1}`, quantity: 1 }));
  // demo-fault:error:start
  // Intentional demo defect: the summary reads a missing product field and throws.
  // Sentry captures the exception so Mastra Factory can investigate this faulty mapping.
  return items.map(item => Reflect.get(item, 'product').name).join(', ');
  // demo-fault:error:end
}
