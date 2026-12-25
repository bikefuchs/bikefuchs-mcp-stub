/**
 * B-568 — stub: LordGun behind B568_LORDGUN_ENABLED (+ B568_LORDGUN_OPENAI_ENABLED), both default OFF.
 * Run: node --import tsx --test test/b568-lordgun.test.ts
 * Module-level roster tables are built at import, so each mode runs in its own process (test/b568-snapshot.ts).
 * Byte-identity: OFF is compared against the roster code as it is on origin/main (copied to a temporary sibling module, removed afterwards).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();

// B-635: Gigasport + reifen.com joined the roster (+2 shops; +2 on /mcp/openai). The baseline is origin/main's roster code with exactly the
// B-635 roster fragments applied (no-op once origin/main already carries them), so this test still proves "flag OFF = no behaviour change".
const B635_PATCH: Array<[string, string]> = [
  ["  'fahrradxxl': 'fahrrad-xxl',\n  ...(LORDGUN_ON", "  'fahrradxxl': 'fahrrad-xxl',\n  'gigasport': 'gigasport',   // B-635\n  'reifen': 'reifen-com',      // B-635\n  ...(LORDGUN_ON"],
  ["  'fahrrad-xxl': 'fahrrad-xxl',\n  ...(LORDGUN_ON", "  'fahrrad-xxl': 'fahrrad-xxl',\n  'Gigasport': 'gigasport',    // B-635\n  'reifen.com': 'reifen-com',  // B-635\n  ...(LORDGUN_ON"],
  ["'bike-components', 'fahrrad-xxl', ...(LORDGUN_OPENAI_ON", "'bike-components', 'fahrrad-xxl', 'Gigasport', 'reifen.com', ...(LORDGUN_OPENAI_ON"],
  ["'bike-components', 'fahrradxxl', ...(LORDGUN_OPENAI_ON", "'bike-components', 'fahrradxxl', 'gigasport', 'reifen', ...(LORDGUN_OPENAI_ON"],
];
function withB635Roster(src: string): string {
  if (src.includes("'Gigasport', 'reifen.com'")) return src;
  return B635_PATCH.reduce((s, [a, b]) => { if (!s.includes(a)) throw new Error('B-635 baseline patch anchor missing: ' + a.slice(0, 40)); return s.replace(a, b); }, src);
}

function snap(env: Record<string, string>, mod?: string): Record<string, string> {
  const base = { ...process.env } as Record<string, string>;
  delete base.B568_LORDGUN_ENABLED; delete base.B568_LORDGUN_OPENAI_ENABLED; delete base.B568_R2_ENABLED; delete base.B568_R2_OPENAI_ENABLED;
  const r = spawnSync('node', ['--import', 'tsx', 'test/b568-snapshot.ts', ...(mod ? [mod] : [])], { cwd: ROOT, env: { ...base, ...env } as NodeJS.ProcessEnv, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('OFF (unset): identical to the origin/main roster code — instructions, initialize, tools/list (claude + openai), search output', () => {
  const baseFile = join(ROOT, 'app/lib/__b568_baseline_mcpServer.ts');
  writeFileSync(baseFile, withB635Roster(execFileSync('git', ['show', 'origin/main:app/lib/mcpServer.ts'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 })));
  try {
    const off = snap({});
    const base = snap({}, '../app/lib/__b568_baseline_mcpServer');
    for (const k of Object.keys(base)) assert.equal(off[k], base[k], `field ${k} differs`);
  } finally { rmSync(baseFile, { force: true }); }
});

test('flag set without the other switch: Claude roster gets 14 shops, openai stays at 11 and never names LordGun', () => {
  const on = snap({ B568_LORDGUN_ENABLED: 'true' });
  assert.match(on.searchClaude, /across all 14 shops/);
  assert.match(on.searchOpenai, /across all 11 shops/);
  assert.ok(!/lordgun/i.test(on.toolsOpenai + on.searchOpenai), 'LordGun invisible on /mcp/openai');
  const off = snap({});
  assert.equal(on.toolsOpenai, off.toolsOpenai, 'openai tools/list byte-identical');
  assert.match(off.searchClaude, /across all 13 shops/);
});

test('both switches: openai roster = 12 shops', () => {
  const on = snap({ B568_LORDGUN_ENABLED: 'true', B568_LORDGUN_OPENAI_ENABLED: 'true' });
  assert.match(on.searchOpenai, /across all 12 shops/);
  assert.match(on.searchClaude, /across all 14 shops/);
});

test('openai switch alone does nothing (needs the first switch)', () => {
  const only = snap({ B568_LORDGUN_OPENAI_ENABLED: 'true' });
  const off = snap({});
  for (const k of Object.keys(off)) assert.equal(only[k], off[k], `field ${k} differs`);
});
