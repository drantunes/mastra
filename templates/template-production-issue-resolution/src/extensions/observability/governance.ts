import type { RequestContext } from '@mastra/core/request-context';
import type { ToolExecutionContext } from '@mastra/core/tools';
import type {
  Card,
  FactoryBoardEngine,
  FactoryBoardEngineFactory,
  FactoryIntegration,
  IntegrationContext,
  IntegrationTools,
} from '@mastra/factory';
import { toBoardSource } from '@mastra/factory/boards/project-boards';
import { findSessionRunBinding } from '@mastra/factory/rules/binding-context';
import type { Bound, DispositionInput } from '../../core/contracts/governance-contracts.ts';
import type { ObservabilityConfiguration } from '../../core/contracts/observability-config-contracts.ts';
import type { ProviderAdapter } from '../../core/contracts/provider-contracts.ts';
import { applicationFor, sameApplication } from '../../helpers/observability-identity.ts';
import { recordDisposition } from './governance/incident-disposition.ts';
import { createObservabilityBoardEngine } from './governance/observability-board-engine.ts';
import { createToolProcessors } from './governance/tool-processors.ts';
import type { IntakeStorage } from './storage.ts';
import { createCheckoutTool } from './tools/checkout-tool.ts';
import { createEvidenceTool } from './tools/evidence-tool.ts';
import { createFileIssueTool } from './tools/file-issue-tool.ts';
import { createFinalizeNoRemediationTool } from './tools/finalize-no-remediation-tool.ts';
import { createRecordInvestigationTool } from './tools/record-investigation-tool.ts';
import { createRepositoryTool } from './tools/repository-tool.ts';
import { createVerifyTool } from './tools/verify-tool.ts';

const commonTools = new Set([
  'skill',
  'skill_read',
  'skill_search',
  'factory_report_outcome',
  'observability_evidence',
  'observability_repository',
  'observability_record_investigation',
  'observability_finalize_no_remediation',
]);
const buildTools = new Set([
  'observability_checkout',
  'observability_verify',
  'source_control_push_branch',
  'source_control_create_change_request',
  'source_control_get_change_request',
]);

/** Recheck the active session and incident before each privileged tool call or board move. */
export class ObservabilityGovernance {
  context?: IntegrationContext;
  engine?: FactoryBoardEngine;
  constructor(
    readonly store: IntakeStorage,
    readonly config: ObservabilityConfiguration,
    readonly env: NodeJS.ProcessEnv,
    readonly registry: Map<string, ProviderAdapter>,
    readonly github?: FactoryIntegration,
  ) {}

  async bound(requestContext?: RequestContext): Promise<Bound> {
    const runtime = this.context?.runtime;
    if (!runtime) throw new Error('Factory runtime unavailable');
    const binding = await findSessionRunBinding(requestContext, runtime.workItems);
    if (!binding) throw new Error('Active Factory session binding required');
    const card = await runtime.workItems.getForProject(binding.orgId, binding.factoryProjectId, binding.workItemId);
    if (!card) throw new Error('Bound card unavailable');
    const board = (await toBoardSource(runtime.boards).load(binding)).get(card.board || '');
    const phase = card.stages.length === 1 ? board?.phases[card.stages[0]!] : undefined;
    if (phase?.kind !== 'working' || phase.runner.context !== binding.role)
      throw new Error('Session does not work the current observability phase');
    return { ...(await this.authorizeCard(card)), binding };
  }

  async authorizeCard(card: Card): Promise<Omit<Bound, 'binding'>> {
    const source = card.externalSource;
    if (source?.integrationId !== 'observability' || source.type !== 'incident')
      throw new Error('Not a bound observability card');
    const incident = await this.store.incident(source.externalId);
    const owned = await this.store.cardBinding(source.externalId);
    const connection = this.config.connections.find(connection => connection.id === incident?.connection);
    const mismatch = 'Observability authority mismatch';
    if (!incident || !owned?.application || !connection?.enabled) throw new Error(mismatch);
    const app = owned.application;
    const currentApplication = applicationFor(connection, incident.signal);
    const cardMatches =
      owned.cardId === card.id &&
      card.orgId === app.orgId &&
      card.factoryProjectId === app.factoryProjectId &&
      card.board === app.board &&
      source.workspaceId === JSON.stringify([incident.provider, incident.connection, incident.signal.project]);
    const routeMatches =
      currentApplication &&
      sameApplication(currentApplication, app) &&
      incident.application &&
      sameApplication(incident.application, app);
    const scopeMatches =
      incident.scope?.orgId === connection.orgId &&
      incident.scope.installation === connection.installation &&
      incident.provider === connection.provider &&
      connection.projects.includes(incident.signal.project);
    if (!cardMatches || !routeMatches || !scopeMatches) throw new Error(mismatch);
    if (!(await this.store.connectionActive(connection))) throw new Error('Observability connection paused');
    // The durable adapter binding owns the application, never editable card metadata.
    return { incident: { ...incident, application: app }, card, connection };
  }

  private async toolAllowed(bound: Bound, name: string): Promise<boolean> {
    const stage = bound.card.stages.length === 1 ? bound.card.stages[0] : '';
    if (name === 'observability_record_investigation' || name === 'observability_finalize_no_remediation')
      return stage === 'investigating';
    if (name === 'observability_repository' && (stage === 'building' || stage === 'review'))
      return this.buildAuthorized(bound);
    if (commonTools.has(name)) return stage === 'investigating' || stage === 'building' || stage === 'review';
    if (name === 'observability_file_issue')
      return (
        stage === 'investigating' &&
        bound.incident.application!.remediation === 'issue-driven' &&
        bound.incident.application!.issueCreationAuthorized === true
      );
    return false;
  }
  // The intent is stored before delegation. Only the accepted native transition
  // for the same card makes that version-specific intent effective.
  async buildAuthorized(bound: Pick<Bound, 'incident' | 'card'>) {
    const runtime = this.context?.runtime;
    if (!runtime || bound.incident.application?.remediation !== 'direct') return false;
    for await (const intent of this.store.buildIntents(bound.incident.id, bound.incident.version)) {
      if (intent.cardId !== bound.card.id) continue;
      const accepted = await runtime.workItems.getTransitionResultByIngress(
        bound.card.orgId,
        bound.card.factoryProjectId,
        intent.ingressId,
      );
      if (
        accepted?.status === 'accepted' &&
        accepted.itemId === bound.card.id &&
        accepted.stage === 'building' &&
        (!('transitionId' in intent) ||
          (accepted.transitionId === intent.transitionId && accepted.revision === intent.expectedRevision + 1))
      )
        return true;
    }
    return false;
  }

  async allowed(bound: Bound, name: string) {
    if (name === 'factory_report_outcome' && bound.card.stages[0] === 'review') return this.buildAuthorized(bound);
    if (buildTools.has(name)) {
      if (!(await this.buildAuthorized(bound))) return false;
      const stage = bound.card.stages[0];
      if (name === 'source_control_create_change_request') return stage === 'review';
      if (name === 'source_control_push_branch') return stage === 'building';
      return stage === 'building' || stage === 'review';
    }
    return this.toolAllowed(bound, name);
  }

  async requestDisposition(input: DispositionInput) {
    if (!this.engine) throw new Error('Factory runtime unavailable');
    const { board, decision } = await recordDisposition(this, input);
    return this.engine.requestMove({
      orgId: input.orgId,
      factoryProjectId: input.factoryProjectId,
      workItemId: input.workItemId,
      board,
      stage: input.disposition === 'resolved' ? 'resolved' : 'archived',
      expectedRevision: input.expectedRevision,
      actor: input.actor,
      ingress: { type: input.actor.type === 'human' ? 'human' : 'agent', identity: input.ingressId },
      cause: decision.rationale,
    });
  }

  readonly boardEngine: FactoryBoardEngineFactory = context => {
    this.engine = createObservabilityBoardEngine(this, context);
    return this.engine;
  };
  readonly processors = createToolProcessors(this);
  tools(requestContext: RequestContext): IntegrationTools {
    const resolve = async (execution: ToolExecutionContext | undefined, name: string) => {
      const bound = await this.bound(execution?.requestContext || requestContext);
      if (!(await this.allowed(bound, name))) throw new Error('Observability tool denied in this phase');
      return bound;
    };
    return {
      observability_evidence: createEvidenceTool(this, resolve),
      observability_repository: createRepositoryTool(this, resolve),
      observability_record_investigation: createRecordInvestigationTool(this, resolve),
      observability_finalize_no_remediation: createFinalizeNoRemediationTool(this, resolve),
      observability_file_issue: createFileIssueTool(this, resolve),
      observability_checkout: createCheckoutTool(this, resolve),
      observability_verify: createVerifyTool(this, resolve, requestContext),
    };
  }
}
