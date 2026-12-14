import { z } from 'zod';

export const dispositionSchema = z.object({
  orgId: z.string().min(1),
  factoryProjectId: z.string().min(1),
  workItemId: z.string().min(1),
  expectedRevision: z.number().int().nonnegative(),
  ingressId: z.string().min(1).max(200),
  disposition: z.enum(['resolved', 'no_remediation']),
  rationale: z.string().trim().min(1).max(1500),
  members: z
    .array(
      z
        .object({
          incidentId: z.string().min(1),
          cardId: z.string().min(1),
          version: z.number().int().nonnegative(),
        })
        .strict(),
    )
    .min(1)
    .max(100)
    .refine(
      members => new Set(members.map(member => member.incidentId)).size === members.length,
      'Duplicate group member',
    ),
});

// The server supplies the organization after authenticating the caller.
export const dispositionBodySchema = dispositionSchema.omit({ orgId: true }).strict();
export const diagnosticPageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(2000).optional(),
});
export const migrationActionSchema = z.enum(['backfill', 'reconcile', 'activate', 'rollback']);
export const migrationInputSchema = z
  .object({
    limit: z.number().int().min(1).max(250).default(100),
    writersMaintained: z.boolean().default(false),
  })
  .strict();
export const operatorSchema = z.object({ id: z.string().min(1) });

export const publicationClearanceSchema = z.strictObject({
  incidentId: z.string().min(1).max(200),
  version: z.number().int().nonnegative(),
  token: z.uuid(),
  confirmation: z.literal('provider-confirmed-no-write'),
});
