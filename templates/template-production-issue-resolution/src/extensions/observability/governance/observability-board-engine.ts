import type { FactoryBoardEngine, FactoryBoardEngineContext } from '@mastra/factory';
import { isDeepStrictEqual } from 'node:util';
import type { Bound } from '../../../core/contracts/governance-contracts.ts';
import { identity } from '../../../helpers/observability-identity.ts';
import { actionable, buildTransition, mayRefreshDirectInvestigation } from '../approval-policy.ts';
import type { ObservabilityGovernance } from '../governance.ts';
import { investigationIngress, terminalCardEntry } from '../handoff-routing.ts';
import { disposition } from '../issue-reconciliation.ts';
import { createApprovalDispatcher } from './board-transitions.ts';
import { recordDisposition } from './incident-disposition.ts';
import { changeScope, readPublishedChange } from './published-change.ts';
import { approvedReview, currentReviewVerification, verdictInProgress, verdictPending } from './review-policy.ts';

/** Apply incident policy before delegating each move to the native Factory dispatcher. */
export function createObservabilityBoardEngine(
  governance: ObservabilityGovernance,
  context: FactoryBoardEngineContext,
) {
  const delegate = createApprovalDispatcher(governance, context);
  const engine: FactoryBoardEngine = {
    requestMove: async request => {
      const card = await context.workItems.get({ orgId: request.orgId, id: request.workItemId });
      if (
        !card ||
        (card.externalSource?.integrationId !== 'observability' && !(await governance.store.ownsCard(card.id)))
      )
        return delegate.requestMove(request);
      const reject = (reason: string) => ({
        status: 'rejected' as const,
        transitionId: `observability:${identity(request.ingress.identity)}`,
        itemId: card.id,
        code: 'approval_required' as const,
        reason,
      });
      const recorded = await context.workItems.getTransitionResultByIngress?.(
        request.orgId,
        request.factoryProjectId,
        request.ingress.identity,
      );
      if (recorded) return recorded as unknown as Awaited<ReturnType<FactoryBoardEngine['requestMove']>>;
      if (request.stage === 'approval-superseded') {
        if (
          request.actor.type !== 'system' ||
          request.actor.id !== 'observability' ||
          request.ingress.type !== 'rule' ||
          request.board !== card.board ||
          request.expectedRevision !== card.revision ||
          card.stages.length !== 1 ||
          card.stages[0] !== 'building' ||
          request.cause !== 'Superseded approval is no longer current'
        )
          return reject('Superseded approval recovery requires the current accepted Building visit');
        const source = card.externalSource;
        if (source?.integrationId !== 'observability' || source.type !== 'incident')
          return reject('Superseded approval is not bound to an observability incident');
        let intent:
          | {
              cardId: string;
              ingressId: string;
              version: number;
              transitionId: string;
              expectedRevision: number;
            }
          | undefined;
        let connectionId: string | undefined;
        for (const connection of governance.config.connections) {
          for await (const candidate of governance.store.buildIntentsForConnection(connection)) {
            if (
              candidate.incidentId === source.externalId &&
              candidate.intent.cardId === card.id &&
              identity('approval-recovery', candidate.intent.transitionId, String(card.revision)) ===
                request.ingress.identity
            ) {
              intent = candidate.intent;
              connectionId = connection.id;
              break;
            }
          }
          if (intent) break;
        }
        if (!intent || !connectionId) return reject('Accepted approval recovery intent unavailable');
        const accepted = await context.workItems.getTransitionResultByIngress?.(
          request.orgId,
          request.factoryProjectId,
          intent.ingressId,
        );
        if (
          accepted?.status !== 'accepted' ||
          accepted.itemId !== card.id ||
          accepted.stage !== 'building' ||
          accepted.transitionId !== intent.transitionId ||
          accepted.revision !== intent.expectedRevision + 1
        )
          return reject('Original Building approval was not durably accepted');
        const connection = governance.config.connections.find(value => value.id === connectionId);
        let currentApproval = false;
        try {
          const bound = await governance.authorizeCard(card);
          const report = await governance.store.investigation(bound.incident.id);
          currentApproval = Boolean(
            report?.version === bound.incident.version &&
            report.workItemId === card.id &&
            actionable(report) &&
            (await governance.buildAuthorized({ incident: bound.incident, card })),
          );
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !/Observability authority mismatch|Observability connection paused/.test(error.message)
          )
            throw error;
          // A missing, paused or changed route makes the previous approval ineffective.
        }
        if (currentApproval) {
          await governance.store.setBuildIntentTransitionPending(
            connection!,
            source.externalId,
            intent.transitionId,
            false,
          );
          return reject('A current approval protects this Building visit');
        }
        return delegate.requestMove(request);
      }
      let bound: Omit<Bound, 'binding'>;
      try {
        bound = await governance.authorizeCard(card);
      } catch {
        return reject('Trusted incident/card binding unavailable');
      }
      const app = bound.incident.application!;
      if (
        request.factoryProjectId !== app.factoryProjectId ||
        request.board !== app.board ||
        request.toBoard ||
        request.reenter ||
        request.initialEntry ||
        request.eventRoute ||
        request.routeFiling
      )
        return reject('Observability cards cannot bypass the owned board flow');
      const stage = card.stages[0];
      const report = await governance.store.investigation(bound.incident.id);
      const reported =
        report?.workItemId === card.id && report.version === bound.incident.version && Boolean(report.findings);
      const eligibleForApproval = app.remediation === 'direct' && reported && Boolean(actionable(report));
      if (request.stage === 'resolved' || request.stage === 'archived') {
        const decisionId = identity(request.orgId, request.factoryProjectId, request.ingress.identity);
        let final = await disposition(governance.store, decisionId);
        // A board move confirms only the incident bound to this card. The worker
        // waits for Factory to accept this exact ingress and revision before writing.
        if (
          !final &&
          request.stage === 'resolved' &&
          request.actor.type === 'human' &&
          request.ingress.type === 'human'
        ) {
          const { connection, incident } = bound;
          const policy = connection.reconciliation;
          if (
            !policy?.resolve ||
            !governance.registry.get(connection.provider)?.capabilities.resolve ||
            !governance.env[policy.writeTokenEnv]?.trim()
          )
            return reject('Enable issue resolution and configure the provider write token first');
          if (
            request.expectedRevision !== card.revision ||
            !reported ||
            !actionable(report) ||
            (stage !== 'human-review' && stage !== 'closed')
          )
            return reject('Confirm recovery from Human review or Closed with a current actionable investigation');
          try {
            const recordedDecision = await recordDisposition(governance, {
              orgId: request.orgId,
              factoryProjectId: request.factoryProjectId,
              workItemId: card.id,
              expectedRevision: request.expectedRevision,
              ingressId: request.ingress.identity,
              actor: request.actor,
              disposition: 'resolved',
              rationale: 'Recovery confirmed by moving the Factory card to Confirmed resolution.',
              members: [{ incidentId: incident.id, cardId: card.id, version: incident.version }],
            });
            final = recordedDecision.decision;
          } catch {
            return reject('Could not confirm the current bound issue. Refresh the card and check the investigation.');
          }
        }
        if (
          !final ||
          final.cardId !== card.id ||
          final.revision !== card.revision + 1 ||
          !isDeepStrictEqual(JSON.parse(final.actor), request.actor) ||
          final.disposition !== (request.stage === 'resolved' ? 'resolved' : 'no_remediation') ||
          request.ingress.type !== (request.actor.type === 'human' ? 'human' : 'agent')
        )
          return reject('Explicit durable final disposition required');
        for (const member of final.members) {
          const incident = await governance.store.incident(member.incidentId);
          const finding = await governance.store.investigation(member.incidentId);
          if (
            !finding ||
            finding.version !== member.version ||
            finding.workItemId !== member.cardId ||
            (final.disposition === 'resolved'
              ? !actionable(finding)
              : !['expected_behavior', 'duplicate'].includes(finding.classification))
          )
            return reject('Final finding changed');
          if (
            !incident ||
            incident.version !== member.version ||
            incident.reconcile ||
            (await governance.store.cardBinding(member.incidentId))?.cardId !== member.cardId
          )
            return reject('Disposition membership changed');
        }
      } else if (request.stage === 'investigating') {
        const recurrence = bound.incident.terminalRecurrence;
        const intake =
          (stage === 'received' ||
            (['closed', 'resolved', 'archived'].includes(stage!) &&
              bound.incident.signal.status === 'open' &&
              report?.version !== bound.incident.version)) &&
          (!recurrence || (recurrence.cardId === card.id && terminalCardEntry(card) === recurrence.enteredAt)) &&
          bound.incident.decision?.version === bound.incident.version &&
          bound.incident.decision.brief.disposition === 'forward' &&
          request.actor.type === 'system' &&
          request.actor.id === 'observability' &&
          request.ingress.type === 'rule' &&
          request.ingress.identity === investigationIngress(app, bound.incident.id, bound.incident.version);
        if (
          !intake &&
          !mayRefreshDirectInvestigation({
            stage,
            direct: app.remediation === 'direct',
            human: request.actor.type === 'human' && request.ingress.type === 'human',
            currentReport: reported,
            currentApproval: (stage === 'building' || stage === 'review') && (await governance.buildAuthorized(bound)),
          })
        )
          return reject('Only intake or a human refreshing superseded direct evidence starts investigation');
      } else if (request.stage === 'building') {
        if (stage === 'review' && verdictInProgress(report)) return reject(verdictPending);
        const transition = buildTransition(card, request, report, eligibleForApproval);
        if (!transition || (transition === 'revision' && !(await governance.buildAuthorized(bound))))
          return reject(
            'Direct implementation requires human approval for the current defect or a bound request for revision',
          );
        if (transition === 'initial-approval' && request.actor.type === 'human') {
          const intent = await governance.store.recordBuildIntent(bound.connection, bound.incident.id, {
            cardId: card.id,
            userId: request.actor.id,
            ingressId: request.ingress.identity,
            version: bound.incident.version,
            expectedRevision: request.expectedRevision,
          });
          if (!intent) return reject('Current build approval unavailable');
          const nativeRequest = {
            ...request,
            ingress: { ...request.ingress, transitionId: intent.transitionId },
          };
          try {
            const result = await delegate.requestMove(nativeRequest);
            if (result.status === 'accepted')
              await governance.store.settleBuildIntentIfCurrent(
                bound.connection,
                bound.incident.id,
                intent.transitionId,
                bound.incident.version,
                card.id,
              );
            else
              await governance.store.setBuildIntentTransitionPending(
                bound.connection,
                bound.incident.id,
                intent.transitionId,
                false,
              );
            return result;
          } catch (error) {
            const accepted = await context.workItems.getTransitionResultByIngress?.(
              request.orgId,
              request.factoryProjectId,
              request.ingress.identity,
            );
            if (accepted?.status === 'rejected')
              await governance.store.setBuildIntentTransitionPending(
                bound.connection,
                bound.incident.id,
                intent.transitionId,
                false,
              );
            throw error;
          }
        }
      } else if (request.stage === 'awaiting-approval') {
        if (stage !== 'investigating' || !eligibleForApproval)
          return reject('Approval is for a confirmed direct remediation only');
      } else if (request.stage === 'review') {
        if (
          stage !== 'building' ||
          !reported ||
          !(await governance.buildAuthorized(bound)) ||
          !report?.verification ||
          (report.verification.bindingId !== request.activeBindingId &&
            request.actor.type === 'agent' &&
            report.verification.bindingId !== request.actor.bindingId)
        )
          return reject('Verified final commit required before human review');
      } else if (request.stage === 'human-review') {
        const receipt =
          request.actor.type === 'agent' && currentReviewVerification(bound, request.actor.bindingId, report);
        if (
          stage !== 'review' ||
          !reported ||
          !(await governance.buildAuthorized(bound)) ||
          !report ||
          !receipt ||
          verdictInProgress(report) ||
          report.reviewPublication ||
          request.ingress.type !== 'agent' ||
          card.metadata?.selfReviewVerdict !== 'approve' ||
          card.metadata.selfReviewedHeadSha !== receipt.commit ||
          !approvedReview(report, receipt) ||
          report.changeRequest?.reviewBindingId !== receipt.bindingId ||
          report.changeRequest.closed ||
          report.changeRequest.commit !== receipt.commit ||
          report.changeRequest.verificationAttemptId !== receipt.attemptId
        )
          return reject('Approved verified change request required before human review');
        try {
          const change = await readPublishedChange(
            governance,
            bound,
            changeScope(bound, receipt.commit),
            report.changeRequest.url,
          );
          if (!change.open) return reject('The verified change request is closed');
        } catch {
          return reject('The verified change request could not be confirmed');
        }
      } else if (request.stage === 'closed') {
        if (stage === 'human-review' || stage === 'awaiting-approval') {
          if (request.actor.type !== 'human' || request.ingress.type !== 'human')
            return reject('A person reviews the implementation or declines it');
        } else if (stage === 'investigating') {
          if (
            !reported ||
            (app.remediation === 'direct' && actionable(report)) ||
            (app.remediation === 'issue-driven' &&
              app.issueCreationAuthorized &&
              governance.github &&
              actionable(report) &&
              report?.issue?.status !== 'complete')
          )
            return reject('Publish the governed investigation and authorized issue outcome first');
        } else return reject('Unsupported observability completion');
      } else return reject('Unsupported observability phase');
      return delegate.requestMove(request);
    },
    requestPlacement: async placement =>
      placement.item.externalSource?.integrationId === 'observability'
        ? 'skipped'
        : delegate.requestPlacement(placement),
    runEnded: (binding, host) => delegate.runEnded(binding, host),
  };
  return engine;
}
