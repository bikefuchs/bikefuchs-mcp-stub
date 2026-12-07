/**
 * B-581 — MCP session analytics: sid ladder, internal flag, Mcp-Session-Id echo, EAN props,
 * /go/ session params, reliable delivery, byte-identical outputs.
 * Run: npm run test:b581
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { NextRequest } from 'next/server';

process.env.UMAMI_WEBSITE_ID = 'b581-test-website';
const umamiBodies: string[] = [];
let apiMock: (url: string, init?: { body?: unknown }) => unknown = () => ({ error: 'no mock' });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = String(typeof input === 'string' ? input : (input as { url?: string }).url ?? input);
  if (url.includes('umami.is')) {
    umamiBodies.push(String(init?.body ?? ''));
    return new Response('{}', { status: 200 });
  }
  if (url.includes('/api/')) {
    return new Response(JSON.stringify(apiMock(url, init)), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(input as RequestInfo, init as RequestInit);
}) as typeof fetch;

/* eslint-disable @typescript-eslint/no-require-imports */
const { handle } = require('../app/lib/mcpServer') as typeof import('../app/lib/mcpServer');
const sa = require('../app/lib/sessionAnalytics') as typeof import('../app/lib/sessionAnalytics');
const tr = require('../app/lib/tracking') as typeof import('../app/lib/tracking');
const { uaFamily } = require('../app/lib/uaFamily') as typeof import('../app/lib/uaFamily');
/* eslint-enable @typescript-eslint/no-require-imports */

const SALT = 'b581-monthly-salt-2026-12';
const TOKEN = 'b581-internal-token-0123456789';
const RAW_SESSION = 'chatgpt-conv-5f0c1a9e-aaaa-bbbb';
const RAW_HEADER_SESSION = '7b2d5c1e-0a3f-4d68-9f4e-1c2d3e4f5a6b';

const ENV_KEYS = ['B581_MCP_ANALYTICS_ENABLED', 'B581_SID_SALT', 'B581_UID_KEY', 'B581_INTERNAL_TOKEN', 'B581_ISSUE_SESSION_ID', 'B477_EARLY_EXIT_ENABLED', 'VERCEL_ENV'];
const ON = { B581_MCP_ANALYTICS_ENABLED: 'true' } as const;
const UID_KEY = 'b581-fixed-uid-key-not-rotating';
const RAW_SUBJECT = 'v1/SUBJECT-RAW-VALUE-aaaa1111';
const CHATGPT_UA = 'openai-mcp/1.0.0';
function setEnv(vals: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(vals)) if (v !== undefined) process.env[k] = v;
}
const CLAUDE = { feedOnly: false } as const;
const OPENAI = { feedOnly: true, renderProfile: 'openai' } as const;
let ipCounter = 0;

function toNextRequest(req: Request): NextRequest {
  return Object.assign(req, { nextUrl: new URL(req.url) }) as unknown as NextRequest;
}
function post(path: string, body: unknown, extra: Record<string, string> = {}, ua = 'Claude-User'): NextRequest {
  return toNextRequest(new Request(`https://mcp.bikefuchs.com${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'x-vercel-forwarded-for': `34.153.188.${(++ipCounter % 200) + 1}`,
      'user-agent': ua,
      ...extra,
    },
    body: JSON.stringify(body),
  }));
}
const toolCall = (name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) => ({
  jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
});
const INITIALIZE = { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'b581', version: '0' } } };
const TOOLS_LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

async function events(): Promise<Array<{ name: string; data: Record<string, string | number> }>> {
  await new Promise((r) => setTimeout(r, 200)); // @umami/node posts asynchronously
  return umamiBodies.map((b) => JSON.parse(b).payload);
}
const SEARCH_RESULT = (ean: string) => ({
  ean, product_name: `Test ${ean}`, brand: 'B', price: 10, shop: 'BOC24', shop_id: 'boc24', in_stock: true,
  purchase_url: null, product_url: null, affiliate_link: null, image_url: null,
});
function searchMock(count: number) {
  apiMock = (url) => url.includes('/api/products/search')
    ? { results: Array.from({ length: count }, (_, i) => SEARCH_RESULT(String(4000000000000 + i))), total: count }
    : { error: 'no mock' };
}

after(() => { globalThis.fetch = realFetch; });

// ── sid ladder (unit) ─────────────────────────────────────────────────────────
test('[a] sid ladder: openai/session → echoed Mcp-Session-Id → none; HMAC, 12 hex, source-bound', () => {
  const a = sa.deriveSid({ metaSession: RAW_SESSION, headerSession: RAW_HEADER_SESSION }, SALT);
  assert.equal(a.sidSource, 'openai_session');
  assert.match(a.sid!, /^[0-9a-f]{12}$/);
  const b = sa.deriveSid({ headerSession: RAW_HEADER_SESSION }, SALT);
  assert.equal(b.sidSource, 'mcp_session');
  assert.match(b.sid!, /^[0-9a-f]{12}$/);
  assert.deepEqual(sa.deriveSid({}, SALT), { sidSource: 'none' });
  assert.deepEqual(sa.deriveSid({ metaSession: RAW_SESSION }, undefined), { sidSource: 'none' }); // no salt → none
  // deterministic within a salt, different across salts (monthly rotation), never the raw value
  assert.equal(sa.deriveSid({ metaSession: RAW_SESSION }, SALT).sid, a.sid);
  assert.notEqual(sa.deriveSid({ metaSession: RAW_SESSION }, SALT + 'x').sid, a.sid);
  assert.ok(!JSON.stringify(a).includes(RAW_SESSION));
  // same raw value under the two sources must not collide
  assert.notEqual(sa.deriveSid({ metaSession: RAW_HEADER_SESSION }, SALT).sid, sa.deriveSid({ headerSession: RAW_HEADER_SESSION }, SALT).sid);
  // junk ids (whitespace, too short) are ignored, not hashed
  assert.deepEqual(sa.deriveSid({ metaSession: 'a b', headerSession: 'x' }, SALT), { sidSource: 'none' });
});

test('[b] internal token: constant-time compare, correct token only, min length', () => {
  assert.equal(sa.tokenMatches(TOKEN, TOKEN), true);
  assert.equal(sa.tokenMatches(TOKEN + 'x', TOKEN), false);
  assert.equal(sa.tokenMatches('', TOKEN), false);
  assert.equal(sa.tokenMatches(null, TOKEN), false);
  assert.equal(sa.tokenMatches('short', 'short'), false); // a too-short configured token never matches
  assert.equal(sa.tokenMatches(TOKEN, undefined), false);
});

test('[c] uaFamily: closed list claude-app | claude-code | chatgpt | codex | generic-lib | other', () => {
  const cases: Array<[string | null | undefined, string]> = [
    ['Claude-User', 'claude-app'],
    ['claude-code/2.1.3 (cli)', 'claude-code'],
    ['openai-mcp/1.0.0', 'chatgpt'],
    ['ChatGPT-User/1.0', 'chatgpt'],
    ['openai-mcp/1.0.0 (Codex)', 'codex'],
    ['python-httpx/0.27', 'generic-lib'],
    ['curl/8.4.0', 'generic-lib'],
    ['SomethingElse/1.0', 'other'],
    ['Deno/2.9.6', 'other'],
    ['', 'other'],
    [null, 'other'],
    [undefined, 'other'],
  ];
  for (const [ua, want] of cases) assert.equal(uaFamily(ua), want, String(ua));
});

test('[c2] uid: HMAC with a FIXED key; stable per subject, different across subjects, never raw, no key → none', () => {
  const u1 = sa.deriveUid({ metaSubject: RAW_SUBJECT }, UID_KEY)!;
  assert.match(u1, /^[0-9a-f]{16}$/);
  assert.equal(sa.deriveUid({ metaSubject: RAW_SUBJECT }, UID_KEY), u1, 'stable');
  assert.equal(sa.deriveUid({ headerSubject: RAW_SUBJECT }, UID_KEY), u1, 'header and _meta give the same uid');
  assert.notEqual(sa.deriveUid({ metaSubject: RAW_SUBJECT + 'x' }, UID_KEY), u1, 'different subject → different uid');
  assert.notEqual(sa.deriveUid({ metaSubject: RAW_SUBJECT }, UID_KEY + 'x'), u1, 'different key → different uid');
  assert.equal(sa.deriveUid({ metaSubject: RAW_SUBJECT }, undefined), undefined, 'no key → no uid');
  assert.equal(sa.deriveUid({}, UID_KEY), undefined);
  assert.equal(sa.deriveUid({ metaSubject: 'a b' }, UID_KEY), undefined, 'junk subject ignored');
  assert.ok(!u1.includes('SUBJECT'));
  // unaffected by the (monthly) sid salt: uid never rotates
  assert.equal(sa.deriveUid({ metaSubject: RAW_SUBJECT }, UID_KEY), u1);
});

// ── events through the real handler ───────────────────────────────────────────
test('[d] every MCP event carries clientKind + sid_source; sid from openai/session; raw value never leaves', async () => {
  setEnv({ ...ON, B581_SID_SALT: SALT });
  searchMock(3);
  umamiBodies.length = 0;
  await handle(post('/mcp/openai', toolCall('search_product', { q: 'bremsbelag' }, { 'openai/session': RAW_SESSION }), {}, 'openai-mcp/1.0'), OPENAI);
  await handle(post('/mcp', toolCall('optimize_cart', { eans: ['4000000000000'] }), { 'mcp-session-id': RAW_HEADER_SESSION }), CLAUDE);
  await handle(post('/mcp', toolCall('get_shop_info', {})), CLAUDE);
  const ev = await events();
  const search = ev.find((e) => e.name === 'MCP Search')!;
  assert.equal(search.data.sid_source, 'openai_session');
  assert.equal(search.data.sid, sa.hmacHex(SALT, `openai_session:${RAW_SESSION}`, 12));
  assert.equal(search.data.clientKind, 'chatgpt');
  const oc = ev.find((e) => e.name === 'MCP Optimize Cart')!;
  assert.equal(oc.data.sid_source, 'mcp_session');
  assert.equal(oc.data.sid, sa.hmacHex(SALT, `mcp_session:${RAW_HEADER_SESSION}`, 12));
  const info = ev.find((e) => e.name === 'MCP Shop Info')!;
  assert.equal(info.data.sid_source, 'none');
  assert.ok(!('sid' in info.data));
  for (const e of ev) { assert.ok('clientKind' in e.data); assert.ok('sid_source' in e.data); }
  const all = umamiBodies.join('\n');
  assert.ok(!all.includes(RAW_SESSION) && !all.includes(RAW_HEADER_SESSION), 'no raw session value in any Umami payload');
  assert.ok(!all.includes(SALT));
});

test('[e] openai/session wins over an echoed Mcp-Session-Id; no salt → sid_source none, no sid', async () => {
  setEnv({ ...ON, B581_SID_SALT: SALT });
  searchMock(1);
  umamiBodies.length = 0;
  await handle(post('/mcp', toolCall('search_product', { q: 'xx' }, { 'openai/session': RAW_SESSION }), { 'mcp-session-id': RAW_HEADER_SESSION }), CLAUDE);
  setEnv({ ...ON }); // flag on, no salt
  await handle(post('/mcp', toolCall('search_product', { q: 'yy' }, { 'openai/session': RAW_SESSION }), { 'mcp-session-id': RAW_HEADER_SESSION }), CLAUDE);
  const ev = (await events()).filter((e) => e.name === 'MCP Search');
  assert.equal(ev[0].data.sid_source, 'openai_session');
  assert.equal(ev[1].data.sid_source, 'none');
  assert.ok(!('sid' in ev[1].data));
});

test('[f] internal=true only with the correct token (query), token never in any payload', async () => {
  searchMock(1);
  umamiBodies.length = 0;
  setEnv({ ...ON, B581_INTERNAL_TOKEN: TOKEN });
  await handle(post(`/mcp?t=${TOKEN}`, toolCall('search_product', { q: 'ok' })), CLAUDE);
  await handle(post('/mcp?t=wrong-token-wrong-token', toolCall('search_product', { q: 'bad' })), CLAUDE);
  await handle(post('/mcp', toolCall('search_product', { q: 'none' })), CLAUDE);
  await handle(post(`/mcp/openai?t=${TOKEN}`, toolCall('search_product', { q: 'oai' })), OPENAI);
  setEnv({}); // token not configured → even the "right" string is not internal
  await handle(post(`/mcp?t=${TOKEN}`, toolCall('search_product', { q: 'unconfigured' })), CLAUDE);
  const ev = (await events()).filter((e) => e.name === 'MCP Search');
  const byQ = Object.fromEntries(ev.map((e) => [e.data.query as string, e.data.internal]));
  assert.deepEqual(byQ, { ok: 'true', bad: undefined, none: undefined, oai: 'true', unconfigured: undefined });
  assert.ok(!umamiBodies.join('\n').includes(TOKEN));
});

// ── Mcp-Session-Id issuing + byte-identical outputs ───────────────────────────
for (const early of ['true', undefined]) {
  test(`[g] initialize: header issued only with B581_MCP_ANALYTICS_ENABLED; body identical (B-477 early exit=${early ?? 'off'})`, async () => {
    for (const ch of [{ path: '/mcp', o: CLAUDE }, { path: '/mcp/openai', o: OPENAI }]) {
      setEnv({ B477_EARLY_EXIT_ENABLED: early }); // flag OFF
      const off = await handle(post(ch.path, INITIALIZE), ch.o);
      const offBody = await off.text();
      assert.equal(off.headers.get('mcp-session-id'), null);
      setEnv({ ...ON, B477_EARLY_EXIT_ENABLED: early });
      const on = await handle(post(ch.path, INITIALIZE), ch.o);
      const onBody = await on.text();
      assert.match(on.headers.get('mcp-session-id') ?? '', /^[0-9a-f-]{36}$/);
      assert.equal(onBody, offBody, 'body must be byte-identical');
      assert.equal(on.status, off.status);
      assert.equal(on.headers.get('content-type'), off.headers.get('content-type'));
      // two initializes → two different ids; later requests are NOT validated against them
      const on2 = await handle(post(ch.path, INITIALIZE), ch.o);
      assert.notEqual(on2.headers.get('mcp-session-id'), on.headers.get('mcp-session-id'));
      const list = await handle(post(ch.path, TOOLS_LIST, { 'mcp-session-id': 'whatever-unknown-id-123' }), ch.o);
      assert.equal(list.status, 200);
      // non-initialize responses never get the header
      assert.equal(list.headers.get('mcp-session-id'), null);
    }
  });
}

test('[h] tools/list and a tool output are byte-identical with all B-581 env set vs unset (no sid link params without salt)', async () => {
  searchMock(2);
  for (const ch of [{ path: '/mcp', o: CLAUDE }, { path: '/mcp/openai', o: OPENAI }]) {
    setEnv({});
    const l0 = await (await handle(post(ch.path, TOOLS_LIST), ch.o)).text();
    const s0 = await (await handle(post(ch.path, toolCall('search_product', { q: 'same' })), ch.o)).text();
    setEnv({ ...ON, B581_INTERNAL_TOKEN: TOKEN }); // no salt, request without token
    const l1 = await (await handle(post(ch.path, TOOLS_LIST), ch.o)).text();
    const s1 = await (await handle(post(ch.path, toolCall('search_product', { q: 'same' })), ch.o)).text();
    assert.equal(l1, l0);
    assert.equal(s1, s0);
    assert.ok(!s0.includes('&s=') && !s0.includes('&i=1'));
    // with salt + internal token the tools/list is STILL identical; only the /go/ links gain params
    setEnv({ ...ON, B581_SID_SALT: SALT, B581_INTERNAL_TOKEN: TOKEN });
    const l2 = await (await handle(post(`${ch.path}?t=${TOKEN}`, TOOLS_LIST), ch.o)).text();
    assert.equal(l2, l0);
  }
});

test('[i] /go/ links gain &s=<sid> (and &i=1 when internal); trusted main-app links get the params appended verbatim', async () => {
  searchMock(1);
  setEnv({ ...ON, B581_SID_SALT: SALT, B581_INTERNAL_TOKEN: TOKEN });
  const sid = sa.hmacHex(SALT, `openai_session:${RAW_SESSION}`, 12);
  const res = await handle(post(`/mcp?t=${TOKEN}`, toolCall('search_product', { q: 'zz' }, { 'openai/session': RAW_SESSION })), CLAUDE);
  const text = await res.text();
  assert.ok(text.includes(`src=mcp&loc=search_product&s=${sid}&i=1`), text.slice(0, 600));
  // external (non-internal) traffic: sid only
  const res2 = await handle(post('/mcp', toolCall('search_product', { q: 'zz' }, { 'openai/session': RAW_SESSION })), CLAUDE);
  const t2 = await res2.text();
  assert.ok(t2.includes(`loc=search_product&s=${sid}`) && !t2.includes('&i=1'));
  // ready link built by the main app (no valid EAN): params appended as plain string, original untouched
  apiMock = (url) => url.includes('/api/products/search')
    ? { results: [{ ...SEARCH_RESULT('4000000000001'), ean: null, purchase_url: 'https://bikefuchs.com/go/url?shop=boc24&u=https%3A%2F%2Fx.de%2Fa%20b&loc=search&src=mcp' }], total: 1 }
    : { error: 'no mock' };
  const t3 = await (await handle(post('/mcp', toolCall('search_product', { q: 'zz' }, { 'openai/session': RAW_SESSION })), CLAUDE)).text();
  assert.ok(t3.includes(`u=https%3A%2F%2Fx.de%2Fa%20b&loc=search&src=mcp&s=${sid}`), t3.slice(0, 800));
});

// ── EAN props ─────────────────────────────────────────────────────────────────
test('[j] EAN props: search top 10 + count; optimize EAN list (<=20, schema cap); resolve result_ean; single event per call', async () => {
  setEnv({ ...ON });
  searchMock(15);
  umamiBodies.length = 0;
  await handle(post('/mcp', toolCall('search_product', { q: 'many', max_results: 15 })), CLAUDE);
  const many = Array.from({ length: 20 }, (_, i) => String(4100000000000 + i));
  await handle(post('/mcp', toolCall('optimize_cart', { eans: many })), CLAUDE);
  await handle(post('/mcp', toolCall('optimize_cart', { eans: many.slice(0, 3) })), CLAUDE);
  apiMock = (url) => url.includes('/api/products/resolve')
    ? { ean: '4000000000009', shop_id: 'boc24', shop: 'BOC24', product_name: 'P', price: 5, in_stock: true, purchase_url: null, product_url: null }
    : { error: 'no mock' };
  await handle(post('/mcp', toolCall('resolve_product', { url: 'https://www.boc24.de/p/1' })), CLAUDE);
  apiMock = () => { throw new Error('boom'); }; // failing call still yields its single event
  await handle(post('/mcp', toolCall('search_product', { q: 'fails' })), CLAUDE);
  const ev = await events();
  const searches = ev.filter((e) => e.name === 'MCP Search');
  assert.equal(searches.length, 2, 'exactly one MCP Search per call, incl. the failing one');
  const s = searches.find((e) => e.data.query === 'many')!;
  assert.equal(s.data.result_count, 15);
  assert.equal(String(s.data.result_eans).split(',').length, 10);
  assert.ok(String(s.data.result_eans).length < 500);
  assert.ok(!('result_count' in searches.find((e) => e.data.query === 'fails')!.data));
  const ocs = ev.filter((e) => e.name === 'MCP Optimize Cart');
  const big = ocs.find((e) => e.data.product_count === 20)!;
  const small = ocs.find((e) => e.data.product_count === 3)!;
  // The tool schema itself caps optimize_cart at 20 EANs, so truncation cannot occur through MCP; the cap
  // is a safety net and is proven in [k] (joinEans).
  assert.equal(String(big.data.eans).split(',').length, 20);
  assert.ok(!('eans_truncated' in big.data));
  assert.ok(String(big.data.eans).length < 500);
  assert.equal(String(small.data.eans).split(',').length, 3);
  assert.ok(!('eans_truncated' in small.data));
  assert.equal(ev.find((e) => e.name === 'MCP Resolve')!.data.result_ean, '4000000000009');
});

test('[k] joinEans: only plausible EANs, deduped, capped, below the Umami string limit', () => {
  const r = tr.joinEans(['4000000000001', '4000000000001', 'abc', null, undefined, '12', '4000000000002'], 10);
  assert.deepEqual(r, { value: '4000000000001,4000000000002', truncated: false });
  const big = tr.joinEans(Array.from({ length: 100 }, (_, i) => String(40000000000000 + i)), 100);
  assert.ok(big.value.length <= 480 && big.truncated);
});

// ── delivery ──────────────────────────────────────────────────────────────────
test('[l] delivery: the response never waits for Umami; the promise is handed to the keep-alive hook; failures are contained', async () => {
  setEnv({ ...ON });
  const kept: Promise<unknown>[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  tr.__setTrackingTransportForTests(
    () => gate.then(() => ({})),           // Umami "is slow": settles only when we say so
    (p) => { kept.push(p); },
  );
  try {
    const t0 = Date.now();
    const res = await handle(post('/mcp', toolCall('get_shop_info', {})), CLAUDE);
    await res.text();
    assert.ok(Date.now() - t0 < 1500, 'tool response must not wait for the pending Umami POST');
    assert.ok(kept.length >= 1, 'the track promise was handed to the runtime keep-alive');
    let settled = false;
    void Promise.all(kept).then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(settled, false, 'still pending while Umami is slow');
    release();
    await Promise.all(kept);
    // a rejecting sender is logged, never thrown into the tool call
    tr.__setTrackingTransportForTests(() => Promise.reject(new Error('umami down')), (p) => { void p; });
    const res2 = await handle(post('/mcp', toolCall('get_shop_info', {})), CLAUDE);
    assert.equal(res2.status, 200);
  } finally {
    tr.__setTrackingTransportForTests(null, null);
  }
});

test('[m] privacy: no B-581 prop is ever the raw UA, IP, session id or token', async () => {
  setEnv({ ...ON, B581_SID_SALT: SALT, B581_INTERNAL_TOKEN: TOKEN });
  searchMock(1);
  umamiBodies.length = 0;
  await handle(post(`/mcp?t=${TOKEN}`, toolCall('search_product', { q: 'pp' }, { 'openai/session': RAW_SESSION, 'openai/subject': 'v1/SUBJECT-RAW-VALUE', 'openai/userAgent': 'RAW-UA-HINT' }), { 'mcp-session-id': RAW_HEADER_SESSION, 'x-vercel-forwarded-for': '203.0.113.77' }, 'Claude-User'), CLAUDE);
  await events();
  const all = umamiBodies.join('\n');
  for (const raw of [RAW_SESSION, RAW_HEADER_SESSION, TOKEN, SALT, '203.0.113.77', 'SUBJECT-RAW-VALUE', 'RAW-UA-HINT']) {
    assert.ok(!all.includes(raw), `Umami payload must not contain ${raw}`);
  }
  assert.ok(!all.includes('"uid"'), 'Claude-User traffic never gets a uid');
});

test('[n] preview deployments mark events env=preview; the session id is issued only under the flag (also on preview)', async () => {
  setEnv({ ...ON, VERCEL_ENV: 'preview' });
  umamiBodies.length = 0;
  const init = await handle(post('/mcp', INITIALIZE), CLAUDE);
  assert.match(init.headers.get('mcp-session-id') ?? '', /^[0-9a-f-]{36}$/);
  await handle(post('/mcp', toolCall('get_shop_info', {})), CLAUDE);
  const pv = (await events()).find((e) => e.name === 'MCP Shop Info')!;
  assert.equal(pv.data.env, 'preview');
  setEnv({ VERCEL_ENV: 'preview' }); // flag OFF on preview: no header, no env prop
  umamiBodies.length = 0;
  const init2 = await handle(post('/mcp', INITIALIZE), CLAUDE);
  assert.equal(init2.headers.get('mcp-session-id'), null);
  await handle(post('/mcp', toolCall('get_shop_info', {})), CLAUDE);
  const off = (await events()).find((e) => e.name === 'MCP Shop Info')!;
  assert.ok(!('env' in off.data));
});

// ── uid / uaFamily / endpoint on events; flag OFF = B-573 events ──────────────
test('[o] events carry uaFamily, endpoint, sid and (ChatGPT only) uid; raw subject never leaves', async () => {
  setEnv({ ...ON, B581_SID_SALT: SALT, B581_UID_KEY: UID_KEY });
  searchMock(1);
  umamiBodies.length = 0;
  const meta = (subj: string) => ({ 'openai/session': RAW_SESSION, 'openai/subject': subj });
  // ChatGPT, subject via _meta
  await handle(post('/mcp/openai', toolCall('search_product', { q: 'a1' }, meta(RAW_SUBJECT)), {}, CHATGPT_UA), OPENAI);
  // ChatGPT, same subject via the x-openai-subject header and a different chat (session)
  await handle(post('/mcp/openai', toolCall('search_product', { q: 'a2' }, { 'openai/session': 'another-chat-session-id' }), { 'x-openai-subject': RAW_SUBJECT }, CHATGPT_UA), OPENAI);
  // ChatGPT, a different user
  await handle(post('/mcp', toolCall('search_product', { q: 'a3' }, meta(RAW_SUBJECT + '-other')), {}, CHATGPT_UA), CLAUDE);
  // Claude app sends a subject-like value → no uid; Codex + subject → uid; Codex without subject → none
  await handle(post('/mcp', toolCall('search_product', { q: 'a4' }, meta(RAW_SUBJECT)), { 'x-openai-subject': RAW_SUBJECT }, 'Claude-User'), CLAUDE);
  await handle(post('/mcp/openai', toolCall('search_product', { q: 'a5' }, meta(RAW_SUBJECT)), { 'x-openai-subject': RAW_SUBJECT }, 'openai-mcp/1.0.0 (Codex)'), OPENAI);
  await handle(post('/mcp/openai', toolCall('search_product', { q: 'a6' }, { 'openai/session': RAW_SESSION }), {}, 'openai-mcp/1.0.0 (Codex)'), OPENAI);
  const ev = Object.fromEntries((await events()).filter((e) => e.name === 'MCP Search').map((e) => [e.data.query as string, e.data]));
  const uid = sa.deriveUid({ metaSubject: RAW_SUBJECT }, UID_KEY);
  assert.equal(ev.a1.uid, uid);
  assert.equal(ev.a2.uid, uid, 'same subject in another chat → same uid');
  assert.notEqual(ev.a1.sid, ev.a2.sid, 'but a different sid (session)');
  assert.notEqual(ev.a3.uid, uid);
  assert.ok(typeof ev.a3.uid === 'string');
  assert.ok(!('uid' in ev.a4), 'Claude never gets a uid');
  assert.equal(ev.a5.uid, uid, 'Codex + subject → the same uid derivation');
  assert.ok(!('uid' in ev.a6), 'Codex without a subject → no uid');
  assert.deepEqual([ev.a1.uaFamily, ev.a4.uaFamily, ev.a5.uaFamily, ev.a6.uaFamily], ['chatgpt', 'claude-app', 'codex', 'codex']);
  assert.deepEqual([ev.a1.endpoint, ev.a3.endpoint, ev.a4.endpoint], ['openai', 'claude', 'claude']);
  assert.equal(ev.a1.clientKind, 'chatgpt');
  const all = umamiBodies.join('\n');
  for (const raw of [RAW_SUBJECT, 'SUBJECT-RAW-VALUE', UID_KEY, RAW_SESSION, 'another-chat-session-id']) assert.ok(!all.includes(raw), raw);
  // no uid key configured → ChatGPT events simply have no uid
  setEnv({ ...ON, B581_SID_SALT: SALT });
  umamiBodies.length = 0;
  await handle(post('/mcp/openai', toolCall('search_product', { q: 'nokey' }, meta(RAW_SUBJECT)), {}, CHATGPT_UA), OPENAI);
  assert.ok(!('uid' in (await events()).find((e) => e.name === 'MCP Search')!.data));
});

test('[p] flag OFF (every other B-581 env set): events are exactly {tool props, clientKind}; no header, no link params, no extra props', async () => {
  setEnv({ B581_SID_SALT: SALT, B581_UID_KEY: UID_KEY, B581_INTERNAL_TOKEN: TOKEN, B581_ISSUE_SESSION_ID: 'true', VERCEL_ENV: 'preview' });
  searchMock(3);
  umamiBodies.length = 0;
  const kept: Promise<unknown>[] = [];
  tr.__setTrackingTransportForTests(null, (p) => { kept.push(p); });
  try {
    const res = await handle(post(`/mcp/openai?t=${TOKEN}`, toolCall('search_product', { q: 'off' }, { 'openai/session': RAW_SESSION, 'openai/subject': RAW_SUBJECT }), { 'x-openai-subject': RAW_SUBJECT }, CHATGPT_UA), OPENAI);
    const text = await res.text();
    assert.ok(!text.includes('&s=') && !text.includes('&i=1'));
    await handle(post('/mcp', toolCall('optimize_cart', { eans: ['4000000000000'] })), CLAUDE);
    const init = await handle(post('/mcp', INITIALIZE), CLAUDE);
    assert.equal(init.headers.get('mcp-session-id'), null);
    assert.equal(kept.length, 0, 'no after() keep-alive while OFF');
  } finally { tr.__setTrackingTransportForTests(null, null); }
  const ev = await events();
  const search = ev.find((e) => e.name === 'MCP Search')!;
  assert.deepEqual(search.data, { query: 'off', clientKind: 'chatgpt' });
  const oc = ev.find((e) => e.name === 'MCP Optimize Cart')!;
  assert.deepEqual(Object.keys(oc.data).sort(), ['clientKind', 'country', 'product_count']);
});

// ── stateless transport: Mcp-Session-Id is never validated ────────────────────
test('[q] stateless: tools/call and tools/list with an unknown / echoed Mcp-Session-Id, before and without any initialize, are served', async () => {
  for (const ch of [{ path: '/mcp', o: CLAUDE }, { path: '/mcp/openai', o: OPENAI }]) {
    for (const flag of [true, false]) {
      setEnv(flag ? { ...ON } : {});
      const init = await handle(post(ch.path, INITIALIZE), ch.o);
      const issued = init.headers.get('mcp-session-id') ?? 'made-up-session-id-123';
      for (const sid of [issued, 'unknown-session-id-456', '']) {
        const hdr: Record<string, string> = sid ? { 'mcp-session-id': sid } : {};
        const call = await handle(post(ch.path, toolCall('get_shop_info', {}), hdr), ch.o);
        assert.equal(call.status, 200);
        assert.ok(!(await call.text()).includes('Bad Request'));
        const list = await handle(post(ch.path, TOOLS_LIST, hdr), ch.o);
        assert.equal(list.status, 200);
      }
    }
  }
});
