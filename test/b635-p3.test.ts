/**
 * B-635 phase 3 — stub: the minimum-order hint on single offers (search_product, get_best_price, find_alternatives_for_product) and the
 * not-met notice in structuredContent. The API payloads are SYNTHETIC. Run: npm run test:b635p3
 *   • an offer the main app marked with minimum_order_note shows it in `content` (both profiles); a row without the field is byte-identical
 *   • /mcp/openai: the note rides in the already declared tell_user of structuredContent (NO schema change: tools/list fingerprints stay pinned)
 *   • /mcp (claude): structuredContent stays EXACTLY as before — its outputSchema is untouched, so the hint lives in `content` only (B-468 case)
 *   • optimize_cart not-met notice: in tell_user on openai; /mcp stays content-only
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { handle } from '../app/lib/mcpServer';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const CLAUDE: Opts = { feedOnly: false };
const OPENAI: Opts = { feedOnly: true, renderProfile: 'openai' };
const NOTE = 'Mindestbestellwert 39,00 €: Dieser Artikel allein reicht nicht für eine Bestellung — der Shop liefert erst ab 39,00 € Warenwert im Warenkorb.';
const EAN = '4006381333931';

const row = (shop: string, shop_id: string, price: number, extra: Record<string, unknown> = {}) => ({
  shop, shop_id, ean: EAN, product_name: 'Helm X', brand: 'X', price, in_stock: true,
  purchase_url: null, product_url: `https://x.test/${shop_id}`, affiliate_link: null, image_url: null, ...extra,
});

async function call(name: string, args: Record<string, unknown>, api: unknown, opts: Opts) {
  const origFetch = globalThis.fetch; const origInfo = console.info; console.info = () => {};
  globalThis.fetch = (async () => new Response(JSON.stringify(api), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  try {
    const res = await handle(new Request('http://b635p3.test/mcp', { method: 'POST', headers: HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }) as any, opts);
    const text = await res.text();
    const line = text.split('\n').find(l => l.startsWith('data: ')) ?? text;
    const out = JSON.parse(line.replace(/^data: /, '')).result as { content: Array<{ text: string }>; structuredContent?: any; isError?: boolean };
    return { text: out.content[0]!.text.replace(/[\u00a0\u202f]/g, ' '), sc: out.structuredContent ? JSON.parse(JSON.stringify(out.structuredContent).replace(/[\u00a0\u202f]/g, ' ')) : null, isError: out.isError ?? false };
  } finally { globalThis.fetch = origFetch; console.info = origInfo; }
}

const hinted = [row('Gigasport', 'gigasport', 20, { minimum_order_note: NOTE }), row('Rose Bikes', 'rosebikes', 25)];
const plain = [row('Gigasport', 'gigasport', 45), row('Rose Bikes', 'rosebikes', 50)];
const best = (rows: unknown[]) => ({ ean: EAN, results: rows, total: rows.length, cheapest: (rows as any[])[0] });
const search = (rows: unknown[]) => ({ results: rows, total: rows.length });

for (const [label, opts] of [['claude', CLAUDE], ['openai', OPENAI]] as const) {
  test(`${label}: get_best_price prints the minimum-order note on the hinted offer only`, async () => {
    const r = await call('get_best_price', { ean: EAN, country: 'DE' }, best(hinted), opts);
    assert.equal(r.isError, false, r.text);
    assert.equal(r.text.split(NOTE).length - 1, 1, 'exactly once, on the Gigasport line');
    const gigaLine = r.text.split('\n').find(l => l.includes('Gigasport') && l.includes('Mindestbestellwert'));
    assert.ok(gigaLine, 'the note sits on the Gigasport entry');
  });
  test(`${label}: find_alternatives_for_product prints the note`, async () => {
    const r = await call('find_alternatives_for_product', { ean: EAN, country: 'DE' }, best(hinted), opts);
    assert.equal(r.isError, false, r.text);
    assert.ok(r.text.includes(NOTE));
  });
  test(`${label}: search_product prints the note`, async () => {
    const r = await call('search_product', { q: 'Helm X', country: 'DE' }, search(hinted), opts);
    assert.equal(r.isError, false, r.text);
    assert.ok(r.text.includes(NOTE));
  });
  test(`${label}: offers without the field → no note anywhere (byte-identical rows)`, async () => {
    for (const [tool, args, api] of [['get_best_price', { ean: EAN, country: 'DE' }, best(plain)], ['find_alternatives_for_product', { ean: EAN, country: 'DE' }, best(plain)], ['search_product', { q: 'Helm X', country: 'DE' }, search(plain)]] as const) {
      const r = await call(tool, args as any, api, opts);
      assert.ok(!r.text.includes('Mindestbestellwert'), `${tool}`);
      assert.ok(!JSON.stringify(r.sc).includes('minimum_order'), `${tool} structured`);
    }
  });
}

test('openai: the note rides in the ALREADY declared tell_user (no schema change); no new structured field', async () => {
  const a = await call('get_best_price', { ean: EAN, country: 'DE' }, best(hinted), OPENAI);
  const b = await call('find_alternatives_for_product', { ean: EAN, country: 'DE' }, best(hinted), OPENAI);
  const c = await call('search_product', { q: 'Helm X', country: 'DE' }, search(hinted), OPENAI);
  for (const r of [a, b, c]) {
    assert.ok(r.sc.tell_user.includes(NOTE) && r.sc.tell_user.includes('Gigasport:'), 'tell_user carries shop + note');
    assert.ok(!JSON.stringify(r.sc).replace(r.sc.tell_user, '').includes('minimum_order'), 'no undeclared field');
  }
  const plainRes = await call('get_best_price', { ean: EAN, country: 'DE' }, best(plain), OPENAI);
  assert.ok(!plainRes.sc.tell_user.includes('Mindestbestellwert'), 'tell_user unchanged without a hinted row');
});

test('claude (/mcp): structuredContent carries NO minimum field — outputSchema untouched (B-468 case); content has the note', async () => {
  for (const [tool, args, api] of [['get_best_price', { ean: EAN, country: 'DE' }, best(hinted)], ['find_alternatives_for_product', { ean: EAN, country: 'DE' }, best(hinted)], ['search_product', { q: 'Helm X', country: 'DE' }, search(hinted)]] as const) {
    const r = await call(tool, args as any, api, CLAUDE);
    assert.ok(r.text.includes(NOTE), `${tool} content`);
    assert.ok(!JSON.stringify(r.sc).includes('Mindestbestellwert') && !JSON.stringify(r.sc).includes('minimum_order'), `${tool} structured`);
  }
});

const fx = (f: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/b538', f), 'utf8'));
function notMetApi(fixture: string) {
  const a = fx(fixture); delete a.guaranteeApplied; delete a.quantities;
  a.result.orders = [{ shopName: 'Gigasport', subtotal: 20, shippingCost: 3.95, total: 23.95, products: [{ productName: 'Teil', shopName: 'Gigasport', price: 20, url: 'https://x.test/1', inStock: true, ean: EAN }], minimumOrder: { minimum: 39, shortfall: 19 } }];
  a.result.singleShopOption = null; a.result.savings = null; a.result.savingsPercent = null; a.result.totalCost = 23.95; a.result.totalShipping = 3.95;
  a.result.minimumOrderNotMet = [{ shopName: 'Gigasport', minimum: 39, subtotal: 20, shortfall: 19 }];
  return a;
}
test('optimize_cart not-met notice: in content (both); in structuredContent.tell_user on openai; claude structuredContent untouched', async () => {
  const o = await call('optimize_cart', { eans: [EAN], country: 'DE' }, notMetApi('api-optimize-korbE_openai.json'), OPENAI);
  assert.equal(o.isError, false, o.text);
  assert.match(o.sc.tell_user, /Mindestbestellwert nicht erreicht — Gigasport liefert erst ab 39,00 € Warenwert \(im Warenkorb: 20,00 €, es fehlen noch 19,00 €\)/);
  assert.ok(!('minimum_order_notice' in o.sc), 'no new structured field');
  assert.ok(o.text.includes('Mindestbestellwert nicht erreicht'));
  const c = await call('optimize_cart', { eans: [EAN], country: 'DE' }, notMetApi('api-optimize-korbE.json'), CLAUDE);
  assert.ok(c.text.includes('Mindestbestellwert nicht erreicht'));
  assert.ok(!JSON.stringify(c.sc).includes('Mindestbestellwert') && !JSON.stringify(c.sc).includes('minimum_order'), 'claude structuredContent untouched');
});
