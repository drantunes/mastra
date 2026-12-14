const assert = require('node:assert/strict');
const { existsSync, writeFileSync } = require('node:fs');
const { setTimeout } = require('node:timers/promises');
const { test } = require('node:test');
test('checkout accepts quantity one', async () => {
  const latch = process.env.FIXTURE_REVIEW_LATCH;
  if (latch) {
    writeFileSync(latch + '.started', '');
    for (let tries = 0; tries < 600 && !existsSync(latch + '.release'); tries++) await setTimeout(50);
    assert.ok(existsSync(latch + '.release'));
  }
  assert.equal(require('./checkout.cjs')(1), true);
  assert.notEqual(process.env.FIXTURE_FAIL_REVIEW, '1');
});
