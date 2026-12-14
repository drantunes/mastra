import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { signalSchema, safeSignal } from '../contracts.ts';
import type { ProviderAdapter } from '../contracts.ts';
import { equal } from './utils/signatures.ts';

const rawIdentifier = z.string().refine(value => !/^opaque:[a-f0-9]{64}$/.test(value), 'Reserved provider ID');
const rawIdentifiers = z.object({
  incidentId: rawIdentifier,
  occurrenceId: rawIdentifier,
  release: rawIdentifier.optional(),
  references: z.array(z.object({ id: rawIdentifier })).optional(),
});
const genericEnvelope = z.object({
  installation: z.string().min(1).max(200),
  signal: z
    .unknown()
    .refine(value => rawIdentifiers.safeParse(value).success, 'Invalid provider identifiers')
    .pipe(signalSchema),
});
export const genericProvider: ProviderAdapter = {
  id: 'generic',
  capabilities: { webhook: true, polling: false, evidence: false },
  async healthCheck() {
    return { status: 'configured' };
  },
  verifyWebhook(bytes, headers, secret, now) {
    const id = headers.get('webhook-id') || '';
    const timestamp = headers.get('webhook-timestamp') || '';
    if (!id || id.length > 200 || !/^\d{1,12}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300)
      throw new Error('Invalid signature');
    const key = Buffer.from(secret.slice(6), 'base64');
    const signature = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(bytes).digest('base64');
    if (!(headers.get('webhook-signature') || '').split(' ').some(value => equal(value, `v1,${signature}`)))
      throw new Error('Invalid signature');
    return id;
  },
  normalizeWebhook(payload) {
    const parsed = genericEnvelope.parse(payload);
    return { installation: parsed.installation, signal: safeSignal(parsed.signal) };
  },
  async getEvidence() {
    return {
      status: 'unsupported',
      reason: 'This sender provides bounded summaries only; no evidence retrieval capability is configured.',
    };
  },
};
