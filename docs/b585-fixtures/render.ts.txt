import { readFileSync, writeFileSync } from 'node:fs';
import { handle } from '/Users/mattchuk/Bikefuchs/bikefuchs-mcp-stub-worktrees/b585-best-price-text/app/lib/mcpServer';
const H = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
(async () => {
const [,, apiFile, ean, tool, profile, out] = process.argv;
const api = readFileSync(apiFile, 'utf8');
globalThis.fetch = (async () => new Response(api, { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
const opts = profile === 'openai' ? { feedOnly: true, renderProfile: 'openai' as const } : { feedOnly: false };
const res = await handle(new Request('http://x.test/mcp', { method: 'POST', headers: H, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: tool === 'search_product' ? { q: ean, country: 'DE', in_stock: false, max_results: 20 } : { ean, country: 'DE' } } }) }) as any, opts);
const t = await res.text();
const j = JSON.parse((t.split('\n').find(l => l.startsWith('data: ')) ?? t).replace(/^data: /, ''));
writeFileSync(out + '.content.txt', j.result.content[0].text + '\n');
writeFileSync(out + '.structured.json', JSON.stringify(j.result.structuredContent, null, 2) + '\n');
})();
