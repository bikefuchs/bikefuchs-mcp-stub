/**
 * B-650 check — zod 4.6 changes ONLY the nullable form in tools/list.
 *
 *   old (zod 4.3): {...rest, "anyOf":[{"type":X},{"type":"null"}]}
 *   new (zod 4.6): {...rest, "type":[X,"null"]}
 *
 * The live tools/list is rewritten back to the old form and must then hash to the baselines pinned BEFORE the bump
 * (bytes + sha256, copied from b404/b477/b497 and b533 at 0316bfb). A byte match means nothing else differs: no
 * description, name, required list, enum, default, annotation or ordering.
 *
 * Run: node --import tsx --test test/b650-nullable-form.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { handle } from '../app/lib/mcpServer';

type Opts = { feedOnly: boolean; renderProfile?: 'claude' | 'openai' };
type Pin = { bytes: number; sha256: string };
type Mode = 'main' | 'on' | 'nl';

const PROFILES: Array<{ name: 'claude' | 'openai'; opts: Opts; flag: string; nullable: number; raw: Pin; indented: Record<Mode, Pin> }> = [
  {
    name: 'claude', opts: { feedOnly: false }, flag: 'B533_ALERT_MCP_ENABLED', nullable: 9,
    raw: { bytes: 16731, sha256: 'cb24e831841441dcec3ce96a106d0da76e9b3e26e79288d92029b083200232b1' },
    indented: {
      main: { bytes: 25889, sha256: '502e101f87a38d8eac4d1203d40c5bdd26aee0d02ccea5e905e2c3b1f0f0eaf7' },
      on: { bytes: 30786, sha256: 'f6e72b3fd4eab7e85b3a772e0e0c6cd1b4ffd393c91300c4879b5e7623a4c688' },
      nl: { bytes: 32197, sha256: '8f91ddee16f49bdddc904b0010b7850a4cefc673f2691b72f5df335310d79650' },
    },
  },
  {
    name: 'openai', opts: { feedOnly: true, renderProfile: 'openai' }, flag: 'B533_ALERT_OPENAI_ENABLED', nullable: 8,
    raw: { bytes: 18523, sha256: '805ce4838a921f5ecb792e2cb8c3f7c1a1e15114b490af2764260d0bcfb95e68' },
    indented: {
      main: { bytes: 29395, sha256: '7936d63bf9d32b772139cd82e2873b5aea6cb4f0fbf4286ce3d67de9b6bd90c7' },
      on: { bytes: 34292, sha256: '74e1acc786b6d972c88f162191afcfe3a962d9634bf6c731357e9793561322a5' },
      nl: { bytes: 35703, sha256: '8f8e3a9ae1c983447db7ed3e2bdcb72986764e1c081227a4876df274cb117573' },
    },
  },
];

/** Rewrites every `type: [X, "null"]` back to the old `anyOf` spelling (with zod 4.3's key order). */
function toOldForm(value: unknown, seen: { rewritten: number }): unknown {
  if (Array.isArray(value)) return value.map(v => toOldForm(v, seen));
  if (!value || typeof value !== 'object') return value;
  const { type, ...rest } = value as Record<string, unknown>;
  if (Array.isArray(type) && type.length === 2 && typeof type[0] === 'string' && type[1] === 'null') {
    seen.rewritten++;
    const anyOf = [{ type: type[0] }, { type: 'null' }];
    const others = toOldForm(rest, seen) as { description?: string };
    // Key order only: the claude-only option field `ean` is `.nullable().describe()` (no `.optional()`), which zod 4.3
    // emitted as anyOf THEN description. Every other described nullable had its description first.
    return others.description?.startsWith('EAN of this exact variant') ? { anyOf, ...others } : { ...others, anyOf };
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toOldForm(v, seen)]));
}

const pinOf = (s: string): Pin => ({ bytes: Buffer.byteLength(s), sha256: createHash('sha256').update(s).digest('hex') });

async function toolsList(opts: Opts, env: Record<string, string | undefined>) {
  const keys = ['B533_ALERT_MCP_ENABLED', 'B533_ALERT_OPENAI_ENABLED', 'B533_NEWSLETTER_MCP_ENABLED', 'MCP_INTERNAL_SECRET'];
  const prev = keys.map(k => [k, process.env[k]] as const);
  for (const k of keys) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  const o = { info: console.info, warn: console.warn, error: console.error };
  console.info = console.warn = console.error = () => {};
  try {
    const res = await handle(new Request('http://b650.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }) as unknown as NextRequest, opts);
    const raw = await res.text();
    const line = raw.split('\n').find(l => l.startsWith('data: '));
    const json = line ? line.slice('data: '.length) : raw;
    return { raw, json, message: JSON.parse(json) as { result: unknown } };
  } finally {
    Object.assign(console, o);
    for (const [k, v] of prev) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

for (const p of PROFILES) {
  test(`[b650] ${p.name}: raw tools/list in the old nullable form ≡ pre-bump pin (b404/b477/b497)`, async () => {
    const live = await toolsList(p.opts, {});
    const seen = { rewritten: 0 };
    const old = live.raw.replace(live.json, () => JSON.stringify(toOldForm(live.message, seen)));
    assert.equal(seen.rewritten, p.nullable, 'number of nullable fields');
    assert.deepEqual(pinOf(old), p.raw);
  });

  for (const mode of ['main', 'on', 'nl'] as const) {
    test(`[b650] ${p.name} ${mode}: tools/list in the old nullable form ≡ pre-bump b533 baseline`, async () => {
      const live = await toolsList(p.opts, {
        MCP_INTERNAL_SECRET: 'test-secret-b650',
        [p.flag]: mode === 'main' ? undefined : 'true',
        B533_NEWSLETTER_MCP_ENABLED: mode === 'nl' ? 'true' : undefined,
      });
      const old = JSON.stringify(toOldForm(live.message.result, { rewritten: 0 }), null, 1);
      assert.deepEqual(pinOf(old), p.indented[mode]);
    });
  }
}
