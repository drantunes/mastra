import type { ToolExecutionContext } from '@mastra/core/tools';
import type { Card, FactoryBoardEngine } from '@mastra/factory';
import type { findSessionRunBinding } from '@mastra/factory/rules/binding-context';
import type { z } from 'zod';
import type { Incident } from './intake-storage-contracts.ts';
import type { dispositionSchema } from './observability-api-contracts.ts';
import type { ObservabilityConfiguration } from './observability-config-contracts.ts';

export type Bound = {
  incident: Incident;
  card: Card;
  binding: NonNullable<Awaited<ReturnType<typeof findSessionRunBinding>>>;
  connection: ObservabilityConfiguration['connections'][number];
};
export type ChangeScope = { repository: string; branch: string; base: string; commit: string };
export type ReviewLease = 'reviewVerdict' | 'reviewPublication';
export type NativeVerdictResult = { verdict?: unknown; reviewedHeadSha?: unknown; reviewedAt?: unknown };
export type ResolveToolBinding = (execution: ToolExecutionContext | undefined, name: string) => Promise<Bound>;
export type DispositionInput = z.infer<typeof dispositionSchema> & {
  actor: Parameters<FactoryBoardEngine['requestMove']>[0]['actor'];
};

export type InvestigationRefresh = {
  stage: string | undefined;
  direct: boolean;
  human: boolean;
  currentReport: boolean;
  currentApproval: boolean;
};
