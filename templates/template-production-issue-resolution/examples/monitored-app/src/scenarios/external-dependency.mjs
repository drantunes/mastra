/** @param {boolean} [available] */
export function supplierResponse(available = false) {
  if (available) return Response.json({ available: true });
  // demo-fault:external-dependency:start
  // Intentional demo dependency failure: this controlled supplier HTTP boundary returns
  // 503. Sentry captures the caller's upstream error so Mastra Factory can investigate
  // an external outage, verify recovery and report evidence without an application fix.
  return Response.json({ error: 'Supplier temporarily unavailable.' }, { status: 503 });
  // demo-fault:external-dependency:end
}

/** @param {number} workload @param {{url?: string, token?: string}} [config] */
export async function run(workload, config = {}) {
  const url = new URL(config.url || process.env.DEMO_SUPPLIER_URL || 'http://127.0.0.1:3000/api/demo-supplier');
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  ) {
    throw new Error('Use a configured HTTPS supplier URL or a loopback HTTP fixture.');
  }
  const token = config.token ?? process.env.DEMO_SUPPLIER_TOKEN;
  if (!token || Buffer.byteLength(token) < 32 || token === process.env.DEMO_OPERATOR_TOKEN) {
    throw new Error('Configure a separate supplier token of at least 32 bytes.');
  }
  const response = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(500),
    redirect: 'error',
    cache: 'no-store',
  });
  // The response body is deliberately not read: only the bounded upstream status is evidence.
  await response.body?.cancel();
  if (!response.ok) {
    const error = new Error(`Supplier preview unavailable: upstream ${response.status}`);
    error.name = 'SupplierUnavailableError';
    throw Object.assign(error, { upstreamStatus: response.status, workload });
  }
  return { available: true, workload };
}
