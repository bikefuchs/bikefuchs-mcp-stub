/**
 * B-638 — an API error must never be rendered by search_product as "No products found".
 *
 * Fixture API replies only — no network. Run: npm run test:b638
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NextRequest } from 'next/server';
import { handle } from '../app/lib/mcpServer';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const PROFILES: Opts[] = [{ feedOnly: false }, { feedOnly: true, renderProfile: 'openai' }];

async function search(status: number, body: unknown, args: Record<string, unknown>, opts: Opts) {
  const orig = { fetch: globalThis.fetch, info: console.info, warn: console.warn };
  console.info = () => {}; console.warn = () => {};
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  try {
    const res = await handle(new Request('http://b638.test/mcp', {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_product', arguments: { q: 'kassette', ...args } } }),
    }) as unknown as NextRequest, opts);
    const raw = await res.text();
    const line = raw.split('\n').find(l => l.startsWith('data: ')) ?? raw;
    const r = JSON.parse(line.replace(/^data: /, '')).result as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: r.isError ?? false };
  } finally { globalThis.fetch = orig.fetch; console.info = orig.info; console.warn = orig.warn; }
}

test('400 / 429 / 500 and a 200 body with `error` → isError, never "No products found"', async () => {
  const cases: Array<[number, unknown]> = [
    [400, { error: 'Invalid shop "x". Supported: boc24, bmo' }],
    [429, { error: 'Too many requests' }],
    [500, { error: 'Database query failed' }],
    [500, {}],
    [200, { error: 'something' }],
  ];
  for (const opts of PROFILES) {
    for (const [status, body] of cases) {
      const r = await search(status, body, {}, opts);
      assert.equal(r.isError, true, `${status}`);
      assert.ok(!r.text.includes('No products found'), `${status}: ${r.text}`);
      assert.ok(r.text.includes('does NOT mean the product does not exist'));
      assert.ok(!/Database query failed|Too many requests|Supported:/.test(r.text), 'API error text is not passed through');
    }
  }
});

test('with a shop filter the model is told to retry without it', async () => {
  const r = await search(400, { error: 'Invalid shop' }, { shop: 'nope' }, PROFILES[0]!);
  assert.ok(r.text.includes('without "shop"'));
});

test('a real empty result stays "No products found"', async () => {
  for (const opts of PROFILES) {
    const r = await search(200, { results: [], total: 0 }, {}, opts);
    assert.equal(r.isError, false);
    assert.ok(r.text.includes('No products found for "kassette"'));
  }
});
