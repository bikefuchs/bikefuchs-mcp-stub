/**
 * B-635 — stub roster: Gigasport + reifen.com are feed shops (13 shops on /mcp, 11 on /mcp/openai),
 * BIKE24 / Bike-Discount stay hidden on /mcp/openai, display names are the website spellings.
 * Roster tables are built at import, so the output comes from the shared snapshot helper (separate process, flags unset).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { displayShopName } from '../app/lib/shopDisplayNames';

const base = { ...process.env } as Record<string, string>;
for (const k of ['B568_LORDGUN_ENABLED', 'B568_LORDGUN_OPENAI_ENABLED', 'B568_R2_ENABLED', 'B568_R2_OPENAI_ENABLED']) delete base[k];
const r = spawnSync('node', ['--import', 'tsx', 'test/b568-snapshot.ts'], { cwd: process.cwd(), env: base as NodeJS.ProcessEnv, encoding: 'utf8' });
assert.equal(r.status, 0, r.stderr);
const out = JSON.parse(r.stdout) as Record<string, string>;

test('shop counts: 13 on /mcp, 11 feed shops on /mcp/openai', () => {
  assert.match(out.searchClaude, /across all 13 shops/);
  assert.match(out.searchOpenai, /across all 11 shops/);
});

test('/mcp/openai never names the two scraping shops (the new shops are feed shops and may appear)', () => {
  assert.ok(!/BIKE24|Bike-Discount/i.test(out.toolsOpenai + out.searchOpenai), 'scraping shops invisible on /mcp/openai');
});

test('website display names', () => {
  assert.equal(displayShopName('gigasport', 'gigasport'), 'Gigasport');
  assert.equal(displayShopName('reifen', 'reifen'), 'reifen.com');
  assert.equal(displayShopName('Reifen.com'), 'reifen.com');
  assert.equal(displayShopName('Gigasport'), 'Gigasport');
});
