/**
 * B-641 — an API error must never be rendered as "not found" / "no shops" (same rule as B-638 for search_product).
 *
 * Fixture API replies only — no network. Run: npm run test:b641
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NextRequest } from 'next/server';
import { handle, __b519SetRefetchWaitMsForTest } from '../app/lib/mcpServer';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const PROFILES: Opts[] = [{ feedOnly: false }, { feedOnly: true, renderProfile: 'openai' }];
const EAN = '4524667749493';
type Reply = [number, unknown];

/** Calls one tool; the API answers with `replies` in order (the last one repeats). */
async function call(name: string, args: Record<string, unknown>, replies: Reply[], opts: Opts) {
  const orig = { fetch: globalThis.fetch, info: console.info, warn: console.warn };
  console.info = () => {}; console.warn = () => {};
  let n = 0;
  globalThis.fetch = (async () => {
    const [status, body] = replies[Math.min(n++, replies.length - 1)]!;
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    const res = await handle(new Request('http://b641.test/mcp', {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }) as unknown as NextRequest, opts);
    const raw = await res.text();
    const line = raw.split('\n').find(l => l.startsWith('data: ')) ?? raw;
    const r = JSON.parse(line.replace(/^data: /, '')).result as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: r.isError ?? false, fetches: n };
  } finally { globalThis.fetch = orig.fetch; console.info = orig.info; console.warn = orig.warn; }
}

const FAILURES: Reply[] = [
  [400, { error: 'EAN must be numeric digits only' }],
  [429, { error: 'rate_limited', retry_after_seconds: 30 }],
  [500, { error: 'Database query failed' }],
  [500, {}],
  [200, { error: 'something' }],
];
const API_TEXT = /EAN must be|rate_limited|Database query failed|Optimization failed|boom/;
const NOT_FOUND = /No results found|No shops found|may not be carried|may not be available|nicht gefunden|keine Shops/i;

const TOOLS: Array<[string, Record<string, unknown>]> = [
  ['get_best_price', { ean: EAN }],
  ['find_alternatives_for_product', { ean: EAN }],
  ['optimize_cart', { eans: [EAN] }],
  ['get_shop_info', {}],
];

for (const [tool, args] of TOOLS) {
  test(`${tool}: 400 / 429 / 500 / body with \`error\` → isError, own text, never "not found"`, async () => {
    for (const opts of PROFILES) {
      for (const [status, body] of FAILURES) {
        // optimize_cart reports its own outcomes in `success` / `error`; a 200 failure needs success:false
        const reply: Reply = tool === 'optimize_cart' ? [status === 200 ? 500 : status, body] : [status, body];
        const r = await call(tool, args, [reply], opts);
        const label = `${opts.renderProfile ?? 'claude'} ${status} ${JSON.stringify(body)}: ${r.text}`;
        assert.equal(r.isError, true, label);
        assert.ok(!NOT_FOUND.test(r.text), label);
        assert.ok(!API_TEXT.test(r.text), `API text passed through — ${label}`);
        assert.ok(r.text.includes('does NOT mean'), label);
      }
    }
  });
}

test('a real empty result stays as before', async () => {
  const empty: Reply = [200, { results: [], total: 0 }];
  for (const opts of PROFILES) {
    const best = await call('get_best_price', { ean: EAN }, [empty], opts);
    assert.equal(best.isError, false);
    assert.ok(best.text.includes(`No results found for EAN ${EAN} in DE. The product may not be carried by any supported shop.`));
    const alt = await call('find_alternatives_for_product', { ean: EAN }, [empty], opts);
    assert.equal(alt.isError, false);
    assert.ok(alt.text.includes(`No shops found carrying EAN ${EAN} in DE.`));
  }
});

test('optimize_cart: the known 422 outcomes are unchanged', async () => {
  const r = await call('optimize_cart', { eans: [EAN] }, [[422, { success: false, error: 'not_available', not_available_eans: [EAN], result: null }]], PROFILES[0]!);
  assert.ok(r.text.includes('in keinem der unterstützten Shops verfügbar'));
});

test('a failing re-fetch after a stale price keeps the first result', async () => {
  __b519SetRefetchWaitMsForTest(1);
  const stale: Reply = [200, { results: [{ shop: 'BOC24', shop_id: 'boc24', ean: EAN, product_name: 'Kassette', brand: null, price: 10, in_stock: true, price_as_of: '2026-01-01T00:00:00Z' }] }];
  try {
    for (const tool of ['get_best_price', 'find_alternatives_for_product']) {
      for (const opts of PROFILES) {
        const r = await call(tool, { ean: EAN }, [stale, [500, { error: 'Database query failed' }]], opts);
        assert.equal(r.isError, false, r.text);
        assert.ok(r.text.includes('Kassette'), r.text);
        assert.equal(r.fetches, 2);
      }
    }
  } finally { __b519SetRefetchWaitMsForTest(3000); }
});
