/**
 * B-533 Stage 2b test — create_price_alert + offer hint. Flags (exactly "true", read per request, default OFF):
 *   B533_ALERT_MCP_ENABLED (/mcp), B533_ALERT_OPENAI_ENABLED (/mcp/openai).
 * The main app is MOCKED (global.fetch) — no real call, no real alert, no real address.
 *
 * Run: node --import tsx --test test/b533-price-alert.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { NextRequest } from 'next/server';
import { handle } from '../app/lib/mcpServer';
import { b575Golden } from './helpers/b575-golden';
import { ERROR_MESSAGES, mapAlertResponse, validateAlertInput, ALERT_OFFER_TEXT_DE } from '../app/lib/priceAlert';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Sc = Record<string, any>;
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const PROFILES: Array<{ name: 'claude' | 'openai'; opts: Opts; flag: string; other: string }> = [
  { name: 'claude', opts: { feedOnly: false }, flag: 'B533_ALERT_MCP_ENABLED', other: 'B533_ALERT_OPENAI_ENABLED' },
  { name: 'openai', opts: { feedOnly: true, renderProfile: 'openai' }, flag: 'B533_ALERT_OPENAI_ENABLED', other: 'B533_ALERT_MCP_ENABLED' },
];
const SECRET = 'test-secret-do-not-log-9f3a';
const MAIL = 'tester.person@example.org';
const fx = (d: string, f: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', d, f), 'utf8'));
const E = ['7630554949567', '9010583262215', '4717784043098', '0196261014440'];

function setEnv(env: Record<string, string | undefined>) {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) { prev[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  return () => { for (const k of Object.keys(prev)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; } };
}

type Seen = { url: string; method: string; headers: Record<string, string>; body: string };
async function rpc(method: string, params: unknown, opts: Opts, mock?: (u: URL, init?: RequestInit) => Response) {
  const seen: Seen[] = [];
  const logs: string[] = [];
  const o = { info: console.info, warn: console.warn, error: console.error };
  console.info = console.warn = console.error = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : (input as Request).url ?? String(input));
    seen.push({ url: u.pathname, method: init?.method ?? 'GET', headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body ? String(init.body) : '' });
    return (mock ?? (() => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })))(u, init);
  }) as typeof fetch;
  try {
    const res = await handle(
      new Request('http://b533.test/mcp', { method: 'POST', headers: HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }) as unknown as NextRequest, opts);
    const text = await res.text();
    const line = text.split('\n').find(l => l.startsWith('data: ')) ?? text;
    return { json: JSON.parse(line.replace(/^data: /, '')), seen, logs };
  } finally { globalThis.fetch = origFetch; console.info = o.info; console.warn = o.warn; console.error = o.error; }
}
const toolsList = async (opts: Opts) => (await rpc('tools/list', undefined, opts)).json.result as { tools: Array<Sc> };
const jsonRes = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const callTool = async (name: string, args: unknown, opts: Opts, mock?: (u: URL, init?: RequestInit) => Response) => {
  const r = await rpc('tools/call', { name, arguments: args }, opts, mock);
  return { ...r, res: r.json.result as { content: Array<{ text: string }>; structuredContent?: Sc; isError?: boolean } };
};
const VALID = { email: MAIL, items: [{ ean: E[0], qty: 2 }, { ean: E[1], qty: 1 }], country: 'DE', targetTotal: 89.9, user_consent: true };

// ── 1. flags OFF ⇒ byte-identical to main ─────────────────────────────────────────────────────────────────────────────
for (const p of PROFILES) {
  test(`[off] ${p.name}: tools/list ≡ main (7 tools, no create_price_alert, no alert_offer)`, async () => {
    const restore = setEnv({ [p.flag]: undefined, [p.other]: undefined, MCP_INTERNAL_SECRET: SECRET });
    try {
      const g = fx('b533', `tools-list-main.${p.name}.json`);
      const r = await toolsList(p.opts);
      assert.equal(r.tools.length, 7);
      assert.deepEqual(r, g);
      assert.equal(JSON.stringify(r), JSON.stringify(g)); // byte level
    } finally { restore(); }
  });
  test(`[off] ${p.name}: a non-"true" value (e.g. "1", "TRUE") is OFF`, async () => {
    for (const v of ['1', 'TRUE', 'yes', '']) {
      const restore = setEnv({ [p.flag]: v });
      try { assert.equal((await toolsList(p.opts)).tools.length, 7, v); } finally { restore(); }
    }
  });
  test(`[off] ${p.name}: optimize_cart ≡ f2787be5 golden (text + structuredContent), no offer`, async () => {
    const restore = setEnv({ [p.flag]: undefined, MCP_INTERNAL_SECRET: SECRET });
    try {
      const g = b575Golden(fx('b538', `golden-f2787be5/optimize_cart.${p.name}.json`), p.name);
      const r = await callTool('optimize_cart', { eans: E }, p.opts, jsonRes(200, fx('b538', 'api-optimize-korbE_plain.json')));
      assert.equal(r.res.content[0]!.text, g.text);
      assert.deepEqual(r.res.structuredContent, g.sc);
    } finally { restore(); }
  });
  test(`[off] ${p.name}: calling create_price_alert while OFF does not reach the main app`, async () => {
    const restore = setEnv({ [p.flag]: undefined, MCP_INTERNAL_SECRET: SECRET });
    try {
      const r = await callTool('create_price_alert', VALID, p.opts);
      assert.equal(r.seen.filter(s => s.url === '/api/alerts').length, 0);
      assert.equal(r.res?.isError ?? true, true);
    } finally { restore(); }
  });
}
test('[flags are per endpoint] claude ON does not switch openai on, and vice versa', async () => {
  let restore = setEnv({ B533_ALERT_MCP_ENABLED: 'true', B533_ALERT_OPENAI_ENABLED: undefined });
  try {
    assert.equal((await toolsList(PROFILES[0]!.opts)).tools.length, 8);
    assert.equal((await toolsList(PROFILES[1]!.opts)).tools.length, 7);
  } finally { restore(); }
  restore = setEnv({ B533_ALERT_MCP_ENABLED: undefined, B533_ALERT_OPENAI_ENABLED: 'true' });
  try {
    assert.equal((await toolsList(PROFILES[0]!.opts)).tools.length, 7);
    assert.equal((await toolsList(PROFILES[1]!.opts)).tools.length, 8);
  } finally { restore(); }
});

// ── 2. flag ON ────────────────────────────────────────────────────────────────────────────────────────────────────────
for (const p of PROFILES) {
  const on = () => setEnv({ [p.flag]: 'true', MCP_INTERNAL_SECRET: SECRET });

  test(`[on] ${p.name}: 8 tools, create_price_alert schema + description rules, optimize_cart schema gains only alert_offer`, async () => {
    const restore = on();
    try {
      const r = await toolsList(p.opts);
      assert.equal(r.tools.length, 8);
      const t = r.tools.find(x => x.name === 'create_price_alert')!;
      assert.deepEqual(t.inputSchema.required.sort(), ['country', 'email', 'items', 'targetTotal', 'user_consent']);
      for (const needle of ['explicitly asked for a price alert', 'typed their own e-mail address in this conversation', 'Never infer, reuse', 'invent an address', 'third parties', 'only becomes active after the user clicks the confirmation e-mail', 'at most ONCE', 'only as an offer']) {
        assert.ok(t.description.includes(needle), needle);
      }
      assert.equal(t.title, 'Preisalarm stellen');
      assert.deepEqual(t.annotations, { title: 'Preisalarm stellen', readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false });
      // existing tools unchanged except optimize_cart's optional alert_offer
      const g = fx('b533', `tools-list-main.${p.name}.json`).tools as Array<Sc>;
      for (const old of g) {
        const now = r.tools.find(x => x.name === old.name)!;
        if (old.name === 'optimize_cart') {
          const props = { ...now.outputSchema.properties }; assert.ok(props.alert_offer); delete props.alert_offer;
          assert.deepEqual({ ...now, outputSchema: { ...now.outputSchema, properties: props } }, old);
          assert.ok(!now.outputSchema.required.includes('alert_offer'));
        } else assert.deepEqual(now, old, old.name);
      }
    } finally { restore(); }
  });

  test(`[on] ${p.name}: optimize_cart carries the offer in content AND structuredContent`, async () => {
    const restore = on();
    try {
      const r = await callTool('optimize_cart', { eans: [...E, E[0]!] }, p.opts, jsonRes(200, fx('b538', 'api-optimize-korbE_plain.json')));
      const text = r.res.content[0]!.text;
      const offer = r.res.structuredContent!.alert_offer;
      assert.ok(offer, 'structuredContent.alert_offer');
      assert.equal(offer.tool, 'create_price_alert');
      assert.equal(offer.offer_text, ALERT_OFFER_TEXT_DE);
      assert.equal(offer.country, 'DE');
      assert.deepEqual(offer.items, [{ ean: E[0], qty: 2 }, { ean: E[1], qty: 1 }, { ean: E[2], qty: 1 }, { ean: E[3], qty: 1 }]);
      assert.equal(typeof offer.current_total, 'number');
      const link = `https://bikefuchs.com/preisalarm?c=DE&i=${E[0]}x2,${E[1]},${E[2]},${E[3]}`;
      assert.equal(offer.link, link);
      assert.ok(offer.directive.includes('If the create_price_alert tool is available, offer it as described') && offer.directive.includes(`Otherwise give the user this link: ${link}`));
      assert.ok(text.includes(`Otherwise give the user this link: ${link}`), 'link in content');
      assert.ok(!/www\.bikefuchs|BIKE24|Bike-Discount|feed|scrap/i.test(offer.directive + text.slice(text.indexOf('🔔'))), 'B-133 / B-417');
      assert.ok(text.includes(ALERT_OFFER_TEXT_DE), 'content has the German offer');
      assert.ok(text.includes('create_price_alert') && text.includes('at most ONCE'), 'content has the directive');
      assert.ok(offer.directive.includes('at most ONCE'));
      if (p.name === 'openai') assert.ok(String(r.res.structuredContent!.tell_user).includes('create_price_alert'));
      // the rest of the structured result is unchanged
      const g = fx('b538', `golden-f2787be5/optimize_cart.${p.name}.json`).sc as Sc;
      const { alert_offer: _o, ...rest } = r.res.structuredContent!;
      if (p.name === 'openai') delete (rest as Sc).tell_user, delete (g as Sc).tell_user;
      assert.deepEqual(rest, g);
    } finally { restore(); }
  });

  test(`[on] ${p.name}: no offer when optimize_cart fails`, async () => {
    const restore = on();
    try {
      const r = await callTool('optimize_cart', { eans: E }, p.opts, jsonRes(200, { success: false, error: 'missing_prices', missing_eans: [E[0]] }));
      assert.ok(!r.res.content[0]!.text.includes('create_price_alert'));
      assert.equal(r.res.structuredContent?.alert_offer, undefined);
    } finally { restore(); }
  });

  test(`[on] ${p.name}: sends exactly the agreed request with the secret header; success text`, async () => {
    const restore = on();
    try {
      const r = await callTool('create_price_alert', VALID, p.opts, jsonRes(200, { success: true, state: 'confirmation_sent', baselineTotal: 120.5, itemCount: 2, dropped: [] }));
      const calls = r.seen.filter(s => s.url === '/api/alerts');
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.method, 'POST');
      assert.equal(calls[0]!.headers['x-bikefuchs-mcp'], SECRET);
      assert.deepEqual(JSON.parse(calls[0]!.body), { email: MAIL, items: [{ ean: E[0], qty: 2 }, { ean: E[1], qty: 1 }], country: 'DE', targetTotal: 89.9, consent: true });
      assert.equal(Object.keys(JSON.parse(calls[0]!.body)).length, 5);
      assert.equal(r.res.isError ?? false, false);
      assert.equal(r.res.content[0]!.text, `Fast geschafft: Wir haben eine Bestätigungsmail an ${MAIL} geschickt. Erst nach dem Klick darin ist der Preisalarm aktiv (Wunschpreis 89,90 €, läuft 90 Tage). Die E-Mail-Adresse ist nur dafür gespeichert und wird spätestens 30 Tage nach Ablauf oder Abmeldung gelöscht.`);
      assert.equal(r.res.structuredContent!.state, 'confirmation_sent');
      assert.equal(r.res.structuredContent!.message, r.res.content[0]!.text);
    } finally { restore(); }
  });

  test(`[on] ${p.name}: already_pending shows the STORED target (verbatim text in content + structuredContent.message; no target_total field)`, async () => {
    const restore = on();
    try {
      // requested 165, stored 170 (the measured bug): the text must say 170,00
      const r = await callTool('create_price_alert', { ...VALID, targetTotal: 165 }, p.opts, jsonRes(200, { success: true, state: 'already_pending', baselineTotal: 200, itemCount: 2, dropped: [], targetTotal: 170 }));
      const expected = `Für diesen Warenkorb wartet bereits eine Bestätigungsmail an ${MAIL}. Es gilt der Wunschpreis aus deiner ersten Anfrage: 170,00 €. Erst nach dem Klick in der E-Mail ist der Preisalarm aktiv (läuft 90 Tage). Die E-Mail-Adresse ist nur dafür gespeichert und wird spätestens 30 Tage nach Ablauf oder Abmeldung gelöscht.`;
      assert.equal(r.res.isError ?? false, false);
      assert.equal(r.res.content[0]!.text, expected);
      assert.equal(r.res.structuredContent!.message, expected);
      assert.ok(!('target_total' in r.res.structuredContent!));
      assert.ok(r.res.structuredContent!.message.includes('170,00 €'));
      assert.ok(!r.res.content[0]!.text.includes('165'));
      // the request itself still carries the REQUESTED target
      assert.equal(JSON.parse(r.seen.find(x => x.url === '/api/alerts')!.body).targetTotal, 165);
    } finally { restore(); }
  });

  test(`[on] ${p.name}: confirmation_sent uses the stored target when present; falls back to the requested one when the field is missing`, async () => {
    const restore = on();
    try {
      const a = await callTool('create_price_alert', { ...VALID, targetTotal: 165 }, p.opts, jsonRes(200, { success: true, state: 'confirmation_sent', baselineTotal: 1, itemCount: 2, dropped: [], targetTotal: 165.5 }));
      assert.ok(a.res.content[0]!.text.includes('Wunschpreis 165,50 €'));
      assert.ok(!('target_total' in a.res.structuredContent!));
      // old main app (no targetTotal): confirmation_sent text unchanged, already_pending falls back to the input
      const b = await callTool('create_price_alert', { ...VALID, targetTotal: 165 }, p.opts, jsonRes(200, { success: true, state: 'confirmation_sent', baselineTotal: 1, itemCount: 2, dropped: [] }));
      assert.ok(b.res.content[0]!.text.includes('(Wunschpreis 165,00 €, läuft 90 Tage)'));
      const c = await callTool('create_price_alert', { ...VALID, targetTotal: 165 }, p.opts, jsonRes(200, { success: true, state: 'already_pending', baselineTotal: 1, itemCount: 2, dropped: [] }));
      assert.ok(c.res.content[0]!.text.includes('Es gilt der Wunschpreis aus deiner ersten Anfrage: 165,00 €.'));
      // garbage values are ignored
      for (const bad of [0, -3, 'abc', null]) {
        const d = await callTool('create_price_alert', { ...VALID, targetTotal: 165 }, p.opts, jsonRes(200, { success: true, state: 'already_pending', targetTotal: bad }));
        assert.ok(d.res.content[0]!.text.includes('165,00 €'), String(bad));
      }
    } finally { restore(); }
  });

  test(`[on] ${p.name}: already_pending and dropped items`, async () => {
    const restore = on();
    try {
      const r = await callTool('create_price_alert', VALID, p.opts, jsonRes(200, { success: true, state: 'already_pending', baselineTotal: 1, itemCount: 1, dropped: ['Kette X'] }));
      const t = r.res.content[0]!.text;
      assert.ok(t.includes('bereits eine Bestätigungsmail') && t.includes('Kette X') && t.includes('90 Tage'));
      assert.equal(r.res.structuredContent!.state, 'already_pending');
      assert.deepEqual(r.res.structuredContent!.dropped, ['Kette X']);
    } finally { restore(); }
  });

  test(`[on] ${p.name}: every error code maps to a German message (no API free text, no shop names)`, async () => {
    const restore = on();
    try {
      const table: Array<[number, string, string]> = [
        [400, 'invalid_email', ERROR_MESSAGES.invalid_email], [400, 'invalid_cart', ERROR_MESSAGES.invalid_cart],
        [400, 'invalid_target', ERROR_MESSAGES.invalid_target], [400, 'consent_required', ERROR_MESSAGES.consent_required],
        [422, 'no_offers', ERROR_MESSAGES.no_offers], [409, 'too_many_alerts', ERROR_MESSAGES.too_many_alerts],
        [429, 'rate_limited', ERROR_MESSAGES.rate_limited], [503, 'limiter_unavailable', ERROR_MESSAGES.limiter_unavailable],
        [502, 'mail_failed', ERROR_MESSAGES.mail_failed], [500, 'internal', ERROR_MESSAGES.internal],
        [401, 'unauthorized', ERROR_MESSAGES.unavailable], [418, 'something_new', ERROR_MESSAGES.unavailable],
      ];
      for (const [status, code, expected] of table) {
        const r = await callTool('create_price_alert', VALID, p.opts, jsonRes(status, { success: false, error: code, message: 'RAW FREE TEXT BIKE24 internal feed' }));
        assert.equal(r.res.isError, true, code);
        assert.equal(r.res.content[0]!.text, expected, code);
        assert.equal(r.res.structuredContent!.message, expected, code);
        assert.ok(!/RAW FREE TEXT|BIKE24|feed/i.test(r.res.content[0]!.text), code);
      }
      // 401 and unknown codes must not expose the code to the user
      const r401 = await callTool('create_price_alert', VALID, p.opts, jsonRes(401, { success: false, error: 'invalid_email' }));
      assert.equal(r401.res.content[0]!.text, ERROR_MESSAGES.unavailable);
    } finally { restore(); }
  });

  test(`[on] ${p.name}: target_too_high mentions the best total`, async () => {
    const restore = on();
    try {
      const r = await callTool('create_price_alert', VALID, p.opts, jsonRes(422, { success: false, error: 'target_too_high', message: 'x', bestTotal: 1234.5 }));
      assert.equal(r.res.isError, true);
      assert.ok(r.res.content[0]!.text.includes('1.234,50 €'));
      assert.equal(r.res.structuredContent!.best_total, 1234.5);
      assert.equal(r.res.structuredContent!.error_code, 'target_too_high');
    } finally { restore(); }
  });

  test(`[on] ${p.name}: non-JSON body, network failure and missing secret ⇒ neutral message`, async () => {
    const restore = on();
    try {
      const a = await callTool('create_price_alert', VALID, p.opts, () => new Response('<html>boom</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }));
      assert.equal(a.res.content[0]!.text, ERROR_MESSAGES.unavailable);
      const b = await callTool('create_price_alert', VALID, p.opts, () => { throw new Error('ECONNRESET'); });
      assert.equal(b.res.content[0]!.text, ERROR_MESSAGES.unavailable);
    } finally { restore(); }
    const r2 = setEnv({ [p.flag]: 'true', MCP_INTERNAL_SECRET: undefined });
    try {
      const c = await callTool('create_price_alert', VALID, p.opts);
      assert.equal(c.seen.filter(s => s.url === '/api/alerts').length, 0, 'no secret ⇒ no call');
      assert.equal(c.res.content[0]!.text, ERROR_MESSAGES.unavailable);
    } finally { r2(); }
  });

  // ── 3. validation in the stub, before any call ──────────────────────────────────────────────────────────────────────
  test(`[on] ${p.name}: invalid input never calls the main app`, async () => {
    const restore = on();
    try {
      const bad: Array<[string, unknown]> = [
        ['email no @', { ...VALID, email: 'nope' }], ['email empty', { ...VALID, email: '' }], ['email space', { ...VALID, email: 'a b@c.de' }],
        ['email too long', { ...VALID, email: 'a'.repeat(250) + '@x.de' }],
        ['items empty', { ...VALID, items: [] }], ['items 21', { ...VALID, items: Array.from({ length: 21 }, (_, i) => ({ ean: String(4000000000000 + i), qty: 1 })) }],
        ['ean letters', { ...VALID, items: [{ ean: '12ab5678', qty: 1 }] }], ['ean short', { ...VALID, items: [{ ean: '1234567', qty: 1 }] }],
        ['qty 0', { ...VALID, items: [{ ean: E[0], qty: 0 }] }], ['qty 100', { ...VALID, items: [{ ean: E[0], qty: 100 }] }], ['qty 1.5', { ...VALID, items: [{ ean: E[0], qty: 1.5 }] }],
        ['country FR', { ...VALID, country: 'FR' }], ['country missing', { ...VALID, country: undefined }],
        ['target 0', { ...VALID, targetTotal: 0 }], ['target negative', { ...VALID, targetTotal: -5 }], ['target string', { ...VALID, targetTotal: 'abc' }],
        ['no consent', { ...VALID, user_consent: undefined }], ['consent false', { ...VALID, user_consent: false }],
      ];
      for (const [label, args] of bad) {
        const r = await callTool('create_price_alert', args, p.opts);
        assert.equal(r.seen.filter(s => s.url === '/api/alerts').length, 0, label);
        assert.equal(r.res?.isError ?? true, true, label);
      }
    } finally { restore(); }
  });

  // ── 4. no e-mail / secret in logs ───────────────────────────────────────────────────────────────────────────────────
  test(`[on] ${p.name}: neither e-mail nor secret appears in any log line (success, error, network failure)`, async () => {
    const restore = on();
    try {
      const runs = [
        await callTool('create_price_alert', VALID, p.opts, jsonRes(200, { success: true, state: 'confirmation_sent', baselineTotal: 1, itemCount: 2, dropped: [] })),
        await callTool('create_price_alert', VALID, p.opts, jsonRes(400, { success: false, error: 'invalid_email', message: MAIL })),
        await callTool('create_price_alert', VALID, p.opts, () => new Response(`bad ${MAIL} ${SECRET}`, { status: 500, headers: { 'Content-Type': 'text/plain' } })),
        await callTool('create_price_alert', VALID, p.opts, () => { throw new Error(`fail ${MAIL} ${SECRET}`); }),
        await callTool('create_price_alert', { ...VALID, email: 'nope' }, p.opts),
      ];
      const all = runs.flatMap(r => r.logs).join('\n');
      assert.ok(all.includes('create_price_alert'), 'tool logs something');
      assert.ok(!all.includes(MAIL) && !all.includes('tester.person') && !all.includes(SECRET), 'no PII/secret in logs');
    } finally { restore(); }
  });
}

// ── 5. pure helpers ───────────────────────────────────────────────────────────────────────────────────────────────────
test('validateAlertInput: accepts a valid input, rejects out-of-range values with German text', () => {
  assert.equal(validateAlertInput({ email: MAIL, items: [{ ean: E[0]!, qty: 99 }], country: 'AT', targetTotal: 0.01 }), null);
  assert.equal(validateAlertInput({ email: MAIL, items: [{ ean: E[0]!, qty: 1 }], country: 'AT', targetTotal: Infinity }), ERROR_MESSAGES.invalid_target);
});
test('mapAlertResponse: 200 with an unknown state is not success', () => {
  const o = mapAlertResponse(200, { success: true, state: 'weird' }, { email: MAIL, items: [{ ean: E[0]!, qty: 1 }], country: 'DE', targetTotal: 5 });
  assert.equal(o.ok, false);
});

// ── 6. tools/list fingerprints (bytes + sha256) ───────────────────────────────────────────────────────────────────────
// -main = captured from unmodified origin/main (a0515b1 = production); -on = baseline of THIS branch with the profile's flag ON.
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const PINNED: Record<string, { bytes: number; sha256: string }> = {
  'tools-list-main.claude': { bytes: 24924, sha256: 'ffd1bc8d37567c4fcd4e7a8e5b0c2e21a1c16ecfbd6e4427f2421aea439e82d3' },
  'tools-list-on.claude': { bytes: 29821, sha256: 'c64137281a82294e0b571163da65b4f4dd61e455fc6d1784c8e7888be7cfc610' },
  'tools-list-main.openai': { bytes: 28430, sha256: 'def9b1bcaa13e1b16cac0e241ee7e0f6d4480866d1a0af23320305847cd19c1f' },
  'tools-list-on.openai': { bytes: 33327, sha256: '308ba45848f0694f39807a8e08c3700a6da2ceca09ed6233ce30a36805598a95' },
};
for (const p of PROFILES) {
  for (const mode of ['main', 'on'] as const) {
    test(`[fingerprint] ${p.name} flag ${mode === 'main' ? 'OFF' : 'ON'}: live tools/list ≡ pinned baseline (bytes + sha256)`, async () => {
      const restore = setEnv({ [p.flag]: mode === 'on' ? 'true' : undefined, [p.other]: undefined, MCP_INTERNAL_SECRET: SECRET });
      try {
        const live = JSON.stringify((await toolsList(p.opts)), null, 1);
        const key = `tools-list-${mode}.${p.name}`;
        const file = fs.readFileSync(path.join(__dirname, 'fixtures/b533', `${key}.json`));
        assert.equal(file.length, PINNED[key]!.bytes, 'baseline file bytes');
        assert.equal(sha(file), PINNED[key]!.sha256, 'baseline file sha256');
        assert.equal(Buffer.byteLength(live), PINNED[key]!.bytes, 'live bytes');
        assert.equal(sha(live), PINNED[key]!.sha256, 'live sha256');
        assert.equal((JSON.parse(live).tools as unknown[]).length, mode === 'on' ? 8 : 7);
      } finally { restore(); }
    });
  }
}

// ── 7. newsletter opt-in (B533_NEWSLETTER_MCP_ENABLED, default OFF) ───────────────────────────────────────────────────
const NL_FLAG = 'B533_NEWSLETTER_MCP_ENABLED';
const NL_SENTENCE = 'Mit dem Klick bestätigst du auch die Neuigkeiten von Bikefuchs.';
const NL_OFFER = 'Soll ich dir einen kostenlosen Preisalarm stellen? Dann bekommst du eine E-Mail, sobald dieser Warenkorb inkl. Versand deinen Wunschpreis erreicht. Dafür bräuchte ich deine E-Mail-Adresse und deinen Wunschpreis. Wenn du magst, schicken wir dir außerdem gelegentlich Neuigkeiten von Bikefuchs – freiwillig und jederzeit abbestellbar, sag einfach dazu, ob du das möchtest. Du bestätigst danach alles per Klick in einer E-Mail.';
const NL_REPLY = (mail: string, t: string) => `Fast geschafft: Wir haben eine Bestätigungsmail an ${mail} geschickt. Erst nach dem Klick darin ist der Preisalarm aktiv (Wunschpreis ${t} €, läuft 90 Tage). Mit dem Klick bestätigst du auch die Neuigkeiten von Bikefuchs. Für den Preisalarm speichern wir deine Adresse höchstens bis 30 Tage nach Ablauf oder Abmeldung, für die Neuigkeiten bis du sie abbestellst.`;
const NL_PINNED: Record<string, { bytes: number; sha256: string }> = {
  'tools-list-nl.claude': { bytes: 30491, sha256: 'f7717e401533f63ffe4ac1146b1295a671c48ef500b8c6cfe79f246d630c8abf' },
  'tools-list-nl.openai': { bytes: 33997, sha256: 'c816a7f8535abdcece8011a0e81f80584028d7c246aa5315e8b0bdc8845428db' },
};
const OK_BODY = { success: true, state: 'confirmation_sent', baselineTotal: 100, itemCount: 2, dropped: [], targetTotal: 89.9 };
const alertCalls = (seen: Seen[]) => seen.filter(s => s.url === '/api/alerts');

for (const p of PROFILES) {
  test(`[newsletter] ${p.name}: newsletter flag alone (alert flag OFF) changes nothing`, async () => {
    const restore = setEnv({ [p.flag]: undefined, [p.other]: undefined, [NL_FLAG]: 'true', MCP_INTERNAL_SECRET: SECRET });
    try {
      const live = JSON.stringify(await toolsList(p.opts), null, 1);
      const key = `tools-list-main.${p.name}`;
      assert.equal(sha(live), PINNED[key]!.sha256);
    } finally { restore(); }
  });

  test(`[newsletter] ${p.name}: flag ON ⇒ pinned new baseline (bytes + sha256), optional field, annotations unchanged`, async () => {
    const restore = setEnv({ [p.flag]: 'true', [p.other]: undefined, [NL_FLAG]: 'true', MCP_INTERNAL_SECRET: SECRET });
    try {
      const live = JSON.stringify(await toolsList(p.opts), null, 1);
      const key = `tools-list-nl.${p.name}`;
      const file = fs.readFileSync(path.join(__dirname, 'fixtures/b533', `${key}.json`));
      assert.equal(file.length, NL_PINNED[key]!.bytes);
      assert.equal(sha(file), NL_PINNED[key]!.sha256);
      assert.equal(Buffer.byteLength(live), NL_PINNED[key]!.bytes);
      assert.equal(sha(live), NL_PINNED[key]!.sha256);
      const tools = JSON.parse(live).tools as Array<Sc>;
      assert.equal(tools.length, 8);
      const t = tools.find(x => x.name === 'create_price_alert')!;
      assert.equal(t.inputSchema.properties.newsletter_consent.type, 'boolean');
      assert.equal(t.inputSchema.properties.newsletter_consent.default, false);
      assert.ok(!t.inputSchema.required.includes('newsletter_consent'));
      assert.ok(t.description.includes('Offer the newsletter together with the price alert in the same message, as a separate optional choice.'));
      assert.ok(t.description.includes('Never ask again in a follow-up just to get a newsletter answer.'));
      assert.ok(t.inputSchema.properties.newsletter_consent.description.startsWith('Optional. Set true ONLY if the user explicitly said yes to receiving occasional news'));
      assert.deepEqual(t.annotations, { title: 'Preisalarm stellen', readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false });
      // every other tool is identical to the plain flag-ON baseline
      const on = fx('b533', `tools-list-on.${p.name}.json`).tools as Array<Sc>;
      for (const o of on.filter(x => x.name !== 'create_price_alert')) assert.deepEqual(tools.find(x => x.name === o.name), o);
      // the output schema is unchanged
      assert.deepEqual(t.outputSchema, on.find(x => x.name === 'create_price_alert')!.outputSchema);
    } finally { restore(); }
  });

  test(`[newsletter] ${p.name}: flag OFF (alert ON) with newsletter_consent sent anyway ⇒ ignored, body has no newsletterConsent`, async () => {
    const restore = setEnv({ [p.flag]: 'true', [p.other]: undefined, [NL_FLAG]: undefined, MCP_INTERNAL_SECRET: SECRET });
    try {
      const r = await callTool('create_price_alert', { ...VALID, newsletter_consent: true }, p.opts, jsonRes(200, OK_BODY));
      assert.ok(!r.res.isError);
      assert.ok(!('newsletterConsent' in JSON.parse(alertCalls(r.seen)[0]!.body)));
      assert.ok(!r.res.content[0]!.text.includes(NL_SENTENCE));
    } finally { restore(); }
  });

  test(`[newsletter] ${p.name}: flag ON — without field ⇒ forwards newsletterConsent:false, plain reply`, async () => {
    const restore = setEnv({ [p.flag]: 'true', [p.other]: undefined, [NL_FLAG]: 'true', MCP_INTERNAL_SECRET: SECRET });
    try {
      const r = await callTool('create_price_alert', VALID, p.opts, jsonRes(200, OK_BODY));
      assert.ok(!r.res.isError);
      const body = JSON.parse(alertCalls(r.seen)[0]!.body);
      assert.equal(body.newsletterConsent, false);
      assert.equal(body.consent, true);
      assert.ok(!r.res.content[0]!.text.includes(NL_SENTENCE));
      assert.ok(!r.res.structuredContent!.message.includes(NL_SENTENCE));
    } finally { restore(); }
  });

  test(`[newsletter] ${p.name}: flag ON — newsletter_consent:false ⇒ forwards false, plain reply`, async () => {
    const restore = setEnv({ [p.flag]: 'true', [p.other]: undefined, [NL_FLAG]: 'true', MCP_INTERNAL_SECRET: SECRET });
    try {
      const r = await callTool('create_price_alert', { ...VALID, newsletter_consent: false }, p.opts, jsonRes(200, OK_BODY));
      assert.equal(JSON.parse(alertCalls(r.seen)[0]!.body).newsletterConsent, false);
      assert.ok(!r.res.content[0]!.text.includes(NL_SENTENCE));
    } finally { restore(); }
  });

  test(`[newsletter] ${p.name}: flag ON — newsletter_consent:true ⇒ forwards true, sentence appended in content and structuredContent.message (no new fields)`, async () => {
    const restore = setEnv({ [p.flag]: 'true', [p.other]: undefined, [NL_FLAG]: 'true', MCP_INTERNAL_SECRET: SECRET });
    try {
      const plain = await callTool('create_price_alert', VALID, p.opts, jsonRes(200, OK_BODY));
      const r = await callTool('create_price_alert', { ...VALID, newsletter_consent: true }, p.opts, jsonRes(200, OK_BODY));
      const body = JSON.parse(alertCalls(r.seen)[0]!.body);
      assert.deepEqual(body, { newsletterConsent: true, email: MAIL, items: VALID.items, country: 'DE', targetTotal: 89.9, consent: true });
      assert.equal(alertCalls(r.seen)[0]!.headers['x-bikefuchs-mcp'], SECRET);
      const text = r.res.content[0]!.text;
      assert.equal(text, NL_REPLY(MAIL, '89,90'));
      assert.notEqual(text, plain.res.content[0]!.text);
      assert.equal(r.res.structuredContent!.message, text);
      assert.deepEqual(Object.keys(r.res.structuredContent!).sort(), Object.keys(plain.res.structuredContent!).sort());
      assert.ok(!r.logs.join('\n').includes(MAIL));
    } finally { restore(); }
  });

  test(`[newsletter] ${p.name}: consent true but errors / already_pending ⇒ no newsletter sentence`, async () => {
    const restore = setEnv({ [p.flag]: 'true', [p.other]: undefined, [NL_FLAG]: 'true', MCP_INTERNAL_SECRET: SECRET });
    try {
      const a = await callTool('create_price_alert', { ...VALID, newsletter_consent: true }, p.opts, jsonRes(200, { ...OK_BODY, state: 'already_pending' }));
      assert.ok(!a.res.content[0]!.text.includes(NL_SENTENCE));
      const e = await callTool('create_price_alert', { ...VALID, newsletter_consent: true }, p.opts, jsonRes(429, { error: 'rate_limited' }));
      assert.equal(e.res.isError, true);
      assert.ok(!e.res.content[0]!.text.includes(NL_SENTENCE));
    } finally { restore(); }
  });

  test(`[newsletter] ${p.name}: offer_text — newsletter flag ON gives the combined text, alert-only ON keeps today's text; rest of directive unchanged`, async () => {
    const mk = (nl: string | undefined) => setEnv({ [p.flag]: 'true', [p.other]: undefined, [NL_FLAG]: nl, MCP_INTERNAL_SECRET: SECRET });
    const run = async () => callTool('optimize_cart', { eans: [...E, E[0]!] }, p.opts, jsonRes(200, fx('b538', 'api-optimize-korbE_plain.json')));
    let r1, r0;
    let restore = mk(undefined);
    try { r0 = await run(); } finally { restore(); }
    restore = mk('true');
    try { r1 = await run(); } finally { restore(); }
    const o0 = r0.res.structuredContent!.alert_offer, o1 = r1.res.structuredContent!.alert_offer;
    assert.equal(o0.offer_text, ALERT_OFFER_TEXT_DE);
    assert.equal(o1.offer_text, NL_OFFER);
    assert.ok(r1.res.content[0]!.text.includes(NL_OFFER) && !r1.res.content[0]!.text.includes(ALERT_OFFER_TEXT_DE));
    assert.ok(r0.res.content[0]!.text.includes(ALERT_OFFER_TEXT_DE));
    const { offer_text: _a, ...rest0 } = o0; const { offer_text: _b, ...rest1 } = o1;
    assert.deepEqual(rest1, rest0, 'directive/items/link unchanged');
  });

  test(`[newsletter] ${p.name}: already_pending with consent true keeps the stored-target text; confirmation_sent with consent false ≡ today`, async () => {
    const restore = setEnv({ [p.flag]: 'true', [p.other]: undefined, [NL_FLAG]: 'true', MCP_INTERNAL_SECRET: SECRET });
    try {
      const a = await callTool('create_price_alert', { ...VALID, newsletter_consent: true }, p.opts, jsonRes(200, { ...OK_BODY, state: 'already_pending', targetTotal: 170 }));
      assert.equal(a.res.content[0]!.text, `Für diesen Warenkorb wartet bereits eine Bestätigungsmail an ${MAIL}. Es gilt der Wunschpreis aus deiner ersten Anfrage: 170,00 €. Erst nach dem Klick in der E-Mail ist der Preisalarm aktiv (läuft 90 Tage). Die E-Mail-Adresse ist nur dafür gespeichert und wird spätestens 30 Tage nach Ablauf oder Abmeldung gelöscht.`);
      assert.equal(a.res.structuredContent!.message, a.res.content[0]!.text);
      const f = await callTool('create_price_alert', { ...VALID, newsletter_consent: false }, p.opts, jsonRes(200, OK_BODY));
      assert.equal(f.res.content[0]!.text, `Fast geschafft: Wir haben eine Bestätigungsmail an ${MAIL} geschickt. Erst nach dem Klick darin ist der Preisalarm aktiv (Wunschpreis 89,90 €, läuft 90 Tage). Die E-Mail-Adresse ist nur dafür gespeichert und wird spätestens 30 Tage nach Ablauf oder Abmeldung gelöscht.`);
    } finally { restore(); }
  });

  test(`[newsletter] ${p.name}: old client schema (no field) still works while flag ON`, async () => {
    const restore = setEnv({ [p.flag]: 'true', [p.other]: undefined, [NL_FLAG]: 'true', MCP_INTERNAL_SECRET: SECRET });
    try {
      const r = await callTool('create_price_alert', VALID, p.opts, jsonRes(200, OK_BODY));
      assert.equal(r.res.structuredContent!.success, true);
    } finally { restore(); }
  });
}
