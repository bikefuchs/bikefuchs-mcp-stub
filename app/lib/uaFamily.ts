/**
 * B-581 decision 5 — allowlisted UA family label. PREPARED, SWITCHED OFF.
 *
 * The CEO decision is pending, so UA_FAMILY_ENABLED is a code constant (not an env var): while it is
 * false nothing in the pipeline changes and no `uaFamily` prop exists. Dropping the feature means
 * deleting this file and its two call sites (sessionAnalytics.ts buildAnalyticsContext, tracking.ts
 * contextProps) — no other rework.
 *
 * Privacy: the UA is read in memory and mapped to one label from a CLOSED list; anything that does not
 * match is "other". The raw UA never leaves this function.
 */
export const UA_FAMILY_ENABLED = false as boolean;

const FAMILIES: Array<[label: string, re: RegExp]> = [
  ['claude', /claude/i],
  ['chatgpt', /chatgpt/i],
  ['codex', /codex/i], // before generic openai-mcp: "openai-mcp/1.0.0 (Codex)"
  ['mistral', /mistral/i],
  ['kitscout', /kitscout/i],
  ['sentineloracle', /sentineloracle/i],
  ['mcpbeat', /mcpbeat/i],
  ['hostedmcpbot', /hostedmcpbot/i],
  ['koskamo', /koskamo/i],
  ['deno', /^deno\//i],
];

export function uaFamily(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? '').trim();
  if (!ua) return 'other';
  for (const [label, re] of FAMILIES) if (re.test(ua)) return label;
  return 'other';
}
