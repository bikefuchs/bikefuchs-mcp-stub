import Umami from "@umami/node";
import { after } from "next/server";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ClientKind } from "./clientKind";
import { mcpAnalyticsEnabled } from "./analyticsFlag";

const websiteId = process.env.UMAMI_WEBSITE_ID;

if (websiteId) {
  Umami.init({ websiteId, hostUrl: "https://cloud.umami.is" });
}

// B-573 + B-581: the analytics context of the request being handled. handle() runs the whole
// request (transport + tool handlers) inside withMcpContext(), so every trackMcpEvent() call
// made by a tool handler picks it up without threading a parameter through ~15 call sites.
//
// Privacy (B-581): only coarse labels and one-way hashes live here — never the raw User-Agent,
// IP, Mcp-Session-Id or any _meta value. `sid` is already the truncated HMAC (see
// sessionAnalytics.ts); the raw source value is discarded where it is hashed.
export type SidSource = "openai_session" | "mcp_session" | "none";

export interface McpAnalyticsContext {
  clientKind: ClientKind;
  sid?: string;
  sidSource: SidSource;
  /** True only when the request carried the correct internal-test token. */
  internal?: boolean;
  /** Allowlisted UA family label (uaFamily.ts). */
  uaFamily?: string;
  /** ChatGPT and Codex only: 16-hex fixed-key HMAC of openai/subject (sessionAnalytics.deriveUid). Never the raw value. */
  uid?: string;
  /** Which MCP endpoint served the call. */
  endpoint?: "claude" | "openai";
}

interface PendingEvent {
  name: string;
  data: Record<string, string | number>;
}

interface Store {
  ctx: McpAnalyticsContext;
  pending: PendingEvent[];
}

const store = new AsyncLocalStorage<Store>();

export function withMcpContext<T>(ctx: McpAnalyticsContext, fn: () => Promise<T>): Promise<T> {
  return store.run({ ctx, pending: [] }, fn);
}

/** B-573 compatibility: a context that only knows the client kind. */
export function withClientKind<T>(kind: ClientKind, fn: () => Promise<T>): Promise<T> {
  return withMcpContext({ clientKind: kind, sidSource: "none" }, fn);
}

/** `&s=<sid>[&i=1]` for the /go/ links handed to the user ('' when there is nothing to add). */
export function goLinkSessionParams(): string {
  if (!mcpAnalyticsEnabled()) return "";
  const c = store.getStore()?.ctx;
  if (!c) return "";
  return `${c.sid ? `&s=${c.sid}` : ""}${c.internal ? "&i=1" : ""}`;
}

// ── Delivery (B-581 decision 1) ───────────────────────────────────────────────
// Same idea as B-316 in the main app: the Umami POST is started immediately but its promise is
// handed to after(), so the serverless instance stays alive until it settles and the tool
// response never waits for it. Outside a request scope (build time, tests) after() throws —
// the POST is then simply fire-and-forget, exactly as before.
type Sender = (payload: { name: string; data: Record<string, string | number> }) => Promise<unknown>;
type Keepalive = (p: Promise<unknown>) => void;

let sender: Sender = (payload) => Umami.track(payload);
let keepalive: Keepalive = (p) => {
  try {
    after(() => p);
  } catch {
    /* outside a Next request scope */
  }
};

/** Test seam only. */
export function __setTrackingTransportForTests(s: Sender | null, k: Keepalive | null): void {
  sender = s ?? ((payload) => Umami.track(payload));
  keepalive = k ?? ((p) => {
    try {
      after(() => p);
    } catch {
      /* outside a Next request scope */
    }
  });
}

function contextProps(): Record<string, string> {
  // Outside a request (e.g. build-time / tests) there is no store → "unknown".
  const c = store.getStore()?.ctx;
  // Flag OFF: exactly the B-573 event — clientKind and nothing else.
  if (!mcpAnalyticsEnabled()) return { clientKind: c?.clientKind ?? "unknown" };
  return {
    clientKind: c?.clientKind ?? "unknown",
    sid_source: c?.sidSource ?? "none",
    ...(c?.sid ? { sid: c.sid } : {}),
    ...(c?.uid ? { uid: c.uid } : {}),
    ...(c?.uaFamily ? { uaFamily: c.uaFamily } : {}),
    ...(c?.endpoint ? { endpoint: c.endpoint } : {}),
    ...(c?.internal ? { internal: "true" } : {}),
    // Preview deployments share the production Umami website id; mark their events so analysis can drop them.
    ...(process.env.VERCEL_ENV === "preview" ? { env: "preview" } : {}),
  };
}

function deliver(eventName: string, data: Record<string, string | number> | undefined): void {
  if (!websiteId) return;
  try {
    const p = sender({ name: eventName, data: { ...data, ...contextProps() } });
    p.catch((err) => console.error("[MCP] Tracking error:", err));
    // after() keep-alive only under the flag; OFF = the old fire-and-forget.
    if (mcpAnalyticsEnabled()) keepalive(p);
  } catch (err) {
    console.error("[MCP] Tracking error:", err);
  }
}

export function trackMcpEvent(
  eventName: string,
  data?: Record<string, string | number>
): void {
  deliver(eventName, data);
}

/**
 * An event whose props are only known after the tool has run (search results, the resolved
 * EAN). Exactly ONE event is sent per call — handle() flushes it when the request ends, so a
 * failing call still produces its event (just without the result props). Outside a request
 * scope it is sent immediately.
 */
export function beginMcpEvent(
  eventName: string,
  data: Record<string, string | number>
): { add(extra: Record<string, string | number>): void } {
  const s = store.getStore();
  if (!s || !mcpAnalyticsEnabled()) {
    // No request scope, or flag OFF: send now with the call's own props (the B-573 behaviour).
    deliver(eventName, data);
    return { add() {} };
  }
  const ev: PendingEvent = { name: eventName, data: { ...data } };
  s.pending.push(ev);
  return {
    add(extra) {
      Object.assign(ev.data, extra);
    },
  };
}

export function flushPendingMcpEvents(): void {
  const s = store.getStore();
  if (!s) return;
  const events = s.pending.splice(0);
  for (const e of events) deliver(e.name, e.data);
}

// Umami event-data strings are limited (500 characters per value, per the Umami docs); stay
// well below it. Only plausible EANs (8–14 digits) are ever written.
const EAN_RE = /^\d{8,14}$/;
const MAX_PROP_CHARS = 480;

export function joinEans(eans: Array<string | null | undefined>, max: number): { value: string; truncated: boolean } {
  const seen = new Set<string>();
  for (const e of eans) if (typeof e === "string" && EAN_RE.test(e)) seen.add(e);
  const all = [...seen];
  const picked = all.slice(0, max);
  let value = picked.join(",");
  let truncated = all.length > picked.length;
  while (value.length > MAX_PROP_CHARS) {
    picked.pop();
    value = picked.join(",");
    truncated = true;
  }
  return { value, truncated };
}
