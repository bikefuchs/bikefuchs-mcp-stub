/**
 * B-514 — GET /mcp and /mcp/openai answered with 405 instead of a bounded SSE stream.
 *
 * Unconditional since B-593 (the B514_GET_405_ENABLED env var is retired). Covers:
 *   [b] a GET asking for text/event-stream → 405, `Allow: POST, OPTIONS`, empty body, no
 *       content-type, well under 1 s; exactly one [B365-DIAG] GET line and exactly one
 *       `[B514] get405 path=<path>` line.
 *   [c] a GET WITHOUT text/event-stream is untouched (the transport's 406).
 *   [d] POST initialize and tools/list are still answered (200) and print no [B514] line.
 *
 * Run: npm run test:b514
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { NextRequest } from 'next/server';
import { handle } from '../app/lib/mcpServer';

type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
const CHANNELS: { name: string; path: string; opts: Opts }[] = [
  { name: '/mcp', path: '/mcp', opts: { feedOnly: false } },
  { name: '/mcp/openai', path: '/mcp/openai', opts: { feedOnly: true, renderProfile: 'openai' } },
];

const GET_HEADERS = {
  Accept: 'text/event-stream',
  'user-agent': 'node',
  'x-vercel-forwarded-for': '34.153.188.190',
};

function toNextRequest(req: Request): NextRequest {
  // handle() reads req.nextUrl.pathname; a plain Request has none.
  return Object.assign(req, { nextUrl: new URL(req.url) }) as unknown as NextRequest;
}
const getReq = (path: string, headers: Record<string, string> = GET_HEADERS) =>
  toNextRequest(new Request(`https://mcp.bikefuchs.com${path}`, { method: 'GET', headers }));
const postReq = (path: string, body: unknown) =>
  toNextRequest(
    new Request(`https://mcp.bikefuchs.com${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify(body),
    }),
  );

async function captureInfo<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const original = console.info;
  const lines: string[] = [];
  console.info = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    return { value: await fn(), lines };
  } finally {
    console.info = original;
  }
}

for (const ch of CHANNELS) {
  test(`[b] ${ch.name}: GET SSE → 405 + Allow, empty body, < 1 s, one DIAG line`, async () => {
    const t0 = performance.now();
    const { value: res, lines } = await captureInfo(() => handle(getReq(ch.path), ch.opts));
    const ms = performance.now() - t0;

    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST, OPTIONS');
    assert.equal(res.headers.get('content-type'), null);
    assert.equal((await res.arrayBuffer()).byteLength, 0);
    assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms`);

    const diag = lines.filter((l) => l.startsWith('[B365-DIAG]'));
    assert.equal(diag.length, 1, 'exactly one B365-DIAG GET line');
    assert.ok(diag[0].startsWith(`[B365-DIAG] path=${ch.path} accept_sse=true `), diag[0]);
    assert.deepEqual(lines.filter((l) => l.startsWith('[B514]')), [`[B514] get405 path=${ch.path}`]);
  });

  test(`[c] ${ch.name}: GET without text/event-stream untouched (406)`, async () => {
    const { value: res, lines } = await captureInfo(() =>
      handle(getReq(ch.path, { Accept: 'application/json' }), ch.opts),
    );
    assert.equal(res.status, 406);
    assert.equal(lines.filter((l) => l.startsWith('[B514]')).length, 0);
  });

  const POSTS: [string, unknown][] = [
    ['initialize', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'b514', version: '0' } } }],
    ['tools/list', { jsonrpc: '2.0', id: 2, method: 'tools/list' }],
  ];
  for (const [name, body] of POSTS) {
    test(`[d] ${ch.name}: POST ${name} still answered (200), no [B514] line`, async () => {
      const { value: res, lines } = await captureInfo(() => handle(postReq(ch.path, body), ch.opts));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/json');
      await res.arrayBuffer();
      assert.equal(lines.filter((l) => l.startsWith('[B514]')).length, 0);
    });
  }
}

after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 50));
