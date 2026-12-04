/**
 * B-581 shape diagnostic + Mcp-Session-Id issuing (production, dark).
 *  [a] both flags unset: no [B581-DIAG] output, no session header, responses identical to flag-on
 *  [b] diag on: shapes logged; NO raw header / query / _meta / UA / IP value in any [B581-DIAG] line;
 *      hashes are HMACs (stable, salt-bound); no usable salt → "none", no fallback key
 *  [c] diag adds no log line besides its own and emits no Umami event
 *  [d] issuing: header only on a successful initialize, only with its flag, body identical (early exit on/off);
 *      an echoed id — even from a "different instance" (every request builds a fresh transport) — is ignored
 * Run: npm run test:b581diag
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { NextRequest } from 'next/server';

process.env.UMAMI_WEBSITE_ID = 'b581diag-test-website';
const umamiBodies: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = String(typeof input === 'string' ? input : (input as { url?: string }).url ?? input);
  if (url.includes('umami.is')) {
    umamiBodies.push(String(init?.body ?? ''));
    return new Response('{}', { status: 200 });
  }
  return realFetch(input as RequestInfo, init as RequestInit);
}) as typeof fetch;

// Capture every console channel (production filters console.log, but be strict).
const lines: string[] = [];
for (const ch of ['info', 'warn', 'error', 'log'] as const) {
  const orig = console[ch].bind(console);
  console[ch] = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); void orig; };
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handle } = require('../app/lib/mcpServer') as typeof import('../app/lib/mcpServer');

const SALT = 'b581-diag-test-salt-0123456789ab';
const RAW = {
  session: '7b2d5c1e-0a3f-4d68-9f4e-1c2d3e4f5a6b',
  oaiHeader: 'RAW-OPENAI-HEADER-VALUE-9911',
  auth: 'Bearer RAW-AUTH-TOKEN-5522',
  ua: 'RAW-UA-PRODUCT/9.9 (secret-build)',
  ip: '203.0.113.77',
  queryT: 'RAW-QUERY-TOKEN-3344',
  bypass: 'RAW-BYPASS-SECRET-6677',
  metaSession: 'conv-RAW-META-SESSION-1234',
  metaSubject: 'v1/RAW-META-SUBJECT-5678',
  metaUa: 'RAW-META-USERAGENT-4321',
  metaCity: 'RAW-META-CITY-Vienna',
  arg: 'RAW-TOOL-ARGUMENT-0042',
};
const ENV = ['B581_SHAPE_DIAG', 'B581_ISSUE_SESSION_ID', 'B581_DIAG_SALT', 'B477_EARLY_EXIT_ENABLED', 'VERCEL_ENV'];
function setEnv(v: Record<string, string | undefined>) {
  for (const k of ENV) delete process.env[k];
  for (const [k, val] of Object.entries(v)) if (val !== undefined) process.env[k] = val;
}
let n = 0;
function toNext(req: Request): NextRequest { return Object.assign(req, { nextUrl: new URL(req.url) }) as unknown as NextRequest; }
function post(path: string, body: unknown, headers: Record<string, string> = {}, ua = 'Claude-User'): NextRequest {
  return toNext(new Request(`https://mcp.bikefuchs.com${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'x-vercel-forwarded-for': `34.153.190.${(++n % 200) + 1}`, 'user-agent': ua, ...headers },
    body: JSON.stringify(body),
  }));
}
const INIT = { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'b581diag', version: '0' } } };
const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const SHOP = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_shop_info', arguments: {} } };
const CLAUDE = { feedOnly: false } as const;
const OPENAI = { feedOnly: true, renderProfile: 'openai' } as const;
const hmac8 = (v: string, salt = SALT) => createHmac('sha256', salt).update(v).digest('hex').slice(0, 8);
const diagLines = () => lines.filter((l) => l.includes('[B581-DIAG]'));
async function snap(res: Response) { return { status: res.status, ct: res.headers.get('content-type'), body: await res.text(), headers: [...res.headers.keys()].sort() }; }
async function settle() { await new Promise((r) => setTimeout(r, 200)); }

after(() => { globalThis.fetch = realFetch; });

test('[a] flags unset: no diag output, no session header; responses identical to flag-on', async () => {
  for (const ch of [{ p: '/mcp', o: CLAUDE }, { p: '/mcp/openai', o: OPENAI }]) {
    for (const early of ['true', undefined]) {
      setEnv({ B477_EARLY_EXIT_ENABLED: early });
      lines.length = 0;
      const offInit = await snap(await handle(post(ch.p, INIT), ch.o));
      const offList = await snap(await handle(post(ch.p, LIST), ch.o));
      const offShop = await snap(await handle(post(ch.p, SHOP), ch.o));
      assert.equal(diagLines().length, 0, 'flag unset must print no [B581-DIAG] line');
      assert.ok(!offInit.headers.includes('mcp-session-id'));
      for (const bad of ['true ', 'TRUE', '1', 'yes', 'false']) {
        setEnv({ B477_EARLY_EXIT_ENABLED: early, B581_SHAPE_DIAG: bad.trim() === 'true' ? 'True' : bad, B581_ISSUE_SESSION_ID: bad });
        lines.length = 0;
        await handle(post(ch.p, LIST), ch.o);
        assert.equal(diagLines().length, 0, `only exact "true" turns the diag on (got ${bad})`);
        assert.ok(!(await snap(await handle(post(ch.p, INIT), ch.o))).headers.includes('mcp-session-id'));
      }
      setEnv({ B477_EARLY_EXIT_ENABLED: early, B581_SHAPE_DIAG: 'true', B581_DIAG_SALT: SALT });
      const onInit = await snap(await handle(post(ch.p, INIT), ch.o));
      const onList = await snap(await handle(post(ch.p, LIST), ch.o));
      const onShop = await snap(await handle(post(ch.p, SHOP), ch.o));
      assert.deepEqual(onInit, offInit);
      assert.deepEqual(onList, offList);
      assert.deepEqual(onShop, offShop);
    }
  }
});

test('[b] diag on: shapes + hashes only; no raw header/query/_meta/UA/IP value in any [B581-DIAG] line', async () => {
  setEnv({ B581_SHAPE_DIAG: 'true', B581_DIAG_SALT: SALT });
  lines.length = 0;
  const body = { jsonrpc: '2.0', id: 9, method: 'tools/call', params: {
    name: 'search_product', arguments: { q: RAW.arg },
    _meta: { 'openai/session': RAW.metaSession, 'openai/subject': RAW.metaSubject, 'openai/userAgent': RAW.metaUa, 'openai/locale': 'de-AT', 'openai/userLocation': { city: RAW.metaCity, country: 'AT' } },
  } };
  await handle(post(`/mcp/openai?t=${RAW.queryT}&x-vercel-protection-bypass=${RAW.bypass}`, body,
    { 'mcp-session-id': RAW.session, 'x-openai-test': RAW.oaiHeader, authorization: RAW.auth, 'x-vercel-forwarded-for': RAW.ip }, RAW.ua), OPENAI);
  const d = diagLines();
  assert.equal(d.length, 1);
  const line = d[0];
  for (const [k, v] of Object.entries(RAW)) assert.ok(!line.includes(v), `raw value leaked into [B581-DIAG]: ${k}`);
  assert.ok(!line.includes(SALT), 'salt must never be logged');
  assert.ok(!/203\.0\.113/.test(line) && !/RAW-UA/.test(line));
  // shapes
  assert.match(line, /path=\/mcp\/openai method=POST kind=other rpc=tools\/call/);
  assert.match(line, /headers=[^ ]*authorization[^ ]*/); // name only
  assert.match(line, /query=t\(20\),x-vercel-protection-bypass\(22\)/);
  assert.match(line, new RegExp(`openai/session:string\\(${RAW.metaSession.length}\\)#${hmac8(RAW.metaSession)}`));
  assert.match(line, new RegExp(`openai/subject:string\\(${RAW.metaSubject.length}\\)#${hmac8(RAW.metaSubject)}`));
  assert.match(line, /openai\/userLocation:object\(2\)/); // nested object: shape only, no keys' values
  assert.match(line, new RegExp(`mcp-session-id#${hmac8(RAW.session)}`));
  assert.match(line, new RegExp(`x-openai-test#${hmac8(RAW.oaiHeader)}`));
  assert.ok(!line.includes('authorization#'), 'authorization is a name only, never hashed');
  // stable for the same value, different for a different salt; unusable salt → none, no fallback key
  lines.length = 0;
  await handle(post('/mcp/openai', body, {}, 'Claude-User'), OPENAI);
  assert.ok(diagLines()[0].includes(`openai/session:string(${RAW.metaSession.length})#${hmac8(RAW.metaSession)}`));
  for (const salt of [undefined, 'short']) {
    setEnv({ B581_SHAPE_DIAG: 'true', B581_DIAG_SALT: salt });
    lines.length = 0;
    await handle(post('/mcp/openai', body, { 'mcp-session-id': RAW.session }), OPENAI);
    const l = diagLines()[0];
    assert.ok(l.includes('openai/session:string(') && l.includes('#none') && !l.includes(`#${hmac8(RAW.metaSession)}`));
    assert.ok(!l.includes('short'));
  }
});

test('[c] diag adds no log line besides its own and emits no Umami event', async () => {
  const run = async () => { lines.length = 0; umamiBodies.length = 0;
    await handle(post('/mcp', INIT), CLAUDE); await handle(post('/mcp', LIST), CLAUDE); await handle(post('/mcp', SHOP), CLAUDE); await settle();
    return { logs: lines.filter((l) => !l.includes('[B581-DIAG]')).map((l) => l.replace(/ip=\S+/g, '')).sort(), umami: umamiBodies.length }; };
  setEnv({});
  const off = await run();
  setEnv({ B581_SHAPE_DIAG: 'true', B581_DIAG_SALT: SALT });
  const on = await run();
  assert.deepEqual(on.logs, off.logs);
  assert.equal(on.umami, off.umami, 'same number of Umami events with the diag on (the diag itself emits none)');
  assert.equal(diagLines().length, 3);
  // a bare initialize/list through the diag alone produces zero events
  setEnv({ B581_SHAPE_DIAG: 'true', B581_DIAG_SALT: SALT });
  umamiBodies.length = 0;
  await handle(post('/mcp', INIT), CLAUDE); await handle(post('/mcp', LIST), CLAUDE); await settle();
  assert.equal(umamiBodies.length, 0);
});

for (const early of ['true', undefined]) {
  test(`[d] issuing: only with its flag, only on a successful initialize, body identical (early exit ${early ?? 'off'}); echo ignored`, async () => {
    for (const ch of [{ p: '/mcp', o: CLAUDE }, { p: '/mcp/openai', o: OPENAI }]) {
      setEnv({ B477_EARLY_EXIT_ENABLED: early });
      const off = await snap(await handle(post(ch.p, INIT), ch.o));
      assert.ok(!off.headers.includes('mcp-session-id'));
      setEnv({ B477_EARLY_EXIT_ENABLED: early, B581_ISSUE_SESSION_ID: 'true' });
      const resOn = await handle(post(ch.p, INIT), ch.o);
      const issued = resOn.headers.get('mcp-session-id') ?? '';
      assert.match(issued, /^[0-9a-f-]{36}$/);
      const on = await snap(resOn);
      assert.equal(on.body, off.body);
      assert.equal(on.status, off.status);
      assert.equal(on.ct, off.ct);
      assert.deepEqual(on.headers.filter((h) => h !== 'mcp-session-id'), off.headers);
      assert.notEqual((await handle(post(ch.p, INIT), ch.o)).headers.get('mcp-session-id'), issued);
      // non-initialize and batches never get the header
      assert.equal((await handle(post(ch.p, LIST), ch.o)).headers.get('mcp-session-id'), null);
      assert.equal((await handle(post(ch.p, [INIT, LIST]), ch.o)).headers.get('mcp-session-id'), null);
      // The echoed id — also an unknown / foreign one, i.e. "a different serverless instance" — is never validated
      setEnv({ B477_EARLY_EXIT_ENABLED: early });
      const ref = await snap(await handle(post(ch.p, LIST), ch.o));
      for (const echo of [issued, 'a-session-id-this-instance-never-issued', '']) {
        const r = await snap(await handle(post(ch.p, LIST, { 'mcp-session-id': echo }), ch.o));
        assert.equal(r.status, 200);
        assert.equal(r.body, ref.body);
        const call = await snap(await handle(post(ch.p, SHOP, { 'mcp-session-id': echo }), ch.o));
        assert.equal(call.status, 200);
        assert.ok(!call.body.includes('Session not found') && !call.body.includes('Mcp-Session-Id header is required'));
      }
      // DELETE with a foreign id behaves like DELETE without one
      const del = (h: Record<string, string>) => handle(toNext(new Request(`https://mcp.bikefuchs.com${ch.p}`, { method: 'DELETE', headers: { 'user-agent': 'Claude-User', 'x-vercel-forwarded-for': `34.153.191.${(++n % 200) + 1}`, ...h } })), ch.o);
      assert.equal((await del({ 'mcp-session-id': 'never-issued-here' })).status, (await del({})).status);
    }
  });
}
