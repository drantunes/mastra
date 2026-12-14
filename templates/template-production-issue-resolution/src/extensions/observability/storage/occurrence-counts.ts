import type { FactoryStorageOps } from '@mastra/core/storage';
import { tables } from '../../../core/contracts/intake-collection-contracts.ts';
import type { Incident, Occurrence } from '../../../core/contracts/intake-storage-contracts.ts';
import type { Signal } from '../../../core/contracts/signal-contracts.ts';
import { issueObservation } from './incident-evidence.ts';

async function countUncoveredEvents(ops: FactoryStorageOps, incident: string, through: number, from: number) {
  let count = 0;
  const pageSize = 100;
  // A keyset cursor doubles as the range boundary. The empty ID sorts before
  // every occurrence ID, so each traversal starts just outside the interval.
  const ranges = [
    [through + 1, 'asc'],
    [Math.min(from, through + 1), 'desc'],
  ] as const;
  for (const [boundary, dir] of ranges) {
    if (!Number.isFinite(boundary)) continue;
    let cursor: [number, string] = [boundary, ''];
    for (;;) {
      const page = await ops.findMany<Occurrence>(
        tables.occurrences,
        { incident, mode: 'event' },
        {
          orderBy: [
            ['observedAtMs', dir],
            ['id', dir],
          ],
          cursor: { values: cursor },
          limit: pageSize,
        },
      );
      count += page.length;
      if (page.length < pageSize) break;
      const last = page.at(-1)!;
      cursor = [last.observedAtMs!, last.id];
    }
  }
  // Older replicas can still write rows with neither timestamp projection
  // nor mode. Read only those unprojected candidates in bounded batches.
  let legacyCursor: string | undefined;
  for (;;) {
    const page = await ops.findMany<Occurrence>(
      tables.occurrences,
      { incident, observedAtMs: null, mode: { in: ['event', null] } },
      {
        orderBy: [['id', 'asc']],
        ...(legacyCursor ? { cursor: { values: [legacyCursor] } } : {}),
        limit: pageSize,
      },
    );
    for (const row of page) {
      const at = Date.parse(row.data.observedAt);
      if (row.data.mode === 'event' && (at > through || at < from)) count++;
    }
    if (page.length < pageSize) return count;
    legacyCursor = page.at(-1)!.id;
  }
}

/** Merge individual events with cumulative snapshots without counting their overlap twice. */
export async function updateOccurrenceCounts(
  ops: FactoryStorageOps,
  incident: Incident,
  previous: Incident | undefined,
  signal: Signal,
  newEvent: boolean,
) {
  const observedAtMs = Date.parse(signal.observedAt);
  if (newEvent) incident.distinctEvents = (incident.distinctEvents ?? 0) + 1;
  if (incident.provider === 'sentry') {
    const last = issueObservation(previous);
    // Keep issue detail across representations of the same observation. A
    // scoped list snapshot or event alert cannot replace an issue-wide count.
    const lastAt = last ? Date.parse(last.observedAt) : -Infinity;
    incident.issueObservation =
      signal.issueCount !== undefined &&
      (observedAtMs > lastAt || (observedAtMs === lastAt && signal.issueCount > (last?.count ?? 0)))
        ? { observedAt: signal.observedAt, count: signal.issueCount }
        : last;
  }
  let snapshotChanged = false;
  if (signal.countMode === 'snapshot' && signal.count >= incident.snapshotCount) {
    const through = signal.lastSeen || signal.observedAt;
    if (
      signal.count > incident.snapshotCount ||
      !incident.snapshotThrough ||
      Date.parse(through) > Date.parse(incident.snapshotThrough)
    ) {
      incident.snapshotCount = signal.count;
      incident.snapshotThrough = through;
      incident.snapshotFrom = signal.firstSeen;
      snapshotChanged = true;
    }
  }
  // A cumulative snapshot already covers events in its interval. Distinct
  // later events add to that baseline until a newer snapshot covers them.
  const through = Date.parse(incident.snapshotThrough ?? '');
  const from = Date.parse(incident.snapshotFrom ?? '');
  if (newEvent && (!incident.snapshotThrough || observedAtMs > through || observedAtMs < from)) incident.count++;
  if (snapshotChanged) {
    const uncovered = await countUncoveredEvents(ops, incident.id, through, from);
    incident.count = Math.max(incident.count, incident.snapshotCount + uncovered);
  }
  if (Date.parse(signal.firstSeen || signal.observedAt) < Date.parse(incident.firstSeen))
    incident.firstSeen = signal.firstSeen || signal.observedAt;
  if (Date.parse(signal.lastSeen || signal.observedAt) > Date.parse(incident.lastSeen))
    incident.lastSeen = signal.lastSeen || signal.observedAt;
}
