/**
 * B-477 parity test — the early exit for initialize / ping / notifications/initialized
 * must answer identically to the full server path, for both channels. The early exit is
 * unconditional since B-593 (the B477_EARLY_EXIT_ENABLED env var is retired).
 *
 * Drives the REAL exports from app/lib/mcpServer.ts: b477EarlyExit() and inProcessMcpResult()
 * (a freshly built full server). Expected bytes come from the production golden files in
 * test/fixtures/b477/ and from the full server itself — never from a copied string.
 *
 *   [a] early exit result == full server result (initialize / ping)
 *   [b] early exit == production golden file for cases a–e (bytes)
 *   [c] every fall-through input returns null
 *   [e] the B-365 POST census line still fires on the early path
 *   [f] tools/list fingerprints unchanged (hard rule for B-477)
 *   [g] the "[B477] early" marker: exactly one per answered request, none on
 *       fall-through — and on console.info, which Vercel keeps
 *
 * Run: npm run test:b477
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NextRequest } from 'next/server';
import { b477EarlyExit, handle, inProcessMcpResult } from '../app/lib/mcpServer';

const FIXTURES = join(__dirname, 'fixtures', 'b477');

type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const CHANNELS: { name: string; url: string; fixture: string; opts: Opts }[] = [
  { name: '/mcp', url: 'https://mcp.bikefuchs.com/mcp', fixture: 'mcp', opts: { feedOnly: false } },
  {
    name: '/mcp/openai',
    url: 'https://mcp.bikefuchs.com/mcp/openai',
    fixture: 'mcp_openai',
    opts: { feedOnly: true, renderProfile: 'openai' },
  },
];

const BASE_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
type Case = { body: unknown; headers?: Record<string, string> };

const initialize = (protocolVersion: string, id: unknown = 1) => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: { protocolVersion, capabilities: {}, clientInfo: { name: 'b477-probe', version: '0' } },
});
const PING = { jsonrpc: '2.0', id: 2, method: 'ping' };
const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };

// Cases a–e: the production golden files exist for these (file stem = key).
const GOLDEN_CASES: Record<string, Case> = {
  a_init_20250618: { body: initialize('2025-06-18') },
  b_init_20250326: { body: initialize('2025-03-26') },
  c_init_20241105: { body: initialize('2024-11-05') },
  d_initialized: { body: INITIALIZED },
  e_ping: { body: PING },
};
const EXTRA_CASES: Record<string, Case> = {
  init_unknown_version: { body: initialize('1999-01-01') },
  init_string_id: { body: initialize('2025-06-18', 'abc') },
  ping_supported_protocol_header: { body: PING, headers: { 'mcp-protocol-version': '2025-06-18' } },
};
const FALL_THROUGH_CASES: Record<string, Case> = {
  batch_initialize: { body: [initialize('2025-06-18')] },
  batch_ping: { body: [PING] },
  initialize_without_params: { body: { jsonrpc: '2.0', id: 1, method: 'initialize' } },
  ping_with_meta: { body: { ...PING, params: { _meta: { progressToken: 1 } } } },
  initialize_with_meta: {
    body: { ...initialize('2025-06-18'), params: { ...initialize('2025-06-18').params, _meta: { progressToken: 1 } } },
  },
  bad_accept: { body: PING, headers: { Accept: 'application/json' } },
  bad_content_type: { body: PING, headers: { 'Content-Type': 'text/plain' } },
  unsupported_protocol_header_ping: { body: PING, headers: { 'mcp-protocol-version': '1999-01-01' } },
  unsupported_protocol_header_initialized: { body: INITIALIZED, headers: { 'mcp-protocol-version': '1999-01-01' } },
  invalid_json: { body: '{nope' },
  tools_list: { body: { jsonrpc: '2.0', id: 9, method: 'tools/list' } },
  server_discover: { body: { jsonrpc: '2.0', id: 3, method: 'server/discover' } },
};

function makeRequest(url: string, c: Case, method = 'POST'): Request {
  return new Request(url, {
    method,
    headers: { ...BASE_HEADERS, ...c.headers },
    body: method === 'GET' ? undefined : typeof c.body === 'string' ? c.body : JSON.stringify(c.body),
  });
}

type Snapshot = { status: number; contentType: string | null; sessionId: string | null; body: Buffer };
async function snapshot(res: Response): Promise<Snapshot> {
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    sessionId: res.headers.get('mcp-session-id'),
    body: Buffer.from(await res.arrayBuffer()),
  };
}

// Silences the [B365-DIAG] census and [B477] marker lines both paths print, and records
// them for [e] and [g]. console.log is recorded separately: Vercel production drops it,
// so a marker there would be invisible.
async function captureInfo<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[]; logLines: string[] }> {
  const originalInfo = console.info;
  const originalLog = console.log;
  const lines: string[] = [];
  const logLines: string[] = [];
  console.info = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  console.log = (...args: unknown[]) => void logLines.push(args.map(String).join(' '));
  try {
    const value = await fn();
    await new Promise((r) => setTimeout(r, 20)); // the census is fire-and-forget
    return { value, lines, logLines };
  } finally {
    console.info = originalInfo;
    console.log = originalLog;
  }
}

async function earlyExit(ch: (typeof CHANNELS)[number], c: Case): Promise<Snapshot | null> {
  const res = await b477EarlyExit(makeRequest(ch.url, c), ch.opts);
  return res ? snapshot(res) : null;
}

function assertSame(actual: Snapshot, expected: Snapshot, label: string): void {
  assert.equal(actual.status, expected.status, `${label}: status`);
  assert.equal(actual.contentType, expected.contentType, `${label}: content-type`);
  assert.equal(actual.sessionId, expected.sessionId, `${label}: mcp-session-id`);
  assert.ok(actual.body.equals(expected.body), `${label}: body bytes differ\n got: ${actual.body}\nwant: ${expected.body}`);
}

function readGolden(fixture: string, name: string): Snapshot {
  const stem = join(FIXTURES, `${fixture}__${name}`);
  const headerLines = readFileSync(`${stem}.headers.txt`, 'utf8').split(/\r?\n/);
  const header = (key: string) => {
    const line = headerLines.find((l) => l.toLowerCase().startsWith(`${key}:`));
    return line ? line.slice(key.length + 1).trim() : null;
  };
  return {
    status: Number(headerLines[0].split(' ')[1]),
    contentType: header('content-type'),
    sessionId: header('mcp-session-id'),
    body: readFileSync(`${stem}.body.txt`),
  };
}

for (const ch of CHANNELS) {
  test(`[a] ${ch.name}: early exit result == full server result`, async () => {
    await captureInfo(async () => {
      for (const [name, c] of Object.entries({ ...GOLDEN_CASES, ...EXTRA_CASES })) {
        const early = await earlyExit(ch, c);
        assert.ok(early, `${name}: early exit returned null`);
        const body = c.body as { method: string; params?: Record<string, unknown> };
        if (body.method === 'notifications/initialized') {
          assert.equal(early.status, 202, `${name}: bare 202`);
          assert.equal(early.body.length, 0, `${name}: empty body`);
          continue;
        }
        const parsed = JSON.parse(early.body.toString()) as { result: unknown; id: unknown };
        const full = await inProcessMcpResult(ch.opts, { method: body.method, params: body.params });
        assert.deepEqual(parsed.result, full, `${ch.name} ${name}: result differs from the full server`);
      }
    });
  });

  test(`[b] ${ch.name}: early exit == production golden file`, async () => {
    await captureInfo(async () => {
      for (const [name, c] of Object.entries(GOLDEN_CASES)) {
        // Guard against the fixture and the test case drifting apart.
        const goldenRequest = JSON.parse(readFileSync(join(FIXTURES, `${ch.fixture}__${name}.request.json`), 'utf8'));
        assert.deepEqual(goldenRequest, c.body, `${name}: request fixture differs from the test case`);
        const early = await earlyExit(ch, c);
        assert.ok(early, `${name}: early exit returned null`);
        assertSame(early, readGolden(ch.fixture, name), `${ch.name} ${name} vs production`);
      }
    });
  });

  test(`[c] ${ch.name}: fall-through inputs return null`, async () => {
    await captureInfo(async () => {
      for (const [name, c] of Object.entries(FALL_THROUGH_CASES)) {
        assert.equal(await earlyExit(ch, c), null, `${name}: early exit must fall through`);
      }
      const get = await b477EarlyExit(makeRequest(ch.url, { body: null }, 'GET'), ch.opts);
      assert.equal(get, null, 'GET must fall through');
    });
  });

  test(`[e] ${ch.name}: early path keeps the B-365 POST census line`, async () => {
    for (const [name, c, method] of [
      ['initialize', GOLDEN_CASES.a_init_20250618, 'initialize'],
      ['ping', GOLDEN_CASES.e_ping, 'ping'],
      ['initialized', GOLDEN_CASES.d_initialized, 'notifications/initialized'],
    ] as const) {
      const { value, lines } = await captureInfo(() => earlyExit(ch, c));
      assert.ok(value, `${name}: early exit returned null`);
      const diag = lines.filter((l) => l.startsWith('[B365-DIAG]'));
      assert.equal(diag.length, 1, `${name}: expected exactly one census line, got ${JSON.stringify(lines)}`);
      assert.ok(diag[0].includes(`path=${new URL(ch.url).pathname} method=POST`), `${name}: ${diag[0]}`);
      assert.ok(diag[0].endsWith(`jsonrpc_method=${method}`), `${name}: ${diag[0]}`);
    }
  });
}

// Hard rule: the tools/list output must not change. Hashes are the sha256 of the full
// tools/list response body (id 1) at production commit 993321c4.
//
// B-499: /mcp's fingerprint is INTENTIONALLY updated here — resolve_product's outputSchema
// gains options[].ean.nullable(), options[].product_url and top-level min_price for the
// claude profile only (see mcpServer.ts). For B-499 the /mcp/openai fingerprint was left
// untouched as the automated proof that the openai profile's outputSchema was byte-identical
// to before that change; updated 2026-10-23 for the q description fix (B-522 follow-up).
const TOOLS_LIST_ID1: Case = { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } };
// B-522 follow-up 2026-10-23: q description no longer claims description/spec search
// B-529: both profiles intentionally updated — get_best_price and find_alternatives_for_product outputSchema
// gain OPTIONAL shop_states / not_found_shops / pending_shops / refresh_required (no description, name, param or required-field change).
// B-538: both profiles intentionally updated — optimize_cart gains OPTIONAL `guarantee` (+ `guarantee_note` on /mcp) and
// get_best_price prices[] gains OPTIONAL `price_guarantee`. Verified by diff against f2787be5: no name, description, input
// schema, annotation or required-field change; version 2.5.1 → 2.6.0 (serverInfo, server.json).
// B-650: both updated for the zod 4.6 nullable spelling only; proof: b650-nullable-form.test.ts
const TOOLS_LIST_FINGERPRINTS: Record<string, { bytes: number; sha256: string }> = {
  '/mcp': { bytes: 16560, sha256: 'dfc81cb52da4ce77807c840d497fd83eda7b08c46b22e4b93ccf7f8b97825af8' },
  '/mcp/openai': { bytes: 18371, sha256: '81eff405b73d14752187516e5019610e9a97b9f6314c9baf014c92b1124cee43' },
};

for (const ch of CHANNELS) {
  {
    test(`[f] ${ch.name}: tools/list fingerprint unchanged`, async () => {
      const { value } = await captureInfo(async () =>
        snapshot(await handle(makeRequest(ch.url, TOOLS_LIST_ID1) as unknown as NextRequest, ch.opts)),
      );
      const want = TOOLS_LIST_FINGERPRINTS[ch.name];
      assert.equal(value.body.length, want.bytes, 'tools/list bytes');
      assert.equal(createHash('sha256').update(value.body).digest('hex'), want.sha256, 'tools/list sha256');
    });
  }
}

// [g] The B-477 marker is the only outside-visible proof that the early path answered.
const ANSWERED_METHOD: Record<string, string> = {
  a_init_20250618: 'initialize',
  b_init_20250326: 'initialize',
  c_init_20241105: 'initialize',
  d_initialized: 'notifications/initialized',
  e_ping: 'ping',
  init_unknown_version: 'initialize',
  init_string_id: 'initialize',
  ping_supported_protocol_header: 'ping',
};
const markers = (lines: string[]) => lines.filter((l) => l.includes('[B477]'));

for (const ch of CHANNELS) {
  const path = new URL(ch.url).pathname;

  test(`[g] ${ch.name}: answered request logs exactly one [B477] marker`, async () => {
    for (const [name, c] of Object.entries({ ...GOLDEN_CASES, ...EXTRA_CASES })) {
      const { value, lines, logLines } = await captureInfo(() => earlyExit(ch, c));
      assert.ok(value, `${name}: early exit returned null`);
      assert.deepEqual(markers(lines), [`[B477] early method=${ANSWERED_METHOD[name]} path=${path}`], name);
      assert.deepEqual(markers(logLines), [], `${name}: marker must use console.info, not console.log`);
    }
  });

  test(`[g] ${ch.name}: fall-through logs no [B477] marker`, async () => {
    for (const [name, c] of Object.entries(FALL_THROUGH_CASES)) {
      const { value, lines, logLines } = await captureInfo(() => earlyExit(ch, c));
      assert.equal(value, null, name);
      assert.deepEqual(markers([...lines, ...logLines]), [], name);
    }
  });
}
