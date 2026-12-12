/**
 * B-601 Part C — search_product renders PAGE HITS (one per product page, variant list) and makes the
 * model ASK THE USER which variant they want. Flag B601_NAME_SEARCH_ENABLED, default OFF.
 *
 * The API reply below is a fixture built from the real Burgtec Penthouse Flat MK5 B-Rage page
 * (variant rows read from the index 2026-12-12) — no live rows, no network.
 * Run: npm run test:b601
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { NextRequest } from 'next/server';
import { handle, b601PageHits, B601_ASK_VARIANT_DIRECTIVE } from '../app/lib/mcpServer';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const CLAUDE: Opts = { feedOnly: false };
const OPENAI: Opts = { feedOnly: true, renderProfile: 'openai' };
const NB = / /g;

const VARIANTS: Array<[string, string]> = [
  ['0724901934607', 'burgtec black'], ['0724901934676', 'burgtec bullion gold'], ['0724901934621', 'deep blue'],
  ['0724901934652', 'iron bro orange'], ['0724901934645', 'kash bronze'], ['0724901934638', 'purple rain'],
  ['0724901934614', 'race red'], ['0724901934669', 'rhodium silver'], ['0724901934683', 'toxic barbie pink'],
];
const burgtec = (priced = false) => ({
  shop: 'bike-components', shop_id: 'bike-components', product_name: 'Burgtec Penthouse Flat MK5 B-Rage Edition Plattformpedale',
  purchase_url: 'https://bikefuchs.com/go/url?shop=bike-components&u=https%3A%2F%2Fwww.bike-components.com%2Fde-de%2Fp%2Fpenthouse-flat-mk5-b-rage-edition-plattformpedale-95629&loc=search_no_ean&src=mcp',
  variants_total: 9,
  variants: VARIANTS.map(([ean, label]) => ({ ean, label, ...(priced && ean === '0724901934621' ? { price: 119.9, in_stock: true } : {}) })),
});
const bdHit = {
  shop: 'Bike-Discount', shop_id: 'bike-discount', product_name: 'BLIZ Optical Adapter für Vision, Hero, Breeze',
  purchase_url: 'https://bikefuchs.com/go/url?shop=bike-discount&u=https%3A%2F%2Fwww.bike-discount.de%2Fx&loc=search_no_ean&src=mcp',
  variants_total: 1, variants: [{ ean: '4260000000011', label: null }],
};
const feedRow = { ean: '4012345678901', product_name: 'Burgtec Penthouse Flat Pedal MK4', brand: 'Burgtec', price: 99.9, shop: 'BOC24', shop_id: 'boc24', in_stock: true, purchase_url: null, product_url: 'https://bikefuchs.com/go/boc24/4012345678901', affiliate_link: null, image_url: null };

async function call(method: string, params: unknown, api: unknown, opts: Opts) {
  const origFetch = globalThis.fetch; const origInfo = console.info; console.info = () => {};
  globalThis.fetch = (async () => new Response(JSON.stringify(api), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  try {
    const res = await handle(new Request('http://b601.test/mcp', { method: 'POST', headers: HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }) as unknown as NextRequest, opts);
    const text = await res.text();
    const line = text.split('\n').find(l => l.startsWith('data: ')) ?? text;
    return JSON.parse(line.replace(/^data: /, '')).result;
  } finally { globalThis.fetch = origFetch; console.info = origInfo; }
}
async function search(api: unknown, opts: Opts) {
  const r = await call('tools/call', { name: 'search_product', arguments: { q: 'burgtec penthouse b-rage' } }, api, opts) as { content: Array<{ text: string }>; structuredContent?: Record<string, any>; isError?: boolean };
  return { text: r.content[0]!.text.replace(NB, ' '), sc: r.structuredContent ?? null, isError: r.isError ?? false };
}
async function withFlag<T>(on: boolean, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.B601_NAME_SEARCH_ENABLED;
  if (on) process.env.B601_NAME_SEARCH_ENABLED = 'true'; else delete process.env.B601_NAME_SEARCH_ENABLED;
  try { return await fn(); } finally { if (prev === undefined) delete process.env.B601_NAME_SEARCH_ENABLED; else process.env.B601_NAME_SEARCH_ENABLED = prev; }
}
const withHits = (hits: unknown[], rows: unknown[] = [feedRow]) => ({ results: rows, total: rows.length, page_hits: hits });

test('flag OFF: page_hits in the API reply are ignored — output byte-identical to a reply without them', async () => {
  await withFlag(false, async () => {
    for (const o of [CLAUDE, OPENAI]) {
      const a = await search({ results: [feedRow], total: 1 }, o);
      const b = await search(withHits([burgtec()]), o);
      assert.deepEqual(b, a);
      assert.ok(!('page_hits' in (b.sc ?? {})) && !('ask_user' in (b.sc ?? {})));
    }
  });
});

test('flag ON (claude): ONE hit for the Burgtec page with Deep Blue + the other colours, EAN next to each', async () => {
  await withFlag(true, async () => {
    const { text, sc, isError } = await search(withHits([burgtec()]), CLAUDE);
    assert.equal(isError, false);
    assert.equal((text.match(/Burgtec Penthouse Flat MK5 B-Rage Edition Plattformpedale/g) ?? []).length, 1, 'one hit for the page');
    for (const [ean, label] of VARIANTS) assert.ok(text.includes(`${label}`) && text.includes(`EAN ${ean}`), `${label} + EAN listed`);
    assert.ok(text.includes('deep blue') && text.includes('EAN 0724901934621'));
    assert.ok(text.includes('Preis nach Variantenwahl'));
    assert.ok(text.includes('Burgtec Penthouse Flat Pedal MK4'), 'priced list still rendered');
    assert.equal(sc!.page_hits.length, 1);
    assert.equal(sc!.page_hits[0].variants.length, 9);
    assert.ok(sc!.page_hits[0].variants.every((v: any) => v.price === undefined), 'unpriced variants carry no price');
  });
});

test('ask-the-user directive lives in content AND structuredContent (B-468), both profiles', async () => {
  await withFlag(true, async () => {
    for (const o of [CLAUDE, OPENAI]) {
      const { text, sc } = await search(withHits([burgtec()]), o);
      assert.ok(text.includes(B601_ASK_VARIANT_DIRECTIVE), 'content');
      assert.equal(sc!.ask_user, B601_ASK_VARIANT_DIRECTIVE, 'structuredContent.ask_user');
      if (o === OPENAI) assert.ok(sc!.tell_user.includes(B601_ASK_VARIANT_DIRECTIVE), 'openai tell_user');
    }
    assert.match(B601_ASK_VARIANT_DIRECTIVE, /Ask the user which variant/);
    assert.match(B601_ASK_VARIANT_DIRECTIVE, /call get_best_price with the EAN listed next to that exact variant/);
    assert.match(B601_ASK_VARIANT_DIRECTIVE, /NEVER search for a variant by free-text/);
    assert.ok(!/check price via EAN/i.test(B601_ASK_VARIANT_DIRECTIVE));
  });
});

test('a priced variant shows its price; the others stay unpriced', async () => {
  await withFlag(true, async () => {
    const { text, sc } = await search(withHits([burgtec(true)]), CLAUDE);
    assert.ok(/deep blue — \*\*119,90/.test(text.replace(/ /g, ' ')) || /deep blue — \*\*119[.,]90/.test(text));
    const v = sc!.page_hits[0].variants;
    assert.equal(v.filter((x: any) => typeof x.price === 'number').length, 1);
  });
});

test('page hits only (no priced results) still render + validate', async () => {
  await withFlag(true, async () => {
    const { text, sc, isError } = await search(withHits([burgtec()], []), CLAUDE);
    assert.equal(isError, false);
    assert.ok(text.includes('diese Produktseiten passen') && text.includes('deep blue'));
    assert.equal(sc!.total_results, 0);
  });
});

test('/mcp/openai (feedOnly): Bike-Discount hit is dropped, bike-components kept', async () => {
  await withFlag(true, async () => {
    const o = await search(withHits([burgtec(), bdHit]), OPENAI);
    assert.ok(o.text.includes('Burgtec Penthouse') && !o.text.includes('BLIZ'));
    assert.equal(o.sc!.page_hits.length, 1);
    const c = await search(withHits([burgtec(), bdHit]), CLAUDE);
    assert.ok(c.text.includes('BLIZ'), 'claude endpoint keeps the Bike-Discount hit');
    assert.ok(c.text.includes('Variante 1'), 'label-less variant gets a neutral numbered label');
  });
  assert.deepEqual(await withFlag(true, async () => b601PageHits([bdHit], true)), []);
});

test('B-133: no wording about where hits/prices come from in content or structuredContent', async () => {
  await withFlag(true, async () => {
    for (const o of [CLAUDE, OPENAI]) {
      const { text, sc } = await search(withHits([burgtec(true)]), o);
      const blob = text + JSON.stringify(sc);
      assert.ok(!/scrap|catalog|katalog|crawl|\bfeed\b/i.test(blob), `no source wording (${o.feedOnly ? 'openai' : 'claude'})`);
    }
  });
});

test('tools/list: flag OFF is byte-identical to the pre-B-601 schema; flag ON only ADDS optional fields', async () => {
  const hash = (v: unknown) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
  for (const o of [CLAUDE, OPENAI]) {
    const off = await withFlag(false, () => call('tools/list', {}, {}, o)) as { tools: any[] };
    const on = await withFlag(true, () => call('tools/list', {}, {}, o)) as { tools: any[] };
    const offS = off.tools.find(t => t.name === 'search_product'); const onS = on.tools.find(t => t.name === 'search_product');
    assert.ok(!('page_hits' in offS.outputSchema.properties) && !('ask_user' in offS.outputSchema.properties));
    assert.ok('page_hits' in onS.outputSchema.properties && 'ask_user' in onS.outputSchema.properties);
    assert.ok(!onS.outputSchema.required.includes('page_hits') && !onS.outputSchema.required.includes('ask_user'), 'new fields are optional');
    assert.deepEqual(off.tools.filter(t => t.name !== 'search_product').map(hash), on.tools.filter(t => t.name !== 'search_product').map(hash), 'all other tools unchanged');
    const strip = (t: any) => { const c = JSON.parse(JSON.stringify(t)); delete c.outputSchema.properties.page_hits; delete c.outputSchema.properties.ask_user; return c; };
    assert.equal(hash(strip(onS)), hash(offS), 'search_product differs ONLY by the two added optional properties');
  }
});
