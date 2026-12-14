import { z } from 'zod';
import type { Application } from './observability-config-contracts.ts';

export const classification = z.enum([
  'confirmed_defect',
  'performance_regression',
  'external_dependency',
  'infrastructure',
  'expected_behavior',
  'duplicate',
  'insufficient_evidence',
]);
export const reportSchema = z
  .object({
    classification,
    findings: z.string().min(1).max(4000),
    uncertainty: z.string().min(1).max(2000),
    citations: z.array(z.string().min(1).max(500)).min(1).max(30),
  })
  .strict()
  .refine(
    input =>
      !['confirmed_defect', 'performance_regression'].includes(input.classification) ||
      input.citations.some(citation => citation.startsWith('repository:')),
    { path: ['citations'], message: 'A confirmed defect requires repository evidence' },
  );
export type ReviewVerification = {
  attemptId: string;
  version: number;
  workItemId: string;
  bindingId: string;
  commit: string;
  commands: NonNullable<Application['verificationCommands']>;
  verifiedAt: string;
};
export type Investigation = z.infer<typeof reportSchema> & {
  incidentId: string;
  workItemId: string;
  version: number;
  bindingId: string;
  recordedAt: string;
  evidence?: { bindingId: string; citations: string[]; statuses: string[] };
  capabilityStatuses?: Record<string, string>;
  issue?: { status: 'intent' | 'ambiguous' | 'rejected' | 'complete'; marker: string; url?: string; number?: number };
  comparisonTarget?: string;
  comparisonBase?: string;
  verification?: { bindingId: string; commit: string; commands: string[] };
  reviewVerificationAttemptId?: string;
  reviewVerification?: ReviewVerification;
  reviewApproval?: { bindingId: string; commit: string; verificationAttemptId?: string };
  reviewVerdict?: {
    token: string;
    leaseUntil: number;
    bindingId: string;
    commit: string;
    verificationAttemptId?: string;
  };
  publicationClearance?: { token: string; operator: string; at: string };
  reviewPublication?: {
    token: string;
    leaseUntil: number;
    bindingId: string;
    verificationAttemptId: string;
    commit: string;
    branch: string;
    base: string;
  };
  changeRequest?: {
    url: string;
    commit: string;
    closed?: true;
    reviewBindingId?: string;
    verificationAttemptId?: string;
  };
};
