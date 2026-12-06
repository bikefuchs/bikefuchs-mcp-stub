/**
 * BC live-only — per-shop warm wait. The main app (flag ON) sends `retry_after_seconds`; the stub puts that
 * number + the pending shop's name into BOTH `content` and `structuredContent.refresh_required`, on both
 * profiles. No field (flag OFF / older API) ⇒ the legacy 25 s text, byte-identical.
 *
 * Run: node --import tsx --test test/bc-live-wait.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NextRequest } from 'next/server';
import { handle } from '../app/lib/mcpServer';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const EAN = '4550170444303';
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const PROFILES: Array<[string, Opts]> = [['/mcp', { feedOnly: false }], ['/mcp/openai', { feedOnly: true, renderProfile: 'openai' }]];

const row = { shop: 'BOC24', shop_id: 'boc24', ean: EAN, product_name: 'Shimano SLX', brand: null, price: 114.95, in_stock: true, purchase_url: null, product_url: null, affiliate_link: null, image_url: null };
const api = (pending: string[], extra: Record<string, unknown> = {}) => ({
  ean: EAN, total: 1, results: [row],
  shop_states: [{ shop: 'BOC24', shop_id: 'boc24', state: 'in_stock', price: 114.95, ean: EAN, product_url: null, purchase_url: null }],
  not_found_shops: [], pending_shops: pending, ...extra,
});

async function call(payload: unknown, tool: string, opts: Opts) {
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  try {
    const res = await handle(new Request('http://bc.test/mcp', { method: 'POST', headers: HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: { ean: EAN, country: 'DE' } } }) }) as unknown as NextRequest, opts);
    const t = await res.text();
    const j = JSON.parse((t.split('\n').find((l) => l.startsWith('data: ')) ?? t).replace(/^data: /, ''));
    return { text: j.result.content[0].text as string, sc: (j.result.structuredContent ?? {}) as Record<string, any> };
  } finally { globalThis.fetch = orig; }
}

for (const [label, opts] of PROFILES) {
  for (const tool of ['get_best_price', 'find_alternatives_for_product']) {
    test(`${label} ${tool}: bc pending + retry 5 → "about 5 seconds", names bike-components, content AND structuredContent`, async () => {
      const { text, sc } = await call(api(['bike-components'], { retry_after_seconds: 5 }), tool, opts);
      assert.match(text, /in about 5 seconds/);
      assert.match(text, /Still waiting for: .*bike-components/i);
      assert.equal(sc.refresh_required?.retry_after_seconds, 5);
      assert.match(sc.refresh_required?.instruction ?? '', /in about 5 seconds/);
      assert.match(sc.refresh_required?.instruction ?? '', /bike-components/i);
      assert.ok(!/25 seconds/.test(text));
    });
    test(`${label} ${tool}: no retry field → legacy 25 s text, no shop naming`, async () => {
      const { text, sc } = await call(api(['bike-components']), tool, opts);
      assert.match(text, /in about 25 seconds/);
      assert.ok(!/Still waiting for/.test(text));
      assert.equal(sc.refresh_required?.retry_after_seconds, 25);
    });
    test(`${label} ${tool}: out-of-range / bad retry value is ignored (25 s)`, async () => {
      for (const bad of [0, -3, 500, 'x', null]) {
        const { text } = await call(api(['bike-components'], { retry_after_seconds: bad }), tool, opts);
        assert.match(text, /in about 25 seconds/);
      }
    });
  }
}

test('/mcp: BIKE24 pending (long) keeps 25 s; both pending names listed', async () => {
  const { text, sc } = await call(api(['BIKE24', 'bike-components'], { retry_after_seconds: 25 }), 'get_best_price', { feedOnly: false });
  assert.match(text, /in about 25 seconds/);
  assert.match(text, /BIKE24/);
  assert.equal(sc.refresh_required?.retry_after_seconds, 25);
});

test('/mcp/openai: hidden scraping shop is never named even if the API lists it as pending', async () => {
  const { text, sc } = await call(api(['BIKE24', 'bike-components'], { retry_after_seconds: 5 }), 'get_best_price', PROFILES[1]![1]);
  assert.ok(!/BIKE24|bike24/i.test(text), 'text');
  assert.ok(!/BIKE24|bike24/i.test(JSON.stringify(sc)), 'structuredContent');
});
