# Add an observability provider

Create an adapter under `src/extensions/observability/providers/`. Give it a unique ID, implement signature verification and normalization, and add it to the default list in `providerRegistry`. [Adapter contract](../src/extensions/observability/contracts.ts) · [Built-in adapters](../src/extensions/observability/providers/index.ts)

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

Set the connection's `provider` to the adapter ID and `secretEnv` to the name of its signing-key variable. The receiver checks the installation and project. The connection supplies the repository mapping. Keep raw stacks and logs at the provider and use IDs for evidence references.

Test a signed event through the HTTP receiver. Check the stored incident and its capability result, then resend the event and confirm it counts once. [Connection setup and tests](observability.md)
