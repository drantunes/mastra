import { isDeepStrictEqual } from 'node:util';
import type { DispositionInput } from '../../../core/contracts/governance-contracts.ts';
import { tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type { Incident } from '../../../core/contracts/intake-storage-contracts.ts';
import { dispositionSchema } from '../../../core/contracts/observability-api-contracts.ts';
import type {
  DispositionMember,
  FinalDisposition,
  IssueAction,
} from '../../../core/contracts/reconciliation-contracts.ts';
import { configurationIdentity, identity, sameApplication } from '../../../helpers/observability-identity.ts';
import { redact } from '../../../helpers/redact-sensitive-text.ts';
import { actionable } from '../approval-policy.ts';
import type { ObservabilityGovernance } from '../governance.ts';
import { disposition } from '../issue-reconciliation.ts';

export async function recordDisposition(governance: ObservabilityGovernance, input: DispositionInput) {
  if (!governance.context?.runtime) throw new Error('Factory runtime unavailable');
  const value = dispositionSchema.parse(input);
  const card = await governance.context.runtime.workItems.getForProject(
    input.orgId,
    input.factoryProjectId,
    input.workItemId,
  );
  if (!card) throw new Error('Bound card unavailable');
  const bound = await governance.authorizeCard(card);
  const id = identity(input.orgId, input.factoryProjectId, input.ingressId);
  const previous = await disposition(governance.store, id);
  const board = bound.incident.application!.board;
  if (previous) {
    if (
      previous.cardId !== input.workItemId ||
      previous.revision !== input.expectedRevision + 1 ||
      previous.disposition !== input.disposition ||
      previous.rationale !== redact(value.rationale) ||
      !isDeepStrictEqual(
        previous.members.toSorted((left, right) => left.incidentId.localeCompare(right.incidentId)),
        value.members.toSorted((left, right) => left.incidentId.localeCompare(right.incidentId)),
      ) ||
      !isDeepStrictEqual(JSON.parse(previous.actor), input.actor)
    )
      throw new Error('Disposition ingress already identifies a different decision');
    return { board, decision: previous };
  } else {
    if (card.revision !== input.expectedRevision) throw new Error('Stale Factory revision');
    const current = await governance.store.investigation(bound.incident.id);
    const reported =
      current?.version === bound.incident.version && current.workItemId === card.id && Boolean(current.findings);
    if (
      !reported ||
      !value.members.some(
        member =>
          member.incidentId === bound.incident.id &&
          member.cardId === card.id &&
          member.version === bound.incident.version,
      )
    )
      throw new Error('Current source investigation and explicit source membership required');
    if (input.disposition === 'resolved') {
      if (input.actor.type !== 'human' || !['human-review', 'closed'].includes(card.stages[0]!) || !actionable(current))
        throw new Error('Human confirmation after reviewing the current repair required');
    } else {
      if (card.stages[0] !== 'investigating' || !['expected_behavior', 'duplicate'].includes(current!.classification))
        throw new Error('Current final no-remediation finding required');
      if (
        input.actor.type !== 'human' &&
        !(input.actor.type === 'agent' && input.actor.bindingId === current!.bindingId)
      )
        throw new Error('Current bound investigator required');
      if (input.actor.type !== 'human' && value.members.length !== 1)
        throw new Error('Only a person selects a repair group');
    }
    const members: { member: DispositionMember; incident: Incident; issueId: string }[] = [];
    for (const member of value.members) {
      const targetCard = await governance.context.runtime.workItems.getForProject(
        input.orgId,
        input.factoryProjectId,
        member.cardId,
      );
      if (!targetCard) throw new Error('Group card unavailable');
      const target = await governance.authorizeCard(targetCard);
      if (
        target.connection.id !== bound.connection.id ||
        !sameApplication(target.incident.application!, bound.incident.application!) ||
        target.incident.id !== member.incidentId ||
        target.incident.version !== member.version ||
        target.incident.reconcile
      )
        throw new Error('Group membership authority mismatch');
      const report = await governance.store.investigation(member.incidentId);
      if (
        !report ||
        report.version !== member.version ||
        report.workItemId !== member.cardId ||
        !report.findings ||
        (input.disposition === 'resolved'
          ? !actionable(report)
          : !['expected_behavior', 'duplicate'].includes(report.classification))
      )
        throw new Error('Current attributable group finding required');
      const references = target.incident.signal.references.filter(ref => ref.kind === 'issue');
      if (
        references.length !== 1 ||
        references[0]!.id !== target.incident.signal.incidentId ||
        target.incident.signal.status !== 'open'
      )
        throw new Error('One authoritative open issue reference required per member');
      members.push({ member, incident: target.incident, issueId: references[0]!.id });
    }
    if (new Set(members.map(target => target.member.incidentId)).size !== members.length)
      throw new Error('Duplicate group member');
    return governance.store.transaction(bound.connection.id, async (ops, guard) => {
      if (guard.paused || guard.configuration !== configurationIdentity(bound.connection))
        throw new Error('Connection configuration changed');
      const existing = await ops.findOne(tables.dispositions, { id });
      if (existing) throw new Error('Disposition concurrently recorded; replay the ingress');
      const decision: FinalDisposition = {
        id,
        ingressId: input.ingressId,
        orgId: input.orgId,
        factoryProjectId: input.factoryProjectId,
        cardId: card.id,
        revision: card.revision + 1,
        disposition: input.disposition,
        rationale: redact(value.rationale),
        actor: JSON.stringify(input.actor),
        createdAt: new Date().toISOString(),
        members: value.members,
      };
      for (const target of members) {
        const incident = (await ops.findOne(tables.incidents, { id: target.member.incidentId }))?.data as
          | Incident
          | undefined;
        const binding = (await ops.findOne(tables.bindings, { id: target.member.incidentId }))?.data as
          | { cardId?: string }
          | undefined;
        if (
          !incident ||
          incident.version !== target.member.version ||
          incident.reconcile ||
          binding?.cardId !== target.member.cardId
        )
          throw new Error('Incident changed while recording disposition');
        const actionId = identity(id, target.member.incidentId, target.issueId);
        const observation = incident.issueObservation;
        const recordedIssueCount =
          observation && Date.parse(observation.observedAt) === Date.parse(incident.signal.observedAt)
            ? observation.count
            : incident.signal.issueCount;
        const action: IssueAction = {
          id: actionId,
          decisionId: id,
          incidentId: incident.id,
          version: incident.version,
          cardId: target.member.cardId,
          issueId: target.issueId,
          project: incident.signal.project,
          requested: input.disposition === 'resolved' ? 'resolved' : 'ignored',
          baseline: {
            observedAt: incident.signal.observedAt,
            count: incident.signal.count,
            issueCount: recordedIssueCount,
            ...(incident.provider === 'sentry' ? { eventCountLowerBound: incident.distinctEvents || 0 } : {}),
            countMode: incident.signal.countMode,
            occurrenceId: incident.signal.occurrenceId,
          },
          status: 'pending',
          reason: 'Awaiting durable Factory transition',
          attempts: 0,
          due: 0,
          leaseUntil: 0,
          history: [{ at: decision.createdAt, outcome: 'Decision and exact target recorded' }],
        };
        await ops.insertOne(tables.issueActions, { id: actionId, connection: bound.connection.id, data: action });
      }
      await ops.insertOne(tables.dispositions, { id, connection: bound.connection.id, data: decision });
      return { board, decision };
    });
  }
}
