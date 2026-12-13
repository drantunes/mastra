import type { ExtractionProvider, ExtractionResult, JsonObject } from '../../../src/core/contracts.ts';
import { checkReductoExtractionSchema } from '../../../src/core/reducto-schema.ts';

const cite = (text: string, page = 1) => ({ page, text });
const documents: readonly {
  marker: string;
  mimeType: string;
  schemaField: string;
  result: ExtractionResult;
}[] = [
  {
    marker: 'HMS-2048',
    mimeType: 'application/pdf',
    schemaField: 'agreementId',
    result: {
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
      evidence: {
        '/agreementId': [cite('Agreement ID: HMS-2048')],
        '/customer': [cite('Customer: Harbor Street Properties')],
        '/provider': [cite('Provider: Maple Ridge Mechanical')],
        '/effectiveDate': [cite('Effective date: 2025-04-01')],
        '/expirationDate': [cite('Expiration date: 2026-03-31')],
        '/signatureDate': [cite('Signed on: 2025-03-18')],
        '/recurringAmount': [cite('Recurring fee: USD 2450.00 per month')],
        '/currency': [cite('Recurring fee: USD 2450.00 per month')],
        '/renewalTerms': [cite('Renewal: Renews annually unless either party gives 60 days notice.')],
      },
    },
  },
  {
    marker: 'OSC-7165',
    mimeType: 'application/pdf',
    schemaField: 'agreementId',
    result: {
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
      evidence: {
        '/agreementId': [cite('Contract reference OSC-7165')],
        '/customer': [cite('Orchard House Foods')],
        '/provider': [cite('Willow Creek Services')],
        '/effectiveDate': [cite('COMMENCEMENT\n2025-07-07')],
        '/expirationDate': [cite('2026-07-06')],
        '/signatureDate': [cite('Executed: 2025-06-26', 2)],
        '/recurringAmount': [cite('Monthly rate (USD) 780.50')],
        '/currency': [cite('Monthly rate (USD) 780.50')],
        '/renewalTerms': [cite('Renewal by written agreement only.')],
      },
    },
  },
  {
    marker: 'SFA-3094',
    mimeType: 'image/png',
    schemaField: 'agreementId',
    result: {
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
      evidence: {
        '/agreementId': [cite('Agreement ID: SFA-3094')],
        '/customer': [cite('Customer: Summit Court Offices')],
        '/provider': [cite('Provider: Linden Building Care')],
        '/effectiveDate': [cite('Effective date: 2025-09-01'), cite('Effective date: 2025-10-01')],
        '/expirationDate': [cite('Expiration date: 2026-08-31')],
        '/signatureDate': [cite('Signed on: 2025-08-21')],
        '/recurringAmount': [cite('Recurring fee: USD 1125.00 per month')],
        '/currency': [cite('Recurring fee: USD 1125.00 per month')],
        '/renewalTerms': [cite('Renewal: Month to month after the initial term.')],
      },
    },
  },
  {
    marker: 'NFW-5317',
    mimeType: 'application/pdf',
    schemaField: 'orderId',
    result: {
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
        tax: null,
        shipping: '0.000',
        totalBasis: 'before-tax',
        total: '24.925',
      },
      evidence: {
        '/orderId': [cite('Order number: NFW-5317')],
        '/buyer': [cite('Buyer: Northstar Foundry Works')],
        '/supplier': [cite('Supplier: Cedar Industrial Supply')],
        '/currency': [cite('Currency: KWD')],
        '/items/0/sku': [cite('CL-140')],
        '/items/0/description': [cite('Pressure clamp')],
        '/items/0/quantity': [cite('3')],
        '/items/0/unitPrice': [cite('8.125')],
        '/items/0/lineTotal': [cite('24.375')],
        '/items/1/sku': [cite('SG-210')],
        '/items/1/description': [cite('Silicone gasket')],
        '/items/1/quantity': [cite('2')],
        '/items/1/unitPrice': [cite('0.275')],
        '/items/1/lineTotal': [cite('0.550')],
        '/subtotal': [cite('Subtotal: 24.925')],
        '/tax': [cite('Tax: To be assessed')],
        '/shipping': [cite('Shipping: 0.000')],
        '/totalBasis': [cite('Order total before tax: 24.925')],
        '/total': [cite('Order total before tax: 24.925')],
      },
    },
  },
];

function hasField(schema: JsonObject, field: string) {
  const properties = schema.properties;
  return properties !== null && typeof properties === 'object' && field in properties;
}

export function createDemoProvider(transform?: (marker: string, result: ExtractionResult) => ExtractionResult) {
  const submitted: string[] = [];
  const provider: ExtractionProvider = {
    id: 'demo-fixtures',
    checkExtractionSchema(schema) {
      if (!['agreementId', 'orderId'].some(field => hasField(schema, field))) {
        return ['Expected an agreement or purchase order extraction schema.'];
      }
      return checkReductoExtractionSchema(schema);
    },
    async extract({ bytes, mimeType }, schema, execution) {
      const content = Buffer.from(bytes);
      const fixture = documents.find(
        document =>
          document.mimeType === mimeType &&
          hasField(schema, document.schemaField) &&
          content.includes(mimeType === 'image/png' ? `Title\0${document.marker}` : document.marker),
      );
      if (!fixture) throw new Error('The demo provider only accepts its example documents.');
      submitted.push(fixture.marker);
      const providerJobId = `demo-${fixture.marker}`;
      await execution?.recordJobId(providerJobId);
      const result = transform ? transform(fixture.marker, fixture.result) : fixture.result;
      return { ...result, providerJobId };
    },
  };
  return { provider, submitted };
}
