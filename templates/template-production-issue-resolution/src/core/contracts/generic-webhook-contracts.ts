import { z } from 'zod';
import { identifier, signalSchema } from './signal-contracts.ts';

const rawIdentifier = z.string().refine(value => !/^opaque:[a-f0-9]{64}$/.test(value), 'Reserved provider ID');
const rawIdentifiers = z.object({
  incidentId: rawIdentifier,
  occurrenceId: rawIdentifier,
  release: rawIdentifier.optional(),
  references: z.array(z.object({ id: rawIdentifier })).optional(),
});
export const genericEnvelope = z.object({
  installation: identifier,
  signal: z
    .unknown()
    .refine(value => rawIdentifiers.safeParse(value).success, 'Invalid provider identifiers')
    .pipe(signalSchema),
});
