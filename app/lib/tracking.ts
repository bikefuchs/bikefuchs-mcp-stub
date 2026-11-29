import Umami from "@umami/node";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ClientKind } from "./clientKind";

const websiteId = process.env.UMAMI_WEBSITE_ID;

if (websiteId) {
  Umami.init({ websiteId, hostUrl: "https://cloud.umami.is" });
}

// B-573: the client kind of the request being handled. handle() runs the whole request
// (transport + tool handlers) inside withClientKind(), so every trackMcpEvent() call made
// by a tool handler picks it up without threading a parameter through ~15 call sites.
// Only the coarse label lives here — never the raw User-Agent.
const clientKindStore = new AsyncLocalStorage<ClientKind>();

export function withClientKind<T>(kind: ClientKind, fn: () => Promise<T>): Promise<T> {
  return clientKindStore.run(kind, fn);
}

export function trackMcpEvent(
  eventName: string,
  data?: Record<string, string | number>
): void {
  if (!websiteId) return;
  try {
    // Outside a request (e.g. build-time / tests) there is no store → "unknown".
    const clientKind = clientKindStore.getStore() ?? "unknown";
    Umami.track({ name: eventName, data: { ...data, clientKind } });
  } catch (err) {
    console.error("[MCP] Tracking error:", err);
  }
}
