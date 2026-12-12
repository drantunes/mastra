import { z } from 'zod';
import type {
  DocumentConfiguration,
  DocumentDestination,
  DocumentEvidence,
  DocumentSource,
  DocumentValidator,
  ExtractionProvider,
  FieldEvidence,
  PipelineDefinition,
  ResolvedPipeline,
  ValidationIssue,
} from '../core/contracts.ts';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const calendarDate = z.iso.date();
const decimal = z.string().regex(/^\d+(?:\.\d+)?$/);
const nonempty = z.string().min(1);
const orderCurrency = { code: 'KWD', fractionDigits: 3 } as const;
const effectiveDateCitation = /\b(?:effective\s+date|commencement)(?:\s*:\s*|\s+)(\d{4}-\d{2}-\d{2})\b/gi;
const signatureDateCitation = /\b(?:signed\s+on|executed)(?:\s*:\s*|\s+)(\d{4}-\d{2}-\d{2})\b/gi;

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

export function createDemoConfiguration({
  agreements,
  orders,
  provider,
  destination,
}: {
  agreements: DocumentSource;
  orders: DocumentSource;
  provider: ExtractionProvider;
  destination: DocumentDestination;
}): DocumentConfiguration {
  const pipeline = (
    id: string,
    documentType: PipelineDefinition['documentType'],
    source: DocumentSource,
    validator: DocumentValidator,
  ): PipelineDefinition => ({
    id,
    enabled: true,
    source: source.id,
    documentType,
    provider: provider.id,
    validators: [validator.id],
    destination: destination.id,
    limits: { maxBytes: 1_000_000, maxConcurrentRuns: 4 },
  });
  return {
    documentTypes: [agreement, order],
    sources: [agreements, orders],
    providers: [provider],
    validators: [agreementValidator, orderValidator],
    destinations: [destination],
    pipelines: [
      pipeline('agreements', agreement, agreements, agreementValidator),
      pipeline('purchase-orders', order, orders, orderValidator),
    ],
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

function citedDates(citations: readonly FieldEvidence[], labeledDate: RegExp): Set<string> {
  return new Set(
    citations.flatMap(({ page, text }) =>
      page > 0 && text ? Array.from(text.matchAll(labeledDate), match => match[1]) : [],
    ),
  );
}

const agreementValidator: DocumentValidator = {
  id: 'agreement-validation',
  validate({ values, evidence }) {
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
    const effectiveDates = citedDates(evidence['/effectiveDate'] ?? [], effectiveDateCitation);
    const signatureDates = citedDates(evidence['/signatureDate'] ?? [], signatureDateCitation);
    if (effectiveDates.size > 1) {
      issues.push(blocker('effective_date_ambiguous', '/effectiveDate'));
    } else if (effectiveDate === null) {
      issues.push(blocker('effective_date_required', '/effectiveDate'));
    } else if (!effectiveDates.has(effectiveDate)) {
      issues.push(blocker('effective_date_citation_mismatch', '/effectiveDate', ['/effectiveDate', '/signatureDate']));
    }
    if (!signatureDates.has(signatureDate)) {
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
    if (order.shipping === null || (includesTax && order.tax === null)) {
      issues.push(blocker('required_charge_unknown', '/total', totalPaths));
    } else if (subtotal !== undefined && shipping !== undefined && total !== undefined) {
      const includedTax = includesTax ? tax : 0n;
      if (includedTax !== undefined && subtotal + shipping + includedTax !== total) {
        issues.push(blocker('order_total_mismatch', '/total', totalPaths));
      }
    }
    return issues;
  },
};
