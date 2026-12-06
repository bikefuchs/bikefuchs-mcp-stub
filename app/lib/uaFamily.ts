/**
 * B-581 (CEO decision 2) — coarse client family as an event property.
 *
 * Closed label list: claude-app | claude-code | chatgpt | codex | generic-lib | other.
 * Derived in memory from the User-Agent; the raw UA never leaves this function (not logged, not
 * stored, not sent). Anything that does not match a rule is "other". Only called while the
 * B581_MCP_ANALYTICS_ENABLED flag is on (see sessionAnalytics.buildAnalyticsContext).
 *
 * uid is only ever derived for family "chatgpt" — Codex (UA "openai-mcp/… (Codex)") is a different
 * client and must not be counted as a ChatGPT user.
 */
import { classifyClientKind } from './clientKind';

export type UaFamily = 'claude-app' | 'claude-code' | 'chatgpt' | 'codex' | 'generic-lib' | 'other';

export function uaFamily(userAgent: string | null | undefined): UaFamily {
  const ua = (userAgent ?? '').trim();
  if (!ua) return 'other';
  if (/codex/i.test(ua)) return 'codex'; // before the generic openai-mcp rule
  const kind = classifyClientKind(ua);
  if (kind === 'chatgpt') return 'chatgpt';
  if (kind === 'claude') return /claude-?code/i.test(ua) ? 'claude-code' : 'claude-app';
  if (kind === 'generic-lib') return 'generic-lib';
  return 'other';
}
