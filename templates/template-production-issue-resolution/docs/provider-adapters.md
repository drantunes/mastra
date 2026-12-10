# Add an observability provider

Create an adapter under `src/extensions/observability/providers/`. Give it a unique ID, implement signature verification and normalization, and add it to the default list in `providerRegistry`. [Adapter contract](../src/extensions/observability/contracts.ts) · [Sentry adapter](../src/extensions/observability/providers/sentry.ts) · [Generic adapter](../src/extensions/observability/providers/generic.ts)

```ts
import type { ProviderAdapter } from '../contracts.ts';

export const provider: ProviderAdapter = {
  id: 'your-provider',
  capabilities: { webhook: true, polling: false, evidence: false },

  async healthCheck() {
    return { status: 'configured' };
  },

  verifyWebhook(bytes, headers, secret, now) {
    // Verify the original bytes and return a stable delivery ID.
    throw new Error('Implement signature verification');
  },

  normalizeWebhook(payload, headers) {
    // Validate the payload and return { installation, signal }.
    throw new Error('Implement signal normalization');
  },

  async getEvidence() {
    return { status: 'unsupported', reason: 'This provider sends webhooks only.' };
  },
};
```

Add the connection to the editable `src/configs/observability.ts` array. Set its `provider` to the adapter ID and `secretEnv` to the name of its signing-key variable. The receiver checks the installation and project. The connection supplies the repository mapping. Schemas and types belong in `src/core/observability.ts`; provider-specific identity defaults belong in the editable mapping. Global dotted overrides fill omitted settings, while explicit per-connection values take precedence. Keep raw stacks and logs at the provider and use IDs for evidence references.

Test a signed event through the HTTP receiver. Check the stored incident and its capability result, then resend the event and confirm it counts once. [Connection setup and tests](observability.md)

## Polling adapters

Declare `capabilities.polling: true` and implement `poll(request): Promise<PollPage>`. The request supplies trusted projects, environments, a fixed window, opaque cursor, page limit and abort signal. Return validated, redacted `signals` and an optional `nextCursor`. Never return raw payloads or let a provider link override server scope or credential destination. Distinguish denied, expired, throttled and unavailable reads with `ProviderReadError`; throttling may supply an absolute `retryAt` deadline. Honor cancellation.

The worker owns scheduling, leases and page commits. Adapters must use stable occurrence IDs and distinguish individual events from cumulative snapshots. A snapshot ID must describe its version and status independently of transport-specific action names. Use one shared provider normalizer for webhook and polling facts. The current connection polling settings describe the Sentry organization issues API; extending them for another API requires a corresponding validated configuration schema.

Run the shared [polling journeys](../tests/observability-polling.test.ts) against every supported persistent backend. Include a wire-level provider failure after a committed page, rollback of a partially admitted page, lease takeover, stale writes and graceful shutdown.
