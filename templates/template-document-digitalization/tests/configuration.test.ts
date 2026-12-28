import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '@libsql/client';
import { z } from 'zod';
import { PlatformOperators } from '../src/config/platform-operators.ts';
import { configuredOperators } from '../src/config/operators.ts';
import { documentConfiguration as fromEnvironment } from '../src/config/pipelines.ts';
import { libsqlRegistryDatabase } from '../src/mastra/storage/sql.ts';
import type { DocumentType, JsonObject } from '../src/core/contracts.ts';
import { registerPipelines } from '../src/config/registry.ts';
import { documentConfiguration } from './fixtures/pipeline-profiles.ts';

test('Platform operators require the owning organization before the server starts', () => {
  assert.throws(() => new PlatformOperators({ MASTRA_ENVIRONMENT_ID: 'production' }), /MASTRA_ORGANIZATION_ID/);
});

function registerWith(documentType: Partial<DocumentType>) {
  const [maintenance, ...otherTypes] = documentConfiguration.documentTypes;
  assert.ok(maintenance);
  return registerPipelines({
    ...documentConfiguration,
    documentTypes: [{ ...maintenance, ...documentType }, ...otherTypes],
  });
}

test('a duplicate configuration ID or missing version cannot select a different registration', () => {
  const [pipeline] = documentConfiguration.pipelines;
  assert.ok(pipeline);
  assert.throws(
    () =>
      registerPipelines({
        ...documentConfiguration,
        pipelines: [...documentConfiguration.pipelines, pipeline],
      }),
    /Duplicate pipeline "maintenance"/,
  );
  assert.throws(
    () =>
      registerPipelines({
        ...documentConfiguration,
        pipelines: [{ ...pipeline, documentType: { id: 'maintenance-report', version: '2026-09' } }],
      }),
    /unknown document type version "maintenance-report@2026-09"/,
  );
});

test('nested lossy Zod constraints require an extraction representation with a field pointer', () => {
  for (const detail of [
    z.string().refine(value => value.startsWith('TX-')),
    z.string().transform(value => value.toUpperCase()),
    z.string().pipe(z.string().min(4)),
    z.string().regex(/^tx-/i),
    z.string().regex(/INV-/),
    z.string().regex(/^INV-/),
    z.string().regex(/INV-$/),
    z.string().regex(/^INV-|PO-$/),
    z.string().regex(/^INV-\$/),
    z.date(),
  ]) {
    assert.throws(
      () => registerWith({ schema: z.object({ equipment: z.object({ detail }) }) }),
      /#\/properties\/equipment\/properties\/detail.*explicit extractionSchema/,
    );
  }
});

test('a fully anchored alternative preserves complete identifiers', () => {
  const code = /^(?:INV|PO)-\d+$/;
  const schema = z.object({ code: z.string().regex(code) });
  const pipeline = registerWith({ schema }).get('maintenance')!;
  assert.deepEqual((pipeline.extractionSchema.properties as JsonObject).code, { type: 'string', pattern: code.source });
  assert.equal(schema.safeParse({ code: 'INV-2041' }).success, true);
  assert.equal(schema.safeParse({ code: 'INV-' }).success, false);
});

test('an explicit extraction representation keeps constraints active for runtime validation', () => {
  const schema = z.object({ ticket: z.string().refine(value => value.startsWith('TX-')) });
  const extractionSchema = {
    type: 'object',
    properties: { ticket: { type: 'string', pattern: '^TX-.*$' } },
    required: ['ticket'],
  };
  const maintenance = registerWith({ schema, extractionSchema }).get('maintenance');
  assert.deepEqual(maintenance?.extractionSchema, extractionSchema);
  assert.equal(maintenance.documentType.schema.safeParse({ ticket: 'ZZ-1' }).success, false);
  assert.equal(maintenance.documentType.schema.safeParse({ ticket: 'TX-1' }).success, true);
});

test('Reducto accepts enum values that satisfy the applicable sibling constraints', () => {
  const extractionSchema = {
    type: 'object',
    properties: {
      routingCode: { type: ['string', 'null'], enum: ['ABC', null], pattern: 'AB|ABC' },
      displayMark: { type: 'string', enum: ['🛠'], minLength: 1, maxLength: 1 },
      reading: { type: 'number', enum: [0, 2.5], minimum: 0, exclusiveMaximum: 3 },
      verified: { enum: [true, false] },
    },
  };
  assert.deepEqual(registerWith({ extractionSchema }).get('maintenance')?.extractionSchema, extractionSchema);
});

test('Reducto identifies enum conflicts and unsupported combinations by keyword', () => {
  const fields: readonly [JsonObject, string][] = [
    [{ type: 'integer', enum: [0, 2.5] }, 'enum/1 conflicts with type'],
    [{ type: 'boolean', enum: [1] }, 'enum/0 conflicts with type'],
    [{ type: 'string', enum: [null] }, 'enum/0 conflicts with type'],
    [{ enum: ['ABC'], maxLength: 2 }, 'enum/0 conflicts with maxLength'],
    [{ enum: ['X-AB'], pattern: 'AB' }, 'enum/0 conflicts with pattern'],
    [{ enum: [0], minimum: 1 }, 'enum/0 conflicts with minimum'],
    [{ enum: [2], maximum: 1 }, 'enum/0 conflicts with maximum'],
    [{ enum: [1], exclusiveMinimum: 1 }, 'enum/0 conflicts with exclusiveMinimum'],
    [{ enum: [1], exclusiveMaximum: 1 }, 'enum/0 conflicts with exclusiveMaximum'],
    [{ enum: ['AB', 'AB'] }, 'enum must list unique values'],
    [{ enum: ['AB'], anyOf: [{ type: 'string' }] }, 'enum cannot be combined with anyOf'],
    [{ enum: ['AB'], oneOf: [{ type: 'number' }] }, 'enum cannot be combined with oneOf'],
    [
      { enum: ['AB'], type: ['string', 'object'], properties: { code: { type: 'string' } } },
      'enum cannot be combined with properties',
    ],
  ];

  for (const [field, diagnostic] of fields) {
    const extractionSchema = { type: 'object', properties: { reading: field } };
    assert.throws(
      () => registerWith({ extractionSchema }),
      (error: Error) => error.message.includes(`#/properties/reading/${diagnostic}`),
      diagnostic,
    );
  }
});

test('Reducto rejects impossible numeric ranges but accepts attainable endpoints and alternatives', () => {
  for (const reading of [
    z.number().min(10).max(5),
    z.number().gt(1).max(1),
    z.int().gt(0).lt(1),
    z.int().min(-1.8).max(-1.2),
    z.int().min(0.5).max(0.5),
    z.union([z.int().gt(0).lt(1), z.number().min(3).lt(3)]),
    z.object({ count: z.int().gt(0).lt(1) }),
    z.array(z.int().gt(0).lt(1)).min(1),
  ]) {
    assert.throws(() => registerWith({ schema: z.object({ reading }) }), /#\/properties\/reading.*numeric/);
  }
  for (const reading of [
    z.number().min(1).max(1),
    z.int().gt(-2).lt(0),
    z.int().gt(0).lt(1).nullable(),
    z.object({ count: z.int().gt(0).lt(1) }).nullable(),
    z.object({ count: z.int().gt(0).lt(1).optional() }),
    z.array(z.int().gt(0).lt(1)),
  ]) {
    registerWith({ schema: z.object({ reading }) });
  }
  registerWith({
    extractionSchema: {
      type: 'object',
      properties: { reading: { type: ['integer', 'null'], minimum: 5, maximum: 4 } },
    },
  });
});

test('Reducto rejects duplicate declarations and inconsistent size bounds', () => {
  const fields: readonly [JsonObject, string][] = [
    [{ type: ['string', 'string'] }, 'type must list unique types'],
    [
      { type: 'object', properties: { code: { type: 'string' } }, required: ['code', 'code'] },
      'required must list unique fields',
    ],
    [{ type: 'string', minLength: 3, maxLength: 2 }, 'minLength exceeds maxLength'],
    [{ type: 'array', items: { type: 'string' }, minItems: 3, maxItems: 2 }, 'minItems exceeds maxItems'],
  ];

  for (const [field, diagnostic] of fields) {
    const extractionSchema = { type: 'object', properties: { reading: field } };
    assert.throws(
      () => registerWith({ extractionSchema }),
      (error: Error) => error.message.includes(`#/properties/reading/${diagnostic}`),
      diagnostic,
    );
  }
});

test('invalid environment configuration stops startup instead of ignoring fields or scanning the wrong folder', t => {
  const previous = process.env;
  const client = createClient({ url: 'file::memory:' });
  const db = libsqlRegistryDatabase(client, true);
  t.after(() => {
    client.close();
    process.env = previous;
  });
  process.env = {};
  function load(raw: string) {
    process.env.DOCUMENT_PIPELINES = raw;
    return registerPipelines(fromEnvironment(db));
  }
  const warnings = t.mock.method(console, 'warn', () => {});
  assert.equal(load('[]').size, 0);
  assert.equal(warnings.mock.callCount(), 0);
  assert.equal(load('').size, 0);
  assert.match(warnings.mock.calls[0]?.arguments.join(' ') ?? '', /DOCUMENT_PIPELINES/);
  process.env.MASTRA_DEV = 'true';
  assert.equal(load('[]').size, 0);
  assert.throws(() => load('[invalid'), /DOCUMENT_PIPELINES/);
  process.env.MASTRA_PLATFORM_REGION = 'us';
  assert.equal(load('').size, 0);
  assert.equal(warnings.mock.callCount(), 2);
  delete process.env.MASTRA_PLATFORM_REGION;
  delete process.env.MASTRA_DEV;
  const profile = { id: 'archive', source: '/incoming', destination: '/exports', fields: ['title'] };
  const configure = (changes: object) => load(JSON.stringify([{ ...profile, ...changes }]));
  assert.throws(() => configure({}), /REDUCTO_API_KEY/);
  process.env.REDUCTO_API_KEY = 'offline';
  assert.throws(() => configure({ source: 'relative' }), /source/);
  assert.throws(() => configure({ destination: '/incoming/.' }), /separate/);
  assert.throws(() => configure({ fields: ['title', 'title'] }), /unique/);
  assert.throws(() => configure({ fields: [{ name: 'title', pattern: '[' }] }), /pattern/);
  assert.throws(() => configure({ fields: [{ name: 'title', typo: true }] }), /fields/);
  assert.throws(() => configure({ maxConcurrentRuns: 0 }), /maxConcurrentRuns/);
  const codes = configure({ fields: [{ name: 'ticket', pattern: '^PO ' }] }).get('archive')!;
  assert.equal(codes.documentType.schema.safeParse({ ticket: 'PO 42' }).success, true);
  assert.equal(codes.documentType.schema.safeParse({ ticket: 'PO42' }).success, false);

  process.env.MASTRA_PLATFORM_REGION = 'us';
  assert.throws(() => configure({}), /Drive and Sheets/);
  const source = { folderId: 'folder', connectionId: 'drive' };
  const destination = { spreadsheetId: 'sheet', sheetId: 0 };
  assert.throws(() => configure({ source, destination }), /connectionId/);
  const hosted = configure({ source, destination: { ...destination, connectionId: 'sheets' } });
  const archive = hosted.get('archive')!;
  assert.equal(archive.documentType.schema.safeParse({ title: '   ' }).success, false);
  assert.equal(archive.documentType.schema.safeParse({ title: 'Ledger' }).success, true);
  assert.deepEqual(archive.extractionSchema.required, ['title']);
});

test('operator configuration requires a trusted key endpoint and unique operator identities', () => {
  assert.equal(configuredOperators(undefined), undefined);
  assert.throws(() => configuredOperators('invalid-json'), /DOCUMENT_OPERATOR_AUTH/);
  const valid = {
    issuer: 'https://identity.example.org/',
    audience: 'documents-api',
    jwksUrl: 'https://identity.example.org/keys',
    operators: { maya: 'private-subject' },
  };
  for (const invalid of [
    { issuer: 'http://identity.example.org/' },
    { jwksUrl: 'http://identity.example.org/keys' },
    { jwksUrl: 'https://user:password@identity.example.org/keys' },
    { audience: ' ' },
    { operators: {} },
    { operators: { 'bad ID': 'private-subject' } },
    { operators: { maya: 'private-subject', theo: 'private-subject' } },
    { operators: { maya: '' } },
  ]) {
    assert.throws(
      () => configuredOperators(JSON.stringify({ ...valid, ...invalid })),
      (error: Error) => error.message.includes('DOCUMENT_OPERATOR_AUTH') && !error.message.includes('private-subject'),
    );
  }
});
