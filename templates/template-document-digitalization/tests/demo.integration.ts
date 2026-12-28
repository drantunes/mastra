import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { JsonObject } from '../src/core/contracts.ts';
import {
  createAgreementExtractionProvider,
  createDemoConfiguration,
  evaluateDemoRecord,
  selectAgreementCitationContext,
} from './fixtures/demo/configuration.ts';
import { registerPipelines } from '../src/config/registry.ts';
import { LocalJsonDestination } from '../src/mastra/destinations/local-json.ts';
import { ReductoProvider } from '../src/mastra/providers/reducto.ts';
import { LocalFolderSource } from '../src/mastra/sources/local-folder.ts';
import { correctValues } from '../src/mastra/workflows/review.ts';
import { evaluateLabeledDocuments } from './fixtures/demo/quality.ts';
import { runDemo } from './fixtures/demo/run.ts';
import { verifyAgreementRow } from '../scripts/live-evidence.ts';
import { testDatabaseDrivers } from './fixtures/database.ts';
import { expectedDuplicate, expectedExamples } from './fixtures/demo/expected.ts';
import { createDemoProvider } from './fixtures/demo/provider.ts';
import { extraction, startReducto } from './fixtures/reducto-server.ts';

process.env.MASTRA_TELEMETRY_DISABLED = '1';

test('quality pairs repeated SKUs with their own amounts and source pages', () => {
  const items = [
    { sku: 'A', unitPrice: '2.000' },
    { sku: 'A', unitPrice: '3.000' },
  ];
  const evaluate = (observed: JsonObject[], labeled = items) =>
    evaluateLabeledDocuments([
      {
        label: {
          pipeline: 'purchase-orders',
          disposition: 'pass',
          issues: [],
          values: { items: labeled },
          citations: { '/items/0/unitPrice': [[1, '2']], '/items/1/unitPrice': [[2, '3']] },
        },
        attempt: {
          providerId: 'test',
          providerJobId: null,
          status: 'completed',
          usage: null,
          values: { items: observed },
          evidence: { '/items/0/unitPrice': [{ page: 2 }], '/items/1/unitPrice': [{ page: 1 }] },
        },
        initialReview: false,
      },
    ]);
  const result = evaluate([{ sku: 'a', unitPrice: '3' }, items[0]]);
  assert.deepEqual(result.orderItems, { labeled: 2, matched: 2, missing: 0, unexpected: 0, duplicate: 0, unkeyed: 0 });
  assert.deepEqual(result.fieldValues.decimals, { compared: 2, matched: 2 });
  assert.deepEqual(result.sourcePages, { compared: 2, matched: 2 });
  assert.equal(evaluate([items[1]]).orderItems.missing, 1);
  assert.equal(evaluate([...items, items[0]]).orderItems.duplicate, 1);

  const singleLabel = [items[0]];
  const exact = evaluate([items[1], { sku: 'a', unitPrice: '2' }], singleLabel);
  assert.equal(exact.orderItems.matched, 1);
  assert.equal(exact.orderItems.duplicate, 1);
  assert.deepEqual(exact.fieldValues.decimals, { compared: 1, matched: 1 });
  assert.deepEqual(exact.sourcePages, { compared: 1, matched: 1 });
  assert.equal(evaluate([items[1], { sku: 'A', unitPrice: '4' }], singleLabel).orderItems.matched, 0);
  const unrelated = { sku: 'B', unitPrice: '2' };
  assert.equal(evaluate([unrelated, unrelated], singleLabel).orderItems.matched, 0);
  assert.equal(evaluate([items[1]], singleLabel).orderItems.matched, 1);
});

test('reviews agreements against independently cited effective dates from Reducto', async () => {
  const clean = expectedExamples['harbor-maintenance-agreement.pdf'];
  const original = clean.values.effectiveDate;
  assert.ok(typeof original === 'string');
  const anotherDate = '2025-05-01';
  const cite = (content: string, top = 0.2, parent?: string) => ({
    content,
    bbox: { page: 1, original_page: 2, left: 0.1, top, width: 0.15, height: 0.04 },
    ...(parent ? { parentBlock: { content: parent } } : {}),
  });
  const field = (value: unknown, ...citations: ReturnType<typeof cite>[]) => ({ value, citations });
  const first = cite(`Effective date: ${original}`);
  const second = cite(`Commencement: ${anotherDate}`, 0.6);
  const occurrence = (citation: ReturnType<typeof cite>) => ({ passage: field(citation.content, citation) });
  const base = Object.fromEntries(
    Object.entries(clean.values).map(([name, value]) => {
      const [, text] = clean.citations[`/${name}`]![0]!;
      return [
        name,
        field(value, cite(text, 0.2, name === 'customer' ? `private-customer-context ${text}` : undefined)),
      ];
    }),
  );
  const conflict = extraction('job-summit', {
    ...base,
    effectiveDateOccurrences: [occurrence(first), occurrence(second)],
  });
  const shortCitation = cite(
    original,
    0.2,
    `private-uncited-text | Effective date: ${original} | Signed on: ${anotherDate}`,
  );
  const recoverable = extraction('job-conditional', {
    ...base,
    effectiveDate: field(null, first),
    effectiveDateOccurrences: [occurrence(shortCitation), occurrence(shortCitation)],
  });
  const incomplete = extraction('job-incomplete', {
    ...base,
    effectiveDateOccurrences: [occurrence(first), { passage: field(second.content) }],
  });
  const conflictWithinBlock = extraction('job-conflicting-block', {
    ...base,
    effectiveDateOccurrences: [
      occurrence(
        cite(original, 0.2, `Effective date: ${original} | private-uncited-text | Commencement: ${anotherDate}`),
      ),
    ],
  });
  const server = await startReducto((call, calls) => {
    if (call.path === '/job/job-summit') return { status: 'Completed', type: 'Extract', result: conflict };
    if (call.path === '/extract') {
      return [conflict, recoverable, incomplete, conflictWithinBlock][
        calls.filter(item => item.path === '/extract').length - 1
      ];
    }
  });
  try {
    const baseProvider = new ReductoProvider('reducto', {
      apiKey: 'reducto-test-key',
      baseURL: server.baseURL,
      selectCitationContext: selectAgreementCitationContext,
    });
    const provider = createAgreementExtractionProvider(baseProvider);
    const pipelines = registerPipelines(
      createDemoConfiguration({
        agreements: {
          provider,
          source: new LocalFolderSource(
            'demo-citations-source',
            fileURLToPath(new URL('./fixtures/demo', import.meta.url)),
          ),
          destination: new LocalJsonDestination('demo-citations-archive', tmpdir()),
        },
        orders: {
          provider: baseProvider,
          source: new LocalFolderSource('order-source', tmpdir()),
          destination: new LocalJsonDestination('order-archive', tmpdir()),
        },
      }),
    );
    const pipeline = pipelines.get('agreements')!;
    const orders = pipelines.get('purchase-orders')!;
    assert.equal(orders.provider, baseProvider);
    assert.equal(pipeline.provider, provider);
    assert.notEqual(orders.provider.id, provider.id);
    assert.equal(createAgreementExtractionProvider(baseProvider, 'legacy').id, 'legacy');
    const bytes = await readFile(new URL('./fixtures/demo/harbor-maintenance-agreement.pdf', import.meta.url));
    const extract = () => provider.extract({ bytes, mimeType: 'application/pdf' }, pipeline.extractionSchema);

    const held = await extract();
    assert.deepEqual(held.values, clean.values);
    assert.deepEqual(
      held.evidence['/effectiveDate']?.map(({ text, page, originalPage, bounds }) => [
        text,
        page,
        originalPage,
        bounds?.y,
      ]),
      [
        [first.content, 1, 2, 0.2],
        [second.content, 1, 2, 0.6],
      ],
    );
    const requested = server.calls.find(call => call.path === '/extract')?.extract?.instructions.schema as JsonObject;
    assert.equal(((requested.properties as JsonObject).effectiveDateOccurrences as JsonObject).type, 'array');
    assert.deepEqual(
      evaluateDemoRecord(pipeline, held).issues.map(({ code }) => code),
      ['effective_date_ambiguous'],
    );
    assert.deepEqual(await provider.retrieve?.('job-summit'), held);

    const conditional = await extract();
    assert.equal(conditional.evidence['/effectiveDate']?.length, 1);
    const [contextual] = conditional.evidence['/effectiveDate']!;
    assert.equal(contextual?.text, original);
    assert.equal(contextual?.context, `effective date: ${original}`);
    assert.equal(conditional.evidence['/customer']?.[0]?.context, undefined);
    assert.doesNotMatch(JSON.stringify(conditional.evidence), /private-(?:uncited-text|customer-context)/);
    assert.deepEqual(
      evaluateDemoRecord(pipeline, conditional).issues.map(({ code }) => code),
      ['effective_date_required'],
    );
    assert.equal(
      evaluateDemoRecord(pipeline, { ...conditional, values: { ...conditional.values, effectiveDate: original } })
        .disposition,
      'pass',
    );

    const dates = (effective: string, signature: string) =>
      evaluateDemoRecord(pipeline, {
        values: clean.values,
        evidence: {
          ...held.evidence,
          '/effectiveDate': [{ page: 1, text: effective }],
          '/signatureDate': [{ page: 1, text: signature }],
        },
      });
    assert.equal(
      dates(`Commencement Date: ${original}`, `Signature Date: ${clean.values.signatureDate}`).disposition,
      'pass',
    );
    assert.equal(
      dates(`Signature Date: ${original}`, `Commencement Date: ${clean.values.signatureDate}`).disposition,
      'review',
    );
    const subject = first.content + ', subject to confirmation by the reviewing operator.';
    const labeled = `The effective date is ${original}`;
    const prefix = `Subject to confirmation, the effective date is ${original}.`;
    const joined = `${labeled} and is subject to confirmation.`;
    for (const [text, parent, requiresConfirmation] of [
      [first.content, first.content, false],
      [first.content, `${first.content}. Withdrawn draft: Effective date: ${anotherDate}`, false],
      [first.content, `${first.content}. Commencement date: ${anotherDate} (withdrawn draft)`, false],
      [original, `Withdrawn draft: Effective date: ${anotherDate} | Effective date: ${original}`, false],
      [`Effective date ${original}`, '', false],
      [`The effective date is ${original}`, '', false],
      [original, `The effective date is ${original}`, false],
      [prefix, '', true],
      [joined, '', true],
      [original, `private-note | ${prefix} | private-note`, true],
      [labeled, prefix, true],
      [original, joined, true],
      [labeled, joined, true],
      [labeled, `Renewal is subject to confirmation. ${labeled}.`, false],
      [labeled, `${labeled} and renewal is subject to confirmation.`, false],
      [labeled, `${labeled} and is not subject to confirmation.`, false],
      [subject, '', true],
      [first.content, subject, true],
      [first.content, `${first.content}. private-note | ${subject}`, true],
      [first.content, `${subject} | private-note | ${first.content}`, true],
      [original, subject, true],
      [first.content, first.content + '. Renewal is subject to confirmation.', false],
    ] as const) {
      const context = selectAgreementCitationContext('/effectiveDateOccurrences/0/passage', text, parent);
      assert.doesNotMatch(context ?? '', /private-note/);
      const record = {
        values: clean.values,
        evidence: { ...held.evidence, '/effectiveDate': [{ page: 1, text, context }] },
      };
      assert.deepEqual(
        evaluateDemoRecord(pipeline, record).issues.map(issue => issue.code),
        requiresConfirmation ? ['effective_date_confirmation_required'] : [],
        text,
      );
      assert.equal(evaluateDemoRecord(pipeline, { ...record, correctedPaths: ['/effectiveDate'] }).disposition, 'pass');
      assert.equal(
        evaluateDemoRecord(pipeline, { ...record, correctedPaths: ['/customer'] }).disposition,
        requiresConfirmation ? 'review' : 'pass',
      );
    }

    const unconfirmed = await extract();
    assert.deepEqual(unconfirmed.evidence['/effectiveDate'], []);
    assert.equal(unconfirmed.evidence['/effectiveDateScalar']?.[0]?.text, first.content);
    assert.equal(evaluateDemoRecord(pipeline, unconfirmed).disposition, 'review');

    const conflictingBlock = await extract();
    assert.equal(
      conflictingBlock.evidence['/effectiveDate']?.[0]?.context,
      `effective date: ${original} | commencement: ${anotherDate}`,
    );
    assert.deepEqual(
      evaluateDemoRecord(pipeline, conflictingBlock).issues.map(({ code }) => code),
      ['effective_date_ambiguous'],
    );
    for (const [path, label, date] of [
      ['/effectiveDate', 'Effective date', original],
      ['/signatureDate', 'Signed on', clean.values.signatureDate],
    ] as const) {
      const text = `${label}: ${date}`;
      const context = selectAgreementCitationContext(
        path === '/effectiveDate' ? '/effectiveDateOccurrences/0/passage' : path,
        text,
        `${text}. ${text}. private-note | ${label}: ${anotherDate}`,
      );
      assert.doesNotMatch(context ?? '', /private-note/);
      const review = evaluateDemoRecord(pipeline, {
        values: clean.values,
        evidence: {
          ...held.evidence,
          '/effectiveDate': [{ page: 1, text: first.content }],
          [path]: [{ page: 1, text, context }],
        },
      });
      assert.deepEqual(
        review.issues.map(issue => issue.code),
        [path === '/effectiveDate' ? 'effective_date_ambiguous' : 'signature_date_ambiguous'],
      );
    }
  } finally {
    await server.close();
  }
});

test('demo_profiles_reproduce_labeled_outcomes', async t => {
  await testDatabaseDrivers(t, async (directory, env, driver) => {
    const result = await runDemo(directory, env);
    assert.equal(result.storage, driver);
    assert.deepEqual(
      [...result.pipelines.values()].map(({ id, documentType }) => [id, documentType.id, documentType.version]),
      [
        ['agreements', 'service-agreement', 'v1'],
        ['purchase-orders', 'purchase-order', 'v1'],
      ],
    );
    assert.deepEqual(result.scans, [
      { scanned: 4, queued: 4, skipped: 0, failed: 0 },
      { scanned: 5, queued: 1, skipped: 4, failed: 0 },
    ]);
    assert.deepEqual(result.submitted.toSorted(), ['HMS-2048', 'NFW-5317', 'OSC-7165', 'SFA-3094']);
    const records = new Map(result.originals.map(record => [record.revision.fileId, record]));
    assert.deepEqual([...records.keys()].sort(), Object.keys(expectedExamples).sort());

    for (const [file, expected] of Object.entries(expectedExamples)) {
      const actual = records.get(file);
      assert.ok(actual?.attempt.evidence, file);
      assert.equal(actual.revision.pipelineId, expected.pipeline, file);
      assert.equal(actual.revision.status, expected.disposition === 'pass' ? 'completed' : 'review', file);
      assert.equal(actual.attempt.status, 'completed', file);
      assert.deepEqual(actual.attempt.values, expected.values, file);
      assert.deepEqual(
        Object.fromEntries(
          Object.entries(actual.attempt.evidence).map(([path, citations]) => [
            path,
            citations.map(({ page, text }) => [page, text]),
          ]),
        ),
        expected.citations,
        file,
      );
      const path = join(directory, 'exports', actual.revision.id, 'document.json');
      if (expected.disposition === 'pass') {
        assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).values, expected.values, file);
      } else {
        await assert.rejects(readFile(path), { code: 'ENOENT' });
      }
      assert.equal(actual.disposition, expected.disposition, file);
      assert.deepEqual(actual.issues, expected.issues, file);
    }

    const harbor = records.get(expectedDuplicate.canonicalFile);
    assert.ok(harbor?.attempt.values && harbor.attempt.evidence);
    assert.deepEqual(
      await readFile(join(directory, 'agreements', result.duplicate.fileId)),
      await readFile(join(directory, 'agreements', harbor.revision.fileId)),
    );
    assert.equal(result.duplicate.fileId, expectedDuplicate.file);
    assert.notEqual(result.duplicate.id, harbor.revision.id);
    assert.notEqual(result.duplicate.sourceRevision, harbor.revision.sourceRevision);
    assert.equal(result.duplicate.status, expectedDuplicate.status);
    assert.equal(result.duplicate.canonicalRevisionId, harbor.revision.id);
    assert.equal(result.duplicateAttempt, undefined);

    const agreement = result.pipelines.get('agreements');
    assert.ok(agreement);
    const transposedDates = [];
    for (const [file, expected] of Object.entries(expectedExamples)) {
      if (expected.pipeline !== 'agreements' || expected.disposition !== 'pass') continue;
      const attempt = records.get(file)?.attempt;
      assert.ok(attempt?.values && attempt.evidence, file);
      const { effectiveDate, signatureDate } = attempt.values;
      const review = evaluateDemoRecord(agreement, {
        values: { ...attempt.values, effectiveDate: signatureDate, signatureDate: effectiveDate },
        evidence: {
          ...attempt.evidence,
          '/effectiveDate': attempt.evidence['/signatureDate'],
          '/signatureDate': attempt.evidence['/effectiveDate'],
        },
      });
      transposedDates.push([file, review.disposition, review.issues.map(({ code, path }) => [code, path])]);
    }
    const roleMismatches = [
      ['effective_date_citation_mismatch', '/effectiveDate'],
      ['signature_date_citation_mismatch', '/signatureDate'],
    ];
    assert.deepEqual(transposedDates, [
      ['harbor-maintenance-agreement.pdf', 'review', roleMismatches],
      ['orchard-service-agreement.pdf', 'review', roleMismatches],
    ]);

    const { effectiveDate, signatureDate } = harbor.attempt.values;
    const replacedDate = evaluateDemoRecord(agreement, {
      values: { ...harbor.attempt.values, effectiveDate: signatureDate },
      evidence: harbor.attempt.evidence,
    });
    assert.equal(replacedDate.disposition, 'review');
    assert.deepEqual(
      replacedDate.issues.map(({ code, path }) => [code, path]),
      [['effective_date_citation_mismatch', '/effectiveDate']],
    );

    const sameDay = evaluateDemoRecord(agreement, {
      values: { ...harbor.attempt.values, signatureDate: effectiveDate },
      evidence: { ...harbor.attempt.evidence, '/signatureDate': [{ page: 1, text: `Signed on: ${effectiveDate}` }] },
    });
    assert.deepEqual(sameDay, { disposition: 'pass', issues: [] });

    const mixedRoleCitation = [{ page: 1, text: `Effective date: ${effectiveDate}\nSigned on: ${signatureDate}` }];
    const mixedRoleEvidence = {
      ...harbor.attempt.evidence,
      '/effectiveDate': mixedRoleCitation,
      '/signatureDate': mixedRoleCitation,
    };
    const supportedDates = evaluateDemoRecord(agreement, {
      values: harbor.attempt.values,
      evidence: mixedRoleEvidence,
    });
    assert.deepEqual(supportedDates, { disposition: 'pass', issues: [] });
    const wrongDates = evaluateDemoRecord(agreement, {
      values: { ...harbor.attempt.values, effectiveDate: signatureDate, signatureDate: effectiveDate },
      evidence: mixedRoleEvidence,
    });
    assert.equal(wrongDates.disposition, 'review');
    assert.deepEqual(
      wrongDates.issues.map(({ code, path }) => [code, path]),
      roleMismatches,
    );

    const context = `<p><strong>Effective date:</strong>&nbsp;${effectiveDate}</p><p>Signed on: ${signatureDate}</p>`;
    const effectiveCitation = { page: 1, text: String(effectiveDate), context };
    const signatureCitation = { page: 1, text: String(signatureDate), context };
    const shortCitations = {
      ...harbor.attempt.evidence,
      '/effectiveDate': [effectiveCitation],
      '/signatureDate': [signatureCitation],
    };
    const issueCodes = (result: ReturnType<typeof evaluateDemoRecord>) => result.issues.map(issue => issue.code);
    assert.deepEqual(evaluateDemoRecord(agreement, { values: harbor.attempt.values, evidence: shortCitations }), {
      disposition: 'pass',
      issues: [],
    });

    for (const unassociatedCitation of [
      signatureCitation,
      { ...effectiveCitation, context: `${context}\nExpiration date: ${effectiveDate}` },
    ]) {
      assert.deepEqual(
        issueCodes(
          evaluateDemoRecord(agreement, {
            values: { ...harbor.attempt.values, effectiveDate: unassociatedCitation.text },
            evidence: { ...shortCitations, '/effectiveDate': [unassociatedCitation] },
          }),
        ),
        ['effective_date_citation_mismatch'],
      );
    }

    const secondDate = '2025-04-02';
    assert.deepEqual(
      issueCodes(
        evaluateDemoRecord(agreement, {
          values: harbor.attempt.values,
          evidence: {
            ...shortCitations,
            '/effectiveDate': [
              effectiveCitation,
              { page: 2, text: secondDate, context: `Commencement: ${secondDate}` },
            ],
          },
        }),
      ),
      ['effective_date_ambiguous'],
    );
    assert.deepEqual(
      issueCodes(
        evaluateDemoRecord(agreement, {
          values: { ...harbor.attempt.values, effectiveDate: null },
          evidence: shortCitations,
        }),
      ),
      ['effective_date_required'],
    );

    const impossibleDate = evaluateDemoRecord(agreement, {
      values: { ...harbor.attempt.values, expirationDate: '2026-02-30' },
      evidence: harbor.attempt.evidence,
    });
    assert.equal(impossibleDate.disposition, 'review');
    assert.deepEqual(
      impossibleDate.issues.map(({ code, path }) => [code, path]),
      [['invalid_date', '/expirationDate']],
    );

    const order = result.pipelines.get('purchase-orders');
    const attempt = records.get('northstar-purchase-order.pdf')?.attempt;
    assert.ok(order && attempt?.values && attempt.evidence);
    const [clamps, gaskets] = attempt.values.items as readonly JsonObject[];
    assert.deepEqual(
      evaluateDemoRecord(agreement, {
        values: { ...harbor.attempt.values, agreementId: '   ', customer: '\t' },
        evidence: harbor.attempt.evidence,
      }).issues.map(issue => issue.path),
      ['/agreementId', '/customer'],
    );
    const cases = [
      [
        { orderId: '  ', items: [{ ...clamps, sku: '\n' }, gaskets!] },
        [
          ['invalid_field', '/orderId'],
          ['invalid_field', '/items/0/sku'],
        ],
      ],
      [{ total: '24.924' }, [['order_total_mismatch', '/total']]],
      [{ total: '24.9250' }, [['invalid_currency_precision', '/total']]],
      [{ totalBasis: 'including-tax' }, [['required_charge_unknown', '/tax']]],
      [{ shipping: null }, [['required_charge_unknown', '/shipping']]],
      [
        { items: [clamps, { ...gaskets, lineTotal: '0.551' }] },
        [
          ['line_total_mismatch', '/items/1/lineTotal'],
          ['subtotal_mismatch', '/subtotal'],
        ],
      ],
    ] as const;
    const incomplete = { ...attempt.values, totalBasis: 'including-tax', shipping: null };
    const { issues } = evaluateDemoRecord(order, { values: incomplete, evidence: attempt.evidence });
    const corrected = correctValues(order, incomplete, issues, [
      { path: '/shipping', value: '0.000' },
      { path: '/tax', value: '1.000' },
    ]);
    assert.ok(corrected, 'Both missing charges must be correctable in the same review');
    assert.deepEqual(issueCodes(evaluateDemoRecord(order, { values: corrected, evidence: attempt.evidence })), [
      'order_total_mismatch',
    ]);
    for (const [change, expectedIssues] of cases) {
      const review = evaluateDemoRecord(order, {
        values: { ...attempt.values, ...change },
        evidence: attempt.evidence,
      });
      assert.equal(review.disposition, 'review');
      assert.deepEqual(
        review.issues.map(({ code, path }) => [code, path]),
        expectedIssues,
      );
    }
  });
});

test('managed evidence distinguishes automatic delivery from a correction and checks the reviewed cells', () => {
  const source = { fileId: 'harbor', sourceRevision: 'v2' };
  const revision = { ...source, id: 'revision', schemaVersion: 'v1' };
  const { values } = expectedExamples['harbor-maintenance-agreement.pdf']!;
  const fields = ['agreement_id', 'effective_date'];
  const row = [revision.id, revision.schemaVersion, JSON.stringify(source), values.agreementId, values.effectiveDate];
  function verify(role: 'harbor' | 'orchard' | 'correctable', version: number, count: number, cells = row) {
    const digest = createHash('sha256').update(JSON.stringify(cells)).digest('hex');
    verifyAgreementRow(role, revision, { version, values }, count, fields, cells, digest);
  }
  verify('harbor', 0, 0);
  verify('correctable', 1, 1);
  assert.throws(() => verify('harbor', 1, 1), /automatic_delivery/);
  assert.throws(() => verify('orchard', 0, 1), /automatic_delivery/);
  assert.throws(() => verify('correctable', 1, 1, row.with(4, values.signatureDate)), /reviewed_values/);
  assert.throws(() => verify('harbor', 0, 0, row.with(3, values.customer)), /reviewed_values/);
});

test('reports_quality_from_labeled_documents', async t => {
  await testDatabaseDrivers(t, async (directory, env, driver) => {
    const fixture = createDemoProvider((marker, result) => {
      const { values, evidence } = result;
      if (marker === 'HMS-2048') {
        return {
          ...result,
          values: { ...values, agreementId: ' hms-2048 ', effectiveDate: null },
          usage: { pages: 1, credits: 0 },
        };
      }
      if (marker === 'OSC-7165') {
        return {
          ...result,
          values: { ...values, expirationDate: '2026-7-6', recurringAmount: '780.510' },
          evidence: {
            ...evidence,
            '/expirationDate': [{ page: 2, originalPage: 1 }],
            '/signatureDate': [{ page: 1 }],
          },
          usage: { pages: 2 },
        };
      }
      if (marker === 'SFA-3094') return { ...result, values: { ...values, recurringAmount: '1125.02' } };

      const [clamps, gaskets] = values.items as readonly JsonObject[];
      return {
        ...result,
        values: {
          ...values,
          items: [{ ...gaskets, sku: ' sg-210 ' }, clamps],
          shipping: '0.001',
          total: '24.926',
          tax: '0.000',
        },
        evidence: Object.fromEntries(
          Object.entries(evidence).map(([path, citations]) => [
            path.replace(/^\/items\/([01])\//, (_, index: string) => `/items/${1 - Number(index)}/`),
            citations,
          ]),
        ),
      };
    });

    const result = await runDemo(directory, env, fixture);
    assert.equal(result.storage, driver);
    assert.deepEqual(result.quality, {
      deterministic: {
        documents: 4,
        profiles: { agreements: 3, 'purchase-orders': 1 },
        fieldValues: {
          identifiers: { compared: 6, matched: 6 },
          dates: { compared: 9, matched: 8 },
          decimals: { compared: 11, matched: 7 },
          other: { compared: 20, matched: 20 },
        },
        sourcePages: { compared: 46, matched: 45 },
        orderItems: { labeled: 2, matched: 2, missing: 0, unexpected: 0, duplicate: 0, unkeyed: 0 },
        missingFields: {
          truePositive: 1,
          falsePositive: 1,
          falseNegative: 1,
          trueNegative: 43,
          precision: 0.5,
          recall: 0.5,
        },
        reviewRouting: {
          truePositive: 1,
          falsePositive: 2,
          falseNegative: 0,
          trueNegative: 1,
          precision: 1 / 3,
          recall: 1,
        },
        measurements: {
          pages: { observed: 2, unavailable: 2, total: 3 },
          credits: { observed: 1, unavailable: 3, total: 0 },
          extractionDurationMs: { observed: 0, unavailable: 4, total: null },
        },
      },
      observedProviderQuality: { status: 'pending', documents: 0 },
    });
    const harbor = result.originals.find(record => record.revision.fileId === 'harbor-maintenance-agreement.pdf');
    assert.ok(harbor);
    assert.equal(harbor.attempt.values?.effectiveDate, null);
    assert.equal(harbor.attempt.evidence?.['/effectiveDate'].length, 1);
    assert.equal(harbor.revision.status, 'review');
    assert.equal(harbor.receipt, undefined);

    const summit = result.originals.find(record => record.revision.fileId === 'summit-scan.png');
    assert.ok(summit);
    assert.equal(summit.attempt.evidence?.['/effectiveDate'].length, 2);
    assert.equal(summit.revision.status, 'review');
    assert.equal(summit.receipt, undefined);
    assert.deepEqual(
      summit.issues.map(issue => issue.code),
      ['effective_date_ambiguous'],
    );

    const orderRecord = result.originals.find(record => record.revision.pipelineId === 'purchase-orders');
    assert.ok(orderRecord);
    assert.equal(orderRecord.receipt?.status, 'confirmed');
    assert.equal(orderRecord.receipt.destinationId, 'order-archive');
    assert.equal(orderRecord.receipt.attempts, 1);
    assert.equal(orderRecord.receipt.destinationReference, `${orderRecord.revision.id}/document.json`);
    const exported = JSON.parse(
      await readFile(join(directory, 'exports', orderRecord.receipt.destinationReference), 'utf8'),
    );
    assert.deepEqual(exported.values, orderRecord.attempt.values);

    const agreement = result.pipelines.get('agreements')!;
    const order = result.pipelines.get('purchase-orders')!;
    assert.notEqual(agreement.destination.id, order.destination.id);
    for (const [key, profile] of [
      ['agreements', agreement],
      ['orders', order],
    ] as const) {
      const configuration = createDemoConfiguration({ [key]: profile });
      const registered = registerPipelines(configuration);
      assert.deepEqual([...registered.keys()], [profile.id]);
      assert.equal(registered.get(profile.id)?.source, profile.source);
      assert.equal(registered.get(profile.id)?.destination, profile.destination);
    }
  });
});
