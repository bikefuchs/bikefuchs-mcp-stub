/**
 * B-649 — get_shipping_breakdown never answers with a JavaScript error text; an unknown shop (API 404)
 * has its own text, every other failure is "could not be run".
 *
 * Fixture API replies only — no network. Run: npm run test:b649
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NextRequest } from 'next/server';
import { handle } from '../app/lib/mcpServer';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const PROFILES: Opts[] = [{ feedOnly: false }, { feedOnly: true, renderProfile: 'openai' }];
/** [status, JSON body], a raw non-JSON answer, or a transport error. */
type Reply = [number, unknown] | { html: number } | { throws: string };

async function call(reply: Reply, opts: Opts) {
  const orig = { fetch: globalThis.fetch, info: console.info, warn: console.warn, error: console.error };
  console.info = () => {}; console.warn = () => {}; console.error = () => {};
  globalThis.fetch = (async () => {
    if ('throws' in reply) throw new TypeError(reply.throws);
    if ('html' in reply) return new Response('<html>boom</html>', { status: reply.html, headers: { 'Content-Type': 'text/html' } });
    return new Response(JSON.stringify(reply[1]), { status: reply[0], headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    const res = await handle(new Request('http://b649.test/mcp', {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_shipping_breakdown', arguments: { shop: 'rosebikes', country: 'DE', cart_value: 40 } } }),
    }) as unknown as NextRequest, opts);
    const raw = await res.text();
    const line = raw.split('\n').find(l => l.startsWith('data: ')) ?? raw;
    const r = JSON.parse(line.replace(/^data: /, '')).result as { content: Array<{ text: string }>; isError?: boolean; structuredContent?: Record<string, unknown> };
    return { text: r.content[0]!.text, isError: r.isError ?? false, structured: r.structuredContent };
  } finally { globalThis.fetch = orig.fetch; console.info = orig.info; console.warn = orig.warn; console.error = orig.error; }
}

const LEAK = /not iterable|TypeError|Cannot read|undefined|NaN|is not a function|Unexpected|Request failed|fetch failed|boom|Shop not found|EAN must be|rate_limited|Database query failed|something|not supported/i;

const FAILURES: Reply[] = [
  [400, { error: 'EAN must be numeric digits only' }],
  [429, { error: 'rate_limited', retry_after_seconds: 30 }],
  [500, { error: 'Database query failed' }],
  [500, {}],
  [200, { error: 'something' }],
  [200, {}],
  [200, null],
  [200, { shop: 'Rose Bikes', country: 'DE', cart_value: 40, shipping_cost: 4.95, is_free: false, free_shipping_threshold: null, tiers: [null] }],
  { html: 404 },
  { html: 502 },
  { throws: 'fetch failed' },
];

test('API failures → isError, "could not be run", no JavaScript or API text', async () => {
  for (const opts of PROFILES) {
    for (const reply of FAILURES) {
      const r = await call(reply, opts);
      const label = `${opts.renderProfile ?? 'claude'} ${JSON.stringify(reply)}: ${r.text}`;
      assert.equal(r.isError, true, label);
      assert.ok(!LEAK.test(r.text), label);
      assert.ok(r.text.includes('could not be run'), label);
      assert.ok(r.text.includes('does NOT mean'), label);
    }
  }
});

test('404 (unknown shop) → own text', async () => {
  for (const opts of PROFILES) {
    const r = await call([404, { error: 'Shop not found' }], opts);
    assert.equal(r.isError, true, r.text);
    assert.ok(r.text.includes('No shipping data for the shop "rosebikes"'), r.text);
    assert.ok(!LEAK.test(r.text), r.text);
    assert.ok(!r.text.includes('could not be run'), r.text);
  }
});

test('a good answer is rendered as before', async () => {
  const ok: Reply = [200, { shop: 'Rose Bikes', country: 'DE', cart_value: 40, shipping_cost: 4.95, is_free: false, free_shipping_threshold: null, tiers: [{ min_order_value: 0, shipping_cost: 4.95 }] }];
  for (const opts of PROFILES) {
    const r = await call(ok, opts);
    assert.equal(r.isError, false, r.text);
    assert.ok(r.text.includes('**Shipping tiers (DE):**'), r.text);
    assert.equal(r.structured?.shipping_cost, 4.95);
  }
});
