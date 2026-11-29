/**
 * B-576 — merged repeated EANs (main app B-574) must show their quantity in optimize_cart.
 *
 * Both response shapes, built by mutating the real B-538 Korb-E fixture (SYNTHETIC reconstruction of the measured
 * B-574 preview payload: AT, eans [4550170818104, 4550170327385, 4550170327385], one Maciag order):
 *   NEW  — ONE row per EAN, price = unit × qty, top-level quantities {"4550170327385": 2},
 *          claimedLines qty/claimedQty 2, guaranteeOwnPrice 39.90 / matchedPrice 29.62 (TOTALS for qty 2).
 *   OLD  — N rows (the repeated EAN twice, unit price), no quantities field.
 * Run: npm run test:b576
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { NextRequest } from 'next/server';
import { handle } from '../app/lib/mcpServer';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const PROFILES: Array<{ name: 'claude' | 'openai'; opts: Opts }> = [
  { name: 'claude', opts: { feedOnly: false } },
  { name: 'openai', opts: { feedOnly: true, renderProfile: 'openai' } },
];
const fx = (f: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/b538', f), 'utf8'));
const A = '4550170818104', N = '4550170327385';
const EANS = [A, N, N];
const N_NAME = 'Shimano XTR/XT/SLX N03A & N04C DISC-BELÄGE';
const urlA = 'https://maciag.test/p/4550170818104', urlN = 'https://maciag.test/p/4550170327385';

async function optimize(api: unknown, opts: Opts) {
  const origFetch = globalThis.fetch;
  const origInfo = console.info;
  console.info = () => {};
  globalThis.fetch = (async () => new Response(JSON.stringify(api), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  try {
    const res = await handle(
      new Request('http://b576.test/mcp', { method: 'POST', headers: HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'optimize_cart', arguments: { eans: EANS, country: 'AT' } } }) }) as unknown as NextRequest,
      opts,
    );
    const text = await res.text();
    const line = text.split('\n').find(l => l.startsWith('data: ')) ?? text;
    const out = JSON.parse(line.replace(/^data: /, '')).result as { content: Array<{ text: string }>; structuredContent?: Record<string, any>; isError?: boolean };
    return { text: out.content[0]!.text.replace(/ /g, ' '), sc: out.structuredContent ?? null, isError: out.isError ?? false };
  } finally { globalThis.fetch = origFetch; console.info = origInfo; }
}

const prod = (name: string, price: number, url: string, ean: string, shop = 'Maciag Offroad') => ({ productName: name, shopName: shop, price, url, inStock: true, ean });
function claimed(ean: string, url: string, name: string, qty: number, own: number, matched: number) {
  const base = fx('api-optimize-korbE.json').guaranteeApplied.claimedLines[0];
  return { ...base, ean, productName: name, guaranteeShopUrl: url, qty, claimedQty: qty, guaranteeOwnPrice: own, matchedPrice: matched, competitorShop: 'Bike-Discount', competitorPrice: matched, competitorShipping: 0, competitorShopSlug: 'bike-discount' };
}
const claimLine = (ean: string, url: string, price: string) => ({ ean, guaranteeShopUrl: url, text: `per Bestpreisgarantie anfragen · günstiger bei Bike-Discount: ${price}`, competitorShippingShown: null });

/** shape 'new' = merged row + quantities; 'old' = N rows, no quantities. profile picks the fixture the API variant of which the stub profile validates. */
function api(shape: 'new' | 'old', profile: 'claude' | 'openai') {
  const a = fx(profile === 'openai' ? 'api-optimize-korbE_openai.json' : 'api-optimize-korbE.json');
  const g = a.guaranteeApplied;
  g.shippingAdjustment = 0;
  g.display.shippingAdjustmentLine = null;
  if (shape === 'new') {
    g.claimedLines = [claimed(A, urlA, 'Artikel A', 1, 49.95, 35.99), claimed(N, urlN, N_NAME, 2, 39.9, 29.62)];
    g.display.claimLines = [claimLine(A, urlA, '35,99 €'), claimLine(N, urlN, '29,62 €')];
    a.result.orders = [{ shopName: 'Maciag Offroad', subtotal: 65.61, shippingCost: 6.95, total: 72.56, products: [prod('Artikel A', 35.99, urlA, A), prod(N_NAME, 29.62, urlN, N)] }];
    a.quantities = { [N]: 2 };
  } else {
    g.claimedLines = [claimed(A, urlA, 'Artikel A', 1, 49.95, 35.99), claimed(N, urlN, N_NAME, 1, 19.95, 14.81)];
    g.display.claimLines = [claimLine(A, urlA, '35,99 €'), claimLine(N, urlN, '14,81 €')];
    a.result.orders = [{ shopName: 'Maciag Offroad', subtotal: 65.61, shippingCost: 6.95, total: 72.56, products: [prod('Artikel A', 35.99, urlA, A), prod(N_NAME, 14.81, urlN, N), prod(N_NAME, 14.81, urlN, N)] }];
    delete a.quantities;
  }
  a.result.totalCost = 72.56;
  a.result.totalShipping = 6.95;
  a.result.singleShopOption = null;
  a.result.savings = null;
  a.result.savingsPercent = null;
  return a;
}

/** A plain (no guarantee) BIKE24 cart with a merged row. */
function plainApi(price: number, quantities: Record<string, number> | undefined, rows = 1) {
  const a = fx('api-optimize-korbE_plain.json');
  const items = Array.from({ length: rows }, () => prod('Plain Artikel', price, 'https://bike24.test/p', N, 'BIKE24'));
  a.result.orders = [{ shopName: 'BIKE24', subtotal: price * rows, shippingCost: 4.99, total: price * rows + 4.99, products: items }];
  a.result.totalCost = price * rows + 4.99;
  a.result.totalShipping = 4.99;
  a.result.singleShopOption = null;
  a.result.savings = null;
  a.result.savingsPercent = null;
  if (quantities) a.quantities = quantities; else delete a.quantities;
  return a;
}
const bullets = (t: string) => t.split('\n').filter(l => /^ {2}- /.test(l));
const direct = (t: string) => t.split('\n').filter(l => /^- /.test(l));

for (const p of PROFILES) {
  test(`[new] ${p.name}: merged guarantee row shows 2× and totals, verbatim target wording`, async () => {
    const r = await optimize(api('new', p.name), p.opts);
    assert.equal(r.isError, false, 'structuredContent must validate against the declared outputSchema');
    const rows = bullets(r.text);
    assert.equal(rows.length, 2, 'ONE row per EAN');
    const n = rows.find(l => l.includes(N_NAME))!;
    assert.ok(n.includes(`2× ${N_NAME} — Maciag Offroad`), n);
    assert.ok(n.endsWith('— Shoppreis 39,90 € → per Bestpreisgarantie anfragen: 29,62 €'), n);
    assert.ok(!n.includes('**'), 'requested price not bold');
    const a = rows.find(l => l.includes('Artikel A'))!;
    assert.ok(!a.includes('×') && a.endsWith('— Shoppreis 49,95 € → per Bestpreisgarantie anfragen: 35,99 €'), a);
    assert.ok(r.text.includes('**Maciag Offroad** — Artikel 65,61 € + Versand 6,95 € = 72,56 €'));
  });

  test(`[new] ${p.name}: "Direkt bestellen" list carries the quantity`, async () => {
    const r = await optimize(api('new', p.name), p.opts);
    const d = direct(r.text).filter(l => !l.includes('IMPORTANT'));
    assert.equal(d.length, 2);
    assert.ok(d.find(l => l.includes(N_NAME))!.includes(`2× ${N_NAME} — Maciag Offroad`));
    assert.ok(!d.find(l => l.includes('Artikel A'))!.includes('×'));
  });

  test(`[new] ${p.name}: structuredContent rows carry the quantity in the name (schema has no quantity field)`, async () => {
    const r = await optimize(api('new', p.name), p.opts);
    const items = r.sc!.optimization.shops_used[0].items as Array<{ name: string; ean: string; price: number }>;
    assert.equal(items.length, 2);
    assert.equal(items.find(i => i.ean === N)!.name, `2× ${N_NAME}`);
    assert.equal(items.find(i => i.ean === N)!.price, 29.62);
    assert.equal(items.find(i => i.ean === A)!.name, 'Artikel A');
    for (const i of items) assert.deepEqual(Object.keys(i).sort(), ['affiliate_url', 'ean', 'name', 'price'], 'no new keys — the schema stays as is');
  });

  test(`[old] ${p.name}: N rows, no quantities ⇒ no quantity anywhere, rows as before`, async () => {
    const r = await optimize(api('old', p.name), p.opts);
    assert.equal(r.isError, false);
    const rows = bullets(r.text);
    assert.equal(rows.length, 3);
    assert.ok(!/\d× /.test(r.text), 'no "n× " in the output');
    assert.equal(rows.filter(l => l.includes(`${N_NAME} — Maciag Offroad`) && l.endsWith('Shoppreis 19,95 € → per Bestpreisgarantie anfragen: 14,81 €')).length, 2);
    const names = (r.sc!.optimization.shops_used[0].items as Array<{ name: string }>).map(i => i.name);
    assert.deepEqual(names, ['Artikel A', N_NAME, N_NAME]);
  });

  test(`[plain] ${p.name}: merged non-guarantee row — 2×, bold row price, exact unit price note`, async () => {
    const r = await optimize(plainApi(29.62, { [N]: 2 }), p.opts);
    const row = bullets(r.text)[0]!;
    assert.ok(row.includes('2× Plain Artikel — BIKE24'), row);
    assert.ok(row.endsWith('— **29,62 €** (2 × 14,81 €)'), row);
    assert.ok(direct(r.text).some(l => l.includes('2× Plain Artikel — BIKE24')));
    // a unit price that is not exact to the cent is not printed
    const odd = bullets((await optimize(plainApi(29.63, { [N]: 2 }), p.opts)).text)[0]!;
    assert.ok(odd.includes('2× ') && odd.endsWith('— **29,63 €**'), odd);
  });

  test(`[guard] ${p.name}: quantities that do not describe a merged row are ignored`, async () => {
    // the EAN is still listed twice ⇒ not merged ⇒ no prefix, even though the map says 2
    const twice = await optimize(plainApi(14.81, { [N]: 2 }, 2), p.opts);
    assert.ok(!/\d× /.test(twice.text));
    // n = 1 / junk values
    for (const q of [{ [N]: 1 }, { [N]: 0 }, { [N]: 2.5 }, { [N]: -3 }, { '9999999999999': 2 }]) {
      const r = await optimize(plainApi(29.62, q as unknown as Record<string, number>), p.opts);
      assert.ok(!/\d× /.test(r.text), JSON.stringify(q));
    }
  });
}
