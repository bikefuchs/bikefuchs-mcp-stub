/**
 * B-581 — the ONE switch for the MCP analytics properties (sid, uid, uaFamily, endpoint, EAN props,
 * Mcp-Session-Id issuing, after() delivery, /go/ session params). Default OFF, read at call time,
 * exactly "true". Separate from the temporary B581_SHAPE_DIAG diagnosis (removed again in its own commit).
 * Flag OFF ⇒ every Umami event is `{ ...toolProps, clientKind }` exactly as in B-573, no response
 * header is added, no body is read, no link parameter is appended.
 */
export const MCP_ANALYTICS_FLAG = 'B581_MCP_ANALYTICS_ENABLED';

export function mcpAnalyticsEnabled(): boolean {
  return process.env[MCP_ANALYTICS_FLAG] === 'true';
}
