import { z } from 'zod';
import { checkoutFileLimit } from './checkout-contracts.ts';
import { evidenceKinds } from './evidence-contracts.ts';
import { dispositionSchema } from './observability-api-contracts.ts';

export const evidenceInputSchema = z.object({ kind: z.enum(evidenceKinds) }).strict();
export const repositoryInputSchema = z.object({ path: z.string().max(500).default('') }).strict();
export const finalizeInputSchema = dispositionSchema.pick({ rationale: true }).strict();
export const emptyInputSchema = z.object({}).strict();

export const checkoutInputSchema = z
  .object({
    operation: z.enum(['read', 'write', 'diff', 'changes', 'commit']),
    range: z.enum(['working', 'committed']).optional(),
    offset: z.number().int().nonnegative().optional(),
    contentId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    path: z.string().max(500).default(''),
    content: z
      .string()
      .refine(
        content => Buffer.byteLength(content, 'utf8') <= checkoutFileLimit,
        'Checkout content exceeds 64000 UTF-8 bytes',
      )
      .optional(),
    files: z.array(z.string().min(1).max(500)).max(50).optional(),
    message: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine(
    input => !input.offset || !['read', 'diff', 'changes'].includes(input.operation) || Boolean(input.contentId),
    { path: ['contentId'], message: 'Continuations require the previous contentId' },
  )
  .refine(
    input =>
      (input.operation !== 'read' && input.operation !== 'write') ||
      (input.path.split('/').some(part => part && part !== '.') &&
        (input.operation !== 'write' || input.content !== undefined)),
    'Read and write require a file path, and write requires content',
  )
  .refine(
    input => input.operation !== 'commit' || Boolean(input.files?.length && input.message),
    'Explicit changed files and commit message required',
  );
