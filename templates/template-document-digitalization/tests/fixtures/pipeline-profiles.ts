import { z } from 'zod';
import type { DocumentConfiguration, ExtractionProvider, JsonObject } from '../../src/core/contracts.ts';
import { checkReductoExtractionSchema } from '../../src/core/reducto-schema.ts';

export let providerCalls = 0;

function provider(id: string, checkExtractionSchema: ExtractionProvider['checkExtractionSchema']): ExtractionProvider {
  return {
    id,
    checkExtractionSchema,
    async extract() {
      providerCalls++;
      throw new Error('This configuration test never submits a document.');
    },
  };
}

const maintenanceSchema = z.object({
  ticket: z.string(),
  equipment: z.object({ serialNumber: z.string().min(4) }),
});

const meterSchema = z.object({
  readings: z.array(z.object({ meter: z.string(), measurement: z.number().nonnegative() })),
});

const explicitFields = new Map<string, JsonObject>([
  ['invalid-pattern', { type: 'string', pattern: '[' }],
  ['invalid-enum', { type: 'string', enum: ['ab'], minLength: 3 }],
]);
const explicitField = explicitFields.get(process.env.TEST_PROFILE ?? '');

export const documentConfiguration: DocumentConfiguration = {
  documentTypes: [
    {
      id: 'maintenance-report',
      version: '2026-10',
      schema:
        process.env.TEST_PROFILE === 'unsupported'
          ? z.object({ equipment: z.object({ installedAt: z.iso.date() }) })
          : maintenanceSchema,
      extractionSchema: explicitField && {
        type: 'object',
        properties: {
          equipment: {
            type: 'object',
            properties: { serialNumber: explicitField },
          },
        },
      },
    },
    { id: 'meter-reading', version: '2026-11', schema: meterSchema },
  ],
  sources: ['service-desk', 'field-reports'].map(id => ({
    id,
    async listPage() {
      return { revisions: [] };
    },
    async download() {
      throw new Error('This configuration test never downloads a document.');
    },
  })),
  providers: [
    provider('service-extraction', checkReductoExtractionSchema),
    provider('meter-extraction', ({ properties }) =>
      properties && typeof properties === 'object' && Object.hasOwn(properties, 'readings')
        ? []
        : ['#/properties/readings is required by the meter provider'],
    ),
  ],
  validators: [{ id: 'check-equipment', validate: () => [] }],
  destinations: ['maintenance-archive', 'meter-archive'].map(id => ({
    id,
    async find() {
      return undefined;
    },
    async deliver() {
      throw new Error('This configuration test never delivers a document.');
    },
  })),
  pipelines: [
    {
      id: 'maintenance',
      enabled: true,
      source: 'service-desk',
      documentType: { id: 'maintenance-report', version: '2026-10' },
      provider: 'service-extraction',
      validators: ['check-equipment'],
      destination: 'maintenance-archive',
      limits: { maxBytes: 50_000, maxConcurrentRuns: 3 },
    },
    {
      id: 'metering',
      enabled: false,
      source: 'field-reports',
      documentType: { id: 'meter-reading', version: '2026-11' },
      provider: 'meter-extraction',
      validators: [],
      destination: 'meter-archive',
      limits: { maxBytes: 100_000, maxConcurrentRuns: 2 },
    },
  ],
};
