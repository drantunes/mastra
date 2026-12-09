# Add an observability provider

Implement `ProviderAdapter` from `src/extensions/observability/contracts.ts` and register the instance in `providerRegistry` (or inject it when constructing `ObservabilityIntegration`). Keep the shared receiver, persistence, pre-triage and Factory code unchanged. The registry rejects duplicate provider IDs and unsupported connection modes. Declare only implemented capabilities; webhook-only senders must report evidence reads as `unsupported`.

A minimal adapter scaffold:

```ts
import type { ProviderAdapter } from '../contracts.ts';

export const provider: ProviderAdapter = {
  id: 'your-provider',
  capabilities: { webhook: true, polling: false, evidence: false },
  async healthCheck() {
    return { status: 'configured' };
  },
  verifyWebhook(bytes, headers, secret, now) {
    // Verify the provider's documented signature over the original bytes.
    // Reject authentication failures and return its stable delivery identity.
    throw new Error('Implement provider verification');
  },
  normalizeWebhook(payload, headers) {
    // Validate installation/project identity and extract bounded Signal facts.
    // Keep unknown values unknown; exclude raw stacks, logs and request metadata.
    throw new Error('Implement bounded normalization');
  },
  async getEvidence() {
    return { status: 'unsupported', reason: 'No evidence retrieval capability' };
  },
};
```

The connection configuration chooses the provider ID and supplies trusted application mappings and credentials by environment variable name. Never follow incoming URLs to select a credential destination. Provider references are bounded opaque IDs; evidence clients must build requests against configured hosts and enforce authorization, retention and pagination. Future polling adapters need bounded pages/cursors and explicit unsupported/denied/unavailable/expired/empty outcomes. Polling lifecycle and cursors are not implemented by this webhook-only delivery.

Add a shared HTTP integration journey that exercises the adapter through the built runtime with real storage. Replace only unavailable paid/provider HTTP boundaries. Assert normalized persistence, model inputs, capability outcomes and repeat-safe recovery; a mocked adapter call cannot establish that the integration works.
