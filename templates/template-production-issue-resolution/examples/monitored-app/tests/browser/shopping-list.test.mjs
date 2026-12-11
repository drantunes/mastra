import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { isolatedApp, request, startApp } from '../helpers/real-app.mjs';

test('refresh after a confirmed save retries only the list read', { timeout: 120000 }, async t => {
  const app = await startApp(t, await isolatedApp(t), { DEMO_SCENARIOS_ENABLED: 'false' });
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const calls = [];
  let rejectPost = false;
  let rejectRead = true;
  await page.route('**/api/items', async route => {
    const method = route.request().method();
    calls.push(method);
    if (method === 'POST' && rejectPost) return route.fulfill({ status: 400, json: { error: 'Invalid item' } });
    if (method === 'GET' && rejectRead) return route.fulfill({ status: 503 });
    await route.continue();
  });
  await page.goto(app.base, { waitUntil: 'networkidle' });
  const name = page.getByLabel('Item', { exact: true });
  await name.fill('Tea');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const refresh = page.getByRole('button', { name: 'Refresh list' });
  await refresh.waitFor();
  assert.equal(await name.inputValue(), '');
  assert.equal(await page.getByText('Tea', { exact: true }).count(), 1);
  rejectRead = false;
  await refresh.click();
  await refresh.waitFor({ state: 'hidden' });
  assert.deepEqual(calls, ['POST', 'GET', 'GET']);
  assert.equal((await request(app, '/api/items')).body.items.length, 1);
  rejectPost = true;
  await name.fill('Coffee');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByText('Invalid item').waitFor();
  assert.equal(await name.inputValue(), 'Coffee');
});
