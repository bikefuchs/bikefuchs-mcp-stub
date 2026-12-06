/**
 * B-581 — anonymous session id (sid), internal-test flag and the Mcp-Session-Id echo.
 *
 * What this file may produce (the complete privacy list for the context it feeds):
 *   sid          12 hex chars = HMAC-SHA256(monthly salt from env, "<source>:<raw id>"), truncated
 *   sid_source   openai_session | mcp_session | none
 *   internal     only with the correct token
 * Raw values (the _meta session id, the Mcp-Session-Id header, the token, the UA, the IP) are read in
 * memory, hashed/compared and dropped. Nothing here logs, stores or returns one.
 *
 *   uid          16 hex chars = HMAC-SHA256(FIXED key B581_UID_KEY, "openai_subject:<raw subject>"), ChatGPT only
 *                (CEO decision 1: not rotating, so returning users are countable; never linked to anything else)
 *
 * Everything is inert unless B581_MCP_ANALYTICS_ENABLED === 'true' (analyticsFlag.ts). With it on:
 * no B581_SID_SALT → no sid; no B581_UID_KEY → no uid; no B581_INTERNAL_TOKEN → never internal.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { McpAnalyticsContext } from './tracking';
import type { ClientKind } from './clientKind';
import { uaFamily } from './uaFamily';
import { mcpAnalyticsEnabled } from './analyticsFlag';

export const MCP_SESSION_HEADER = 'mcp-session-id';
// Shape check for any id we hash (UUIDs, opaque tokens). Rejects whitespace, control chars and absurd lengths.
const ID_RE = /^[A-Za-z0-9._:~-]{8,200}$/;
// openai/subject looks like "v1/<opaque>" — same idea, '/', '+' and '=' allowed.
const SUBJECT_RE = /^[A-Za-z0-9._:~/+=-]{8,300}$/;
export const OPENAI_SUBJECT_HEADER = 'x-openai-subject';

export function hmacHex(secret: string, value: string, len: number): string {
  return createHmac('sha256', secret).update(value).digest('hex').slice(0, len);
}

export interface MetaShape { key: string; type: string; len: number }
export interface BodyPeek {
  methods: string[];
  isInitialize: boolean;
  /** params._meta["openai/session"] of the first message that carries one (raw, in memory only). */
  metaSession?: string;
  /** params._meta["openai/subject"] of the first message that carries one (raw, in memory only; hashed into uid). */
  metaSubject?: string;
  /** Shape (key/type/length, never values) of every params._meta in the body — used by the preview diagnostic only. */
  metaShapes: Array<{ method: string; shapes: MetaShape[] }>;
}

const EMPTY_PEEK: BodyPeek = { methods: [], isInitialize: false, metaShapes: [] };

function shapeOf(v: unknown): { type: string; len: number } {
  if (typeof v === 'string') return { type: 'string', len: v.length };
  if (Array.isArray(v)) return { type: 'array', len: v.length };
  if (v === null) return { type: 'null', len: 0 };
  if (typeof v === 'object') return { type: 'object', len: Object.keys(v as object).length };
  return { type: typeof v, len: String(v).length };
}

/** Reads (a clone of) the JSON-RPC body once. Never throws; unparsable → empty peek. */
export async function peekBody(req: Request): Promise<BodyPeek> {
  if (req.method !== 'POST') return EMPTY_PEEK;
  const ct = req.headers.get('content-type');
  if (!ct || !ct.includes('application/json')) return EMPTY_PEEK;
  let body: unknown;
  try {
    body = await req.clone().json();
  } catch {
    return EMPTY_PEEK;
  }
  const items: unknown[] = Array.isArray(body) ? body : [body];
  const peek: BodyPeek = { methods: [], isInitialize: false, metaShapes: [] };
  for (const m of items) {
    if (!m || typeof m !== 'object') continue;
    const method = (m as { method?: unknown }).method;
    if (typeof method === 'string') peek.methods.push(method);
    const params = (m as { params?: unknown }).params;
    const meta = params && typeof params === 'object' ? (params as { _meta?: unknown })._meta : undefined;
    if (meta && typeof meta === 'object') {
      peek.metaShapes.push({
        method: typeof method === 'string' ? method : '?',
        shapes: Object.entries(meta as Record<string, unknown>).map(([key, v]) => ({ key, ...shapeOf(v) })),
      });
      const s = (meta as Record<string, unknown>)['openai/session'];
      if (peek.metaSession === undefined && typeof s === 'string' && ID_RE.test(s)) peek.metaSession = s;
      const subj = (meta as Record<string, unknown>)['openai/subject'];
      if (peek.metaSubject === undefined && typeof subj === 'string' && SUBJECT_RE.test(subj)) peek.metaSubject = subj;
    }
  }
  peek.isInitialize = !Array.isArray(body) && peek.methods[0] === 'initialize';
  return peek;
}

/** sid ladder (never IP, never UA): openai/session → echoed Mcp-Session-Id → none. */
export function deriveSid(
  sources: { metaSession?: string; headerSession?: string | null },
  salt: string | undefined,
): Pick<McpAnalyticsContext, 'sid' | 'sidSource'> {
  if (!salt) return { sidSource: 'none' };
  if (sources.metaSession && ID_RE.test(sources.metaSession)) {
    return { sid: hmacHex(salt, `openai_session:${sources.metaSession}`, 12), sidSource: 'openai_session' };
  }
  const h = sources.headerSession;
  if (h && ID_RE.test(h)) return { sid: hmacHex(salt, `mcp_session:${h}`, 12), sidSource: 'mcp_session' };
  return { sidSource: 'none' };
}

/**
 * uid (ChatGPT only — the caller passes the subject only for that family): fixed-key HMAC of the
 * openai/subject (header x-openai-subject first, else _meta). No key → no uid. The raw subject is
 * hashed here and dropped.
 */
export function deriveUid(
  sources: { headerSubject?: string | null; metaSubject?: string },
  key: string | undefined,
): string | undefined {
  if (!key) return undefined;
  const h = sources.headerSubject;
  const raw = h && SUBJECT_RE.test(h) ? h : sources.metaSubject;
  if (!raw || !SUBJECT_RE.test(raw)) return undefined;
  return hmacHex(key, `openai_subject:${raw}`, 16);
}

/** Constant-time compare (digests of equal length, so no length leak and no early exit). */
export function tokenMatches(presented: string | null | undefined, expected: string | undefined): boolean {
  if (!expected || expected.length < 16 || !presented) return false;
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** True only when the connector URL carried ?t=<the configured internal token>. */
export function isInternalRequest(url: string): boolean {
  const expected = process.env.B581_INTERNAL_TOKEN;
  if (!expected) return false;
  try {
    return tokenMatches(new URL(url).searchParams.get('t'), expected);
  } catch {
    return false;
  }
}

export function buildAnalyticsContext(
  req: Request,
  kind: ClientKind,
  peek: BodyPeek,
  endpoint: 'claude' | 'openai' = 'claude',
): McpAnalyticsContext {
  // Flag OFF: the B-573 context — clientKind only; tracking.ts then emits exactly the old event.
  if (!mcpAnalyticsEnabled()) return { clientKind: kind, sidSource: 'none' };
  const family = uaFamily(req.headers.get('user-agent'));
  const ctx: McpAnalyticsContext = {
    clientKind: kind,
    endpoint,
    uaFamily: family,
    ...deriveSid(
      { metaSession: peek.metaSession, headerSession: req.headers.get(MCP_SESSION_HEADER) },
      process.env.B581_SID_SALT,
    ),
  };
  if (family === 'chatgpt') {
    const uid = deriveUid(
      { headerSubject: req.headers.get(OPENAI_SUBJECT_HEADER), metaSubject: peek.metaSubject },
      process.env.B581_UID_KEY,
    );
    if (uid) ctx.uid = uid;
  }
  if (isInternalRequest(req.url)) ctx.internal = true;
  return ctx;
}

/** Whether the body has to be read for this request at all (keeps the default path byte-for-byte unchanged). */
export function needsBodyPeek(): boolean {
  return mcpAnalyticsEnabled() || diagEnabled();
}

export function issueSessionIdEnabled(): boolean {
  // Issued only under the master analytics flag (the echo is what derives `sid` for Claude chats).
  return mcpAnalyticsEnabled();
}

/** Preview deployments only (VERCEL_ENV === 'preview'); production can never log the diagnostic. */
export function diagEnabled(): boolean {
  return process.env.VERCEL_ENV === 'preview' && process.env.B581_SHAPE_DIAG !== 'false';
}

/**
 * Adds `Mcp-Session-Id: <random UUID>` to a successful initialize response. No server state: later
 * requests are never validated against it — the echo is only read back to derive `sid`. Body, status
 * and every other header are copied unchanged.
 */
export function withIssuedSessionId(res: Response, issued: string = randomUUID()): Response {
  if (res.status !== 200) return res;
  const headers = new Headers(res.headers);
  headers.set('Mcp-Session-Id', issued);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
