/**
 * B-651 — no tool answers with a JavaScript / zod / API error text; the openai refusal for BIKE24 /
 * Bike-Discount never says "not a supported shop".
 *
 * Fixture API replies only — no network. Run: npm run test:b651
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NextRequest } from 'next/server';
import { handle } from '../app/lib/mcpServer';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const CLAUDE: Opts = { feedOnly: false };
const OPENAI: Opts = { feedOnly: true, renderProfile: 'openai' };
const EAN = '4524667749493';
/** JSON body (status 200), or a transport error. */
type Reply = { json: unknown } | { throws: string };

async function call(name: string, args: Record<string, unknown>, reply: Reply, opts: Opts) {
  const orig = { fetch: globalThis.fetch, info: console.info, warn: console.warn, error: console.error };
  const logged: string[] = [];
  console.info = () => {}; console.warn = () => {}; console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches++;
    if ('throws' in reply) throw new TypeError(reply.throws);
    return new Response(JSON.stringify(reply.json), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    const res = await handle(new Request('http://b651.test/mcp', {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }) as unknown as NextRequest, opts);
    const raw = await res.text();
    const line = raw.split('\n').find(l => l.startsWith('data: ')) ?? raw;
    const r = JSON.parse(line.replace(/^data: /, '')).result as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: r.isError ?? false, logged, fetches };
  } finally { globalThis.fetch = orig.fetch; console.info = orig.info; console.warn = orig.warn; console.error = orig.error; }
}

const LEAK = /not iterable|TypeError|Cannot read|undefined|NaN|is not a function|Unexpected|Request failed|fetch failed|validation|MCP error|invalid_type|Expected|supported shop\.|not a supported/i;

const TOOLS: Array<{ name: string; args: Record<string, unknown>; expected: RegExp; odd: unknown[] }> = [
  {
    name: 'search_product', args: { q: 'kette' }, expected: /The search could not be run/,
    odd: [null, { results: {} }, { results: [null] }, { results: [{ product_name: 'x', shop: 'BOC24', shop_id: 'boc24', price: 'teuer', in_stock: true, ean: EAN, product_url: 'https://x.test/p' }] }],
  },
  {
    name: 'get_best_price', args: { ean: EAN }, expected: /The price lookup could not be run/,
    odd: [null, { results: {} }, { results: [null] }, { results: [{ shop: 'BOC24', shop_id: 'boc24', price: 'teuer', in_stock: true }] }],
  },
  {
    name: 'find_alternatives_for_product', args: { ean: EAN }, expected: /The price lookup could not be run/,
    odd: [null, { results: {} }, { results: [null] }, { results: [{ shop: 'BOC24', shop_id: 'boc24', price: 'teuer', in_stock: true }] }],
  },
  {
    name: 'optimize_cart', args: { eans: [EAN] }, expected: /Could not optimize cart: The cart calculation could not be run/,
    odd: [null, { success: true, result: {} }, { success: true, result: { orders: [null] } }, { success: true, result: { orders: [], totalCost: 'x', totalShipping: 0, savings: null } }, { success: false, error: 'missing_prices', missing_eans: 'abc' }],
  },
  {
    name: 'get_shop_info', args: {}, expected: /The shop overview could not be loaded/,
    odd: [null, { shops: { BOC24: { DE: null } } }, { shops: { BOC24: { DE: { tiers: {}, free_shipping_threshold: null } } } }],
  },
  {
    name: 'resolve_product', args: { url: 'https://www.rosebikes.de/p/x-1' }, expected: /Diese URL konnte ich gerade nicht auslesen/,
    odd: [null, { product_name: 'x', shop: 'BOC24', shop_id: 'boc24', price: 'teuer', in_stock: true }, { status: 'pick_variant', options: [null] }],
  },
];

for (const tool of TOOLS) {
  test(`${tool.name}: odd answers and transport errors → fixed text, detail only in the log`, async () => {
    for (const opts of [CLAUDE, OPENAI]) {
      const replies: Reply[] = [...tool.odd.map(json => ({ json })), { throws: 'fetch failed' }];
      for (const reply of replies) {
        const r = await call(tool.name, tool.args, reply, opts);
        const label = `${opts.renderProfile ?? 'claude'} ${JSON.stringify(reply)}: ${r.text}`;
        assert.equal(r.isError, true, label);
        assert.match(r.text, tool.expected, label);
        assert.ok(!LEAK.test(r.text), label);
        assert.ok(r.logged.some(l => l.includes('[MCP]')), label);
      }
    }
  });
}

test('openai: BIKE24 / Bike-Discount shipping → "not compared in this app", no API call', async () => {
  for (const shop of ['bike24', 'BIKE24', 'Bike-Discount']) {
    const r = await call('get_shipping_breakdown', { shop, country: 'DE', cart_value: 40 }, { json: {} }, OPENAI);
    assert.equal(r.isError, true, r.text);
    assert.ok(r.text.startsWith(`The shop "${shop}" is not compared in this app.`), r.text);
    assert.ok(!/supported|feed|scrap/i.test(r.text), r.text);
    assert.equal(r.fetches, 0);
  }
});

test('openai: a resolved BIKE24 / Bike-Discount product → "not compared in this app"', async () => {
  for (const shop_id of ['bike24', 'bike-discount']) {
    const r = await call('resolve_product', { url: 'https://www.bike24.de/p2462871.html' }, { json: { product_name: 'x', shop: shop_id, shop_id, price: 1, in_stock: true } }, OPENAI);
    assert.equal(r.isError, true, r.text);
    assert.ok(r.text.startsWith('Could not resolve product: this shop is not compared in this app.'), r.text);
    assert.ok(!/supported|feed|scrap/i.test(r.text), r.text);
  }
});
