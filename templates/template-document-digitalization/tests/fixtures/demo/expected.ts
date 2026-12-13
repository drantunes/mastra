import type { JsonObject, ValidationIssue } from '../../../src/core/contracts.ts';

export type LabeledExample = {
  pipeline: 'agreements' | 'purchase-orders';
  disposition: 'pass' | 'review';
  values: JsonObject;
  citations: Readonly<Record<string, readonly (readonly [page: number, text: string])[]>>;
  issues: readonly ValidationIssue[];
};

export const expectedDuplicate = {
  file: 'harbor-maintenance-agreement-copy.pdf',
  canonicalFile: 'harbor-maintenance-agreement.pdf',
  status: 'duplicate',
} as const;

// Labels transcribed from the documents. The fixture provider does not consume these labels.
export const expectedExamples: Readonly<Record<string, LabeledExample>> = {
  'harbor-maintenance-agreement.pdf': {
    pipeline: 'agreements',
    disposition: 'pass',
    issues: [],
    values: {
      agreementId: 'HMS-2048',
      customer: 'Harbor Street Properties',
      provider: 'Maple Ridge Mechanical',
      effectiveDate: '2025-04-01',
      expirationDate: '2026-03-31',
      signatureDate: '2025-03-18',
      recurringAmount: '2450.00',
      currency: 'USD',
      renewalTerms: 'Renews annually unless either party gives 60 days notice.',
    },
    citations: {
      '/agreementId': [[1, 'Agreement ID: HMS-2048']],
      '/customer': [[1, 'Customer: Harbor Street Properties']],
      '/provider': [[1, 'Provider: Maple Ridge Mechanical']],
      '/effectiveDate': [[1, 'Effective date: 2025-04-01']],
      '/expirationDate': [[1, 'Expiration date: 2026-03-31']],
      '/signatureDate': [[1, 'Signed on: 2025-03-18']],
      '/recurringAmount': [[1, 'Recurring fee: USD 2450.00 per month']],
      '/currency': [[1, 'Recurring fee: USD 2450.00 per month']],
      '/renewalTerms': [[1, 'Renewal: Renews annually unless either party gives 60 days notice.']],
    },
  },
  'orchard-service-agreement.pdf': {
    pipeline: 'agreements',
    disposition: 'pass',
    issues: [],
    values: {
      agreementId: 'OSC-7165',
      customer: 'Orchard House Foods',
      provider: 'Willow Creek Services',
      effectiveDate: '2025-07-07',
      expirationDate: '2026-07-06',
      signatureDate: '2025-06-26',
      recurringAmount: '780.50',
      currency: 'USD',
      renewalTerms: 'Renewal by written agreement only.',
    },
    citations: {
      '/agreementId': [[1, 'Contract reference OSC-7165']],
      '/customer': [[1, 'Orchard House Foods']],
      '/provider': [[1, 'Willow Creek Services']],
      '/effectiveDate': [[1, 'COMMENCEMENT\n2025-07-07']],
      '/expirationDate': [[1, '2026-07-06']],
      '/signatureDate': [[2, 'Executed: 2025-06-26']],
      '/recurringAmount': [[1, 'Monthly rate (USD) 780.50']],
      '/currency': [[1, 'Monthly rate (USD) 780.50']],
      '/renewalTerms': [[1, 'Renewal by written agreement only.']],
    },
  },
  'summit-scan.png': {
    pipeline: 'agreements',
    disposition: 'review',
    issues: [
      {
        code: 'effective_date_ambiguous',
        path: '/effectiveDate',
        severity: 'error',
        evidencePaths: ['/effectiveDate'],
      },
    ],
    values: {
      agreementId: 'SFA-3094',
      customer: 'Summit Court Offices',
      provider: 'Linden Building Care',
      effectiveDate: null,
      expirationDate: '2026-08-31',
      signatureDate: '2025-08-21',
      recurringAmount: '1125.00',
      currency: 'USD',
      renewalTerms: 'Month to month after the initial term.',
    },
    citations: {
      '/agreementId': [[1, 'Agreement ID: SFA-3094']],
      '/customer': [[1, 'Customer: Summit Court Offices']],
      '/provider': [[1, 'Provider: Linden Building Care']],
      '/effectiveDate': [
        [1, 'Effective date: 2025-09-01'],
        [1, 'Effective date: 2025-10-01'],
      ],
      '/expirationDate': [[1, 'Expiration date: 2026-08-31']],
      '/signatureDate': [[1, 'Signed on: 2025-08-21']],
      '/recurringAmount': [[1, 'Recurring fee: USD 1125.00 per month']],
      '/currency': [[1, 'Recurring fee: USD 1125.00 per month']],
      '/renewalTerms': [[1, 'Renewal: Month to month after the initial term.']],
    },
  },
  'northstar-purchase-order.pdf': {
    pipeline: 'purchase-orders',
    disposition: 'pass',
    issues: [],
    values: {
      orderId: 'NFW-5317',
      buyer: 'Northstar Foundry Works',
      supplier: 'Cedar Industrial Supply',
      currency: 'KWD',
      items: [
        { sku: 'CL-140', description: 'Pressure clamp', quantity: 3, unitPrice: '8.125', lineTotal: '24.375' },
        { sku: 'SG-210', description: 'Silicone gasket', quantity: 2, unitPrice: '0.275', lineTotal: '0.550' },
      ],
      subtotal: '24.925',
      shipping: '0.000',
      tax: null,
      totalBasis: 'before-tax',
      total: '24.925',
    },
    citations: {
      '/orderId': [[1, 'Order number: NFW-5317']],
      '/buyer': [[1, 'Buyer: Northstar Foundry Works']],
      '/supplier': [[1, 'Supplier: Cedar Industrial Supply']],
      '/currency': [[1, 'Currency: KWD']],
      '/items/0/sku': [[1, 'CL-140']],
      '/items/0/description': [[1, 'Pressure clamp']],
      '/items/0/quantity': [[1, '3']],
      '/items/0/unitPrice': [[1, '8.125']],
      '/items/0/lineTotal': [[1, '24.375']],
      '/items/1/sku': [[1, 'SG-210']],
      '/items/1/description': [[1, 'Silicone gasket']],
      '/items/1/quantity': [[1, '2']],
      '/items/1/unitPrice': [[1, '0.275']],
      '/items/1/lineTotal': [[1, '0.550']],
      '/subtotal': [[1, 'Subtotal: 24.925']],
      '/shipping': [[1, 'Shipping: 0.000']],
      '/tax': [[1, 'Tax: To be assessed']],
      '/totalBasis': [[1, 'Order total before tax: 24.925']],
      '/total': [[1, 'Order total before tax: 24.925']],
    },
  },
};
