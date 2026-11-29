/**
 * B-573 — client-kind classification from the User-Agent, and the refusal for generic
 * HTTP libraries on tools/call.
 *
 * Product rule (CEO, 29.11.): Bikefuchs is for people asking directly or through their AI
 * chat. Automated use by third-party programs is not wanted. Directory/registry probes
 * (initialize / tools/list only) and every client that sends its own product UA stay open.
 *
 * Privacy: the UA is read in memory, mapped to a coarse label and discarded. It is never
 * stored, never put in a log line by this module and never sent as an analytics property.
 * Only the label (`clientKind`) leaves this file.
 *
 * Deliberately NOT blocked (see the B-573 report for the reasoning):
 *  - a bare "node" UA (Node's global fetch default = the TypeScript MCP SDK default; Cursor,
 *    VS Code and other Node-based human-facing clients may send exactly that);
 *  - any UA with its own product token (Claude-User, claude-code/…, openai-mcp…, probes).
 */

export type ClientKind = 'claude' | 'chatgpt' | 'generic-lib' | 'other' | 'unknown';

// Product tokens of the human-facing AI chat clients we know. Checked FIRST so a UA that
// names one of them is never treated as a bare library, whatever else it contains.
const CLAUDE_RE = /claude/i; // "Claude-User", "claude-code/2.x (claude-desktop, …)"
const CHATGPT_RE = /openai-mcp|chatgpt/i;

// Generic HTTP libraries / tools that identify themselves ONLY by their own name. Anchored
// at the start of the UA and followed by "/", whitespace, "(" , ";" or the end, so that a
// real product UA that merely contains the word later is not caught.
const GENERIC_LIB_RE =
  /^(?:python-httpx\d*|python-requests|python-urllib3?|aiohttp|curl|wget|go-http-client|node-fetch|undici|axios|okhttp|java|java-http-client|apache-httpclient|libwww-perl|httpie|reqwest)(?=[/\s(;]|$)/i;

export function classifyClientKind(userAgent: string | null | undefined): ClientKind {
  const ua = (userAgent ?? '').trim();
  if (!ua) return 'unknown';
  if (CLAUDE_RE.test(ua)) return 'claude';
  if (CHATGPT_RE.test(ua)) return 'chatgpt';
  if (GENERIC_LIB_RE.test(ua)) return 'generic-lib';
  return 'other';
}

/** tools/call from these kinds is refused when B573_BLOCK_GENERIC_CLIENTS is on. */
export function isBlockedClientKind(kind: ClientKind): boolean {
  return kind === 'generic-lib' || kind === 'unknown';
}

export const B573_REFUSAL_CODE = -32001;
export const B573_REFUSAL_MESSAGE =
  'Bikefuchs tools are meant to be used through an AI assistant on behalf of a person. ' +
  'Direct programmatic tool calls are not supported.';

type JsonRpcId = string | number | null;

function refusal(id: JsonRpcId) {
  return { jsonrpc: '2.0', id, error: { code: B573_REFUSAL_CODE, message: B573_REFUSAL_MESSAGE } };
}

export interface B573Decision {
  /** Non-null → return this response, do not build the server. */
  response: Response | null;
  /** Tool name of the refused call (for the block event); undefined when nothing was refused. */
  blockedTool?: string;
}

/**
 * Gate for the full request path. Returns `response: null` (→ unchanged behaviour) unless
 * the flag is exactly "true", the request is a POST from a blocked client kind, and its
 * JSON-RPC body contains a tools/call. initialize, notifications/*, tools/list, ping,
 * server/discover … are never refused. The flag and the body are only read when needed,
 * so flag OFF is byte-identical to before: no clone, no parse.
 */
export async function b573Gate(req: Request): Promise<B573Decision> {
  if (process.env.B573_BLOCK_GENERIC_CLIENTS !== 'true') return { response: null };
  if (req.method !== 'POST') return { response: null };
  if (!isBlockedClientKind(classifyClientKind(req.headers.get('user-agent')))) return { response: null };

  let body: unknown;
  try {
    body = await req.clone().json();
  } catch {
    return { response: null }; // unparsable → the transport produces its own error
  }

  const items: unknown[] = Array.isArray(body) ? body : [body];
  const calls = items.filter(
    (m): m is { method: string; id?: JsonRpcId; params?: { name?: unknown } } =>
      !!m && typeof m === 'object' && (m as { method?: unknown }).method === 'tools/call',
  );
  if (calls.length === 0) return { response: null };

  const first = calls[0].params?.name;
  const blockedTool = typeof first === 'string' ? first : 'unknown';
  const headers = { 'Content-Type': 'application/json' };

  if (!Array.isArray(body)) {
    return { response: new Response(JSON.stringify(refusal(calls[0].id ?? null)), { status: 200, headers }), blockedTool };
  }
  // Batch containing a tools/call: answer every request in it (those with an id) with the
  // refusal rather than executing the rest of a batch that carries a refused call.
  const answers = items
    .filter((m): m is { id: JsonRpcId } => !!m && typeof m === 'object' && (m as { id?: unknown }).id !== undefined)
    .map((m) => refusal(m.id));
  return { response: new Response(JSON.stringify(answers), { status: 200, headers }), blockedTool };
}
