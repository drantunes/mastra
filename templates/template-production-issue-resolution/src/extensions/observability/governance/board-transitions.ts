import {
  createDispatcherBoardEngine,
  type FactoryBoardEngineContext,
  type FactoryTransitionRequest,
} from '@mastra/factory';
import type { ObservabilityGovernance } from '../governance.ts';

async function pendingApproval(
  governance: ObservabilityGovernance,
  context: FactoryBoardEngineContext,
  request: FactoryTransitionRequest,
) {
  if (request.stage !== 'building' || request.actor.type !== 'human' || request.ingress.type !== 'human') return;
  const transitionId = request.ingress.transitionId;
  if (!transitionId) return;
  const card = await context.workItems.get({ orgId: request.orgId, id: request.workItemId });
  const source = card?.externalSource;
  if (!card || source?.integrationId !== 'observability' || source.type !== 'incident') return;
  const incident = await governance.store.incident(source.externalId);
  if (!incident) return;
  const connection = governance.config.connections.find(value => value.id === incident.connection);
  if (!connection) return;
  const intent = await governance.store.buildIntentByTransition(connection, incident.id, transitionId);
  if (
    intent?.cardId !== card.id ||
    intent.ingressId !== request.ingress.identity ||
    intent.userId !== request.actor.id ||
    intent.expectedRevision !== request.expectedRevision
  )
    return;
  await governance.store.setBuildIntentTransitionPending(connection, incident.id, intent.transitionId, true);
  return { connection, incidentId: incident.id, intent, cardId: card.id };
}

/** Capture the accepted human transition so interrupted approvals can be recovered. */
export function createApprovalDispatcher(governance: ObservabilityGovernance, context: FactoryBoardEngineContext) {
  return createDispatcherBoardEngine({
    ...context,
    transitionService: {
      ...context.transitionService,
      transition: async (...args) => {
        const [transitionRequest, runState] = args;
        const pending = await pendingApproval(governance, context, transitionRequest);
        try {
          const result = await context.transitionService.transition(transitionRequest, runState);
          if (pending && result.status === 'accepted')
            await governance.store.settleBuildIntentIfCurrent(
              pending.connection,
              pending.incidentId,
              pending.intent.transitionId,
              pending.intent.version,
              pending.cardId,
            );
          else if (pending && result.status === 'rejected')
            await governance.store.setBuildIntentTransitionPending(
              pending.connection,
              pending.incidentId,
              pending.intent.transitionId,
              false,
            );
          return result;
        } catch (error) {
          const receipt = pending
            ? await context.workItems.getTransitionResultByIngress?.(
                transitionRequest.orgId,
                transitionRequest.factoryProjectId,
                transitionRequest.ingress.identity,
              )
            : undefined;
          if (pending && receipt?.status === 'rejected')
            await governance.store.setBuildIntentTransitionPending(
              pending.connection,
              pending.incidentId,
              pending.intent.transitionId,
              false,
            );
          throw error;
        }
      },
    },
  });
}
