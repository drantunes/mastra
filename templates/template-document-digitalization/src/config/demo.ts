import { z } from 'zod';
import type {
  DocumentConfiguration,
  DocumentDestination,
  DocumentEvidence,
  DocumentSource,
  DocumentValidator,
  ExtractionProvider,
  ExtractionResult,
  FieldEvidence,
  JsonObject,
  PipelineDefinition,
  ResolvedPipeline,
  ValidationIssue,
} from '../core/contracts.ts';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const calendarDate = z.iso.date();
const decimal = z.string().regex(/^\d+(?:\.\d+)?$/);
const nonempty = z.string().regex(/^\s*\S[\s\S]*$/);
const orderCurrency = { code: 'KWD', fractionDigits: 3 } as const;
const effectiveDateCitation =
  /\b(?:effective\s+date|commencement(?:\s+date)?)(?:\s*:\s*|\s+(?:is\s+)?)(\d{4}-\d{2}-\d{2})\b/gi;
const signatureDateCitation = /\b(?:signed\s+on|executed|signature\s+date)(?:\s*:\s*|\s+)(\d{4}-\d{2}-\d{2})\b/gi;

const agreementSchema = z.strictObject({
  agreementId: nonempty,
  customer: nonempty,
  provider: nonempty,
  effectiveDate: date.nullable(),
  expirationDate: date,
  signatureDate: date,
  recurringAmount: decimal,
  currency: z.enum(['USD']),
  renewalTerms: nonempty,
});

const agreementExtractionSchema = z.toJSONSchema(
  agreementSchema.extend({
    effectiveDate: date
      .nullable()
      .describe(
        'The ISO effective date established unconditionally by the agreement. Return null if multiple operative dates conflict or the only effective date is expressly subject to confirmation. A signature date, draft, or withdrawn date never establishes an effective date.',
      ),
    effectiveDateOccurrences: z
      .array(
        z.strictObject({
          passage: z
            .string()
            .describe(
              'Quote the exact source clause with its effective date or commencement label and printed date. Cite this individual occurrence.',
            ),
        }),
      )
      .describe(
        'Enumerate every distinct original passage stating an operative or conditional effective date or commencement. Search the full document. Keep separate conflicting passages from separate locations, even if one seems secondary. Exclude expiration, signatures, and explicitly withdrawn drafts. Cite each original occurrence independently.',
      ),
  }),
  { io: 'input' },
) as JsonObject;

export function createAgreementExtractionProvider(
  provider: ExtractionProvider,
  id = `${provider.id}-agreements`,
): ExtractionProvider {
  const retrieve = provider.retrieve?.bind(provider);
  return {
    id,
    checkExtractionSchema: () => provider.checkExtractionSchema(agreementExtractionSchema),
    async extract(content, _schema, execution) {
      return associateEffectiveDateOccurrences(await provider.extract(content, agreementExtractionSchema, execution));
    },
    ...(retrieve && {
      async retrieve(jobId, signal) {
        const result = await retrieve(jobId, signal);
        return result && associateEffectiveDateOccurrences(result);
      },
    }),
  };
}

const dateOccurrences = z.array(z.object({ passage: z.string().trim().min(1) }));

function associateEffectiveDateOccurrences(result: ExtractionResult): ExtractionResult {
  const { effectiveDateOccurrences, ...values } = result.values;
  const parsed = dateOccurrences.safeParse(effectiveDateOccurrences);
  const occurrences = parsed.data?.map((_, index) =>
    (result.evidence[`/effectiveDateOccurrences/${index}/passage`] ?? []).filter(
      ({ page, bounds, text }) => page > 0 && bounds && text?.trim(),
    ),
  );
  const evidence = { ...result.evidence };
  const scalarCitations = evidence['/effectiveDate'];
  if (scalarCitations?.length) evidence['/effectiveDateScalar'] = scalarCitations;

  // Only independently cited occurrences establish effective-date evidence for delivery.
  evidence['/effectiveDate'] = occurrences?.every(citations => citations.length > 0)
    ? [
        ...new Map(
          occurrences
            .flat()
            .map(citation => [
              JSON.stringify([citation.page, citation.originalPage, citation.bounds, citation.text]),
              citation,
            ]),
        ).values(),
      ]
    : [];

  return { ...result, values, evidence };
}

const orderSchema = z.strictObject({
  orderId: nonempty,
  buyer: nonempty,
  supplier: nonempty,
  currency: z.enum([orderCurrency.code]),
  items: z
    .array(
      z.strictObject({
        sku: nonempty,
        description: nonempty,
        quantity: z.int().positive(),
        unitPrice: decimal,
        lineTotal: decimal,
      }),
    )
    .min(1),
  subtotal: decimal,
  tax: decimal.nullable(),
  shipping: decimal.nullable(),
  totalBasis: z.enum(['before-tax', 'including-tax']),
  total: decimal,
});

const agreement = { id: 'service-agreement', version: 'v1', schema: agreementSchema } as const;
const order = { id: 'purchase-order', version: 'v1', schema: orderSchema } as const;

interface DemoProfile {
  readonly source: DocumentSource;
  readonly provider: ExtractionProvider;
  readonly destination: DocumentDestination;
}

export function createDemoConfiguration({
  agreements,
  orders,
}: {
  readonly agreements?: DemoProfile;
  readonly orders?: DemoProfile;
}): DocumentConfiguration {
  const profiles = [
    ...(agreements
      ? [{ ...agreements, id: 'agreements', documentType: agreement, validator: agreementValidator }]
      : []),
    ...(orders ? [{ ...orders, id: 'purchase-orders', documentType: order, validator: orderValidator }] : []),
  ];
  const pipelines: PipelineDefinition[] = profiles.map(
    ({ id, documentType, source, provider, validator, destination }) => ({
      id,
      enabled: true,
      source: source.id,
      documentType,
      provider: provider.id,
      validators: [validator.id],
      destination: destination.id,
      limits: { maxBytes: 1_000_000, maxConcurrentRuns: 4 },
    }),
  );
  return {
    documentTypes: profiles.map(profile => profile.documentType),
    sources: [...new Set(profiles.map(profile => profile.source))],
    providers: [...new Set(profiles.map(profile => profile.provider))],
    validators: profiles.map(profile => profile.validator),
    destinations: [...new Set(profiles.map(profile => profile.destination))],
    pipelines,
  };
}

type PersistedRecord = Parameters<DocumentValidator['validate']>[0];

export function evaluateDemoRecord(pipeline: ResolvedPipeline, record: PersistedRecord) {
  const issues = pipeline.validators.flatMap(validator => validator.validate(record));
  return { disposition: issues.some(issue => issue.severity === 'error') ? 'review' : 'pass', issues } as const;
}

function blocker(code: string, path: string, evidencePaths: readonly string[] = [path]): ValidationIssue {
  return { code, path, severity: 'error', evidencePaths };
}

function schemaIssues(error: z.ZodError): ValidationIssue[] {
  return error.issues.map(issue =>
    blocker(
      'invalid_field',
      issue.path.map(segment => '/' + String(segment).replaceAll('~', '~0').replaceAll('/', '~1')).join(''),
    ),
  );
}

function missingCitations(evidence: DocumentEvidence, paths: readonly string[]): ValidationIssue[] {
  return paths
    .filter(path => !evidence[path]?.some(citation => citation.page > 0 && citation.text?.trim()))
    .map(path => blocker('citation_required', path));
}

function citationText(text: string): string {
  return text
    .replace(/<\/?(?:table|tr)\b[^<>]*>/gi, '|')
    .replace(/<\/?(?:br|div|p|td|th)\b[^<>]*>|&nbsp;|&#160;|&#x0*a0;/gi, ' ')
    .replace(/<\/?(?:b|strong|i|em|span)\b[^<>]*>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// Match only the condition attached to this date, without borrowing a condition from a neighboring clause.
function confirmationRange(block: string, match: RegExpExecArray) {
  const end = match.index + match[0].length;
  const before = /(?:^|[.!?;|]\s*)\b(subject to (?:operator )?confirmation\s*[,–—-]?\s*(?:the )?)$/.exec(
    block.slice(0, match.index),
  );
  const after = /^[\s,(:–—-]*(?:(?:and |but )?(?:is |remains ))?subject to (?:operator )?confirmation\b/.exec(
    block.slice(end),
  );
  if (before || after) return { start: match.index - (before?.[1].length ?? 0), end: end + (after?.[0].length ?? 0) };
}

function requiresConfirmation({ text, context }: FieldEvidence) {
  if (!text) return false;
  const passage = citationText(text);
  if (dateMatches(passage, effectiveDateCitation).some(match => confirmationRange(passage, match))) return true;
  if (!context) return false;
  const block = citationText(context);
  const matched = anchoredDateMatches(passage, block, effectiveDateCitation);
  return Boolean(matched && confirmationRange(block, matched.anchor));
}

export function selectAgreementCitationContext(path: string, text: string, parentBlock: string): string | undefined {
  const labeledDate =
    path === '/signatureDate'
      ? signatureDateCitation
      : /^\/effectiveDateOccurrences\/\d+\/passage$/.test(path)
        ? effectiveDateCitation
        : undefined;
  if (!labeledDate) return undefined;

  const passage = citationText(text);
  const block = citationText(parentBlock);
  const matched = anchoredDateMatches(passage, block, labeledDate);
  if (!matched) return undefined;
  const directDates = new Set(Array.from(passage.matchAll(labeledDate), match => match[1]));
  const { start, anchor, matches } = matched;
  // Retain just the condition when it falls outside the citation, never the entire parent block.
  const condition = labeledDate === effectiveDateCitation && confirmationRange(block, anchor);
  const end = start + passage.length;
  const from = Math.min(start, condition ? condition.start : anchor.index);
  const to = condition ? Math.max(end, condition.end) : end;
  if (from === start && to === end && matches.every(match => directDates.has(match[1]))) return undefined;
  const excerpt = block.slice(from, to);
  const included = new Set(Array.from(excerpt.matchAll(labeledDate), match => match[1]));
  const otherDates = new Map(matches.filter(match => !included.has(match[1])).map(match => [match[1], match[0]]));
  return [excerpt, ...otherDates.values()].join(' | ');
}

function dateMatches(block: string, labeledDate: RegExp) {
  const matches = Array.from(block.matchAll(labeledDate));
  if (labeledDate !== effectiveDateCitation) return matches;
  return matches.filter(match => {
    const before = block.slice(0, match.index);
    const after = block.slice(match.index + match[0].length);
    return (
      !/\b(?:withdrawn draft|draft \(withdrawn\))\s*[:–—-]?\s*(?:the )?$/.test(before) &&
      !/^\s*\(withdrawn draft\)/.test(after)
    );
  });
}

function anchoredDateMatches(passage: string, block: string, labeledDate: RegExp) {
  if (!passage) return undefined;
  const start = block.indexOf(passage);
  if (start === -1) return undefined;

  const end = start + passage.length;
  const matches = dateMatches(block, labeledDate);
  if (block.indexOf(passage, start + 1) !== -1) {
    // A repeated bare date can belong to another role. A repeated labeled passage
    // still establishes its role, including a condition attached to just one copy.
    const direct = passage.matchAll(labeledDate).next().value;
    if (!direct) return undefined;
    const copies = matches.filter(
      match => match.index >= direct.index && block.startsWith(passage, match.index - direct.index),
    );
    const anchor = copies.find(match => confirmationRange(block, match)) ?? copies[0];
    return anchor ? { start: anchor.index - direct.index, anchor, matches } : undefined;
  }
  const anchor = matches.find(match => {
    const dateEnd = match.index + match[0].length;
    return dateEnd - match[1].length >= start && dateEnd <= end;
  });
  return anchor ? { start, anchor, matches } : undefined;
}

function associatedDates({ page, text, context }: FieldEvidence, labeledDate: RegExp): string[] {
  if (!(page > 0) || !text?.trim()) return [];
  const passage = citationText(text);
  const direct = dateMatches(passage, labeledDate).map(match => match[1]);
  if (!context || !passage) return direct;

  const anchored = anchoredDateMatches(passage, citationText(context), labeledDate);
  // A second labeled date in the anchored block is a conflict even if the provider quoted only one.
  return anchored ? anchored.matches.map(match => match[1]) : direct;
}

function citedDates(citations: readonly FieldEvidence[], labeledDate: RegExp) {
  const passages = citations.map(citation => associatedDates(citation, labeledDate));
  return {
    dates: new Set(passages.flat()),
    complete: passages.length > 0 && passages.every(dates => dates.length > 0),
  };
}

const agreementValidator: DocumentValidator = {
  id: 'agreement-validation',
  validate({ values, evidence, correctedPaths }) {
    const parsed = agreementSchema.safeParse(values);
    if (!parsed.success) return schemaIssues(parsed.error);
    const { effectiveDate, expirationDate, signatureDate } = parsed.data;
    const issues = missingCitations(
      evidence,
      Object.keys(parsed.data).map(key => `/${key}`),
    );
    for (const [key, value] of Object.entries({ effectiveDate, expirationDate, signatureDate })) {
      if (value !== null && !calendarDate.safeParse(value).success) issues.push(blocker('invalid_date', `/${key}`));
    }
    const { dates: effectiveDates, complete: effectiveEvidenceComplete } = citedDates(
      evidence['/effectiveDate'] ?? [],
      effectiveDateCitation,
    );
    const { dates: signatureDates, complete: signatureEvidenceComplete } = citedDates(
      evidence['/signatureDate'] ?? [],
      signatureDateCitation,
    );
    if (effectiveDates.size > 1) {
      issues.push(blocker('effective_date_ambiguous', '/effectiveDate'));
    } else if (effectiveDate === null) {
      issues.push(blocker('effective_date_required', '/effectiveDate'));
    } else if (!effectiveEvidenceComplete || !effectiveDates.has(effectiveDate)) {
      issues.push(blocker('effective_date_citation_mismatch', '/effectiveDate', ['/effectiveDate', '/signatureDate']));
    } else if (!correctedPaths?.includes('/effectiveDate') && evidence['/effectiveDate']?.some(requiresConfirmation)) {
      issues.push(blocker('effective_date_confirmation_required', '/effectiveDate'));
    }
    if (signatureDates.size > 1) {
      issues.push(blocker('signature_date_ambiguous', '/signatureDate'));
    } else if (!signatureEvidenceComplete || !signatureDates.has(signatureDate)) {
      issues.push(blocker('signature_date_citation_mismatch', '/signatureDate'));
    }
    return issues;
  },
};

const orderValidator: DocumentValidator = {
  id: 'purchase-order-validation',
  validate({ values, evidence }) {
    const parsed = orderSchema.safeParse(values);
    if (!parsed.success) return schemaIssues(parsed.error);
    const { items, ...order } = parsed.data;
    const issues = missingCitations(evidence, [
      ...Object.keys(order).map(key => `/${key}`),
      ...items.flatMap((item, index) => Object.keys(item).map(key => `/items/${index}/${key}`)),
    ]);

    function minorUnits(value: string, path: string) {
      const [whole, fraction = ''] = value.split('.');
      if (fraction.length > orderCurrency.fractionDigits) {
        issues.push(blocker('invalid_currency_precision', path));
        return undefined;
      }
      return BigInt(whole + fraction.padEnd(orderCurrency.fractionDigits, '0'));
    }

    const lineTotals = items.map((item, index) => {
      const path = `/items/${index}`;
      const price = minorUnits(item.unitPrice, `${path}/unitPrice`);
      const lineTotal = minorUnits(item.lineTotal, `${path}/lineTotal`);
      if (price !== undefined && lineTotal !== undefined && price * BigInt(item.quantity) !== lineTotal) {
        issues.push(
          blocker('line_total_mismatch', `${path}/lineTotal`, [
            `${path}/quantity`,
            `${path}/unitPrice`,
            `${path}/lineTotal`,
          ]),
        );
      }
      return lineTotal;
    });
    const subtotal = minorUnits(order.subtotal, '/subtotal');
    if (
      subtotal !== undefined &&
      lineTotals.every(amount => amount !== undefined) &&
      lineTotals.reduce((sum, amount) => sum + amount, 0n) !== subtotal
    ) {
      issues.push(
        blocker('subtotal_mismatch', '/subtotal', [
          '/subtotal',
          ...items.map((_, index) => `/items/${index}/lineTotal`),
        ]),
      );
    }

    const shipping = order.shipping === null ? undefined : minorUnits(order.shipping, '/shipping');
    const tax = order.tax === null ? undefined : minorUnits(order.tax, '/tax');
    const total = minorUnits(order.total, '/total');
    const includesTax = order.totalBasis === 'including-tax';
    const totalPaths = ['/subtotal', '/shipping', ...(includesTax ? ['/tax'] : []), '/totalBasis', '/total'];
    if (order.shipping === null) issues.push(blocker('required_charge_unknown', '/shipping', totalPaths));
    if (includesTax && order.tax === null) issues.push(blocker('required_charge_unknown', '/tax', totalPaths));
    if (subtotal !== undefined && shipping !== undefined && total !== undefined) {
      const includedTax = includesTax ? tax : 0n;
      if (includedTax !== undefined && subtotal + shipping + includedTax !== total) {
        issues.push(blocker('order_total_mismatch', '/total', totalPaths));
      }
    }
    return issues;
  },
};
