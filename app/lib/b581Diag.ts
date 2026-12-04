/**
 * B-581 SHAPE DIAGNOSTIC (+ optional Mcp-Session-Id issuing) — measurement only, TEMPORARY.
 *
 * Purpose: learn, per real client (claude.ai, ChatGPT, Codex, Mistral …) on the real production
 * connector path, WHICH request metadata arrives and how stable it is — before any user/session
 * identifier is built. Remove this file and the two call sites in handle() once measured.
 *
 * Gates (env, read per request, exact "true" only, both default OFF):
 *   B581_SHAPE_DIAG        → one `[B581-DIAG]` console.info line per request
 *   B581_ISSUE_SESSION_ID  → add `Mcp-Session-Id: <random UUID>` to a successful initialize response
 * With both unset nothing in this file runs beyond two env reads: responses, headers and logs are
 * byte-identical to before. No Umami event is emitted by anything here.
 *
 * What a diag line contains — and what it never contains:
 *   - header NAMES (never values), query KEYS with value LENGTH (never values),
 *   - the JSON-RPC methods, a coarse clientKind label,
 *   - every params._meta as key:type(length), plus for string values an 8-hex HMAC
 *     (key: B581_DIAG_SALT) so equality can be compared across chats and days,
 *   - the same 8-hex HMAC for the value of mcp-session-id and of identifier-like headers
 *     (names starting openai / anthropic / claude / chatgpt / mcp, optionally x- prefixed).
 *   NEVER: a raw header/query/_meta value, the User-Agent, the IP, the salt, or any body content.
 *   Without a usable salt (unset or < 16 chars) hashes are "none": the shapes are still logged, and
 *   there is no fallback key. 8 hex = 32 bits: an equality fingerprint, not an identifier.
 *   console.info — console.log is filtered in Vercel production logs.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { classifyClientKind } from './clientKind';

export function diagEnabled(): boolean {
  return process.env.B581_SHAPE_DIAG === 'true';
}
export function issueSessionIdEnabled(): boolean {
  return process.env.B581_ISSUE_SESSION_ID === 'true';
}

function probe(value: string | null | undefined): string {
  const salt = process.env.B581_DIAG_SALT;
  if (!salt || salt.length < 16 || !value) return 'none';
  return createHmac('sha256', salt).update(value).digest('hex').slice(0, 8);
}

const ID_HEADER_RE = /^(x-)?(openai|anthropic|claude|chatgpt|mcp)/i;
const MAX_META_KEYS = 24;
const MAX_HASHED_LEN = 512;

function shape(v: unknown): string {
  if (typeof v === 'string') return `string(${v.length})#${v.length <= MAX_HASHED_LEN ? probe(v) : 'toolong'}`;
  if (Array.isArray(v)) return `array(${v.length})`;
  if (v === null) return 'null';
  if (typeof v === 'object') return `object(${Object.keys(v as object).length})`;
  return `${typeof v}(${String(v).length})`;
}

async function peekJson(req: Request): Promise<unknown> {
  if (req.method !== 'POST') return undefined;
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

/** `req` must be a CLONE taken before the transport consumes the body. Never throws. */
export async function b581DiagRequest(req: Request): Promise<void> {
  try {
    const url = new URL(req.url);
    const headerNames = [...req.headers.keys()].sort().join(',');
    const hashedHeaders: string[] = [];
    for (const [name, value] of req.headers.entries()) {
      if (name === 'mcp-session-id' || ID_HEADER_RE.test(name)) hashedHeaders.push(`${name}#${probe(value)}`);
    }
    const query = [...url.searchParams.entries()].map(([k, v]) => `${k}(${v.length})`).join(',') || 'none';

    const body = await peekJson(req);
    const methods: string[] = [];
    const metas: string[] = [];
    for (const m of Array.isArray(body) ? body : body === undefined ? [] : [body]) {
      if (!m || typeof m !== 'object') continue;
      const method = (m as { method?: unknown }).method;
      const mname = typeof method === 'string' ? method.slice(0, 64) : '?';
      methods.push(mname);
      const params = (m as { params?: unknown }).params;
      const meta = params && typeof params === 'object' ? (params as { _meta?: unknown })._meta : undefined;
      if (meta && typeof meta === 'object') {
        const entries = Object.entries(meta as Record<string, unknown>).slice(0, MAX_META_KEYS);
        metas.push(`${mname}[${entries.map(([k, v]) => `${k.slice(0, 64)}:${shape(v)}`).join(',')}]`);
      }
    }

    console.info(
      `[B581-DIAG] path=${url.pathname} method=${req.method} kind=${classifyClientKind(req.headers.get('user-agent'))}` +
      ` rpc=${methods.join(',') || 'none'} headers=${headerNames}` +
      ` id_headers=${hashedHeaders.join(',') || 'none'} query=${query} meta=${metas.join(' ') || 'none'}`,
    );
  } catch {
    /* a diagnostic must never affect the response */
  }
}

/** True for a single (non-batch) JSON-RPC initialize request. `req` must be a clone. */
export async function isInitializeRequest(req: Request): Promise<boolean> {
  const ct = req.headers.get('content-type');
  if (req.method !== 'POST' || !ct || !ct.includes('application/json')) return false;
  const body = await peekJson(req);
  return !!body && !Array.isArray(body) && typeof body === 'object' && (body as { method?: unknown }).method === 'initialize';
}

/**
 * Adds `Mcp-Session-Id: <random UUID>` to a successful initialize response. Status, body and every
 * other header are copied unchanged. Nothing is stored; later requests are never validated against it.
 */
export function withIssuedSessionId(res: Response): Response {
  if (res.status !== 200) return res;
  const issued = randomUUID();
  if (diagEnabled()) console.info(`[B581-DIAG] issued_mcp_session#${probe(issued)}`);
  const headers = new Headers(res.headers);
  headers.set('Mcp-Session-Id', issued);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
