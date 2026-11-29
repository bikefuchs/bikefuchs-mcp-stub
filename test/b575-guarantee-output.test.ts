/**
 * B-575 — optimize_cart output must not invite the model to do its own maths.
 *
 * The API response below is a SYNTHETIC reconstruction of the CTO's evidence cart (AT, 29.11., eans 4550170818104,
 * 4550170382322 ×2): Maciag block "Artikel 35,99 € + Versand 6,95 € − Versandausgleich 0,96 € = 41,98 €" for a line whose
 * shop price is 49,95 €, plus a BIKE24 block 29,62 € + 4,99 €; total 76,59 €. Built by mutating the real B-538 Korb-E fixture.
 *
 * Covers: [a] guarantee item line shows Shoppreis AND requested price (verbatim wording), nothing bold on it;
 *         [b] order line + total line: German, signed Versandausgleich with the website's shape, adds up;
 *         [c] no English wording left in the user-facing part (blocks, totals, savings);
 *         [d] model directive in content (both profiles) and in tell_user (openai); claude structuredContent untouched;
 *         [e] the single-shop box items get the same guarantee line; plain rows keep the bold price.
 * Run: npm run test:b575
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { NextRequest } from 'next/server';
import { handle, B575_NO_OWN_MATH } from '../app/lib/mcpServer';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const PROFILES: Array<{ name: 'claude' | 'openai'; opts: Opts }> = [
  { name: 'claude', opts: { feedOnly: false } },
  { name: 'openai', opts: { feedOnly: true, renderProfile: 'openai' } },
];
const fx = (f: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/b538', f), 'utf8'));
const EANS = ['4550170818104', '4550170382322', '4550170382322'];
const NB = / /g;

async function optimize(eans: string[], api: unknown, opts: Opts) {
  const origFetch = globalThis.fetch;
  const origInfo = console.info;
  console.info = () => {};
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(api), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  try {
    const res = await handle(
      new Request('http://b575.test/mcp', { method: 'POST', headers: HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'optimize_cart', arguments: { eans, country: 'AT' } } }) }) as unknown as NextRequest,
      opts,
    );
    const text = await res.text();
    const line = text.split('\n').find(l => l.startsWith('data: ')) ?? text;
    const out = JSON.parse(line.replace(/^data: /, '')).result as { content: Array<{ text: string }>; structuredContent?: Record<string, any>; isError?: boolean };
    return { text: out.content[0]!.text.replace(NB, ' '), sc: out.structuredContent ?? null, isError: out.isError ?? false };
  } finally { globalThis.fetch = origFetch; console.info = origInfo; }
}

/** The evidence cart: Maciag line (shop 49,95 € → requested 35,99 €), shipping adjustment −0,96 €, BIKE24 block. */
function evidenceApi(profile: 'claude' | 'openai') {
  const api = fx(profile === 'openai' ? 'api-optimize-korbE_openai.json' : 'api-optimize-korbE.json');
  const url = 'https://maciag.test/p/4550170818104';
  const g = api.guaranteeApplied;
  g.claimedLines = [{ ...g.claimedLines[0], ean: EANS[0], productName: 'Evidenz Artikel M', guaranteeShopUrl: url, guaranteeOwnPrice: 49.95, matchedPrice: 35.99, competitorShop: 'Bike-Discount', competitorPrice: 35.99, competitorShipping: 0, competitorShopSlug: 'bike-discount' }];
  g.display.claimLines = [{ ean: EANS[0], guaranteeShopUrl: url, text: 'per Bestpreisgarantie anfragen · günstiger bei Bike-Discount: 35,99 €', competitorShippingShown: null }];
  g.shippingAdjustment = -0.96;
  g.display.shippingAdjustmentLine = 'Versandausgleich Bestpreisgarantie −0,96 €';
  g.unadjustedGroupTotal = 56.9;
  g.unadjustedTotal = 91.51;
  api.result.orders = [
    { shopName: 'Maciag Offroad', subtotal: 35.99, shippingCost: 6.95, total: 41.98, products: [{ productName: 'Evidenz Artikel M', shopName: 'Maciag Offroad', price: 35.99, url, inStock: true, ean: EANS[0] }] },
    { shopName: 'BIKE24', subtotal: 29.62, shippingCost: 4.99, total: 34.61, products: [
      { productName: 'Evidenz Artikel B', shopName: 'BIKE24', price: 14.81, url: 'https://bike24.test/b', inStock: true, ean: EANS[1] },
      { productName: 'Evidenz Artikel B', shopName: 'BIKE24', price: 14.81, url: 'https://bike24.test/b', inStock: true, ean: EANS[2] },
    ] },
  ];
  api.result.totalCost = 76.59;
  api.result.totalShipping = 11.94 - 0.96;
  api.result.singleShopOption = null;
  api.result.savings = null;
  api.result.savingsPercent = null;
  return api;
}
const userPart = (t: string) => t.slice(0, t.indexOf('\n\n' + B575_NO_OWN_MATH.slice(0, 40)));

for (const p of PROFILES) {
  test(`[a] ${p.name}: guarantee line shows Shoppreis AND the requested price, nothing bold`, async () => {
    const r = await optimize(EANS, evidenceApi(p.name), p.opts);
    assert.equal(r.isError, false, 'structuredContent must validate against the declared outputSchema');
    const maciagLine = r.text.split('\n').find(l => l.includes('Evidenz Artikel M — Maciag Offroad'))!;
    assert.ok(maciagLine.endsWith('— Shoppreis 49,95 € → per Bestpreisgarantie anfragen: 35,99 €'), maciagLine);
    assert.ok(!maciagLine.includes('**'), 'the requested price is not bold like a shop price');
    // the competitor request line (API text + own /go/ link) is still there
    assert.ok(r.text.includes('günstiger bei Bike-Discount: 35,99 €'));
    assert.ok(r.text.includes('/go/bike-discount/4550170818104?src=mcp&loc=guarantee_competitor'));
  });

  test(`[b] ${p.name}: German order + total lines, signed Versandausgleich (website shape), adds up`, async () => {
    const r = await optimize(EANS, evidenceApi(p.name), p.opts);
    const t = r.text;
    assert.ok(t.includes('**Maciag Offroad** — Artikel 35,99 € + Versand 6,95 € · Versandausgleich Bestpreisgarantie −0,96 € = 41,98 €'));
    assert.ok(t.includes('**BIKE24** — Artikel 29,62 € + Versand 4,99 € = 34,61 €'));
    assert.ok(t.includes('**Gesamtkosten: 76,59 €** (inkl. 11,94 € Versand · Versandausgleich Bestpreisgarantie −0,96 €)'));
    assert.ok(t.includes('## Warenkorb-Optimierung (AT)') && t.includes('### Optimale Shop-Aufteilung'));
    assert.ok(!/ − Versandausgleich/.test(t), 'no operator-style minus');
    assert.equal(Math.round((35.99 + 6.95 - 0.96) * 100), 4198);
  });

  test(`[c] ${p.name}: no English wording left in the user-facing part`, async () => {
    const r = await optimize(EANS, evidenceApi(p.name), p.opts);
    const u = userPart(r.text);
    assert.ok(u.length > 100);
    for (const bad of ['products ', 'shipping', 'Total cost', 'Cart Optimization', 'Optimal Shop Split', 'incl.', 'saves ', 'vs. ']) {
      assert.ok(!u.includes(bad), `English "${bad}" in user-facing part`);
    }
  });

  test(`[d] ${p.name}: model directive in content${p.name === 'openai' ? ' and tell_user' : ', claude structuredContent unchanged'}`, async () => {
    const r = await optimize(EANS, evidenceApi(p.name), p.opts);
    assert.ok(r.text.includes(B575_NO_OWN_MATH));
    assert.match(B575_NO_OWN_MATH, /never recalculate/);
    assert.match(B575_NO_OWN_MATH, /get_best_price/);
    assert.match(B575_NO_OWN_MATH, /get_shipping_breakdown/);
    assert.match(B575_NO_OWN_MATH, /Shoppreis/);
    assert.ok(!/optimize_cart with|new tool|parameter/i.test(B575_NO_OWN_MATH), 'no invented tools or parameters');
    if (p.name === 'openai') {
      assert.ok((r.sc!.tell_user as string).includes(B575_NO_OWN_MATH));
    } else {
      assert.deepEqual(Object.keys(r.sc!).sort(), ['disclosure', 'guarantee', 'guarantee_note', 'optimization', 'savings_info'].filter(k => k in r.sc!).sort());
      assert.ok(!('tell_user' in r.sc!), 'claude structuredContent carries no directive (unchanged)');
    }
  });

  test(`[e] ${p.name}: single-shop box items get the same guarantee line; plain rows stay bold`, async () => {
    const r = await optimize(['5056286919180', '4524667879565', '4550170172053'], fx('api-optimize-boxL.json'), p.opts);
    assert.equal(r.isError, false);
    // box item rows = bullet lines after the 💡 box sentence naming Maciag (openai puts the URL on the next line)
    const afterBox = r.text.slice(r.text.indexOf('💡 Lieber alles aus einem Shop?'));
    const rows = afterBox.split('\n').filter(l => /^ {2}- .* — Maciag Offroad/.test(l));
    assert.ok(rows.length >= 1);
    const claimed = rows.filter(l => l.includes('Shoppreis'));
    assert.ok(claimed.length >= 1, 'at least one claimed box row');
    for (const l of claimed) assert.match(l, /Shoppreis [\d.,]+ € → per Bestpreisgarantie anfragen: [\d.,]+ €$/);
    for (const l of rows.filter(l => !l.includes('Shoppreis'))) assert.match(l, /— \*\*[\d.,]+ €\*\*$/);
  });
}
