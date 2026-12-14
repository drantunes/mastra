#!/usr/bin/env node
// Capture the bounded operator API as JSON (summary) or NDJSON (one collection).
import { once } from 'node:events';

const [address, collection] = process.argv.slice(2);
if (!address) throw new Error('Usage: node scripts/observability-diagnostics.mjs <connection-url> [collection]');
const base = new URL(address);
if (
  !['http:', 'https:'].includes(base.protocol) ||
  base.username ||
  base.password ||
  !/\/observability\/connections\/[^/]+\/?$/.test(base.pathname)
)
  throw new Error('Supply an HTTP connection diagnostic URL without credentials');
base.search = '';
base.hash = '';
base.pathname = base.pathname.replace(/\/$/, '');
const headers = process.env.OBSERVABILITY_ADMIN_COOKIE ? { cookie: process.env.OBSERVABILITY_ADMIN_COOKIE } : {};
async function read(url) {
  const response = await fetch(url, { headers, redirect: 'error' });
  if (!response.ok) throw new Error(`Diagnostic request failed (${response.status})`);
  return response.json();
}
const summary = await read(base);
if (!collection) process.stdout.write(JSON.stringify(summary) + '\n');
else {
  if (!summary.collections?.includes(collection)) throw new Error('Unknown diagnostic collection');
  const seen = new Set();
  let cursor;
  do {
    const url = new URL(base);
    url.pathname += `/collections/${encodeURIComponent(collection)}`;
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);
    const page = await read(url);
    if (!Array.isArray(page.rows) || page.rows.length > 100) throw new Error('Invalid diagnostic page');
    for (const row of page.rows) {
      if (!process.stdout.write(JSON.stringify(row) + '\n')) await once(process.stdout, 'drain');
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('Repeated diagnostic cursor');
    if (cursor) seen.add(cursor);
  } while (cursor);
}
