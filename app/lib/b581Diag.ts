/**
 * B-581 SHAPE-ONLY DIAGNOSTIC — PREVIEW DEPLOYMENTS ONLY. REMOVE BEFORE MERGE
 * (delete this file + the two call sites in mcpServer.ts handle(), marked "B581-DIAG").
 *
 * Active only when VERCEL_ENV === 'preview' (never in production, see diagEnabled()).
 * Logs, per request:
 *   - header NAMES (never values),
 *   - query KEYS with value length (never values — so we learn whether ?t= survives the connector),
 *   - the JSON-RPC methods,
 *   - every params._meta as key:type(length) (never values),
 *   - for stability comparison only: an 8-hex HMAC of the Mcp-Session-Id header, of the issued id, of
 *     _meta["openai/session"] and of _meta["openai/subject"]. The HMAC key is derived from the
 *     deployment id, so it is identical across instances of one deployment (comparable across chats
 *     and days) and meaningless outside it. 8 hex = 32 bits: a fingerprint for equality checks, not
 *     an identifier. console.info — console.log is filtered in Vercel production logs.
 */
import { createHmac } from 'node:crypto';
import type { BodyPeek } from './sessionAnalytics';

function probe(value: string | null | undefined): string {
  if (!value) return 'none';
  const key = `b581-diag:${process.env.VERCEL_DEPLOYMENT_ID ?? 'local'}`;
  return createHmac('sha256', key).update(value).digest('hex').slice(0, 8);
}

export async function b581DiagRequest(req: Request, peek: BodyPeek): Promise<void> {
  try {
    const url = new URL(req.url);
    const headerNames = [...req.headers.keys()].filter((n) => !n.startsWith('x-vercel-') && !n.startsWith('x-forwarded')).sort();
    const query = [...url.searchParams.entries()].map(([k, v]) => `${k}(${v.length})`).join(',') || 'none';
    // _meta values are read once more from a clone ONLY to hash two named keys; never printed.
    let subjectH = 'none';
    let sessionH = 'none';
    try {
      const body: unknown = await req.clone().json();
      for (const m of Array.isArray(body) ? body : [body]) {
        const meta = (m as { params?: { _meta?: Record<string, unknown> } } | null)?.params?._meta;
        if (meta && typeof meta['openai/subject'] === 'string') subjectH = probe(meta['openai/subject'] as string);
        if (meta && typeof meta['openai/session'] === 'string') sessionH = probe(meta['openai/session'] as string);
      }
    } catch {
      /* not JSON */
    }
    const metas = peek.metaShapes
      .map((m) => `${m.method}[${m.shapes.map((s) => `${s.key}:${s.type}(${s.len})`).join(',')}]`)
      .join(' ') || 'none';
    console.info(
      `[B581-DIAG] path=${url.pathname} method=${req.method} rpc=${peek.methods.join(',') || 'none'}` +
      ` headers=${headerNames.join(',')} query=${query}` +
      ` mcp_session_h=${probe(req.headers.get('mcp-session-id'))} openai_session_h=${sessionH} openai_subject_h=${subjectH}` +
      ` meta=${metas}`,
    );
  } catch {
    /* a diagnostic must never affect the response */
  }
}

export function b581DiagIssued(issued: string): void {
  console.info(`[B581-DIAG] issued_mcp_session_h=${probe(issued)}`);
}
