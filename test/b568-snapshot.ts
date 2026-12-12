// B-568 helper (not a test): prints the stub's roster-dependent output as JSON. argv[2] = module to import (default ../app/lib/mcpServer).
import type { NextRequest } from 'next/server';
const H = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
async function main() {
  const mod = await import(process.argv[2] ?? '../app/lib/mcpServer');
  const info = console.info; console.info = () => {};
  const out: Record<string, unknown> = { instructions: mod.buildServerInstructions() };
  const rpc = async (method: string, params: unknown, opts: Record<string, unknown>) => {
    const res = await mod.handle(new Request('http://b568.test/mcp', { method: 'POST', headers: H, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }) as unknown as NextRequest, opts);
    const t = await res.text(); return t.split('\n').find((l: string) => l.startsWith('data: ')) ?? t;
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const u = new URL(typeof input === 'string' ? input : (input as Request).url ?? String(input));
    const body = u.pathname === '/api/products/search' ? { total: 1, results: [{ ean: '4550170444303', product_name: 'Kette', brand: 'X', price: 10, shop: 'BOC24', shop_id: 'boc24', in_stock: true, purchase_url: null, affiliate_link: null, product_url: null, image_url: null }] } : { error: 'x' };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  out.initClaude = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }, { feedOnly: false });
  out.toolsClaude = await rpc('tools/list', {}, { feedOnly: false });
  out.toolsOpenai = await rpc('tools/list', {}, { feedOnly: true, renderProfile: 'openai' });
  out.searchClaude = await rpc('tools/call', { name: 'search_product', arguments: { q: 'kette' } }, { feedOnly: false });
  out.searchOpenai = await rpc('tools/call', { name: 'search_product', arguments: { q: 'kette' } }, { feedOnly: true, renderProfile: 'openai' });
  globalThis.fetch = origFetch; console.info = info;
  process.stdout.write(JSON.stringify(out));
}
main().catch(e => { console.error(e); process.exit(1); });
