/**
 * B-635 phase 2 — stub: the Austrian Gigasport offer ("Gigasport AT", shop id gigasportat) and the minimum-order notice.
 *   • every /go/ link of a Gigasport AT order carries c=AT (the same param the website adds), a DE Gigasport order does not
 *   • the offer is shown as plain "Gigasport" (B-639), never as an unknown raw id
 *   • a result flagged minimumOrderNotMet prints the notice (same facts as the website), a normal result prints none
 * The API payload is the real B-538 fixture with its orders replaced (SYNTHETIC prices). Run: npm run test:b635p2
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { handle, goShopKey } from '../app/lib/mcpServer';
import { displayShopName } from '../app/lib/shopDisplayNames';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const PROFILES: Array<{ name: 'claude' | 'openai'; opts: Opts; fixture: string }> = [
  { name: 'claude', opts: { feedOnly: false }, fixture: 'api-optimize-korbE.json' },
  { name: 'openai', opts: { feedOnly: true, renderProfile: 'openai' }, fixture: 'api-optimize-korbE_openai.json' },
];
const fx = (f: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/b538', f), 'utf8'));
const EAN = '4006381333931', EAN2 = '4005176333330';
const prod = (name: string, price: number, ean: string, shop: string) => ({ productName: name, shopName: shop, price, url: `https://x.test/${ean}`, inStock: true, ean });

async function optimize(api: unknown, opts: Opts, country: 'DE' | 'AT' = 'AT') {
  const origFetch = globalThis.fetch; const origInfo = console.info; console.info = () => {};
  globalThis.fetch = (async () => new Response(JSON.stringify(api), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  try {
    const res = await handle(new Request('http://b635p2.test/mcp', { method: 'POST', headers: HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'optimize_cart', arguments: { eans: [EAN, EAN2], country } } }) }) as any, opts);
    const text = await res.text();
    const line = text.split('\n').find(l => l.startsWith('data: ')) ?? text;
    const out = JSON.parse(line.replace(/^data: /, '')).result as { content: Array<{ text: string }>; isError?: boolean };
    return { text: out.content[0]!.text.replace(/[\u00a0\u202f]/g, ' '), isError: out.isError ?? false };
  } finally { globalThis.fetch = origFetch; console.info = origInfo; }
}
function payload(fixture: string, orders: unknown[], extra: Record<string, unknown> = {}) {
  const a = fx(fixture);
  delete a.guaranteeApplied; delete a.quantities;
  a.result.orders = orders; a.result.singleShopOption = null; a.result.savings = null; a.result.savingsPercent = null;
  a.result.totalCost = (orders as any[]).reduce((s, o) => s + o.total, 0); a.result.totalShipping = (orders as any[]).reduce((s, o) => s + o.shippingCost, 0);
  Object.assign(a.result, extra);
  return a;
}

for (const p of PROFILES) {
  test(`${p.name}: Gigasport AT order → "Gigasport" and /go/ links with c=AT; the Rose line has none`, async () => {
    const orders = [
      { shopName: 'Gigasport', subtotal: 44, shippingCost: 3.95, total: 47.95, products: [prod('Helm', 44, EAN, 'Gigasport')] },
      { shopName: 'Rose Bikes', subtotal: 20.2, shippingCost: 9.95, total: 30.15, products: [prod('Kette', 20.2, EAN2, 'Rose Bikes')] },
    ];
    const { text, isError } = await optimize(payload(p.fixture, orders), p.opts);
    assert.equal(isError, false, text);
    assert.match(text, /Gigasport/);
    assert.ok(!/Gigasport AT/.test(text), 'the AT offer is shown as plain "Gigasport" (B-639)');
    const links = text.match(/https?:\/\/[^\s)\]>]*\/go\/[^\s)\]>]+/g) ?? [];
    const gs = links.filter(l => l.includes('/go/gigasport/')), rose = links.filter(l => l.includes('/go/rose-bikes/'));
    assert.ok(gs.length >= 1 && gs.every(l => l.includes(`/go/gigasport/${EAN}?src=mcp`) && l.includes('&c=AT')), `gigasport links: ${gs.join(' | ')}`);
    assert.ok(rose.length >= 1 && rose.every(l => !l.includes('c=AT')), `rose links: ${rose.join(' | ')}`);
    assert.ok(!/Mindestbestellwert/.test(text), 'a normal result prints no minimum-order notice');
  });
  test(`${p.name}: a German Gigasport order keeps the plain link (no c=AT)`, async () => {
    const orders = [{ shopName: 'Gigasport', subtotal: 44, shippingCost: 3.95, total: 47.95, products: [prod('Helm', 44, EAN, 'Gigasport')] }];
    const { text } = await optimize(payload(p.fixture, orders), p.opts, 'DE');
    const gs = (text.match(/https?:\/\/[^\s)\]>]*\/go\/gigasport\/[^\s)\]>]+/g) ?? []);
    assert.ok(gs.length >= 1 && gs.every(l => !l.includes('c=AT')), gs.join(' | '));
  });
  test(`${p.name}: minimumOrderNotMet prints the notice with the exact figures`, async () => {
    const orders = [{ shopName: 'Gigasport', subtotal: 20, shippingCost: 3.95, total: 23.95, products: [prod('Teil', 20, EAN, 'Gigasport')], minimumOrder: { minimum: 39, shortfall: 19 } }];
    const { text } = await optimize(payload(p.fixture, orders, { minimumOrderNotMet: [{ shopName: 'Gigasport', minimum: 39, subtotal: 20, shortfall: 19 }] }), p.opts);
    assert.match(text, /Mindestbestellwert nicht erreicht/);
    assert.match(text, /Gigasport liefert erst ab 39,00 € Warenwert \(im Warenkorb: 20,00 €, es fehlen noch 19,00 €\)/);
    assert.match(text, /noch nicht bestellbar/);
    assert.ok(!/spart/.test(text), 'no savings claim');
  });
}

test('B-639: the AT offer id and the old AT name are shown as plain "Gigasport"', () => {
  assert.equal(displayShopName('gigasportat', 'gigasportat'), 'Gigasport');
  assert.equal(displayShopName('Gigasport AT'), 'Gigasport');
  assert.equal(displayShopName('Gigasport'), 'Gigasport');
});

test('B-639: link key — the country picks the storefront, the old AT name still works (stub-first deploy)', () => {
  assert.equal(goShopKey('Gigasport', 'AT'), 'gigasportat');
  assert.equal(goShopKey('Gigasport AT', 'AT'), 'gigasportat');
  assert.equal(goShopKey('Gigasport', 'DE'), 'gigasport');
  assert.equal(goShopKey('BOC24', 'AT'), 'boc24');
});
