import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { JsonObject } from '../src/core/contracts.ts';
import { evaluateDemoRecord } from '../src/config/demo.ts';
import { runDemo } from '../scripts/demo.ts';
import { testDatabaseDrivers } from './fixtures/database.ts';
import { expectedDuplicate, expectedExamples } from './fixtures/demo/expected.ts';

process.env.MASTRA_TELEMETRY_DISABLED = '1';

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
    const cases = [
      [{ total: '24.924' }, [['order_total_mismatch', '/total']]],
      [{ total: '24.9250' }, [['invalid_currency_precision', '/total']]],
      [{ totalBasis: 'including-tax' }, [['required_charge_unknown', '/total']]],
      [{ shipping: null }, [['required_charge_unknown', '/total']]],
      [
        { items: [clamps, { ...gaskets, lineTotal: '0.551' }] },
        [
          ['line_total_mismatch', '/items/1/lineTotal'],
          ['subtotal_mismatch', '/subtotal'],
        ],
      ],
    ] as const;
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
