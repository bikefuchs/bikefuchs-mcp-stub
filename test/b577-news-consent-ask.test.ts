/**
 * B-577 — news consent ask (B533_NEWSLETTER_MCP_ENABLED ON): three equal points in the offer, ready-made answer
 * forms, strict true-only mapping, no "did not consent" sentence, "Neuigkeiten" never "Newsletter".
 * Main app MOCKED (global.fetch). Run: node --import tsx --test test/b577-news-consent-ask.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { NextRequest } from 'next/server';
import { handle } from '../app/lib/mcpServer';
import {
  NEWSLETTER_DESCRIPTION_ADDENDUM, NEWSLETTER_FIELD_DESCRIPTION, ALERT_OFFER_TEXT_NEWSLETTER_DE, NEWS_OFFER_DIRECTIVE,
  buildAlertOffer, successMessage,
} from '../app/lib/priceAlert';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const PROFILES: Array<{ name: string; opts: Opts; flag: string }> = [
  { name: 'claude', opts: { feedOnly: false }, flag: 'B533_ALERT_MCP_ENABLED' },
  { name: 'openai', opts: { feedOnly: true, renderProfile: 'openai' }, flag: 'B533_ALERT_OPENAI_ENABLED' },
];
const KEYS = ['B533_ALERT_MCP_ENABLED', 'B533_ALERT_OPENAI_ENABLED', 'B533_NEWSLETTER_MCP_ENABLED', 'MCP_INTERNAL_SECRET'];
function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const prev = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  return fn().finally(() => { for (const k of KEYS) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]!; } });
}
async function rpc(method: string, params: unknown, opts: Opts, mock?: () => Response) {
  const bodies: string[] = [];
  const origFetch = globalThis.fetch, oi = console.info, ow = console.warn, oe = console.error;
  console.info = console.warn = console.error = () => {};
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : (input as Request).url ?? String(input));
    if (u.pathname === '/api/alerts') bodies.push(String(init?.body));
    return (mock ?? (() => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })))();
  }) as typeof fetch;
  try {
    const res = await handle(new Request('http://b577.test/mcp', { method: 'POST', headers: HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }) as unknown as NextRequest, opts);
    const text = await res.text();
    const line = text.split('\n').find(l => l.startsWith('data: ')) ?? text;
    return { json: JSON.parse(line.replace(/^data: /, '')), bodies };
  } finally { globalThis.fetch = origFetch; console.info = oi; console.warn = ow; console.error = oe; }
}
const OK = () => new Response(JSON.stringify({ success: true, state: 'confirmation_sent', baselineTotal: 100, itemCount: 1, dropped: [], targetTotal: 75 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
const VALID = { email: 'tester.person@example.org', items: [{ ean: '7630554949567', qty: 1 }], country: 'AT', targetTotal: 75, user_consent: true };

test('[b577] offer text: three equal points, news yes/no, answer forms, not optional', () => {
  const t = ALERT_OFFER_TEXT_NEWSLETTER_DE;
  assert.ok(t.includes('Darf Bikefuchs dir gelegentlich Neuigkeiten per E-Mail schicken?'));
  assert.ok(t.includes('1. deine E-Mail-Adresse') && t.includes('2. deinen Wunschpreis') && t.includes('3. deine Antwort'));
  assert.ok(t.includes('„ja, beides – 75 €, name@example.com“') && t.includes('„nur Preisalarm – 75 €, name@example.com“'));
  assert.ok(!/optional|freiwillig|Newsletter/i.test(t));
});

test('[b577] model-facing texts: "Bikefuchs news / Neuigkeiten", never "newsletter" as a concept; no promises', () => {
  for (const s of [NEWSLETTER_DESCRIPTION_ADDENDUM, NEWSLETTER_FIELD_DESCRIPTION, NEWS_OFFER_DIRECTIVE]) {
    assert.ok(/Bikefuchs news|Neuigkeiten/.test(s));
    // the field name newsletter_consent is the schema contract; the concept word may only appear inside the prohibition
    const rest = s.replace(/newsletter_consent/g, '');
    for (const m of rest.matchAll(/newsletter/gi)) assert.ok(rest.slice(Math.max(0, m.index! - 8), m.index!).includes('never'), `bare "${m[0]}" in: ${rest.slice(Math.max(0, m.index! - 20), m.index! + 10)}`);
    assert.ok(/do not promise deals, content or frequency/.test(s) || s === NEWSLETTER_FIELD_DESCRIPTION);
  }
  assert.ok(NEWSLETTER_DESCRIPTION_ADDENDUM.includes('Never ask a follow-up just to get the news answer.'));
  assert.ok(NEWSLETTER_DESCRIPTION_ADDENDUM.includes('The alert is created regardless of the news answer.'));
  assert.ok(NEWSLETTER_DESCRIPTION_ADDENDUM.includes('a bare \"ja\"'));
  assert.ok(NEWSLETTER_FIELD_DESCRIPTION.includes('A bare "ja"'));
});

for (const p of PROFILES) {
  test(`[b577] ${p.name}: tools/list — field/default/required unchanged, description + field text new`, async () => {
    await withEnv({ [p.flag]: 'true', B533_NEWSLETTER_MCP_ENABLED: 'true', MCP_INTERNAL_SECRET: 's' }, async () => {
      const t = (await rpc('tools/list', undefined, p.opts)).json.result.tools as Array<any>;
      assert.equal(t.length, 8);
      const a = t.find(x => x.name === 'create_price_alert');
      assert.deepEqual(Object.keys(a.inputSchema.properties).sort(), ['country', 'email', 'items', 'newsletter_consent', 'targetTotal', 'user_consent']);
      assert.equal(a.inputSchema.properties.newsletter_consent.type, 'boolean');
      assert.equal(a.inputSchema.properties.newsletter_consent.default, false);
      assert.ok(!a.inputSchema.required.includes('newsletter_consent'));
      assert.ok(a.description.endsWith(NEWSLETTER_DESCRIPTION_ADDENDUM));
      assert.equal(a.inputSchema.properties.newsletter_consent.description, NEWSLETTER_FIELD_DESCRIPTION);
    });
  });

  test(`[b577] ${p.name}: consent mapping — only literal true sends true; absent/false → false; alert created in every case`, async () => {
    await withEnv({ [p.flag]: 'true', B533_NEWSLETTER_MCP_ENABLED: 'true', MCP_INTERNAL_SECRET: 's' }, async () => {
      const cases: Array<[string, Record<string, unknown>, boolean]> = [
        ['absent (bare "ja" / only price + e-mail)', {}, false],
        ['false', { newsletter_consent: false }, false],
        ['true ("ja, beides")', { newsletter_consent: true }, true],
      ];
      for (const [label, extra, want] of cases) {
        const r = await rpc('tools/call', { name: 'create_price_alert', arguments: { ...VALID, ...extra } }, p.opts, OK);
        assert.equal(r.bodies.length, 1, `${label}: alert request is made`);
        assert.equal(JSON.parse(r.bodies[0]!).newsletterConsent, want, label);
        assert.ok(r.json.result.structuredContent.success, label);
      }
      // a non-boolean ("ja") is rejected by the schema → never mapped to true, no request
      const bad = await rpc('tools/call', { name: 'create_price_alert', arguments: { ...VALID, newsletter_consent: 'ja' } }, p.opts, OK);
      assert.equal(bad.bodies.length, 0);
    });
  });

  test(`[b577] ${p.name}: consent false ⇒ reply has no "did not consent" sentence (content + structuredContent)`, async () => {
    await withEnv({ [p.flag]: 'true', B533_NEWSLETTER_MCP_ENABLED: 'true', MCP_INTERNAL_SECRET: 's' }, async () => {
      const r = await rpc('tools/call', { name: 'create_price_alert', arguments: { ...VALID, newsletter_consent: false } }, p.opts, OK);
      const text = r.json.result.content[0].text as string;
      assert.equal(text, r.json.result.structuredContent.message);
      assert.ok(!/Zustimmung|Newsletter|Neuigkeiten|consent/i.test(text), text);
    });
    assert.ok(!/Zustimmung|Newsletter|Neuigkeiten/i.test(successMessage('confirmation_sent', 'a@b.de', 75, [])));
  });

  test(`[b577] ${p.name}: optimize_cart offer — new offer_text + news directive in content AND structuredContent`, async () => {
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/b538/api-optimize-korbE_plain.json'), 'utf8'));
    await withEnv({ [p.flag]: 'true', B533_NEWSLETTER_MCP_ENABLED: 'true', MCP_INTERNAL_SECRET: 's' }, async () => {
      const E = ['7630554949567', '9010583262215', '4717784043098', '0196261014440'];
      const r = await rpc('tools/call', { name: 'optimize_cart', arguments: { eans: E } }, p.opts, () => new Response(JSON.stringify(fixture), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      const res = r.json.result;
      const offer = res.structuredContent.alert_offer;
      assert.equal(offer.offer_text, ALERT_OFFER_TEXT_NEWSLETTER_DE);
      assert.ok(offer.directive.endsWith(NEWS_OFFER_DIRECTIVE));
      assert.ok(res.content[0].text.includes(NEWS_OFFER_DIRECTIVE) && res.content[0].text.includes(ALERT_OFFER_TEXT_NEWSLETTER_DE));
      if (p.name === 'openai') assert.ok((res.structuredContent.tell_user as string).includes(NEWS_OFFER_DIRECTIVE));
    });
  });
}

test('[b577] news flag OFF: offer + directive are today\'s (no news sentence)', () => {
  assert.ok(!buildAlertOffer(['7630554949567'], 'DE', 10, false).directive.includes(NEWS_OFFER_DIRECTIVE));
  assert.ok(buildAlertOffer(['7630554949567'], 'DE', 10, true).directive.includes(NEWS_OFFER_DIRECTIVE));
});
