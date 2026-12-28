import { z } from 'zod';
import type { JsonObject, JsonValue } from '../src/core/contracts.ts';
import type { ExtractionAttempt, RevisionClaim } from '../src/mastra/storage/registry.ts';
import { expectedExamples, type LabeledExample } from '../tests/fixtures/demo/expected.ts';

type Sample = { revision: RevisionClaim; attempt: ExtractionAttempt };
type LabeledSample = { label: LabeledExample; attempt: ExtractionAttempt; initialReview: boolean };
type Agreement = { compared: number; matched: number };
type Classification = { truePositive: number; falsePositive: number; falseNegative: number; trueNegative: number };

const identifierFields = new Set(['agreementId', 'orderId', 'sku']);
const dateFields = new Set(['effectiveDate', 'expirationDate', 'signatureDate']);
const decimalFields = new Map([
  ['recurringAmount', { scale: 2, tolerance: 1n }],
  ...['unitPrice', 'lineTotal', 'subtotal', 'tax', 'shipping', 'total'].map(
    field => [field, { scale: 3, tolerance: 0n }] as const,
  ),
]);

function missing(value: JsonValue | undefined) {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

function identifier(value: JsonValue | undefined) {
  return typeof value === 'string' ? value.normalize('NFKC').trim().toUpperCase() || undefined : undefined;
}

function calendarDate(value: JsonValue | undefined) {
  if (typeof value !== 'string') return undefined;
  const parts = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value.trim());
  if (!parts) return undefined;
  const [, year, month, day] = parts;
  const normalized = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  return z.iso.date().safeParse(normalized).success ? normalized : undefined;
}

function minorUnits(value: JsonValue | undefined, scale: number) {
  if (typeof value !== 'string') return undefined;
  const parts = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!parts) return undefined;
  const [, whole, fraction = ''] = parts;
  if (/[1-9]/.test(fraction.slice(scale))) return undefined;
  return BigInt(whole + fraction.slice(0, scale).padEnd(scale, '0'));
}

type Line = { index: number; values: JsonObject };

function lineKey({ values }: Line) {
  return JSON.stringify(
    Object.keys(values)
      .sort()
      .map(field => {
        const value = values[field];
        const decimal = decimalFields.get(field);
        if (decimal) return [field, minorUnits(value, decimal.scale)?.toString() ?? value];
        return [field, field === 'sku' ? identifier(value) : value];
      }),
  );
}

// Reserve exact matches first so a missing or corrected line cannot shift all later comparisons.
function pairLines(labels: Line[], records: Line[]) {
  const remaining = new Set(records);
  const groups = new Map<string, Line[]>();
  for (const record of records.toReversed()) {
    const key = lineKey(record);
    const group = groups.get(key) ?? [];
    group.push(record);
    groups.set(key, group);
  }
  const matched = labels.map(label => {
    const record = groups.get(lineKey(label))?.pop();
    if (record) remaining.delete(record);
    return record;
  });
  // A single label needs an exact match when multiple records share its SKU.
  if (labels.length === 1 && records.length > 1) return matched;
  const rest = remaining.values();
  return matched.map(record => record ?? rest.next().value);
}

function itemsBySku(value: JsonValue | undefined) {
  const items = new Map<string, Line[]>();
  let unkeyed = 0;
  if (!Array.isArray(value)) return { items, unkeyed };
  for (const [index, item] of value.entries()) {
    const sku = item && typeof item === 'object' ? identifier(item.sku) : undefined;
    if (!sku) {
      unkeyed++;
      continue;
    }
    const records = items.get(sku) ?? [];
    records.push({ index, values: item });
    items.set(sku, records);
  }
  return { items, unkeyed };
}

function count(agreement: Agreement, matches: boolean) {
  agreement.compared++;
  if (matches) agreement.matched++;
}

function classify(result: Classification, expected: boolean, observed: boolean) {
  if (expected) result[observed ? 'truePositive' : 'falseNegative']++;
  else result[observed ? 'falsePositive' : 'trueNegative']++;
}

function rates(result: Classification) {
  const predictedPositive = result.truePositive + result.falsePositive;
  const labeledPositive = result.truePositive + result.falseNegative;
  return {
    ...result,
    precision: predictedPositive ? result.truePositive / predictedPositive : null,
    recall: labeledPositive ? result.truePositive / labeledPositive : null,
  };
}

function observation(samples: readonly LabeledSample[], name: 'pages' | 'credits') {
  let total = 0;
  let observed = 0;
  for (const { attempt } of samples) {
    const usage = attempt.usage?.[name];
    if (usage === undefined || !Number.isFinite(usage) || usage < 0) continue;
    total += usage;
    observed++;
  }
  return { observed, unavailable: samples.length - observed, total: observed ? total : null };
}

export function evaluateLabeledDocuments(samples: readonly LabeledSample[]) {
  const profiles = { agreements: 0, 'purchase-orders': 0 };
  const fieldValues = {
    identifiers: { compared: 0, matched: 0 },
    dates: { compared: 0, matched: 0 },
    decimals: { compared: 0, matched: 0 },
    other: { compared: 0, matched: 0 },
  };
  const sourcePages = { compared: 0, matched: 0 };
  const orderItems = { labeled: 0, matched: 0, missing: 0, unexpected: 0, duplicate: 0, unkeyed: 0 };
  const missingFields = { truePositive: 0, falsePositive: 0, falseNegative: 0, trueNegative: 0 };
  const reviewRouting = { truePositive: 0, falsePositive: 0, falseNegative: 0, trueNegative: 0 };
  for (const { label, attempt, initialReview } of samples) {
    if (attempt.status !== 'completed' || !attempt.values || !attempt.evidence) {
      throw new Error('The evaluation requires persisted original values and evidence.');
    }
    profiles[label.pipeline]++;
    classify(reviewRouting, label.disposition === 'review', initialReview);
    const { values, evidence } = attempt;
    const labeledCitations = label.citations;

    function compareField(
      field: string,
      expected: JsonValue,
      observed: JsonValue | undefined,
      labelPath: string,
      path?: string,
    ) {
      const expectedMissing = missing(expected);
      const observedMissing = missing(observed);
      classify(missingFields, expectedMissing, observedMissing);
      const decimal = decimalFields.get(field);
      let group = fieldValues.other;
      let equal = expected === observed;
      if (identifierFields.has(field)) {
        group = fieldValues.identifiers;
        const normalized = identifier(expected);
        equal = normalized !== undefined && normalized === identifier(observed);
      } else if (dateFields.has(field)) {
        group = fieldValues.dates;
        const normalized = calendarDate(expected);
        equal = normalized !== undefined && normalized === calendarDate(observed);
      } else if (decimal) {
        group = fieldValues.decimals;
        const originalAmount = minorUnits(observed, decimal.scale);
        const labeledAmount = minorUnits(expected, decimal.scale);
        equal =
          originalAmount !== undefined &&
          labeledAmount !== undefined &&
          originalAmount >= labeledAmount - decimal.tolerance &&
          originalAmount <= labeledAmount + decimal.tolerance;
      }
      count(group, expectedMissing || observedMissing ? expectedMissing === observedMissing : equal);

      const labeledPages = labeledCitations[labelPath];
      if (labeledPages?.length) {
        const expectedPages = new Set(labeledPages.map(([page]) => page));
        const pages = new Set(
          (path ? (evidence?.[path] ?? []) : []).map(citation => citation.originalPage ?? citation.page),
        );
        count(sourcePages, pages.size === expectedPages.size && [...expectedPages].every(page => pages.has(page)));
      }
    }

    for (const [field, expected] of Object.entries(label.values)) {
      if (field !== 'items') compareField(field, expected, values[field], `/${field}`, `/${field}`);
    }
    if (label.pipeline !== 'purchase-orders') continue;

    const expectedItems = itemsBySku(label.values.items).items;
    const observedItems = itemsBySku(values.items);
    orderItems.unkeyed += observedItems.unkeyed;
    for (const [sku, records] of observedItems.items) {
      if (!expectedItems.has(sku)) orderItems.unexpected += records.length;
      orderItems.duplicate += Math.max(0, records.length - (expectedItems.get(sku)?.length ?? 1));
    }
    for (const [sku, labels] of expectedItems) {
      const records = observedItems.items.get(sku) ?? [];
      const pairs = pairLines(labels, records);
      orderItems.labeled += labels.length;
      orderItems.missing += Math.max(0, labels.length - records.length);
      for (const [index, item] of labels.entries()) {
        const observed = pairs[index];
        if (observed) orderItems.matched++;
        for (const [field, expected] of Object.entries(item.values)) {
          compareField(
            field,
            expected,
            observed?.values[field],
            `/items/${item.index}/${field}`,
            observed && `/items/${observed.index}/${field}`,
          );
        }
      }
    }
  }

  return {
    documents: samples.length,
    profiles,
    fieldValues,
    sourcePages,
    orderItems,
    missingFields: rates(missingFields),
    reviewRouting: rates(reviewRouting),
    measurements: {
      pages: observation(samples, 'pages'),
      credits: observation(samples, 'credits'),
      extractionDurationMs: { observed: 0, unavailable: samples.length, total: null },
    },
  };
}

export function reportDemoQuality(samples: readonly Sample[]) {
  const seen = new Set<string>();
  const labeled = samples.map(({ revision, attempt }) => {
    const label = Object.hasOwn(expectedExamples, revision.fileId) ? expectedExamples[revision.fileId] : undefined;
    if (
      !label ||
      seen.has(revision.fileId) ||
      label.pipeline !== revision.pipelineId ||
      (revision.status !== 'completed' && revision.status !== 'review')
    ) {
      throw new Error(
        'The evaluation requires one persisted original extraction and initial route per labeled example.',
      );
    }
    seen.add(revision.fileId);
    return { label, attempt, initialReview: revision.status === 'review' };
  });
  if (seen.size !== Object.keys(expectedExamples).length) throw new Error('Some labeled examples were not evaluated.');
  return {
    deterministic: evaluateLabeledDocuments(labeled),
    observedProviderQuality: { status: 'pending', documents: 0 },
  };
}
