/**
 * B-573 — refuse tools/call from generic HTTP libraries / empty UA; clientKind on Umami.
 *
 * Covers:
 *   [a] classifyClientKind mapping (claude | chatgpt | generic-lib | other | unknown).
 *   [b] flag ON: tools/call from python-httpx / python-requests / curl / aiohttp / Go / axios /
 *       okhttp / Java / empty UA → clean JSON-RPC error (HTTP 200, code -32001, request id
 *       echoed, English message, no UA/detection detail), on BOTH endpoints.
 *   [c] flag ON: allowed UAs (Claude-User, claude-code/…, openai-mcp, bare "node" = SDK default,
 *       a probe UA) are NOT refused.
 *   [d] flag ON: initialize / notifications/initialized / tools/list / ping stay open for a
 *       blocked UA; tools/list bytes equal the allowed-UA and flag-OFF bytes.
 *   [e] flag OFF (unset, 'false', 'TRUE', '1'): a blocked UA is answered exactly like an allowed UA.
 *   [f] batch containing a tools/call from a blocked UA is refused; a batch with none is not.
 *   [g] Umami: every event carries clientKind; a refusal emits "MCP Blocked Generic Client"
 *       with tool + endpoint and never the raw UA.
 *
 * Run: npm run test:b573
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { NextRequest } from 'next/server';

// Umami is initialised at import time from this env var — set it BEFORE importing the
// server, and capture outgoing analytics POSTs instead of sending them.
process.env.UMAMI_WEBSITE_ID = 'b573-test-website';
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

// require (not import): static imports are hoisted above the env/fetch setup in CJS output.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handle } = require('../app/lib/mcpServer') as typeof import('../app/lib/mcpServer');
const { classifyClientKind, B573_REFUSAL_CODE, B573_REFUSAL_MESSAGE } =
  require('../app/lib/clientKind') as typeof import('../app/lib/clientKind');

const FLAG = 'B573_BLOCK_GENERIC_CLIENTS';
type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const CHANNELS: { name: string; path: string; opts: Opts }[] = [
  { name: '/mcp', path: '/mcp', opts: { feedOnly: false } },
  { name: '/mcp/openai', path: '/mcp/openai', opts: { feedOnly: true, renderProfile: 'openai' } },
];

const BLOCKED_UAS = [
  'python-httpx/0.28.1',
  'python-requests/2.32.3',
  'aiohttp/3.9.5',
  'curl/8.5.0',
  'Go-http-client/2.0',
  'node-fetch/1.0 (+https://github.com/bitinn/node-fetch)',
  'undici',
  'axios/1.7.2',
  'okhttp/4.12.0',
  'Java/17.0.2',
  'Java-http-client/21.0.1',
  'Apache-HttpClient/4.5.14 (Java/17)',
  '',
];
const ALLOWED_UAS = [
  'Claude-User',
  'claude-code/2.1.330 (claude-desktop, agent-sdk/0.3.330)',
  'Mozilla/5.0 (compatible; openai-mcp/1.0)',
  'node', // Node global fetch default = TypeScript MCP SDK default — deliberately allowed
  'mcp-benchmark-sync (+https://github.com/example/mcp-benchmark-sync)',
  'addrbook-probe/1',
];

function toNextRequest(req: Request): NextRequest {
  return Object.assign(req, { nextUrl: new URL(req.url) }) as unknown as NextRequest;
}
function post(path: string, ua: string | null, body: unknown): NextRequest {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    // Unique private egress source per request so the rate limiter never interferes.
    'x-vercel-forwarded-for': '34.153.188.190',
  };
  if (ua !== null) headers['user-agent'] = ua;
  return toNextRequest(
    new Request(`https://mcp.bikefuchs.com${path}`, { method: 'POST', headers, body: JSON.stringify(body) }),
  );
}
// An unknown tool name is answered by the SDK locally — no network, no EAN, no tracking.
const TOOL_CALL = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'b573_no_such_tool', arguments: {} } };
const TOOLS_LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 2,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'b573', version: '0' } },
};

async function snap(res: Response) {
  return { status: res.status, ct: res.headers.get('content-type'), body: await res.text() };
}
async function withFlag<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  }
}
const isRefusal = (body: string) => body.includes(B573_REFUSAL_MESSAGE);

after(() => {
  globalThis.fetch = realFetch;
});

test('[a] classifyClientKind mapping', () => {
  assert.equal(classifyClientKind('Claude-User'), 'claude');
  assert.equal(classifyClientKind('claude-code/2.1.330 (claude-desktop, agent-sdk/0.3.330)'), 'claude');
  assert.equal(classifyClientKind('Mozilla/5.0 openai-mcp/1.0'), 'chatgpt');
  assert.equal(classifyClientKind('python-httpx/0.28.1'), 'generic-lib');
  assert.equal(classifyClientKind('curl/8.5.0'), 'generic-lib');
  assert.equal(classifyClientKind('Go-http-client/2.0'), 'generic-lib');
  assert.equal(classifyClientKind('node'), 'other');
  assert.equal(classifyClientKind('LEGION-tlog/1.0 (+https://legion-api.com/tlog/probe/)'), 'other');
  assert.equal(classifyClientKind('Mozilla/5.0 (Macintosh) AppleWebKit/537.36'), 'other');
  // a library name that is not the UA's leading product token is not a library UA
  assert.equal(classifyClientKind('MyCoolApp/1.0 (uses curl/8.0)'), 'other');
  // a named chat client wins even if a library token follows
  assert.equal(classifyClientKind('openai-mcp python-httpx/0.28.1'), 'chatgpt');
  assert.equal(classifyClientKind(''), 'unknown');
  assert.equal(classifyClientKind('   '), 'unknown');
  assert.equal(classifyClientKind(null), 'unknown');
  assert.equal(classifyClientKind(undefined), 'unknown');
});

for (const ch of CHANNELS) {
  test(`[b] ${ch.name}: flag ON — tools/call from a generic library / empty UA is refused cleanly`, async () => {
    await withFlag('true', async () => {
      for (const ua of [...BLOCKED_UAS, null]) {
        const s = await snap(await handle(post(ch.path, ua, TOOL_CALL), ch.opts));
        assert.equal(s.status, 200, `ua=${JSON.stringify(ua)}`);
        assert.match(s.ct ?? '', /application\/json/);
        const j = JSON.parse(s.body);
        assert.deepEqual(Object.keys(j), ['jsonrpc', 'id', 'error']);
        assert.equal(j.jsonrpc, '2.0');
        assert.equal(j.id, 7);
        assert.equal(j.error.code, B573_REFUSAL_CODE);
        assert.equal(j.error.message, B573_REFUSAL_MESSAGE);
        assert.deepEqual(Object.keys(j.error), ['code', 'message']); // no data/stack
        // no stack trace, no hint of how detection works, no echo of the UA
        assert.doesNotMatch(s.body, /user-agent|python|httpx|curl|stack|at \S+ \(/i);
      }
    });
  });

  test(`[c] ${ch.name}: flag ON — allowed UAs are NOT refused`, async () => {
    await withFlag('true', async () => {
      for (const ua of ALLOWED_UAS) {
        const s = await snap(await handle(post(ch.path, ua, TOOL_CALL), ch.opts));
        assert.ok(!isRefusal(s.body), `ua=${JSON.stringify(ua)} was refused`);
      }
    });
  });

  test(`[d] ${ch.name}: flag ON — initialize / notifications / tools/list / ping stay open for a blocked UA`, async () => {
    await withFlag('true', async () => {
      const blocked = 'python-httpx/0.28.1';
      for (const msg of [
        INITIALIZE,
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        TOOLS_LIST,
        { jsonrpc: '2.0', id: 3, method: 'ping' },
      ]) {
        const s = await snap(await handle(post(ch.path, blocked, msg), ch.opts));
        assert.ok(!isRefusal(s.body), `${(msg as { method: string }).method} was refused`);
      }
      // tools/list bytes: blocked UA == allowed UA == flag OFF
      const onBlocked = await snap(await handle(post(ch.path, blocked, TOOLS_LIST), ch.opts));
      const onAllowed = await snap(await handle(post(ch.path, 'Claude-User', TOOLS_LIST), ch.opts));
      const off = await withFlag(undefined, async () =>
        snap(await handle(post(ch.path, blocked, TOOLS_LIST), ch.opts)),
      );
      assert.equal(onBlocked.status, 200);
      assert.deepEqual(onBlocked, onAllowed);
      assert.deepEqual(onBlocked, off);
    });
  });

  test(`[e] ${ch.name}: flag OFF / not exactly "true" — blocked UA is answered like an allowed one`, async () => {
    for (const v of [undefined, 'false', 'TRUE', '1', '']) {
      await withFlag(v, async () => {
        for (const ua of ['python-httpx/0.28.1', 'curl/8.5.0', '']) {
          const blocked = await snap(await handle(post(ch.path, ua, TOOL_CALL), ch.opts));
          const allowed = await snap(await handle(post(ch.path, 'Claude-User', TOOL_CALL), ch.opts));
          assert.ok(!isRefusal(blocked.body), `flag=${JSON.stringify(v)} ua=${JSON.stringify(ua)}`);
          assert.deepEqual(blocked, allowed);
        }
      });
    }
  });

  test(`[f] ${ch.name}: batches`, async () => {
    await withFlag('true', async () => {
      const withCall = await snap(
        await handle(post(ch.path, 'python-httpx/0.28.1', [TOOLS_LIST, TOOL_CALL]), ch.opts),
      );
      const arr = JSON.parse(withCall.body);
      assert.ok(Array.isArray(arr));
      assert.deepEqual(arr.map((a: { id: number }) => a.id), [1, 7]);
      assert.ok(arr.every((a: { error: { code: number } }) => a.error.code === B573_REFUSAL_CODE));

      const noCall = await snap(await handle(post(ch.path, 'python-httpx/0.28.1', [TOOLS_LIST]), ch.opts));
      assert.ok(!isRefusal(noCall.body));
    });
  });
}

test('[g] Umami: clientKind on every event; refusal event never carries the UA', async () => {
  await withFlag('true', async () => {
    umamiBodies.length = 0;
    await handle(post('/mcp', 'python-httpx/0.28.1', TOOL_CALL), { feedOnly: false });
    await handle(post('/mcp/openai', 'curl/8.5.0', TOOL_CALL), { feedOnly: true, renderProfile: 'openai' });
    await new Promise((r) => setTimeout(r, 300)); // @umami/node posts asynchronously
    const events = umamiBodies.map((b) => JSON.parse(b).payload);
    const blocked = events.filter((e) => e.name === 'MCP Blocked Generic Client');
    assert.equal(blocked.length, 2, `got ${JSON.stringify(umamiBodies)}`);
    assert.deepEqual(
      blocked.map((e) => [e.data.tool, e.data.endpoint, e.data.clientKind]),
      [
        ['b573_no_such_tool', 'claude', 'generic-lib'],
        ['b573_no_such_tool', 'openai', 'generic-lib'],
      ],
    );
    assert.doesNotMatch(umamiBodies.join('\n').replace(/"user-agent"[^,}]*/gi, ''), /python-httpx\/0\.28|curl\/8/);
  });
});

test('[g2] Umami: clientKind outside a request defaults to unknown (tracking module)', async () => {
  const { trackMcpEvent } = require('../app/lib/tracking') as typeof import('../app/lib/tracking');
  umamiBodies.length = 0;
  trackMcpEvent('MCP Test Outside Request', { a: 1 });
  await new Promise((r) => setTimeout(r, 300));
  const e = umamiBodies.map((b) => JSON.parse(b).payload).find((p) => p.name === 'MCP Test Outside Request');
  assert.equal(e?.data.clientKind, 'unknown');
  assert.equal(e?.data.a, 1);
});
