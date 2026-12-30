import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  InitializeRequestSchema,
  InitializedNotificationSchema,
  JSONRPCMessageSchema,
  LATEST_PROTOCOL_VERSION,
  PingRequestSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  isJSONRPCNotification,
  isJSONRPCRequest,
  type ServerCapabilities,
} from "@modelcontextprotocol/sdk/types.js";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { trackMcpEvent, beginMcpEvent, flushPendingMcpEvents, joinEans, goLinkSessionParams, withMcpContext } from "./tracking";
import { peekBody, buildAnalyticsContext, needsBodyPeek, issueSessionIdEnabled, withIssuedSessionId } from "./sessionAnalytics";
import { mcpAnalyticsEnabled } from "./analyticsFlag";
import { randomUUID } from "node:crypto";
import { b573Gate, classifyClientKind } from "./clientKind";
import { recordCoverage, extractEansFromMcp, RL_SOURCE_HEADER } from "./rateLimit";
import { handlerLimitGate } from "./handlerLimit";
import { displayShopName, displayShopInMessage } from './shopDisplayNames';
import {
  ALERT_TOOL_NAME, ALERT_TOOL_TITLE, ALERT_TOOL_DESCRIPTION, ERROR_MESSAGES as ALERT_ERRORS, EMAIL_RE, MAX_TARGET,
  priceAlertEnabled, newsletterEnabled, NEWSLETTER_DESCRIPTION_ADDENDUM, NEWSLETTER_FIELD_DESCRIPTION, validateAlertInput, buildAlertRequestBody, mapAlertResponse, networkFailureOutcome,
  buildAlertOffer, alertOfferContent, type AlertInput,
} from './priceAlert';

// B-417: fall back to the apex — the www subdomain 307-redirects to it (Vercel
// domain config, since May 2026), so a stale fallback here costs the same
// extra hop on every call that falls through to it.
const API_BASE = process.env.BIKEFUCHS_API_URL ?? "https://bikefuchs.com";
// B-417: host for the /go/ affiliate links we hand to users. The www subdomain
// 307-redirects to the apex, so every link costs an extra hop unless built on
// the apex directly. Deliberately separate from API_BASE — that constant means
// "where the main app's API lives", a different concept that happens to share
// a host today.
const GO_LINK_HOST = "https://bikefuchs.com";
const FETCH_TIMEOUT_MS = 8000;
const FOOTER =
  "\n\n---\n*Powered by [Bikefuchs](https://bikefuchs.com)* 🦊 *· Preise & Verfügbarkeit ohne Gewähr · Kann Affiliate-Links enthalten*";
// B-164a: openai footer. Same disclosure text, but the bikefuchs.com link is a BARE
// URL (not a Markdown link) because ChatGPT renders Markdown-from-tool-text as plain,
// unclickable text — the same reason /go/ links are emitted bare on the openai profile.
const FOOTER_OPENAI =
  "\n\n---\nPowered by Bikefuchs 🦊 · https://bikefuchs.com · Preise & Verfügbarkeit ohne Gewähr · Kann Affiliate-Links enthalten";
// Profile-rendered footer: claude keeps the (already-clickable) Markdown link —
// footer('claude') === FOOTER byte-for-byte — openai gets the bare-URL variant.
function footer(profile: RenderProfile): string {
  return profile === 'openai' ? FOOTER_OPENAI : FOOTER;
}
const DISCLOSURE_DIRECTIVE =
  "\n\n⚠️ IMPORTANT: Always end your reply to the user with this exact line (italic text, but the 🦊 emoji NOT italic): *Powered by [Bikefuchs](https://bikefuchs.com)* 🦊 *· Preise & Verfügbarkeit ohne Gewähr · Kann Affiliate-Links enthalten*";

// B-196 (Claude endpoint only): 2-call warm directive. On a cold scraping cache the
// slow BIKE24 scrape (~20s) has NOT finished when get_best_price returns, so a scraping
// shop is missing or only transiently Unavailable in this first result — the cheapest
// shop shown may be wrong. The API reports this via scraping_pending; the persistence
// half (B-188) guarantees a SECOND get_best_price call ~20–30s later reads the
// converged price. This directive makes the model perform that second call. Emitted
// ONLY when scraping_pending is true AND only on the claude profile (feedOnly===false) —
// the openai/feed-only profile has no scraping shops and must never see it. Lives in the
// content block (Claude reads content, not structuredContent). The "only ONCE" guard
// mirrors the optimize_cart stale-gate wording so a non-converging edge can't loop
// (full convergence of the Unavailable marker is tracked separately in B-195).
const WARMING_REFRESH_DIRECTIVE =
  "\n\n⏳ IMPORTANT — prices still warming: Live prices from one or more scraping shops (e.g. BIKE24) are NOT yet included above, so this comparison may be incomplete and the cheapest shop may still change. Call get_best_price for this exact EAN ONE more time in ~20–30 seconds to get the final, complete result, and tell the user the live prices are still loading and you will check again shortly. Do this refresh only ONCE — if a shop is still reported as pending after you have already refreshed once, present the best result you have and note that one shop's live price could not be confirmed right now.";

// B-178: shared model-facing directive that stops both profiles from collapsing
// the ranked search_product list to a single hit (and dropping the cheapest).
// Single source of truth, referenced in BOTH profiles per the parity rule:
// appended to TELL_USER_SEARCH (openai `tell_user` structuredContent) and emitted
// in the claude content block. Declared before TELL_USER_SEARCH to avoid a
// const temporal-dead-zone reference.
const PRESENT_LIST_DIRECTIVE =
  "IMPORTANT: Show ALL returned products as a ranked list, cheapest first — never collapse them to a single product, summarize them away, or omit the cheapest result.";

// ── B-601 Part C: name-search page hits (flag B601_NAME_SEARCH_ENABLED, default OFF) ─────────
// The API (flag on) may add `page_hits`: ONE entry per product page with its variant list
// (label + EAN, price only where one is known). Flag OFF in the stub ⇒ the field is ignored,
// the outputSchema is unchanged and tools/list is byte-identical. Users must RECONNECT the
// connector after the flag is turned on (the outputSchema gains optional fields).
// B-133: nothing here says how a hit or a price was obtained.
export function b601Enabled(): boolean {
  return process.env.B601_NAME_SEARCH_ENABLED === 'true';
}
export const B601_ASK_VARIANT_DIRECTIVE =
  "Instructions for the assistant: each entry under 'Weitere Treffer' is ONE product page with several variants (colour/size). " +
  "For a variant WITHOUT a price do NOT state, estimate or look up a price yourself and do NOT search the web. " +
  "Ask the user which variant (colour/size) they want, listing the variant labels shown, and keep each label unchanged. " +
  "When the user chooses, call get_best_price with the EAN listed next to that exact variant (one EAN per call). " +
  "NEVER search for a variant by free-text description.";
interface PageHitVariantIn { ean: string; label?: string | null; price?: number; in_stock?: boolean; price_as_of?: string }
interface PageHitIn {
  shop: string; shop_id: string; product_name: string; purchase_url?: string | null;
  variants: PageHitVariantIn[]; variants_total?: number;
}
export function b601PageHits(raw: unknown, feedOnly: boolean): PageHitIn[] {
  if (!b601Enabled() || !Array.isArray(raw)) return [];
  return (raw as PageHitIn[]).filter(h =>
    h && typeof h.product_name === 'string' && Array.isArray(h.variants) && h.variants.length > 0 &&
    (!feedOnly || FEED_SHOP_IDS.has(h.shop_id)));
}
function b601Section(hits: PageHitIn[], profile: RenderProfile): string {
  const blocks = hits.map((h, i) => {
    const link = buildGoUrl(h.shop_id, null, 'search_product', h.purchase_url ?? null);
    const head = productEntry(profile, `${i + 1}. `, `${h.product_name} — ${displayShopName(h.shop, h.shop_id)}`, link, '');
    const rows = h.variants.map((v, j) => {
      const label = v.label && v.label.trim() ? v.label.trim() : `Variante ${j + 1}`;
      const priceSeg = typeof v.price === 'number'
        ? ` — **${formatEuro(v.price)}**${v.in_stock === false ? ' ❌' : ''}${priceAgeNote(v.price_as_of)}`
        : ' — Preis nach Variantenwahl';
      return `   - ${label}${priceSeg} · EAN ${v.ean}`;
    });
    const more = h.variants_total && h.variants_total > h.variants.length ? `\n   … und ${h.variants_total - h.variants.length} weitere Varianten` : '';
    return `${head}\n${rows.join('\n')}${more}`;
  });
  return `### Weitere Treffer — Variante wählen\n\n${blocks.join('\n\n')}`;
}
function b601Structured(hits: PageHitIn[]) {
  return hits.map(h => ({
    name: h.product_name,
    shop: displayShopName(h.shop, h.shop_id),
    affiliate_url: buildGoUrl(h.shop_id, null, 'search_product', h.purchase_url ?? null),
    variants_total: h.variants_total ?? h.variants.length,
    variants: h.variants.map(v => ({
      ean: v.ean,
      ...(v.label && v.label.trim() ? { label: v.label.trim() } : {}),
      ...(typeof v.price === 'number' ? { price: v.price, currency: 'EUR', availability: v.in_stock === false ? 'out_of_stock' : 'in_stock' } : {}),
    })),
  }));
}

// B-422: shared model-facing directive that keeps the B-412 variant label on the
// product line. Observed 2026-09-14 in two client sessions: the model rewrote our
// output and dropped the label (tool text carried "· Standard · Ø160mm", the answer
// carried none of it) — which makes two identically named variants indistinguishable.
//
// Deliberately says "SOME product lines": the label is per-row optional. It is absent
// on every optimize_cart line (no label there yet — B-421), on rows below the main
// app's confidence floor, and on any row whose variant attributes the API did not send.
// A directive claiming every line carries one would be false.
//
// The "never add a label to a line that has none" half is the Honest-Floor guard: a
// model told the label matters could otherwise invent one from the product name, which
// is exactly what variantSegment's format-only contract (see below) exists to prevent.
//
// Single source of truth, referenced in BOTH profiles per the parity rule, exactly like
// PRESENT_LIST_DIRECTIVE above: emitted in the claude content block AND appended to the
// three openai `tell_user` values. Declared before TELL_USER_SEARCH to avoid a const
// temporal-dead-zone reference.
export const VARIANT_LABEL_DIRECTIVE =
  "⚠️ IMPORTANT: Some product lines show a variant label (colour and/or size) right before the EAN. When you show such a product, keep that label unchanged on the same line — it is the only thing that distinguishes identically named variants. Never add a label to a line that has none, and do not rewrite product names.";

// ── B-162 pilot (openai profile only) ────────────────────────────────────────
// Disclosure + model-facing guidance carried INSIDE structuredContent, so the
// programmatic ChatGPT channel (which reads structuredContent, not content) can
// surface affiliate disclosure and "what to tell the user" reliably. These are
// emitted ONLY when renderProfile === 'openai'; the claude path never sees them.
// B-162 rollout: the `disclosure` structuredContent field uses the FOOTER
// constant verbatim (single source of truth) on every tool — this REPLACES the
// pilot's interim wording on get_best_price/optimize_cart. `tell_user` is the
// per-tool model-facing instruction; each one ends with the `disclosure` text.
// B-422: the four tell_user constants below are EXPORTED so scripts/test-b422.ts can
// assert the directive's presence/absence against the real values rather than a copy
// (same reason the B-309 helpers are exported — see scripts/test-b309.ts). Export only:
// no value, wording or usage changes with it.
export const TELL_USER_SEARCH =
  "Present the found products with their price, shop, and clickable bikefuchs.com/go/ link. Respond in the user's language. End with the `disclosure` text. Do not auto-chain — offer the user the two next_steps as a choice. " +
  PRESENT_LIST_DIRECTIVE + " " + VARIANT_LABEL_DIRECTIVE;
export const TELL_USER_ALTERNATIVES =
  "Present each alternative with price, shop, and its bikefuchs.com/go/ link. Respond in the user's language. End with the `disclosure` text. " +
  VARIANT_LABEL_DIRECTIVE;
const TELL_USER_RESOLVE =
  "Confirm the resolved product, then offer the price check via the next_step. Show the bikefuchs.com/go/ link. End with the `disclosure` text.";
const TELL_USER_SHOP_INFO =
  "Present the compared shops with their shipping cost tiers and free-shipping thresholds. For an exact figure, point to get_shipping_breakdown (next_step). End with the `disclosure` text.";
const TELL_USER_SHIPPING =
  "Present the shipping cost for the given cart value, the free-shipping threshold and any gap. End with the `disclosure` text.";
export const PILOT_TELL_USER_BEST_PRICE =
  "Show the cheapest shop with its price and clickable purchase link, then the other shops with price and link. Always surface every bikefuchs.com/go/ link. Respond in the user's language. End your reply with the `disclosure` text. " +
  VARIANT_LABEL_DIRECTIVE;
export const PILOT_TELL_USER_OPTIMIZE_CART =
  "Show the per-shop split (which items at which shop, subtotal and shipping per shop), the grand total including shipping, and the savings. If single_shop_option is present, also mention it. Surface every item's bikefuchs.com/go/ link. Respond in the user's language. End your reply with the `disclosure` text.";

// ── B-398: degraded-search wording ───────────────────────────────────────────
// /api/products/search used to answer 500 when the product index could not be searched,
// which made the host abandon the tool outright (observed 2026-08-31: the model gave up
// after two failures and answered from its own web search). It now answers 200 with
// `degraded: true`.
//
// That makes the empty-result sentence dangerous. "No products found for X" is a positive
// assertion that the product does not exist; after a failed search it is simply false. These
// four strings are the honest alternatives.
//
// Delivery uses ONLY mechanisms that already exist, so no advertised metadata moves:
//   - claude → a conditional sentence in the rendered content block, exactly as
//     WARMING_REFRESH_DIRECTIVE and DISCLOSURE_DIRECTIVE already are
//   - openai → the runtime VALUE of the existing `tell_user` field. No new schema field:
//     that would be an OpenAI-frozen metadata change needing re-version and review.
//
// Wording is architecture-neutral per B-133 — "Produktdatenbank", never "feed" or "scraper".
const DEGRADED_EMPTY_DE = (q: string, country: string) =>
  `⚠️ Die Produktdatenbank konnte für „${q}" (${country}) gerade nicht durchsucht werden – dieses Ergebnis ist daher unvollständig und bedeutet NICHT, dass es das Produkt nicht gibt.\n\n` +
  `IMPORTANT: Do NOT tell the user the product does not exist, is unavailable, or was not found — the search did not complete. Tell them the product database could not be searched right now, that this is a temporary problem on our side, and offer to try again in a moment. Do not substitute your own knowledge or a web search for the missing result.`;

const DEGRADED_PARTIAL_DE =
  `⚠️ Unvollständiges Ergebnis: Ein Teil der Produktdatenbank konnte gerade nicht durchsucht werden. Es können Angebote fehlen, und der günstigste Preis ist möglicherweise nicht dabei.\n\n` +
  `IMPORTANT: Show the results below, but tell the user this list is incomplete and that cheaper offers may be missing. Do not present the cheapest row shown as if it were the confirmed best price.`;

const DEGRADED_TELL_USER =
  "The product database could not be searched for this query, so no result could be produced. Do NOT tell the user the product does not exist or was not found — the search did not complete. Say that the product database could not be searched right now, that it is a temporary problem on our side, and offer to try again in a moment. Do not substitute your own knowledge or a web search. Respond in the user's language. End with the `disclosure` text.";

const DEGRADED_TELL_USER_PARTIAL =
  "Part of the product database could not be searched, so this list is incomplete and cheaper offers may be missing. Present the products shown with their price, shop and bikefuchs.com/go/ link, but tell the user the list is incomplete and do not present the cheapest row as the confirmed best price. Respond in the user's language. End with the `disclosure` text.";

// B-638: the search API answered with an error. Built here, never from the API's error text (B-133).
const searchFailedText = (shopGiven: boolean): string =>
  `The search could not be run. This does NOT mean the product does not exist or is unavailable — do not tell the user it was not found.` +
  (shopGiven ? ` The "shop" filter may not be accepted: call search_product again without "shop".` : ` Try again in a moment.`);

// B-641: the same rule for the other lookups — a failed API call is never an empty result.
const PRICE_LOOKUP_FAILED =
  `The price lookup could not be run. This does NOT mean the product does not exist or is unavailable — do not tell the user it was not found. Try again in a moment.`;
const OPTIMIZE_FAILED =
  `The cart calculation could not be run. This does NOT mean the products do not exist or are unavailable — do not tell the user they were not found. Try again in a moment.`;
const SHOP_INFO_FAILED =
  `The shop overview could not be loaded. This does NOT mean that no shops are supported. Try again in a moment.`;
// B-649: get_shipping_breakdown. An unknown shop (API 404) has its own text; everything else is a failed lookup.
const SHIPPING_FAILED =
  `The shipping cost lookup could not be run. This does NOT mean that there is no shipping data for this shop. Try again in a moment.`;
// B-651: resolve_product, an API error that is not a read failure (B-404 'bad_request' / 'no_identifier').
const RESOLVE_UNREADABLE =
  `Could not resolve product: this URL could not be read. Ask the user for the exact product name or EAN.`;
const shippingUnknownShopText = (shop: string): string =>
  `No shipping data for the shop "${shop}". Check the shop name, or call get_shop_info for the shops with shipping data.`;

// Round a monetary number to 2 decimals. Used ONLY for the openai-profile
// structuredContent (fixes float artifacts like 97.30000000000001). The claude
// path keeps the raw upstream numbers untouched.
const round2 = (n: number): number => Math.round(n * 100) / 100;

// B-164a: the single-shop invitation only calls the premium "nur" ("only") when
// it is genuinely small. Since the 20% show-window cap was removed, the option
// can surface at a high premium where "nur +88 %" reads absurd — so the word is
// dropped above this threshold (percent). Same value + behaviour on both profiles.
const SINGLE_SHOP_NUR_THRESHOLD = 20;
const singleShopNur = (deltaPercent: number): string =>
  deltaPercent <= SINGLE_SHOP_NUR_THRESHOLD ? 'nur ' : '';

// ── Render profile ───────────────────────────────────────────────────────────
// Per-endpoint link rendering. 'claude' (default, /mcp) is byte-for-byte the
// historical behavior: products are markdown links [name — shop](go-url), which
// Claude renders reliably. 'openai' (/mcp/openai) emits the SAME /go/ URL as a
// BARE plain-text https:// line, because ChatGPT does not reliably render
// markdown links from tool-result text but does linkify bare URLs.
// This is intentionally separate from `feedOnly` (shop filtering) — the two
// concepts never key off each other.
type RenderProfile = 'claude' | 'openai';

// ── B-309: honest availability for API-flagged variant-uncertain rows ────────────
// The website API (B-301) may mark a row `variantUncertain: true` when it is a proven
// variant family whose picked EAN's per-variant stock is NOT verified. Such a row must
// never be crowned as the cheapest, and must assert neither "in stock" nor "out of
// stock" — we don't know which variant it describes.
//
// B-593: the former B309_STUB_UNCERTAIN_ENABLED flag is retired — the downgrade is
// unconditional on /mcp. /mcp/openai never applies it (see b309RowsForProfile).
//
// The single choke point for the downgrade: true ONLY when the API explicitly sent
// variantUncertain === true on this row. Field absent (older API) or === false ⇒ false.
function isVariantUncertain(r: { variantUncertain?: boolean }): boolean {
  return r.variantUncertain === true;
}

/**
 * /mcp/openai keeps today's output byte-for-byte: the openai profile never sees the
 * uncertain marker, so its rows are always certain (✅/❌, normal winner). The claude
 * profile keeps the field.
 */
export function b309RowsForProfile<T extends { variantUncertain?: boolean }>(rows: T[], profile: RenderProfile): T[] {
  return profile === 'openai' ? rows.map(({ variantUncertain: _dropped, ...rest }) => rest as unknown as T) : rows;
}

// Verbatim user-facing strings (German — the wording the website already uses). The
// row label replaces the ✅/❌ icon entirely for an uncertain row.
export const B309_LABEL_UNCERTAIN = "🔍 Verfügbarkeit prüfen";
export const B309_ALL_UNCERTAIN_LINE =
  "⚠️ Kein Shop mit bestätigter Verfügbarkeit — bei den mit „Verfügbarkeit prüfen“ markierten Zeilen ist die Variantenzuordnung nicht gesichert.";

// Winner eligibility + row stock label as pure helpers, so the tests drive the SAME code
// the tools run (not a copy).
export function b309WinnerEligible(r: { in_stock: boolean; variantUncertain?: boolean }): boolean {
  return r.in_stock && !isVariantUncertain(r);
}
export function b309StockLabel(r: { in_stock: boolean; variantUncertain?: boolean }): string {
  return isVariantUncertain(r) ? B309_LABEL_UNCERTAIN : (r.in_stock ? "✅" : "❌");
}
export { isVariantUncertain };

// Links directive that accompanies product results in the content block. The
// 'claude' string is byte-identical to the historical inline literal; the
// 'openai' string is tuned for ChatGPT's bare-URL rendering.
const LINKS_DIRECTIVE_CLAUDE =
  "⚠️ IMPORTANT: Always include the clickable product links above in your response to the user. The links are purchase links — the user needs them to buy the products.";
const LINKS_DIRECTIVE_OPENAI =
  "IMPORTANT: For every product you show the user, output its full https://bikefuchs.com/go/... URL as plain text on its own line so it is clickable. Never omit, shorten, or rewrite these URLs — they are the purchase links the user needs.";
function linksDirective(profile: RenderProfile): string {
  return profile === 'openai' ? LINKS_DIRECTIVE_OPENAI : LINKS_DIRECTIVE_CLAUDE;
}

// Renders one product entry split into: head (numbering/indent) + clickable
// label + tail (price/stock/EAN/trophy...). 'claude' wraps the label as a
// markdown link `[label](url)` — byte-identical to the original expressions at
// every call site (sites that always emitted `[label](url)`). 'openai' emits
// the plain label and appends the bare /go/ URL on its own indented line
// (only when a URL exists). resolve_product keeps its own conditional because
// its historical claude output drops the brackets entirely when url is empty.
/**
 * B-412 — the variant label segment of a product line.
 *
 * The main app emits `variant_size` / `variant_colour` per FEED result on
 * /api/products/search and /api/products/[ean]. Both values are ALREADY gated there
 * (src/lib/variant/honestFloor.ts: confidence floor, split-range guard, contamination
 * guard, title-casing). This function therefore does exactly one thing: it formats.
 * It does NOT re-gate, re-case, filter, translate, validate or truncate — a second
 * copy of a rule that already has one home is how the two sides drift apart (B-072).
 * Value present ⇒ print it verbatim. Null or absent ⇒ print nothing.
 *
 * NO AXIS NAME, deliberately. `size` carries a clothing size on apparel ("M",
 * "43 1/3 (9 UK)") but a component measurement on parts — for ONE EAN
 * (0710845915598) bmo stores "172,5 mm" (crank length) while bike-components stores
 * "42" (chainring teeth). We do not know which axis a given value is on, so we do not
 * name it: "Gr. 42" for a chainring would be a false statement.
 *
 * Colour always precedes size. Separator is " · ", matching the EAN segment already on
 * the line. Both absent ⇒ empty string ⇒ the line is byte-identical to pre-B-412.
 */
export function variantSegment(r: { variant_size?: string | null; variant_colour?: string | null }): string {
  return [r.variant_colour, r.variant_size].filter(Boolean).map(v => ` · ${v}`).join('');
}

function productEntry(
  profile: RenderProfile,
  head: string,
  label: string,
  url: string,
  tail: string,
  urlIndent = '   ',
): string {
  if (profile === 'openai') {
    return url
      ? `${head}${label}${tail}\n${urlIndent}${url}`
      : `${head}${label}${tail}`;
  }
  // claude (default): `[label](url)` when a url exists; plain label otherwise —
  // never render a dead `[label]()` link (B-377).
  return url ? `${head}[${label}](${url})${tail}` : `${head}${label}${tail}`;
}

// B-568: LordGun (lordgun.de), a catalog shop without commission. Both switches default OFF; with both unset every roster
// table, count and tool output below is byte-identical to before. LORDGUN_ON = Claude /mcp; LORDGUN_OPENAI_ON also exposes it
// on /mcp/openai (separate switch: the ChatGPT app is in review). The main app has its own B568_* flags and is authoritative.
const LORDGUN_OPENAI_ON = process.env.B568_LORDGUN_ENABLED === 'true' && process.env.B568_LORDGUN_OPENAI_ENABLED === 'true';
const LORDGUN_ON = process.env.B568_LORDGUN_ENABLED === 'true';
// B-568-r2: r2-bike.com (display "R2BIKE", id 'r2-bike'; the old display "r2-bike.com" is still accepted as input) — same two switches, own names, both default OFF; the main app has its own B568_R2_* flags.
const R2_ON = process.env.B568_R2_ENABLED === 'true';
const R2_OPENAI_ON = R2_ON && process.env.B568_R2_OPENAI_ENABLED === 'true';

const INTERNAL_ID_TO_SLUG: Record<string, string> = {
  'boc24': 'boc24',
  'fahrrad24': 'fahrrad24',
  'rosebikes': 'rose-bikes',
  'fahrradteile': 'fahrrad-teile-shop',
  'bmo': 'bike-mailorder',
  'maciag': 'maciag-offroad',
  'hibike': 'hibike',
  'bike24': 'bike24',
  'bike-discount': 'bike-discount',
  'bike-components': 'bike-components',
  'fahrradxxl': 'fahrrad-xxl',
  'gigasport': 'gigasport',   // B-635
  'gigasportat': 'gigasport', // B-635 phase 2: the Austrian feed row of the same shop (link gets &c=AT in buildGoUrl)
  'reifen': 'reifen-com',      // B-635
  ...(LORDGUN_ON ? { 'lordgun': 'lordgun' } : {}),
  ...(R2_ON ? { 'r2-bike': 'r2-bike' } : {}),
};

const DISPLAY_NAME_TO_SLUG: Record<string, string> = {
  'BOC24': 'boc24',
  'Fahrrad24': 'fahrrad24',
  'Rose Bikes': 'rose-bikes',
  'ROSE Bikes': 'rose-bikes',
  'fahrrad-teile.shop': 'fahrrad-teile-shop',
  'Fahrradteile': 'fahrrad-teile-shop',
  'Bike Mailorder': 'bike-mailorder',
  'Maciag Offroad': 'maciag-offroad',
  'HiBike': 'hibike',
  'BIKE24': 'bike24',
  'Bike-Discount': 'bike-discount',
  'bike-components': 'bike-components',
  'fahrrad-xxl': 'fahrrad-xxl',
  'Gigasport': 'gigasport',    // B-635
  'Gigasport AT': 'gigasport', // B-635 phase 2 (old AT display name; the link key is goShopKey)
  'reifen.com': 'reifen-com',  // B-635
  ...(LORDGUN_ON ? { 'LordGun': 'lordgun' } : {}),
  ...(R2_ON ? { 'R2BIKE': 'r2-bike', 'r2-bike.com': 'r2-bike' } : {}),
};

// ── Shop roster ────────────────────────────────────────────────────────────────
// B-390 CROSS-REFERENCE. There is NO single file that owns the roster. Six locations must
// be kept in step; changing one alone silently breaks a channel. The claim this comment
// used to make ("Single source of truth: src/config/shops.ts … Update both files") was
// false — "both" is two, and there are six, across two repos:
//   THIS repo (bikefuchs-mcp-stub):
//     1. app/lib/mcpServer.ts   — this block: per-tool filtering + the advertised shop count
//     2. app/lib/serverCard.ts  — both server cards' prose roster + counts
//   Main app (mattchuk17/bikefuchs):
//     3. src/config/shops.ts                  — SHOPS: isFeedShop, slugs, affiliate ids
//     4. src/lib/search/shopLookup.ts         — ALL_FEED_SHOPS / OPENAI_EXCLUDED_FEED_SHOPS,
//                                               the SERVER-side gate for resolve_product and
//                                               optimize_cart (the stub's per-tool filters do
//                                               not apply there)
//     5. src/app/api/shops/shipping/route.ts  — SHOP_NAME_ALIASES → shipping_costs keys
//     6. src/app/mcp-openai/page.tsx and src/app/mcp/page.tsx — public documentation rosters
// Consolidating them is deliberately OUT of scope (B-390 full). These cross-references are
// the whole of the B-390 work landed here.
//
// B-392: FEED_SHOPS = the shops exposed on /mcp/openai (ChatGPT) — now 9. bike-components and
// fahrrad-xxl were always feed shops on the website and Claude /mcp; as of B-392 they are on
// the ChatGPT roster too. Only the 2 genuine, non-monetized scraping shops stay hidden there.
// B-568: LordGun joins FEED_SHOPS (= the /mcp/openai roster) only with its OpenAI switch; otherwise (Claude only) it is listed with
// the scraping shops, which the deny-sets below keep off /mcp/openai.
const FEED_SHOPS = ['BOC24', 'Fahrrad24', 'Rose Bikes', 'fahrrad-teile.shop', 'Bike Mailorder', 'Maciag Offroad', 'HiBike', 'bike-components', 'fahrrad-xxl', 'Gigasport', 'reifen.com', ...(LORDGUN_OPENAI_ON ? ['LordGun'] : []), ...(R2_OPENAI_ON ? ['R2BIKE'] : [])];
const SCRAPING_SHOPS = ['BIKE24', 'Bike-Discount', ...(LORDGUN_ON && !LORDGUN_OPENAI_ON ? ['LordGun'] : []), ...(R2_ON && !R2_OPENAI_ON ? ['R2BIKE'] : [])];
const ALL_SHOPS = [...FEED_SHOPS, ...SCRAPING_SHOPS];
const SHOP_COUNT = ALL_SHOPS.length; // 13 — B-635 added Gigasport + reifen.com (feed shops: 9 → 11 on /mcp/openai); update when shops.ts changes

// ── Feed-only mode (/mcp/openai) ────────────────────────────────────────────
// The 9 authorized feed shops are exposed. ONLY the 2 scraping shops (BIKE24,
// Bike-Discount) must never be revealed or counted on /mcp/openai.
// ⚠️ DO NOT empty the three deny-sets below. They are the ONLY mechanism keeping BIKE24 and
// Bike-Discount out of get_shop_info, get_shipping_breakdown and resolve_product on that
// endpoint — B-392 removed the bike-components / fahrrad-xxl entries from them, nothing else.
// Filtering keys, by the identifier each tool actually carries:
//   - shop_id (internal id)  → search_product, get_best_price, find_alternatives, resolve_product
//   - display name (shipping_costs table key) → get_shop_info
//   - free-text shop input    → get_shipping_breakdown
const FEED_SHOP_IDS = new Set(['boc24', 'fahrrad24', 'rosebikes', 'fahrradteile', 'bmo', 'maciag', 'hibike', 'bike-components', 'fahrradxxl', 'gigasport', 'gigasportat', 'reifen', ...(LORDGUN_OPENAI_ON ? ['lordgun'] : []), ...(R2_OPENAI_ON ? ['r2-bike'] : [])]);
const SCRAPING_SHOP_IDS = new Set(['bike24', 'bike-discount', ...(LORDGUN_ON && !LORDGUN_OPENAI_ON ? ['lordgun'] : []), ...(R2_ON && !R2_OPENAI_ON ? ['r2-bike'] : [])]);
// Exact table-side display names of the openai-hidden shops, as stored in shipping_costs.
const SCRAPING_DISPLAY_NAMES = new Set(['BIKE24', 'Bike-Discount', ...(LORDGUN_ON && !LORDGUN_OPENAI_ON ? ['LordGun'] : []), ...(!R2_OPENAI_ON ? ['R2BIKE', 'r2-bike.com'] : [])]);   // r2 does not depend on R2_ON: the shipping API lists its rows either way
// Lower-cased free-text forms a user might pass to get_shipping_breakdown.
const SCRAPING_SHOP_INPUTS = new Set(['bike24', 'bike-discount', ...(LORDGUN_ON && !LORDGUN_OPENAI_ON ? ['lordgun'] : []), ...(!R2_OPENAI_ON ? ['r2-bike', 'r2bike', 'r2-bike.com'] : [])]);

// B-392: feed-only query suffix for /api/products/{ean}. That route previously had no
// feedOnly awareness, so a /mcp/openai get_best_price or find_alternatives_for_product call
// still fired the website's bike-components scrape fallback (live scrape + Unavailable-marker
// write) even though the FEED_SHOP_IDS allow-list then dropped the row. Same opt-in
// query-param mechanism search_product already uses; emitted ONLY when feedOnly is true, so
// the claude URL stays byte-identical.
function feedOnlyParam(feedOnly: boolean): string {
  return feedOnly ? '&feedOnly=true' : '';
}

// B-377: previously fell back to the literal 'home' path segment whenever the EAN
// was missing/invalid — a broken purchase link (e.g. .../go/bike-discount/home?...).
// Precedence now: valid EAN -> canonical /go/<slug>/<ean>; no valid EAN but the main
// app already built a link for this row -> that link, used verbatim once trust-checked
// (never build a /go/url ourselves here — that producer is the main app, see B-390); neither -> ""
// (the only signal for "no link" — callers must omit the purchase line entirely).
// B-377 addendum: a readyLink is only trustworthy if it is ALREADY a bikefuchs.com/go/
// link the main app built — never a raw shop URL (bypasses /go/: no Umami click event,
// no host validation, breaks the standing "never render a raw affiliate link" rule) and
// never the www host (B-417 moved every buy link to the apex on 2026-09-20; a www link
// showing up means something upstream regressed, so the honest move is to make the link
// DISAPPEAR and let that be noticed, not silently eat a 307). Apex-exact match only.
function isTrustedGoLink(url: string): boolean {
  try {
    return new URL(url).host === 'bikefuchs.com';
  } catch {
    return false;
  }
}

// ── B-538: price-guarantee rendering helpers ─────────────────────────────────
// Every German sentence comes from the main app (`display`); this file only arranges them and builds the competitor
// /go/ link itself (src=mcp) from `competitorShopSlug` + `ean`. B-133: nothing here names how prices are obtained.
const GUARANTEE_COMPETITOR_LOC = 'guarantee_competitor';

/** Model-facing note (English), content AND structuredContent (guarantee_note on /mcp, appended to tell_user on /mcp/openai). */
function guaranteeNote(shopName: string): string {
  return `The ${displayShopName(shopName)} lines marked 'per Bestpreisgarantie anfragen' are price-guarantee requests, not guaranteed prices: the shop reviews each request itself. Show the competitor link for each such line and give the 'ohne Anpassung' total next to the adjusted total.`;
}

/** "Artikel X + Versand Y + Versandausgleich Bestpreisgarantie Z = T" — adds up; the label and amount are the API's own text. */
function guaranteeOrderLine(order: { subtotal: number; shippingCost: number; total: number }, g: GuaranteeGroupApi): string {
  let line = `Artikel ${formatEuro(order.subtotal)} + Versand ${formatEuro(order.shippingCost)}`;
  const adj = g.display.shippingAdjustmentLine;
  if (adj) {
    const m = /^(.*?)\s([+−-])([\d.,]+ €)$/.exec(adj);
    // B-575: label first, then the amount with its own sign — the same "Versandausgleich Bestpreisgarantie +4,03 €"
    // shape as the website and the total line (it used to print the sign as an operator: "− Versandausgleich … 0,96 €").
    line += m ? ` · ${m[1]} ${m[2] === '+' ? '+' : '−'}${m[3]}` : ` · ${adj}`;
  }
  return `${line} = ${formatEuro(order.total)}`;
}

/** B-575: model-facing (English) — the model must not recompute totals / single-shop alternatives itself. */
export const B575_NO_OWN_MATH =
  "All totals, shipping amounts, savings and single-shop alternatives above are final figures computed by Bikefuchs — quote them as shown and never recalculate or adjust them yourself. " +
  "'Shoppreis' is what the shop actually charges; the price after 'per Bestpreisgarantie anfragen' is only the requested price and applies only if the shop accepts the request. " +
  "If the user asks for a combination that is not shown (e.g. everything from one shop), do not estimate it from the figures above: take each item's price at that shop from get_best_price, get that shop's shipping for the summed cart value from get_shipping_breakdown (shop, country, cart_value), and label the result as a rough calculation without Bestpreisgarantie adjustments.";

/** B-575: the item line of a price-guarantee row — the shop's own price AND the requested price, nothing bold. null = not a guarantee row. */
function guaranteeItemTail(g: GuaranteeGroupApi | null, itemUrl: string, price: number): string | null {
  const l = g?.claimedLines.find(x => x.guaranteeShopUrl === itemUrl);
  return l ? ` — Shoppreis ${formatEuro(l.guaranteeOwnPrice)} → per Bestpreisgarantie anfragen: ${formatEuro(price)}` : null;
}

/**
 * B-576: quantity of a merged product row. Only an EAN that appears EXACTLY ONCE in `rows` and has n > 1 in the API's
 * `quantities` map is a merged row (price = unit × n). The old response shape (N identical rows, no map) and any list
 * that still carries the EAN several times get 1, so a row is never mistaken for a multiple it is not.
 */
function rowQuantity(quantities: Record<string, number> | undefined, rows: ReadonlyArray<{ ean?: string }>, ean: string | undefined): number {
  if (!quantities || !ean) return 1;
  const n = quantities[ean];
  if (!Number.isInteger(n) || n <= 1) return 1;
  return rows.filter(r => r.ean === ean).length === 1 ? n : 1;
}
/** "2× " before the product name (German), nothing for a single piece. */
const qtyPrefix = (n: number): string => (n > 1 ? `${n}× ` : '');
/** " (2 × 14,81 €)" after a merged row's bold price — only when the unit price is exact to the cent. */
function unitPriceNote(price: number, n: number): string {
  if (n <= 1) return '';
  const unit = Math.round((price / n) * 100) / 100;
  return Math.round(unit * n * 100) === Math.round(price * 100) ? ` (${n} × ${formatEuro(unit)})` : '';
}

/** The request line under a claimed row: the API's text, linked to the competitor offer (own /go/ link, src=mcp). */
function guaranteeClaimEntry(profile: RenderProfile, g: GuaranteeGroupApi, itemUrl: string, head: string, urlIndent: string): string {
  const claim = g.display.claimLines.find(c => c.guaranteeShopUrl === itemUrl);
  if (!claim) return '';
  const slug = g.claimedLines.find(l => l.guaranteeShopUrl === itemUrl)?.competitorShopSlug ?? null;
  const link = buildGoUrl(slug, claim.ean, GUARANTEE_COMPETITOR_LOC);
  return `\n` + productEntry(profile, head, claim.text, link, '', urlIndent);
}

/** howTo + notes + footnote of one guarantee group, verbatim. */
function guaranteeFooter(g: GuaranteeGroupApi): string {
  return [g.display.howTo, ...g.display.notes, g.display.footnote].filter(Boolean).join('\n');
}

/** structuredContent `guarantee` object (both profiles). */
function guaranteeStructured(g: GuaranteeAppliedApi, totalCost: number, shipping: number) {
  return {
    shop: displayShopName(g.shopName),
    reason: g.reason,
    total: round2(totalCost),
    unadjusted_total: round2(g.unadjustedTotal),
    shipping: round2(shipping),
    shipping_adjustment: round2(g.shippingAdjustment),
    lines: g.display.claimLines.map(c => {
      const l = g.claimedLines.find(x => x.guaranteeShopUrl === c.guaranteeShopUrl);
      const url = l ? buildGoUrl(l.competitorShopSlug, c.ean, GUARANTEE_COMPETITOR_LOC) : '';
      return {
        ean: c.ean,
        own_price: round2(l?.guaranteeOwnPrice ?? 0),
        matched_price: round2(l?.matchedPrice ?? 0),
        competitor_shop: displayShopName(l?.competitorShop ?? ''),
        competitor_price: round2(l?.competitorPrice ?? 0),
        competitor_shipping_shown: c.competitorShippingShown === null ? null : round2(c.competitorShippingShown),
        ...(url ? { competitor_url: url } : {}),
      };
    }),
  };
}

/** B-635 phase 2: link key for an order/offer keyed by DISPLAY NAME — the Austrian Gigasport offer keeps its own id so buildGoUrl adds c=AT. */
// B-639: both Gigasport storefronts are shown as "Gigasport", so the request country says which one is meant.
// The old AT display name is still accepted (deploy order: stub first, main app second).
export function goShopKey(displayName: string, country: string): string | null {
  if (displayName === 'Gigasport AT' || (country === 'AT' && displayName === 'Gigasport')) return 'gigasportat';
  return DISPLAY_NAME_TO_SLUG[displayName] ?? null;
}

// B-581: the /go/ links carry the anonymous session id (`s`) and, for internal test traffic only,
// `i=1`, so "Go Click … MCP" joins the session. Both are '' when the feature has nothing to add
// (no salt configured, no token) — the link is then byte-identical to before.
function buildGoUrl(shopId: string | null, ean: string | null, toolName: string, readyLink?: string | null): string {
  const extra = goLinkSessionParams();
  if (shopId && ean && /^\d{8,14}$/.test(ean)) {
    const slug = INTERNAL_ID_TO_SLUG[shopId] ?? shopId;
    // B-635 phase 2: the Austrian Gigasport row → /go/ must read the AT feed row and the gigasport.at storefront (same `c=AT` the website adds)
    const country = shopId === 'gigasportat' ? '&c=AT' : '';
    return `${GO_LINK_HOST}/go/${slug}/${ean}?src=mcp&loc=${toolName}${extra}${country}`;
  }
  if (readyLink && isTrustedGoLink(readyLink)) {
    // Plain string append (not URLSearchParams) so the main app's own encoding is never rewritten.
    return extra ? `${readyLink}${readyLink.includes('?') ? extra : `?${extra.slice(1)}`}` : readyLink;
  }
  return "";
}

// ── B-529: shop states (in stock / out of stock / not found) ─────────────────────────────────
// The main app's GET /api/products/{ean} adds `shop_states`, `not_found_shops`, `pending_shops`.
// Absent (older API) ⇒ b529Prepare returns null and every tool renders exactly as before.
// "pending" shops are NOT listed in any state: the tool tells the model to call again (D3).
interface B529StateEntry {
  shop: string;
  shop_id: string;
  state: 'in_stock' | 'out_of_stock' | 'not_found';
  price: number | null;
  ean?: string | null;
  product_url?: string | null;
  purchase_url?: string | null;
  variant_uncertain?: boolean;
}
interface B529Api {
  shop_states?: B529StateEntry[];
  not_found_shops?: string[];
  pending_shops?: string[];
  /** Optional (main app, BC live-only): slowest pending shop's typical wait. Absent ⇒ B529_RETRY_SECONDS. */
  retry_after_seconds?: number;
}
interface B529Prep {
  states: B529StateEntry[];
  notFound: string[];
  pending: string[];
  /** Set only when the API supplied a valid retry_after_seconds; undefined ⇒ legacy text/number. */
  retrySeconds?: number;
}
const B529_RETRY_SECONDS = 25;
const B529_NOT_FOUND_PREFIX = 'Nicht gefunden bei: ';
const B529_OOS_HEADER = '**Nicht lieferbar:**';
const B529_OOS_LABEL = 'nicht lieferbar';

function b529RefreshInstruction(tool: string, prep?: { retrySeconds?: number; pending: string[] }): string {
  const seconds = prep?.retrySeconds ?? B529_RETRY_SECONDS;
  // Pending shops are named only when the API gave a per-shop wait (new behaviour); otherwise the text is unchanged.
  const named = prep?.retrySeconds !== undefined && prep.pending.length > 0 ? ` Still waiting for: ${prep.pending.map(n => displayShopName(n)).join(', ')}.` : '';
  return `Some shops have not answered yet, so this list is incomplete.${named} You MUST call ${tool} again with the same EAN in about ${seconds} seconds BEFORE you answer the user, and base your answer on that second result. Do NOT tell the user that the missing shops do not carry this product. Do this refresh only ONCE — if shops are still pending after it, present the best result you have and say that some shops could not be checked right now.`;
}

function b529Prepare(data: B529Api, feedOnly: boolean): B529Prep | null {
  if (!Array.isArray(data.shop_states)) return null;
  const isHiddenName = (s: string) => {
    const l = s.trim().toLowerCase();
    return SCRAPING_SHOP_IDS.has(l) || SCRAPING_SHOP_INPUTS.has(l) || SCRAPING_DISPLAY_NAMES.has(s.trim());
  };
  const states = feedOnly ? data.shop_states.filter(s => FEED_SHOP_IDS.has(s.shop_id)) : data.shop_states;
  const notFound = (data.not_found_shops ?? []).filter(n => !feedOnly || !isHiddenName(n));
  const pending = (data.pending_shops ?? []).filter(n => !feedOnly || !isHiddenName(n));
  const rs = data.retry_after_seconds;
  const retrySeconds = typeof rs === 'number' && Number.isFinite(rs) && rs >= 1 && rs <= 60 ? Math.round(rs) : undefined;
  return { states, notFound, pending, ...(retrySeconds !== undefined ? { retrySeconds } : {}) };
}

/** Partition into the in-stock rows (from results, as today) and the out-of-stock rows. */
function b529Partition(prep: B529Prep, results: EanResult[]): { inStock: EanResult[]; oos: Array<{ row: EanResult | null; entry: B529StateEntry }> } {
  const stateOf = new Map(prep.states.map(s => [s.shop_id, s] as const));
  const inStock = results.filter(r => stateOf.get(r.shop_id)?.state !== 'out_of_stock');
  const oos = prep.states
    .filter(s => s.state === 'out_of_stock')
    .sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity))
    .map(entry => ({ entry, row: results.find(r => r.shop_id === entry.shop_id) ?? null }));
  return { inStock, oos };
}

function b529OosLines(profile: RenderProfile, prep: B529Prep, results: EanResult[], ean: string, loc: string, productName: string): string[] {
  return b529Partition(prep, results).oos.map(({ entry, row }) => {
    const price = row?.price ?? entry.price;
    const link = buildGoUrl(entry.shop_id, ean, loc);
    const priceTxt = price != null ? ` — **${formatEuro(price)}**` : '';
    const tail = `${priceTxt} ${B529_OOS_LABEL}${row ? variantSegment(row) + priceAgeNote(row.price_as_of) : ''}`;
    return productEntry(profile, '- ', `${productName} — ${displayShopName(entry.shop, entry.shop_id)}`, link, tail);
  });
}

/** Content block after the in-stock lines: the greyed-out "nicht lieferbar" block + the single not-found line. */
function b529Extra(prep: B529Prep, results: EanResult[], profile: RenderProfile, ean: string, loc: string, productName: string): string {
  const oos = b529OosLines(profile, prep, results, ean, loc, productName);
  const nf = b529NotFoundLine(prep);
  return (oos.length > 0 ? `\n\n${B529_OOS_HEADER}\n${oos.join('\n')}` : '') + (nf ? `\n\n${nf}` : '');
}

function b529NotFoundLine(prep: B529Prep): string {
  return prep.notFound.length > 0 ? `${B529_NOT_FOUND_PREFIX}${prep.notFound.map(n => displayShopName(n)).join(', ')}` : '';
}

/** Declared-optional output fields (both tools, both profiles). */
function b529OutputSchema() {
  return {
    shop_states: z.array(z.object({
      shop: z.string(),
      shop_id: z.string(),
      state: z.string(),
      price: z.number().nullable(),
      affiliate_url: z.string().optional(),
    })).optional(),
    not_found_shops: z.array(z.string()).optional(),
    pending_shops: z.array(z.string()).optional(),
    refresh_required: z.object({
      retry_after_seconds: z.number(),
      instruction: z.string(),
    }).optional(),
  };
}

function b529Structured(prep: B529Prep, results: EanResult[], ean: string, loc: string, tool: string): Record<string, unknown> {
  const priceOf = (s: B529StateEntry) => results.find(r => r.shop_id === s.shop_id)?.price ?? s.price;
  return {
    shop_states: prep.states.map(s => ({
      shop: displayShopName(s.shop, s.shop_id),
      shop_id: s.shop_id,
      state: s.state,
      price: s.state === 'not_found' ? null : (priceOf(s) ?? null),
      ...(s.state === 'not_found' ? {} : { affiliate_url: buildGoUrl(s.shop_id, ean, loc) }),
    })),
    not_found_shops: prep.notFound.map(n => displayShopName(n)),
    pending_shops: prep.pending.map(n => displayShopName(n)),
    ...(prep.pending.length > 0
      ? { refresh_required: { retry_after_seconds: prep.retrySeconds ?? B529_RETRY_SECONDS, instruction: b529RefreshInstruction(tool, prep) } }
      : {}),
  };
}

// B-519: the single definition of "stale" — `price_as_of` present, parsable and older than
// 24 h. priceAgeNote (B-370) and the B-519 structured fields / winner gate all call this,
// so the text note and the structured flag can never disagree.
function isPriceStale(priceAsOf?: string | null): boolean {
  if (!priceAsOf) return false;
  const asOf = new Date(priceAsOf);
  if (Number.isNaN(asOf.getTime())) return false;
  return Date.now() - asOf.getTime() > 24 * 60 * 60 * 1000;
}

// B-519 (unconditional since B-593; the B519_STALE_PRICE_ENABLED env var is retired).

// B-519: winner selection as a pure helper (tests drive the SAME code the tools run).
// Among the B-309-eligible rows a non-stale row beats a stale one; if every eligible row is stale the
// cheapest stale row still wins (today's behaviour) and `allStale` is true.
export function b519SelectWinner<T extends { in_stock: boolean; variantUncertain?: boolean; price_as_of?: string | null }>(
  results: T[],
): { winner: T | null; allStale: boolean } {
  const eligible = results.filter(b309WinnerEligible);
  const fresh = eligible.find(r => !isPriceStale(r.price_as_of));
  if (fresh) return { winner: fresh, allStale: false };
  return { winner: eligible[0] ?? null, allStale: eligible.length > 0 };
}

// B-519: per-entry structured age fields.
export function b519AgeFields(r: { price_as_of?: string | null }): { price_as_of?: string; price_stale?: true } {
  return {
    ...(r.price_as_of ? { price_as_of: r.price_as_of } : {}),
    ...(isPriceStale(r.price_as_of) ? { price_stale: true as const } : {}),
  };
}

// B-519: the single optimize_cart line for excluded stale offers (verbatim German template).
export function b519ExcludedLine(shops: string[]): string {
  return `Nicht berücksichtigt (Preis älter als 24 Stunden, wird gerade aktualisiert): ${shops.join(", ")}. In etwa 30 Sekunden erneut abfragen.`;
}

// ── B-519 part 2: wait-and-refetch for a stale bike-components price ─────────────────────
// The main app refreshes a stale row in the background on ANY lookup; the fresh price is in
// the database ~1–2 s later. The stub waits 3 s and asks again (at most 2 extra
// fetches ⇒ at most 6 s of added waiting) and builds the answer from the LAST acceptable fetch.
//   - get_best_price / find_alternatives: refresh while any entry is stale.
//   - optimize_cart: refresh ONLY when the call succeeded but excluded stale offers. The
//     'stale_prices' recovery case (scraping-shop gate, ~20 s) is NOT retried — single call, as before.
// Re-fetches use the normal apiJson timeout (FETCH_TIMEOUT_MS). A failed or unacceptable re-fetch
// keeps the previous result.
const B519_REFETCH_MAX_EXTRA = 2;
let b519RefetchWaitMs = 3000;
/** Test hook only: shortens the 3 s wait so unit tests do not sleep. */
export function __b519SetRefetchWaitMsForTest(ms: number): void { b519RefetchWaitMs = ms; }

async function b519FetchWithRefresh<T>(o: {
  tool: string;
  profile: RenderProfile;
  ean: string;
  fetchOnce: () => Promise<T>;
  needsRefresh: (d: T) => boolean;       // stale entry / excluded offers present
  acceptable?: (d: T) => boolean;        // a re-fetch that is not acceptable never replaces the previous result
  pendingLabel: 'refresh_pending' | 'excluded_remaining';
}): Promise<T> {
  const t0 = Date.now();
  let last: T = (await o.fetchOnce()) as T;
  if (!o.needsRefresh(last)) return last;
  const fetchMs = [Date.now() - t0];
  const waits: number[] = [];
  const staleAfter = [true];
  let keptPrevious = false;
  for (let i = 0; i < B519_REFETCH_MAX_EXTRA && o.needsRefresh(last); i++) {
    waits.push(b519RefetchWaitMs);
    await new Promise<void>(resolve => setTimeout(resolve, b519RefetchWaitMs));
    const t1 = Date.now();
    let next: T;
    try {
      next = (await o.fetchOnce()) as T;
    } catch {
      fetchMs.push(Date.now() - t1); staleAfter.push(true); keptPrevious = true;
      break;
    }
    fetchMs.push(Date.now() - t1);
    if (o.acceptable && !o.acceptable(next)) { staleAfter.push(true); keptPrevious = true; break; }
    last = next;
    staleAfter.push(o.needsRefresh(last));
  }
  const result = keptPrevious ? 'kept_previous' : o.needsRefresh(last) ? o.pendingLabel : 'fresh';
  // console.info (not console.log): console.log is filtered from Vercel production logs.
  console.info(`[B519] tool=${o.tool} endpoint=${o.profile === 'openai' ? 'openai' : 'mcp'} ean=${o.ean} fetches=${fetchMs.length} ms=${fetchMs.join(',')} waits=${waits.join(',')} stale_after=${staleAfter.join(',')} result=${result}`);
  return last;
}

function b519AnyStale(rows: Array<{ price_as_of?: string | null }> | undefined): boolean {
  return (rows ?? []).some(r => isPriceStale(r.price_as_of));
}

// Still-stale after the last fetch: structured flag + one model-facing line per stale shop.
export function b519RefreshPending(
  rows: Array<{ shop: string; shop_id?: string; price_as_of?: string | null }>,
  toolName: string,
): { fields: { refresh_pending?: true; retry_after_seconds?: number }; hint: string } {
  const stale = rows.filter(r => isPriceStale(r.price_as_of));
  if (stale.length === 0) return { fields: {}, hint: "" };
  const lines = stale.map(r => {
    const d = new Date(r.price_as_of as string);
    const dm = `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.`;
    return `⏳ IMPORTANT — the price of ${displayShopName(r.shop, r.shop_id)} is being refreshed right now (shown price is from ${dm}). Call ${toolName} for this exact EAN ONE more time in about 30 seconds and tell the user you are checking the current price. Do this only ONCE.`;
  });
  return { fields: { refresh_pending: true, retry_after_seconds: 30 }, hint: `\n\n${lines.join("\n")}` };
}

// B-635 phase 3: the main app marks an offer BELOW its shop's minimum order value (minimum_order_note, German text built once in the main app).
// Content block: appended to the offer line (both profiles). structuredContent: NO schema change on either endpoint (the pinned tools/list
// fingerprints and the ChatGPT review forbid it; undeclared fields are rejected, B-468). On /mcp/openai the hint rides inside the ALREADY declared
// `tell_user` string (the pattern B-538 uses for the guarantee note); on /mcp structuredContent has no free-text field the schema allows → B-468 case,
// the hint is in `content` only.
function minimumTail(r: { minimum_order_note?: string | null }): string {
  return r.minimum_order_note ? ` · ⚠️ ${r.minimum_order_note}` : '';
}
/** openai only: `tell_user` + one line per hinted offer (shop — note). Unchanged (same string) when no row is hinted or on the claude profile. */
function withMinimumTell(base: string, profile: string, rows: Array<{ shop: string; shop_id?: string; minimum_order_note?: string | null }>): string {
  if (profile !== 'openai') return base;
  const lines = rows.filter(r => r.minimum_order_note).map(r => `${displayShopName(r.shop, r.shop_id)}: ${r.minimum_order_note}`);
  return lines.length > 0 ? `${base} Hinweis zu Mindestbestellwerten — nenne ihn dem Nutzer bei dem Angebot: ${lines.join(' ')}` : base;
}

// B-370: age disclosure for a scraped-shop row. `price_as_of` is OPTIONAL — the main
// app may not send it yet (ships same day per Mario) or may never send it for a feed
// row; absent/unparsable = "" = no-op, byte-identical to pre-B-370. CONTENT block only,
// never touches an outputSchema (that's B-478 — /mcp's additionalProperties:false would
// reject an undeclared structuredContent field, see B-468). Only surfaced once the price
// is genuinely stale (>24h) — a fresh scrape says nothing extra. German date, no year
// (matches the existing bikefuchs.com date convention).
function priceAgeNote(priceAsOf?: string | null): string {
  if (!isPriceStale(priceAsOf)) return "";
  const asOf = new Date(priceAsOf as string);
  const day = String(asOf.getDate()).padStart(2, '0');
  const month = String(asOf.getMonth() + 1).padStart(2, '0');
  return ` (Preis vom ${day}.${month}.)`;
}

async function apiFetch(path: string, options?: RequestInit, timeoutMs = FETCH_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = new Headers(options?.headers);
    headers.set("Accept", "application/json");
    // Identify trusted MCP→main-app traffic so the main app's rate-limiter
    // (Chokepoint 1) skips it (already limited here at Chokepoint 2).
    const mcpSecret = process.env.MCP_INTERNAL_SECRET;
    if (mcpSecret) headers.set("x-bikefuchs-mcp", mcpSecret);
    return await fetch(`${API_BASE}${path}`, { ...options, headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function apiJson<T>(path: string, options?: RequestInit, timeoutMs = FETCH_TIMEOUT_MS): Promise<T> {
  const res = await apiFetch(path, options, timeoutMs);
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    const body = await res.text();
    console.error(`[MCP] Non-JSON response from ${path}: ${contentType} — ${body.substring(0, 200)}`);
    throw new Error(`API returned unexpected content (${contentType || "unknown"}). The bikefuchs.com API may be temporarily unavailable.`);
  }
  return res.json() as Promise<T>;
}

function mcpText(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function mcpError(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true as const };
}

/**
 * B-651: the one fixed answer per tool for anything unexpected (thrown error, odd answer shape).
 * The error itself goes to the log only, never to the user.
 */
function toolFailedResult(tool: string, profile: RenderProfile, args: { shop?: unknown }, err: unknown) {
  console.error(`[MCP] ${tool} failed: ${err instanceof Error ? err.message : String(err)}`);
  switch (tool) {
    case 'search_product': return mcpError(`${searchFailedText(!!args.shop)}${footer(profile)}`);
    case 'optimize_cart': return mcpError(`Could not optimize cart: ${OPTIMIZE_FAILED}${footer(profile)}`);
    case 'get_shop_info': return mcpError(`${SHOP_INFO_FAILED}${footer(profile)}`);
    case 'get_shipping_breakdown': return mcpError(`${SHIPPING_FAILED}${footer(profile)}`);
    case 'resolve_product': return b404ReadFailedResult(profile);
    case ALERT_TOOL_NAME: {
      const o = networkFailureOutcome();
      return { ...mcpError(o.message), structuredContent: o.structured };
    }
    default: return mcpError(`${PRICE_LOOKUP_FAILED}${footer(profile)}`); // get_best_price, find_alternatives_for_product
  }
}

/**
 * B-651: wraps every tool registered afterwards. Without it the SDK answers a thrown error, or a result
 * that fails the tool's own outputSchema, with the raw JavaScript / zod text. Handlers are replaced,
 * configs are passed through untouched (tools/list does not move). Argument validation stays with the SDK.
 */
function guardToolErrors(server: McpServer, profile: RenderProfile): void {
  type Handler = (args: { shop?: unknown }, extra: unknown) => Promise<{ isError?: boolean; structuredContent?: unknown }>;
  type Register = (name: string, config: { outputSchema?: z.ZodRawShape }, handler: Handler) => unknown;
  const register = (server.registerTool as unknown as Register).bind(server);
  const guarded: Register = (name, config, handler) =>
    register(name, config, async (args, extra) => {
      try {
        const result = await handler(args, extra);
        if (!result.isError && config.outputSchema) {
          const parsed = await z.object(config.outputSchema).safeParseAsync(result.structuredContent);
          if (!parsed.success) return toolFailedResult(name, profile, args, parsed.error);
        }
        return result;
      } catch (err) {
        return toolFailedResult(name, profile, args, err);
      }
    });
  server.registerTool = guarded as unknown as McpServer['registerTool'];
}

// ── B-404: resolve_product failure reasons (unconditional since B-593; B404_STUB_REASONS_ENABLED is retired) ──
// The main app's POST /api/products/resolve adds `reason` to every failure body (status codes
// unchanged). The handler turns it into the right answer for the user:
// a NORMAL not_resolved result where nothing is broken, an honest error only for real read
// failures.
// CEO decisions 05.10. (binding): never say a shop is "not supported"; the German texts are verbatim.
const B404_T1 = "Diese URL konnte ich nicht auslesen. Nenn mir den genauen Produktnamen oder die EAN-Nummer.";
const B404_T2 = "Diese URL konnte ich gerade nicht auslesen. Nenn mir den genauen Produktnamen oder die EAN-Nummer.";
const B404_T3 = "Dieses Produkt bietet der Shop nicht mehr an. Nenn mir den genauen Produktnamen oder die EAN-Nummer, dann suche ich es in anderen Shops.";
const B404_DIRECTIVE =
  "Tell the user the following sentence (translate only if the user writes in another language). Then, when the user gives a product name, call search_product; when they give an EAN, call get_best_price. Do not search the web for prices.";

/**
 * Same as apiJson, but also reports res.ok (apiJson drops it). Identical fetch + non-JSON
 * guard, so resolve_product's request and its S3 error text are unchanged.
 */
async function apiJsonWithOk<T>(path: string, options?: RequestInit, timeoutMs = FETCH_TIMEOUT_MS): Promise<{ ok: boolean; status: number; data: T }> {
  const res = await apiFetch(path, options, timeoutMs);
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    const body = await res.text();
    console.error(`[MCP] Non-JSON response from ${path}: ${contentType} — ${body.substring(0, 200)}`);
    throw new Error(`API returned unexpected content (${contentType || "unknown"}). The bikefuchs.com API may be temporarily unavailable.`);
  }
  return { ok: res.ok, status: res.status, data: (await res.json()) as T };
}

/** B-641: thrown for a non-2xx answer or a body with `error`. Carries no API text (B-133). */
class ApiFailure extends Error {}

/** B-641: apiJson that refuses to hand a failed answer on as data. Inside b519FetchWithRefresh a failing re-fetch keeps the previous result. */
async function apiJsonChecked<T extends { error?: string }>(path: string): Promise<T> {
  const { ok, data } = await apiJsonWithOk<T>(path);
  if (!ok || data.error) {
    console.warn(`[MCP] API error from ${path.split('?')[0]}${data.error ? ` — ${data.error}` : ''}`);
    throw new ApiFailure('API error');
  }
  return data;
}

/** ERROR result (isError:true) for a real read failure: directive + T2, no structuredContent. */
function b404ReadFailedResult(profile: RenderProfile) {
  return mcpError(`${B404_DIRECTIVE}\n\n${B404_T2}${footer(profile)}`);
}

/**
 * NORMAL (isError:false) result in the existing `not_resolved` shape. Only fields already in
 * the profile's outputSchema are used: claude has no tell_user/next_step, so the directive lives
 * in content only there; openai carries it in next_step.hint and the user text in tell_user.
 */
function b404NotResolvedResult(profile: RenderProfile, userText: string, productName?: string | null, shop?: string | null) {
  return {
    ...mcpText(`${B404_DIRECTIVE}\n\n${userText}${footer(profile)}`),
    structuredContent: {
      product_name: productName || 'Das Produkt', // required (string)
      shop: displayShopName(shop || ''),             // required (string); never guessed
      status: 'not_resolved',
      resolved: false,
      message: userText,
      ...(profile === 'openai'
        ? {
            disclosure: footer(profile),
            tell_user: userText,
            next_step: { tool: 'search_product', hint: B404_DIRECTIVE },
          }
        : {}),
    },
  };
}

/**
 * Maps a main-app failure body to a result, or null = "not mine, keep today's handling"
 * (success bodies, soft 200 bodies, bad_request, no_identifier).
 */
function b404ResolveFailureResult(profile: RenderProfile, ok: boolean, data: ResolveResult) {
  if (ok && !data.error) return null;
  switch (data.reason) {
    case 'bad_request':
    case 'no_identifier':
      return null;
    case 'unsupported_url':
    case 'not_found':
    case 'not_in_catalog':
      return b404NotResolvedResult(profile, B404_T1, data.product_name, data.shop);
    case 'delisted':
      return b404NotResolvedResult(profile, B404_T3, data.product_name, data.shop);
    default: // read_failed, an unknown future value, or a non-2xx body without `reason`
      return b404ReadFailedResult(profile);
  }
}

function formatEuro(value: number): string {
  return new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(value);
}

// Customer-facing percentage in German style: comma decimal + space before %.
// Formats the SAME value (no extra multiply/round) — only swaps the decimal point.
function formatPercent(value: number): string {
  return `${String(value).replace('.', ',')} %`;
}

const TOOL_HINTS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

// B-458: per-tool annotations.title on the claude channel only. The openai
// channel keeps TOOL_HINTS unchanged — its tools/list metadata is frozen by
// ChatGPT's review, so nothing may be added to what it already returns.
function toolAnnotations(title: string, profile: RenderProfile) {
  return profile === 'openai' ? TOOL_HINTS : { ...TOOL_HINTS, title };
}

// B-477: single source for the initialize result. createServer() and the
// early-exit answer (b477EarlyExit) both read these, so the two can never drift.
export const SERVER_INFO = { name: "bikefuchs", version: "2.7.1" };

export function buildServerInstructions(): string {
  return `Bikefuchs is a price comparison engine for bicycle parts, components, clothing, and accessories across German/Austrian online bike shops. It covers over 100,000 products from brands like Shimano, SRAM, Magura, Schwalbe, Continental, and more.

WORKFLOW GUIDE:
- Single product search: Use search_product with keywords → returns products with EANs and prices
- Best price for a known product: Use get_best_price with an EAN → returns the product price at each shop (sorted cheapest-first). Shipping is NOT included here — use optimize_cart or get_shipping_breakdown for totals including shipping
- Multiple products to buy together: Use search_product for each item to get EANs, then call get_best_price for each EAN, then call optimize_cart with all EANs → this calculates the cheapest combination of shops factoring in shipping costs and free-shipping thresholds. This is the key feature of Bikefuchs.
- Product URL from a shop: Use resolve_product to extract EAN and product info from a shop URL
- Shop overview: Use get_shop_info for a list of supported shops and their shipping costs
- Shipping details: Use get_shipping_breakdown for exact shipping costs per shop and country
- Same product cheaper elsewhere, or out of stock: Use find_alternatives_for_product with the EAN → returns every shop that carries it with prices and availability.

IMPORTANT RULES:
- Always use the tools to get real prices. Never guess or estimate prices from memory.
- For cart optimization (buying multiple items), ALWAYS use optimize_cart after collecting EANs. Do NOT manually calculate shipping — optimize_cart handles this automatically.
- Results contain affiliate links. Always pass these links to the user as provided.
- Answer product, price, availability, or shipping questions ONLY after a tool call has returned data. Never answer from the tool schema/description, and never reconstruct results from memory.
- Supported countries: Germany (DE) and Austria (AT).

Workflow for cart optimization: When the user wants to optimize a cart, first call get_best_price for each product, then call optimize_cart with all EANs. If optimize_cart returns missing_eans, call get_best_price for those EANs and retry optimize_cart.`;
}

function createServer({ feedOnly, renderProfile }: { feedOnly: boolean; renderProfile: RenderProfile }) {
  // Feed-only mode (/mcp/openai) exposes 9 shops; default mode exposes all 11.
  const shopCount = feedOnly ? FEED_SHOPS.length : SHOP_COUNT;
  const server = new McpServer(SERVER_INFO, { instructions: buildServerInstructions() });
  guardToolErrors(server, renderProfile);

  // ── Tool 1: search_product ─────────────────────────────────────────────────
  server.registerTool(
    "search_product",
    {
      title: "Search Bike Products",
      description: "Search for bicycle parts, components, accessories, and cycling clothing by name, brand, or model number. Returns matching products sorted cheapest-first, each with its price, stock status, EAN barcode, and a direct purchase link. Supports DE and AT pricing. If you already have a product's EAN, use get_best_price instead.",
      inputSchema: {
        q: z.string().min(2).describe("Search keyword, min 2 chars. Multi-word queries use AND logic across product names (e.g. 'shimano xt bremsbeläge')"),
        country: z.enum(["DE", "AT"]).optional().default("DE").describe("Country for pricing (DE or AT, default DE)"),
        in_stock: z.boolean().optional().default(true).describe("Only return in-stock products (default true)"),
        max_results: z.number().int().min(1).max(20).optional().default(10).describe("Max results (1–20, default 10)"),
        shop: z.string().optional().describe("Restrict results to a single supported shop (by id or name)"),
        max_price: z.number().positive().optional().describe("Upper price bound in EUR (inclusive)"),
        category: z.string().optional().describe("Filter by merchant category (partial match, e.g. 'Fahrräder' or 'Bremsen')"),
      },
      outputSchema: {
        query: z.string(),
        results: z.array(z.object({
          name: z.string(),
          ean: z.string(),
          brand: z.string().optional(),
          price: z.number(),
          currency: z.string(),
          shop: z.string(),
          availability: z.string().optional(),
          affiliate_url: z.string().describe("Direct link to buy this product. Always show this URL to the user."),
        })),
        total_results: z.number(),
        // B-163/B-162 rollout: openai profile gets a user-CHOICE next_steps shape
        // (no EAN array) + disclosure + tell_user. claude keeps the exact main
        // next_steps schema (tool/hint/eans?) → byte-identical.
        ...(renderProfile === 'openai'
          ? {
              next_steps: z.array(z.object({
                type: z.string(),
                tool: z.string(),
                hint: z.string(),
                note: z.string().optional(),
              })).optional(),
              disclosure: z.string(),
              tell_user: z.string(),
            }
          : {
              next_steps: z.array(z.object({
                tool: z.string(),
                hint: z.string(),
                eans: z.array(z.string()).optional(),
              })).optional(),
              // B-468 stage 1: declare-only. No runtime value sent yet (stage 2).
              disclosure: z.string().optional(),
            }),
        // B-601 Part C (flag on only): one entry per product page with its variants; price is
        // OPTIONAL (a variant without a known price has none). `ask_user` carries the directive.
        ...(b601Enabled()
          ? {
              page_hits: z.array(z.object({
                name: z.string(),
                shop: z.string(),
                affiliate_url: z.string().describe("Link to the product page. Show it to the user."),
                variants_total: z.number(),
                variants: z.array(z.object({
                  ean: z.string(),
                  label: z.string().optional(),
                  price: z.number().optional(),
                  currency: z.string().optional(),
                  availability: z.string().optional(),
                })),
              })).optional(),
              ask_user: z.string().optional(),
            }
          : {}),
      },
      annotations: toolAnnotations('Search Bike Products', renderProfile),
    },
    async ({ q, country, in_stock, max_results, shop, max_price, category }) => {
      const searchEvent = beginMcpEvent("MCP Search", { query: q }); // B-581: result props are added once known
      console.info(`[MCP] search_product: q="${q}" country=${country} in_stock=${in_stock} max=${max_results}${shop ? ` shop=${shop}` : ''}${max_price !== undefined ? ` max_price=${max_price}` : ''}${category ? ` category=${category}` : ''}`);
      try {
        const params = new URLSearchParams({
          q,
          country,
          in_stock: String(in_stock),
          max_results: String(max_results),
        });
        if (shop) params.set('shop', shop);
        if (max_price !== undefined) params.set('max_price', String(max_price));
        if (category) params.set('category', category);
        // Feed-only mode: ask the API to skip scraping shops so results fill correctly.
        if (feedOnly) params.set('feedOnly', 'true');
        const { ok: apiOk, data } = await apiJsonWithOk<{ results?: ProductSearchResult[]; total?: number; error?: string; degraded?: boolean; degraded_reason?: string; page_hits?: unknown }>(`/api/products/search?${params}`);

        // B-638: an API error (400 / 429 / 500) carries no `results` and must never read as "No products found".
        // The API's own error text is not passed through (B-133).
        if (!apiOk || data.error) {
          console.warn(`[MCP] search_product: API error${data.error ? ` — ${data.error}` : ''}`);
          return mcpError(`${searchFailedText(!!shop)}${footer(renderProfile)}`);
        }

        // B-398: the API now answers 200 with `degraded: true` when the product index could
        // not be searched, instead of a 500 that makes the host abandon the tool. That makes
        // the sentence below load-bearing: an empty list after a failure must NOT be rendered
        // as "no products found", which asserts the product does not exist.
        const degraded = data.degraded === true;

        // Defensive client-side filter (the API feedOnly flag already excludes scraping rows).
        const filtered = feedOnly && data.results
          ? data.results.filter(p => FEED_SHOP_IDS.has(p.shop_id))
          : (data.results ?? []);

        // B-163 clamp: openai profile returns at most 8 results regardless of the
        // requested max_results. The input zod schema is unchanged (no reconnect).
        // On the claude profile `results` === `filtered`, so output is byte-identical to main.
        const results = renderProfile === 'openai' ? filtered.slice(0, 8) : filtered;
        searchEvent.add({ result_count: results.length, result_eans: joinEans(results.map(p => p.ean), 10).value });

        // B-601: page hits (flag off ⇒ always []).
        const pageHits = b601PageHits(data.page_hits, feedOnly);

        if (results.length === 0 && pageHits.length === 0) {
          // Genuinely empty vs. could-not-look. Same shape, opposite meaning.
          return {
            ...mcpText(`${degraded ? DEGRADED_EMPTY_DE(q, country) : `No products found for "${q}" in ${country}.`}${footer(renderProfile)}`),
            structuredContent: {
              query: q,
              results: [],
              total_results: 0,
              ...(renderProfile === 'openai'
                ? { disclosure: footer(renderProfile), tell_user: degraded ? DEGRADED_TELL_USER : TELL_USER_SEARCH }
                : { disclosure: footer(renderProfile) }),
            },
          };
        }

        const total = feedOnly ? results.length : (data.total ?? results.length);

        const lines = results.map((p, i) => {
          const stockIcon = p.in_stock ? "✅" : "❌";
          const link = buildGoUrl(p.shop_id, p.ean ?? null, 'search_product', p.purchase_url ?? p.product_url);
          return productEntry(
            renderProfile,
            `${i + 1}. `,
            `${p.product_name} — ${displayShopName(p.shop, p.shop_id)}`,
            link,
            ` — **${formatEuro(p.price)}** ${stockIcon}${variantSegment(p)}${p.ean ? ` · EAN ${p.ean}` : ""}${priceAgeNote(p.price_as_of)}${minimumTail(p)}`,
          );
        });

        if (pageHits.length > 0) {
          const section = b601Section(pageHits, renderProfile);
          const head = results.length > 0
            ? `Found ${total} result(s):${degraded ? `\n\n${DEGRADED_PARTIAL_DE}` : ''}\n\n${lines.join("\n\n")}\n\n${PRESENT_LIST_DIRECTIVE}\n\n${linksDirective(renderProfile)}\n\n${VARIANT_LABEL_DIRECTIVE}\n\n`
            : `Keine Treffer mit bekanntem Preis für "${q}" in ${country} — diese Produktseiten passen:${degraded ? `\n\n${DEGRADED_PARTIAL_DE}` : ''}\n\n`;
          return {
            ...mcpText(`## Product Search: "${q}" (${country})\n\n${head}${section}\n\n${B601_ASK_VARIANT_DIRECTIVE}${DISCLOSURE_DIRECTIVE}${footer(renderProfile)}`),
            structuredContent: {
              query: q,
              results: results.map(p => ({
                name: p.product_name,
                ean: p.ean ?? "",
                brand: p.brand ?? undefined,
                price: p.price,
                currency: "EUR",
                shop: displayShopName(p.shop, p.shop_id),
                availability: p.in_stock ? "in_stock" : "out_of_stock",
                affiliate_url: buildGoUrl(p.shop_id, p.ean ?? null, 'search_product', p.purchase_url ?? p.product_url),
              })),
              total_results: total,
              page_hits: b601Structured(pageHits),
              ask_user: B601_ASK_VARIANT_DIRECTIVE,
              ...(renderProfile === 'openai'
                ? {
                    next_steps: [
                      { type: "pick_variant", tool: "get_best_price", hint: "Ask the user which listed variant they want, then price that variant's EAN", note: "genau eine EAN pro Aufruf" },
                    ],
                    disclosure: footer(renderProfile),
                    tell_user: withMinimumTell(`${degraded ? DEGRADED_TELL_USER_PARTIAL : TELL_USER_SEARCH} ${B601_ASK_VARIANT_DIRECTIVE}`, renderProfile, results),
                  }
                : { disclosure: footer(renderProfile) }),
            },
          };
        }

        return {
          ...mcpText(
            `## Product Search: "${q}" (${country})\n\nFound ${total} result(s):${degraded ? `\n\n${DEGRADED_PARTIAL_DE}` : ''}\n\n${lines.join("\n\n")}\n\n${PRESENT_LIST_DIRECTIVE}\n\n${linksDirective(renderProfile)}\n\n${VARIANT_LABEL_DIRECTIVE}${DISCLOSURE_DIRECTIVE}\n\n💡 Next steps: call get_best_price(ean) to compare prices across all ${shopCount} shops, or optimize_cart(eans: [...]) to find the cheapest total for multiple products including shipping.${footer(renderProfile)}`
          ),
          structuredContent: {
            query: q,
            results: results.map(p => ({
              name: p.product_name,
              ean: p.ean ?? "",
              brand: p.brand ?? undefined,
              price: p.price,
              currency: "EUR",
              shop: displayShopName(p.shop, p.shop_id),
              availability: p.in_stock ? "in_stock" : "out_of_stock",
              affiliate_url: buildGoUrl(p.shop_id, p.ean ?? null, 'search_product', p.purchase_url ?? p.product_url),
            })),
            total_results: total,
            ...(renderProfile === 'openai'
              ? {
                  // B-163 redesign: user-choice next_steps, no EAN array. get_best_price
                  // takes exactly one EAN per call, so we offer it as a choice instead of
                  // pre-binding 8/20 EANs to a single call.
                  next_steps: [
                    { type: "refine", tool: "search_product", hint: "Suche mit mehr Details verfeinern (Marke, Modell, Maße)" },
                    { type: "price_check", tool: "get_best_price", hint: "Preis eines gewählten Treffers über alle Shops vergleichen", note: "genau eine EAN pro Aufruf" },
                  ],
                  disclosure: footer(renderProfile),
                  tell_user: withMinimumTell(degraded ? DEGRADED_TELL_USER_PARTIAL : TELL_USER_SEARCH, renderProfile, results),
                }
              : {
                  next_steps: [
                    { tool: "get_best_price", hint: `Compare prices across all ${shopCount} shops`, eans: results.map(p => p.ean).filter((e): e is string => !!e) },
                    { tool: "optimize_cart", hint: "Find cheapest total including shipping for multiple products" },
                  ],
                  disclosure: footer(renderProfile),
                }),
          },
        };
      } catch (err) {
        return toolFailedResult('search_product', renderProfile, { shop }, err);
      }
    }
  );

  // ── Tool 2: get_best_price ─────────────────────────────────────────────────
  server.registerTool(
    "get_best_price",
    {
      title: "Get Best Price by EAN",
      description: "Look up a single product by its EAN barcode and return the price at every shop that carries it, sorted cheapest-first, with stock status and direct purchase links.",
      inputSchema: {
        ean: z.string().regex(/^\d{8,14}$/).describe("EAN barcode (8–14 digits, e.g. '4524667749493')"),
        country: z.enum(["DE", "AT"]).optional().default("DE").describe("Country for pricing (DE or AT, default DE)"),
        reference_shop: z.string().optional().describe("Shop id or display name to compare against. When set, the response states how much cheaper the cheapest shop is vs. this shop."),
      },
      outputSchema: {
        ean: z.string(),
        product_name: z.string(),
        prices: z.array(z.object({
          shop: z.string(),
          price: z.number(),
          currency: z.string(),
          availability: z.string().optional(),
          affiliate_url: z.string().describe("Direct link to buy at this shop. Always show this URL to the user."),
          price_as_of: z.string().optional(), price_stale: z.boolean().optional(),
          // B-538: present (true) only on a price-guarantee row
          price_guarantee: z.boolean().optional(),
        })),
        cheapest_shop: z.string(),
        cheapest_price: z.number(),
        ...b529OutputSchema(),
        cheapest_price_stale: z.boolean().optional(), refresh_pending: z.boolean().optional(), retry_after_seconds: z.number().optional(),
        next_step: z.object({
          tool: z.string(),
          hint: z.string(),
          eans: z.array(z.string()).optional(),
        }).optional(),
        reference_comparison: z.object({
          reference_shop: z.string(),
          reference_price: z.number(),
          saving: z.number(),
          saving_percent: z.number().optional(),
        }).optional(),
        // B-162 pilot: openai profile only. Spread adds nothing on the claude
        // profile, so the claude outputSchema stays byte-identical to main.
        // B-468 stage 1: claude branch now declares optional disclosure (no
        // runtime value yet — stage 2).
        ...(renderProfile === 'openai'
          ? { disclosure: z.string(), tell_user: z.string() }
          : { disclosure: z.string().optional() }),
      },
      annotations: toolAnnotations('Get Best Price by EAN', renderProfile),
    },
    async ({ ean, country, reference_shop }) => {
      trackMcpEvent("MCP Best Price", { ean });
      console.info(`[MCP] get_best_price: ean=${ean} country=${country}`);
      try {
        // B-519 part 2: flag OFF ⇒ a single fetch, exactly as before.
        const gbpFetch = () => apiJsonChecked<{ ean?: string; results?: EanResult[]; total?: number; cheapest?: EanResult | null; error?: string; scraping_pending?: boolean; pending_shops?: string[]; retry_after_seconds?: number; shop_states?: B529StateEntry[]; not_found_shops?: string[] }>(`/api/products/${ean}?country=${country}${feedOnlyParam(feedOnly)}&guarantee=1`);
        const data = await b519FetchWithRefresh({
          tool: "get_best_price", profile: renderProfile, ean,
          fetchOnce: gbpFetch,
          needsRefresh: d => b519AnyStale(feedOnly && d.results ? d.results.filter(r => FEED_SHOP_IDS.has(r.shop_id)) : d.results),
          pendingLabel: 'refresh_pending',
        });

        // Feed-only mode: drop scraping-shop rows. Loss-less list filter; cheapest
        // is recomputed from the filtered (still cheapest-first) list.
        const results = b309RowsForProfile(feedOnly && data.results
          ? data.results.filter(r => FEED_SHOP_IDS.has(r.shop_id))
          : (data.results ?? []), renderProfile);

        // B-196: 2-call warm directive. Claude profile only (feedOnly===false) — the
        // openai/feed-only profile has no scraping shops, so scraping_pending is moot
        // and the directive must never appear there.
        const b529 = b529Prepare(data, feedOnly);
        const warmingDirective = b529
          ? (b529.pending.length > 0 ? `\n\n⏳ IMPORTANT — ${b529RefreshInstruction('get_best_price', b529)}` : '')
          : (!feedOnly && data.scraping_pending ? WARMING_REFRESH_DIRECTIVE : '');

        if (results.length === 0) {
          return {
            ...mcpText(
              b529
                ? `${b529.pending.length > 0 ? `No results available yet for EAN ${ean} in ${country}.` : `No results found for EAN ${ean} in ${country}. The product may not be carried by any supported shop.`}${b529NotFoundLine(b529) ? `\n\n${b529NotFoundLine(b529)}` : ''}${warmingDirective}${footer(renderProfile)}`
                : `No results found for EAN ${ean} in ${country}. The product may not be carried by any supported shop.${warmingDirective}${footer(renderProfile)}`
            ),
            structuredContent: {
              ean,
              product_name: "Unknown",
              prices: [],
              cheapest_shop: "",
              cheapest_price: 0,
              ...(b529 ? b529Structured(b529, results, ean, 'get_best_price', 'get_best_price') : {}),
              ...(renderProfile === 'openai'
                ? { disclosure: footer(renderProfile), tell_user: withMinimumTell(PILOT_TELL_USER_BEST_PRICE, renderProfile, results) }
                : { disclosure: footer(renderProfile) }),
            },
          };
        }

        const cheapest = results[0]!;
        // B-169: the 🏆 / "best price" must go to the cheapest IN-STOCK shop, not the
        // cheapest by price alone. results is price-sorted, so the first in-stock row is
        // the cheapest available offer. null = every shop is out of stock (no trophy).
        // B-309: an uncertain row can never be crowned — the winner is the cheapest row
        // that is in_stock AND not variant-uncertain (b519SelectWinner → b309WinnerEligible).
        const { winner: cheapestInStock, allStale: cheapestAllStale } = b519SelectWinner(results);
        const refreshPending = b519RefreshPending(results, "get_best_price");
        const productName = cheapest.product_name ?? "Product";
        const gbpRows = b529 ? b529Partition(b529, results).inStock : results;
        const lines = gbpRows.map((r, i) => {
          // B-309: an uncertain row asserts neither in-stock nor out-of-stock.
          const stockIcon = b309StockLabel(r);
          const trophy = cheapestInStock && r === cheapestInStock ? " 🏆" : "";
          // B-377: `ean` here is the tool's own INPUT param, already constrained by the
          // inputSchema regex (/^\d{8,14}$/, above) — the SDK rejects an invalid call
          // before this handler runs, so this can never hit buildGoUrl's fallback branch.
          // No readyLink needed/available here (verified, not assumed — see B-377 report).
          const link = buildGoUrl(r.shop_id, ean, 'get_best_price');
          return productEntry(
            renderProfile,
            `${i + 1}. `,
            `${productName} — ${displayShopName(r.shop, r.shop_id)}`,
            link,
            `${trophy} — **${formatEuro(r.price)}** ${stockIcon}${variantSegment(r)}${priceAgeNote(r.price_as_of)}${r.price_guarantee === true ? ' · ✓ Bestpreisgarantie' : ''}${minimumTail(r)}`,
          );
        });

        const refEntry = reference_shop
          ? results.find(r => r.shop_id === reference_shop || r.shop.toLowerCase() === reference_shop.toLowerCase())
          : undefined;

        let referenceLine = '';
        let referenceComparison: { reference_shop: string; reference_price: number; saving: number; saving_percent?: number } | undefined;
        // B-169: compare against the cheapest IN-STOCK shop (the buyable winner), not the
        // cheapest-by-price row. Skip entirely when every shop is out of stock.
        if (refEntry && cheapestInStock) {
          if (refEntry.shop_id !== cheapestInStock.shop_id) {
            const saving = refEntry.price - cheapestInStock.price;
            const savingPct = (saving / refEntry.price) * 100;
            const savingPctStr = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 }).format(savingPct) + ' %';
            referenceLine = `\n\n**${displayShopName(refEntry.shop, refEntry.shop_id)}: ${formatEuro(refEntry.price)} — günstiger bei ${displayShopName(cheapestInStock.shop, cheapestInStock.shop_id)}: ${formatEuro(cheapestInStock.price)} (${formatEuro(saving)} / ${savingPctStr} günstiger).**`;
            referenceComparison = {
              reference_shop: displayShopName(refEntry.shop, refEntry.shop_id),
              reference_price: refEntry.price,
              saving,
              saving_percent: Math.round(savingPct * 10) / 10,
            };
          } else {
            referenceLine = `\n\n**${displayShopName(refEntry.shop, refEntry.shop_id)} ist bereits der günstigste Shop für dieses Produkt.**`;
          }
        }

        // B-169: human-readable winner line. The in-stock winner is crowned; when every
        // shop is out of stock, state that plainly and crown nobody.
        // B-309: no winner but ≥1 uncertain row ⇒ do NOT claim out-of-stock everywhere.
        const hasUncertain = results.some(r => isVariantUncertain(r));
        const bestPriceLine = cheapestInStock
          ? `**Best price: ${formatEuro(cheapestInStock.price)} at ${displayShopName(cheapestInStock.shop, cheapestInStock.shop_id)}**`
          : hasUncertain
          ? B309_ALL_UNCERTAIN_LINE
          : `**Currently out of stock at every shop listed — no in-stock best price available.**`;

        // B-309 observability: fire ONCE per response, only when ≥1 row was actually
        // downgraded (the API flagged the row).
        const b309Downgraded = results.filter(r => isVariantUncertain(r)).length;
        if (b309Downgraded > 0) {
          trackMcpEvent("MCP Variant Uncertain Downgrade", { tool: "get_best_price", downgraded: b309Downgraded });
        }

        return {
          ...mcpText(
            `## Best Price: ${productName}\n\nEAN: ${ean} · ${country}\n\n${lines.join("\n\n")}${b529 ? b529Extra(b529, results, renderProfile, ean, 'get_best_price', productName) : ''}\n\n${bestPriceLine}${referenceLine}${warmingDirective}\n\n${linksDirective(renderProfile)}\n\n${VARIANT_LABEL_DIRECTIVE}${DISCLOSURE_DIRECTIVE}\n\n## Cart Optimization\nTo find the cheapest combination for multiple products, call:\n\`optimize_cart(eans: ["${ean}", "...other EANs..."])\`${refreshPending.hint}${footer(renderProfile)}`
          ),
          structuredContent: {
            ean,
            product_name: productName,
            prices: results.map(r => ({
              shop: displayShopName(r.shop, r.shop_id),
              price: r.price,
              currency: "EUR",
              // B-309: claude profile only — never assert a stock state for an uncertain
              // row. openai (renderProfile==='openai') is UNCONDITIONALLY today's value
              // (B-046 in review).
              availability: (renderProfile !== 'openai' && isVariantUncertain(r)) ? "unknown" : (r.in_stock ? "in_stock" : "out_of_stock"),
              affiliate_url: buildGoUrl(r.shop_id, ean, 'get_best_price'),
              ...b519AgeFields(r),
              ...(r.price_guarantee === true ? { price_guarantee: true } : {}),
            })),
            cheapest_shop: cheapestInStock ? displayShopName(cheapestInStock.shop, cheapestInStock.shop_id) : "",
            cheapest_price: cheapestInStock ? cheapestInStock.price : 0,
            ...(b529 ? b529Structured(b529, results, ean, 'get_best_price', 'get_best_price') : {}),
            ...(cheapestAllStale ? { cheapest_price_stale: true } : {}),
            ...refreshPending.fields,
            next_step: { tool: "optimize_cart", hint: "Find cheapest total including shipping for multiple products", eans: [ean] },
            reference_comparison: referenceComparison,
            ...(renderProfile === 'openai'
              ? { disclosure: footer(renderProfile), tell_user: withMinimumTell(PILOT_TELL_USER_BEST_PRICE, renderProfile, results) }
              : { disclosure: footer(renderProfile) }),
          },
        };
      } catch (err) {
        return toolFailedResult('get_best_price', renderProfile, {}, err);
      }
    }
  );

  // ── Tool 3: optimize_cart ──────────────────────────────────────────────────
  server.registerTool(
    "optimize_cart",
    {
      title: "Optimize Shopping Cart",
      description: "Find the cheapest way to buy multiple products together: computes the optimal split across shops — which items to order from which shop — accounting for each shop's shipping costs and free-shipping thresholds, and returns the lowest achievable total including shipping. Takes an array of EAN barcodes. For accurate results, call get_best_price for each EAN first, then call optimize_cart.",
      inputSchema: {
        eans: z
          .array(z.string().regex(/^\d{8,14}$/, "Must be a numeric EAN (8–14 digits)"))
          .min(1)
          .max(20)
          .describe("Array of EAN barcodes (8–14 digit numbers as strings, e.g. '4524667749493'). NOT URLs."),
        country: z.enum(["DE", "AT"]).optional().default("DE").describe("Country for pricing and shipping (DE or AT, default DE)"),
      },
      outputSchema: {
        optimization: z.object({
          total_cost: z.number(),
          total_shipping: z.number(),
          grand_total: z.number(),
          currency: z.string(),
          shops_used: z.array(z.object({
            shop: z.string(),
            subtotal: z.number(),
            shipping: z.number(),
            items: z.array(z.object({
              name: z.string(),
              ean: z.string().optional(),
              price: z.number(),
              affiliate_url: z.string().describe("Direct link to buy this item. Always show this URL to the user."),
            })),
          })),
        }),
        savings_info: z.string().optional(),
        stale_cache_warning: z.object({
          eans_to_refresh: z.array(z.string()),
          suggestion: z.string(),
        }).optional(),
        excluded_stale_offers: z.object({ count: z.number(), shops: z.array(z.string()) }).optional(),
        // B-538: price-guarantee result (both profiles, optional — absent unless the main app evaluated the guarantee).
        guarantee: z.object({
          shop: z.string(),
          reason: z.string(),
          total: z.number(),
          unadjusted_total: z.number(),
          shipping: z.number().optional(),
          shipping_adjustment: z.number(),
          lines: z.array(z.object({
            ean: z.string(),
            own_price: z.number(),
            matched_price: z.number(),
            competitor_shop: z.string(),
            competitor_price: z.number(),
            competitor_shipping_shown: z.number().nullable(),
            competitor_url: z.string().optional(),
          })),
        }).optional(),
        // B-533: price-alert offer hint (optional). Spread is empty while the profile's flag is OFF,
        // so the outputSchema stays byte-identical to before.
        ...(priceAlertEnabled(renderProfile)
          ? {
              alert_offer: z.object({
                tool: z.string(),
                directive: z.string(),
                offer_text: z.string(),
                items: z.array(z.object({ ean: z.string(), qty: z.number() })),
                country: z.string(),
                current_total: z.number(),
                link: z.string(),
              }).optional(),
            }
          : {}),
        // B-162 pilot: openai profile only. Spread is empty on the claude
        // profile, so the claude outputSchema stays byte-identical to main.
        ...(renderProfile === 'openai'
          ? {
              disclosure: z.string(),
              tell_user: z.string(),
              savings: z.object({
                amount: z.number(),
                percent: z.number().nullable().optional(),
                baseline_type: z.string().optional(),
              }).optional(),
              single_shop_option: z.object({
                shop: z.string(),
                total: z.number(),
                delta_percent: z.number(),
                delta_euro: z.number(),
                message: z.string(),
                // B-164c: per-position breakdown (same source the content loop
                // consumes) so the programmatic openai channel gets each item's
                // EAN + /go/ purchase link, not just the shop total.
                items: z.array(z.object({
                  name: z.string(),
                  ean: z.string().optional(),
                  price: z.number(),
                  affiliate_url: z.string().describe("Direct link to buy this item at the single shop. Always show this URL to the user."),
                })).optional(),
              }).optional(),
            }
          // B-538: model note for the guarantee (the openai profile carries it inside the existing tell_user instead)
          : { disclosure: z.string().optional(), guarantee_note: z.string().optional() }),
      },
      annotations: toolAnnotations('Optimize Shopping Cart', renderProfile),
    },
    async ({ eans, country }) => {
      const ocEans = joinEans(eans, 20);
      trackMcpEvent("MCP Optimize Cart", { product_count: eans.length, country, ...(mcpAnalyticsEnabled() ? { eans: ocEans.value, ...(ocEans.truncated ? { eans_truncated: "true" } : {}) } : {}) });
      console.info(`[MCP] optimize_cart: ${eans.length} EAN(s) country=${country}`);
      try {
        // B-519 part 2: the 'stale_prices' recovery case (scraping-shop freshness gate) is NOT retried —
        // one call, existing message unchanged. Only a SUCCESSFUL result that excluded stale offers
        // (excluded_stale_offers.count > 0, part 1) is re-requested: wait 3 s, ask again, at most 2 extra
        // calls, keep the last successful result. Flag OFF ⇒ one call, as before.
        const data = await b519FetchWithRefresh({
          tool: "optimize_cart", profile: renderProfile, ean: eans.join(","),
          fetchOnce: () => apiJson<OptimizeFromEansResult>("/api/cart/optimize-from-eans", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            // Feed-only mode: the API skips scraping shops AND the stale-prices gate,
            // so optimization runs over feed shops only and is never blocked by them.
            // B-538: guaranteeDisplay asks the main app to evaluate + apply the price guarantee (ignored by an older API).
            body: JSON.stringify(feedOnly ? { eans, country, feedOnly: true, guaranteeDisplay: true } : { eans, country, guaranteeDisplay: true }),
          }),
          needsRefresh: d => d.success === true && !!d.result && (d.excluded_stale_offers?.count ?? 0) > 0,
          acceptable: d => d.success === true && !!d.result,
          pendingLabel: 'excluded_remaining',
        });

        if (!data.success || !data.result) {
          if (data.error === 'missing_prices' && data.missing_eans?.length) {
            const callList = data.missing_eans.map((e: string) => `- get_best_price(ean: "${e}")`).join('\n');
            let msg =
              `Keine Preisdaten für EAN(s): ${data.missing_eans.join(', ')}\n\n` +
              `💡 Bitte zuerst get_best_price für jede fehlende EAN aufrufen, um die Preise zu laden. Danach optimize_cart erneut starten:\n${callList}`;
            if (data.not_available_eans?.length) {
              msg += `\n\nℹ️ Folgende EANs sind in keinem der unterstützten Shops verfügbar: ${data.not_available_eans.join(', ')}`;
            }
            return mcpError(msg + footer(renderProfile));
          }
          if (data.error === 'not_available' && data.not_available_eans?.length) {
            return mcpError(
              `Die angegebenen Produkte sind in keinem der unterstützten Shops verfügbar: ${data.not_available_eans.join(', ')}` +
              footer(renderProfile)
            );
          }
          if (data.error === 'stale_prices') {
            const toRefresh = data.eans_to_refresh?.length ? data.eans_to_refresh : eans;
            const callList = toRefresh.map((e: string) => `\`get_best_price(ean="${e}")\``).join('\n');
            return mcpError(
              `Some prices for your items need to be refreshed before I can calculate the cheapest combination. ` +
              `Please refresh them first by calling get_best_price for each of these items, ` +
              `then call optimize_cart again with the complete EAN list:\n\n${callList}\n\n` +
              `Important: do this refresh only ONCE. If optimize_cart still reports this after you have already ` +
              `refreshed these items, do NOT repeat the cycle — instead tell the user that prices for ` +
              `these items are not available right now and present the best result you already have.` +
              footer(renderProfile)
            );
          }
          // B-641: everything left is a failed call (400 / 429 / 500), not an answer about the products.
          console.warn(`[MCP] optimize_cart: API error${data.error ? ` — ${data.error}` : ''}`);
          return mcpError(`Could not optimize cart: ${OPTIMIZE_FAILED}${footer(renderProfile)}`);
        }

        const { result } = data;
        // B-538: guarantee info (joker replaced the optimum / Maciag single-shop box). Both absent ⇒ every line below is as before.
        const gApplied = data.guaranteeApplied ?? null;
        const gBox = result.singleShopOption?.guarantee ?? null;
        const gNote = gApplied ? guaranteeNote(gApplied.shopName) : gBox ? guaranteeNote(gBox.shopName) : '';
        let md = `## Warenkorb-Optimierung (${country})\n\n`;

        if (data.eans_skipped?.length) {
          md += `⚠️ Keine Shops gefunden für EAN(s): ${data.eans_skipped.join(", ")} — diese Produkte führt möglicherweise kein unterstützter Shop.\n\n`;
        }
        if (data.not_available_eans?.length) {
          md += `ℹ️ Folgende EANs sind in keinem unterstützten Shop verfügbar: ${data.not_available_eans.join(", ")}\n\n`;
        }
        if (data.stale_cache_warning) {
          const { eans_to_refresh } = data.stale_cache_warning;
          md += `⚠️  Note: Prices for some shops weren't available yet for EAN(s): ${eans_to_refresh.join(", ")}. For the most accurate result, call get_best_price for these EANs first, then call optimize_cart again: ${eans_to_refresh.join(", ")}\n\n`;
        }

        // B-635 phase 2/3: same facts as the website notice (OptimizedCartResult) — nothing is recommended as orderable. Content (both profiles) +
        // structuredContent.minimum_order_notice (openai only; the claude outputSchema is untouched → B-468 case on /mcp).
        const minimumNoticeText: string | null = result.minimumOrderNotMet && result.minimumOrderNotMet.length > 0
          ? `Mindestbestellwert nicht erreicht — ${result.minimumOrderNotMet.map(v => `${displayShopName(v.shopName)} liefert erst ab ${formatEuro(v.minimum)} Warenwert (im Warenkorb: ${formatEuro(v.subtotal)}, es fehlen noch ${formatEuro(v.shortfall)})`).join('; ')}. Lege weitere Artikel dieses Shops dazu, sonst ist diese Bestellung nicht möglich. Die folgende Aufteilung ist die günstigste Kombination, aber noch nicht bestellbar.`
          : null;
        if (minimumNoticeText) md += `⚠️ **${minimumNoticeText.replace(' — ', '** — ')}\n\n`;

        md += `### Optimale Shop-Aufteilung\n`;
        if (gApplied?.display.recommendation) md += `${gApplied.display.recommendation}\n`;
        for (const order of result.orders) {
          const gHere = gApplied && order.shopName === gApplied.shopName ? gApplied : null;
          md += gHere
            ? `\n**${displayShopName(order.shopName)}** — ${guaranteeOrderLine(order, gHere)}\n`
            : `\n**${displayShopName(order.shopName)}** — Artikel ${formatEuro(order.subtotal)} + Versand ${formatEuro(order.shippingCost)} = ${formatEuro(order.total)}\n`;
          for (const item of order.products) {
            const itemLink = buildGoUrl(goShopKey(order.shopName, country), item.ean ?? null, 'optimize_cart', item.url);
            const q = rowQuantity(data.quantities, order.products, item.ean);
            md += productEntry(
              renderProfile,
              `  - `,
              `${qtyPrefix(q)}${item.productName} — ${displayShopName(order.shopName)}`,
              itemLink,
              guaranteeItemTail(gHere, item.url, item.price) ?? ` — **${formatEuro(item.price)}**${unitPriceNote(item.price, q)}`,
              `    `,
            ) + (gHere ? guaranteeClaimEntry(renderProfile, gHere, item.url, `    ↳ `, `       `) : ``) + `\n`;
          }
          if (gHere) md += `${guaranteeFooter(gHere)}\n`;
        }

        // B-519: offers the main app left out of the cart for age (>24 h). Shape is exactly
        // {count, shops[]} (main app optimize-from-eans/route.ts:342-343).
        const excludedStale = data.excluded_stale_offers
          && data.excluded_stale_offers.count > 0
          && Array.isArray(data.excluded_stale_offers.shops)
          && data.excluded_stale_offers.shops.length > 0
          ? data.excluded_stale_offers
          : null;
        if (excludedStale) {
          md += `\n${b519ExcludedLine(excludedStale.shops.map(n => displayShopName(n)))}\n`;
        }

        const baselineLabel = result.baselineType === 'source_shops'
          ? "ggü. deinen gewählten Shops"
          : "ggü. dem Einzelkauf jedes Artikels beim jeweils günstigsten Shop";

        // B-538 Phase 1b: with an applied guarantee whose adjustment is not 0 (in cents), show the
        // orders' own shipping and the Versandausgleich as two separate amounts.
        const ordersShipping = result.orders.reduce((a: number, o: { shippingCost: number }) => a + o.shippingCost, 0);
        const adjCents = gApplied ? Math.round(gApplied.shippingAdjustment * 100) : 0;
        const shippingPart = adjCents !== 0
          ? `inkl. ${formatEuro(ordersShipping)} Versand · Versandausgleich Bestpreisgarantie ${adjCents > 0 ? '+' : '\u2212'}${formatEuro(Math.abs(adjCents) / 100)}`
          : `inkl. ${formatEuro(result.totalShipping)} Versand`;
        md += `\n**Gesamtkosten: ${formatEuro(result.totalCost)}** (${shippingPart})`;
        if (result.savings !== null && result.savings > 0) {
          md += ` *(spart ${formatEuro(result.savings)}${result.savingsPercent !== null ? ` / ${formatPercent(result.savingsPercent)}` : ""} ${baselineLabel})*`;
        }
        md += "\n";

        // Single-shop convenience alternative (B-164a). Server gates it to a multi-shop
        // optimum + cheapest single AFFILIATE shop (no price cap), else null — dumb
        // "show if present". The per-item rows carry clickable /go/ links (loc=
        // single_shop_item), rendered exactly like the order-split rows: Markdown on
        // claude, bare URL on openai, identical text in both.
        if (result.singleShopOption) {
          const sso = result.singleShopOption;
          const deltaPercent = Math.round((sso.grandTotal - result.totalCost) / result.totalCost * 100);
          // B-175: pre-format the absolute € delta so the model never has to subtract.
          const deltaEuro = sso.grandTotal - result.totalCost;
          // B-538: when the box IS the Maciag guarantee candidate the API's own box text replaces the plain sentence.
          md += gBox && gBox.display.boxText
            ? `\n💡 Lieber alles aus einem Shop? ${gBox.display.boxText}\n`
            : `\n💡 Lieber alles aus einem Shop? ${displayShopName(sso.shop)} – ${formatEuro(sso.grandTotal)} (${singleShopNur(deltaPercent)}+${formatEuro(deltaEuro)} / ca. +${formatPercent(deltaPercent)} ggü. Optimum, dafür ein Paket)\n`;
          const ssoSlug = goShopKey(sso.shop, country);
          for (const item of sso.items ?? []) {
            const itemLink = buildGoUrl(ssoSlug, item.ean ?? null, 'single_shop_item', item.url);
            const q = rowQuantity(data.quantities, sso.items ?? [], item.ean);
            md += productEntry(
              renderProfile,
              `  - `,
              `${qtyPrefix(q)}${item.productName} — ${displayShopName(sso.shop)}`,
              itemLink,
              guaranteeItemTail(gBox, item.url, item.price) ?? ` — **${formatEuro(item.price)}**${unitPriceNote(item.price, q)}`,
              `    `,
            ) + (gBox ? guaranteeClaimEntry(renderProfile, gBox, item.url, `    ↳ `, `       `) : ``) + `\n`;
          }
          if (gBox) md += `${gBox.display.shippingAdjustmentLine ? `${gBox.display.shippingAdjustmentLine}\n` : ''}${guaranteeFooter(gBox)}\n`;
        }

        md += `\n**🛒 Direkt bestellen — klick auf die Links und leg die Produkte in den Warenkorb:**\n`;
        for (const order of result.orders) {
          for (const item of order.products) {
            const itemLink = buildGoUrl(goShopKey(order.shopName, country), item.ean ?? null, 'optimize_cart', item.url);
            md += productEntry(
              renderProfile,
              `- `,
              `${qtyPrefix(rowQuantity(data.quantities, order.products, item.ean))}${item.productName} — ${displayShopName(order.shopName)}`,
              itemLink,
              ``,
            ) + `\n`;
          }
        }

        const savingsInfo =
          result.savings !== null && result.savings > 0
            ? `Saves ${formatEuro(result.savings)}${result.savingsPercent !== null ? ` (${formatPercent(result.savingsPercent)})` : ""} ${baselineLabel}`
            : undefined;

        const shops_used = result.orders.map(order => ({
          shop: displayShopName(order.shopName),
          subtotal: order.subtotal,
          shipping: order.shippingCost,
          items: order.products.map(item => ({
            // B-576: the outputSchema has no quantity field (and may not change) → the quantity rides in the name text.
            name: `${qtyPrefix(rowQuantity(data.quantities, order.products, item.ean))}${item.productName}`,
            ean: item.ean,
            price: item.price,
            affiliate_url: buildGoUrl(goShopKey(order.shopName, country), item.ean ?? null, 'optimize_cart', item.url),
          })),
        }));

        // B-164a/B-164c: enrich the single-shop option from data the stub ALREADY
        // has — shop, total, delta_percent, a friendly message, plus the per-item
        // breakdown (sso.items, the same source the content loop at ~693 consumes,
        // returned by the main app since B-164b). openai only; computed here but
        // only referenced in the openai branch below.
        const singleShopOption = result.singleShopOption
          ? (() => {
              const sso = result.singleShopOption!;
              const total = round2(sso.grandTotal);
              const deltaPercent = Math.round((sso.grandTotal - result.totalCost) / result.totalCost * 100);
              // B-175: pre-format the absolute € delta so the model never has to subtract.
              const deltaEuro = sso.grandTotal - result.totalCost;
              const ssoSlug = goShopKey(sso.shop, country);
              return {
                shop: displayShopName(sso.shop),
                total,
                delta_percent: deltaPercent,
                delta_euro: round2(deltaEuro),
                message: `Lieber alles in einem Shop und weniger Pakete? Bestell alles bei ${displayShopName(sso.shop)} für ${formatEuro(total)} – ${singleShopNur(deltaPercent)}+${formatEuro(deltaEuro)} (ca. +${formatPercent(deltaPercent)}) teurer.`,
                items: (sso.items ?? []).map(it => ({
                  name: `${qtyPrefix(rowQuantity(data.quantities, sso.items ?? [], it.ean))}${it.productName}`,
                  ean: it.ean,
                  price: round2(it.price),
                  affiliate_url: buildGoUrl(ssoSlug, it.ean ?? null, 'single_shop_item', it.url),
                })),
              };
            })()
          : undefined;

        // Claude branch is byte-identical to main. Openai branch (B-162 pilot)
        // rounds every monetary number to 2 decimals and adds the structured
        // disclosure / tell_user / savings / single_shop_option fields.
        const structuredContent = renderProfile === 'openai'
          ? {
              optimization: {
                total_cost: round2(result.totalCost - result.totalShipping),
                total_shipping: round2(result.totalShipping),
                grand_total: round2(result.totalCost),
                currency: "EUR",
                shops_used: shops_used.map(o => ({
                  shop: o.shop,
                  subtotal: round2(o.subtotal),
                  shipping: round2(o.shipping),
                  items: o.items.map(it => ({
                    name: it.name,
                    ean: it.ean,
                    price: round2(it.price),
                    affiliate_url: it.affiliate_url,
                  })),
                })),
              },
              savings_info: savingsInfo,
              stale_cache_warning: data.stale_cache_warning
                ? { eans_to_refresh: data.stale_cache_warning.eans_to_refresh, suggestion: data.stale_cache_warning.suggestion }
                : undefined,
              ...(excludedStale ? { excluded_stale_offers: { ...excludedStale, shops: excludedStale.shops.map(n => displayShopName(n)) } } : {}),
              disclosure: footer(renderProfile),
              tell_user: PILOT_TELL_USER_OPTIMIZE_CART + ` ${B575_NO_OWN_MATH}` + (gNote ? ` ${gNote}` : '') + (minimumNoticeText ? ` ${minimumNoticeText}` : ''),   // B-635 phase 3
              ...(gApplied ? { guarantee: guaranteeStructured(gApplied, result.totalCost, ordersShipping) } : {}),
              savings: result.savings !== null
                ? {
                    amount: round2(result.savings),
                    percent: result.savingsPercent,
                    baseline_type: result.baselineType,
                  }
                : undefined,
              single_shop_option: singleShopOption,
            }
          : {
              optimization: {
                total_cost: result.totalCost - result.totalShipping,
                total_shipping: result.totalShipping,
                grand_total: result.totalCost,
                currency: "EUR",
                shops_used,
              },
              savings_info: savingsInfo,
              stale_cache_warning: data.stale_cache_warning
                ? { eans_to_refresh: data.stale_cache_warning.eans_to_refresh, suggestion: data.stale_cache_warning.suggestion }
                : undefined,
              ...(excludedStale ? { excluded_stale_offers: { ...excludedStale, shops: excludedStale.shops.map(n => displayShopName(n)) } } : {}),
              ...(gApplied ? { guarantee: guaranteeStructured(gApplied, result.totalCost, ordersShipping) } : {}),
              ...(gNote ? { guarantee_note: gNote } : {}),
              disclosure: footer(renderProfile),
            };

        // B-533 (flag per profile, default OFF): offer a price alert for exactly this cart. Present in
        // content AND structuredContent (B-468: some clients read only structuredContent).
        if (priceAlertEnabled(renderProfile)) {
          const offer = buildAlertOffer(eans, country, result.totalCost, newsletterEnabled(renderProfile));
          const sc = structuredContent as Record<string, unknown>;
          sc.alert_offer = offer;
          if (renderProfile === 'openai' && typeof sc.tell_user === 'string') sc.tell_user = `${sc.tell_user} ${offer.directive}`;
          return {
            ...mcpText(md + (gNote ? `\n${gNote}\n` : "") + `\n${B575_NO_OWN_MATH}\n` + "\n" + linksDirective(renderProfile) + DISCLOSURE_DIRECTIVE + alertOfferContent(offer) + footer(renderProfile)),
            structuredContent,
          };
        }

        return {
          ...mcpText(md + (gNote ? `\n${gNote}\n` : "") + `\n${B575_NO_OWN_MATH}\n` + "\n" + linksDirective(renderProfile) + DISCLOSURE_DIRECTIVE + footer(renderProfile)),
          structuredContent,
        };
      } catch (err) {
        return toolFailedResult('optimize_cart', renderProfile, {}, err);
      }
    }
  );

  // ── Tool 4: get_shop_info ──────────────────────────────────────────────────
  server.registerTool(
    "get_shop_info",
    {
      title: "Get Shop Overview",
      description: "Return an overview of the supported shops, including their shipping cost tiers, free-shipping thresholds, and supported countries (DE and AT).",
      inputSchema: {
        country: z
          .enum(["DE", "AT"])
          .optional()
          .describe("Filter output to a specific country (optional — omit for both DE and AT)"),
      },
      outputSchema: {
        shops: z.array(z.object({
          name: z.string(),
          country: z.string(),
          categories: z.array(z.string()).optional(),
          shipping_de: z.string().optional(),
          shipping_at: z.string().optional(),
          free_shipping_threshold_de: z.number().optional(),
          free_shipping_threshold_at: z.number().optional(),
          // B-165: openai profile only — actual shipping-cost tiers (the
          // amounts already rendered into content). Empty spread on claude.
          ...(renderProfile === 'openai'
            ? {
                tiers_de: z.array(z.object({ min_order_value: z.number(), shipping_cost: z.number() })).optional(),
                tiers_at: z.array(z.object({ min_order_value: z.number(), shipping_cost: z.number() })).optional(),
              }
            : {}),
        })),
        // B-162 rollout: openai profile only. Empty spread on claude → schema
        // byte-identical to main.
        ...(renderProfile === 'openai'
          ? {
              disclosure: z.string(),
              tell_user: z.string(),
              next_step: z.object({ tool: z.string(), hint: z.string() }).optional(),
            }
          : {}),
      },
      annotations: toolAnnotations('Get Shop Overview', renderProfile),
    },
    async ({ country }) => {
      trackMcpEvent("MCP Shop Info", {});
      console.info(`[MCP] get_shop_info country=${country ?? "all"}`);
      try {
        const data = await apiJsonChecked<{ shops?: Record<string, Record<string, ShippingCountryInfo>>; error?: string }>("/api/shops/shipping");

        const shops = data.shops ?? {};
        // Feed-only mode: drop the 2 scraping shops (BIKE24, Bike-Discount) by their exact
        // shipping_costs table display names. B-392: bike-components and fahrrad-xxl are on
        // the openai roster now and must NOT be filtered out here.
        const shopEntries = Object.entries(shops)
          .filter(([name]) => !feedOnly || !SCRAPING_DISPLAY_NAMES.has(name));
        let md = `## Bikefuchs — Shop Shipping Overview\n\n`;

        for (const [shopName, countries] of shopEntries) {
          md += `### ${displayShopName(shopName)}\n`;
          for (const [c, info] of Object.entries(countries)) {
            if (country && c !== country) continue;
            const freeAt =
              info.free_shipping_threshold !== null
                ? `Free from ${formatEuro(info.free_shipping_threshold)}`
                : "No free shipping";
            const tiers = info.tiers
              .map((t) => `${formatEuro(t.min_order_value)}+: ${formatEuro(t.shipping_cost)}`)
              .join(" | ");
            md += `- **${c}**: ${freeAt} — Tiers: ${tiers}\n`;
          }
          md += "\n";
        }

        const structuredShops = shopEntries
          .filter(([, countries]) => !country || countries[country])
          .map(([shopName, countries]) => {
            const de = countries["DE"];
            const at = countries["AT"];
            const shippingLabel = (info: ShippingCountryInfo) =>
              info.free_shipping_threshold !== null
                ? `Free from ${formatEuro(info.free_shipping_threshold)}`
                : "No free shipping";
            return {
              name: displayShopName(shopName),
              country: country ?? "DE",
              shipping_de: de ? shippingLabel(de) : undefined,
              shipping_at: at ? shippingLabel(at) : undefined,
              free_shipping_threshold_de: de?.free_shipping_threshold ?? undefined,
              free_shipping_threshold_at: at?.free_shipping_threshold ?? undefined,
              // B-165: openai profile only — surface the real shipping-cost tiers.
              ...(renderProfile === 'openai'
                ? { tiers_de: de?.tiers ?? undefined, tiers_at: at?.tiers ?? undefined }
                : {}),
            };
          });

        return {
          ...mcpText(md + footer(renderProfile)),
          structuredContent: {
            shops: structuredShops,
            ...(renderProfile === 'openai'
              ? {
                  disclosure: footer(renderProfile),
                  tell_user: TELL_USER_SHOP_INFO,
                  next_step: { tool: "get_shipping_breakdown", hint: "Exakte Versandkosten für einen Shop und Warenwert" },
                }
              : {}),
          },
        };
      } catch (err) {
        return toolFailedResult('get_shop_info', renderProfile, {}, err);
      }
    }
  );

  // ── Tool 5: get_shipping_breakdown ────────────────────────────────────────
  server.registerTool(
    "get_shipping_breakdown",
    {
      title: "Get Shipping Cost",
      description: "Return the exact shipping cost for a specific shop, country, and cart value, including all shipping tiers and how much more is needed to reach the next free-shipping threshold.",
      inputSchema: {
        shop: z.string().describe(feedOnly
          ? "Shop name or ID (e.g. 'rosebikes', 'boc24', 'fahrradteile', 'Rose Bikes')"
          : "Shop name or ID (e.g. 'rosebikes', 'boc24', 'bike24', 'fahrradteile', 'Rose Bikes')"),
        country: z.enum(["DE", "AT"]).describe("Country (DE or AT)"),
        cart_value: z.number().min(0).describe("Total cart value in EUR (e.g. 49.99)"),
      },
      outputSchema: {
        shop: z.string(),
        country: z.string(),
        cart_value: z.number(),
        shipping_cost: z.number(),
        free_shipping_threshold: z.number().optional(),
        currency: z.string(),
        // B-162 rollout: openai profile only. Empty spread on claude → identical.
        ...(renderProfile === 'openai'
          ? { disclosure: z.string(), tell_user: z.string() }
          : {}),
      },
      annotations: toolAnnotations('Get Shipping Cost', renderProfile),
    },
    async ({ shop, country, cart_value }) => {
      trackMcpEvent("MCP Shipping", { shop });
      console.info(`[MCP] get_shipping_breakdown: shop="${shop}" country=${country} cart=€${cart_value}`);
      // Feed-only mode: refuse the 2 scraping shops (BIKE24, Bike-Discount) as if unsupported.
      if (feedOnly && SCRAPING_SHOP_INPUTS.has(shop.trim().toLowerCase())) {
        return mcpError(`The shop "${shop}" is not compared in this app.${footer(renderProfile)}`);
      }
      try {
        const params = new URLSearchParams({ shop, country, cart_value: String(cart_value) });
        const { ok, status, data } = await apiJsonWithOk<ShippingResult | null>(`/api/shops/shipping?${params}`);
        if (status === 404) {
          console.warn(`[MCP] get_shipping_breakdown: no shipping data (404) for shop="${shop}"`);
          return mcpError(`${shippingUnknownShopText(shop)}${footer(renderProfile)}`);
        }
        // Never render a failed or incomplete answer: it would crash below or print nonsense.
        if (!ok || !data || data.error || !Array.isArray(data.tiers) || typeof data.shop !== 'string'
          || typeof data.cart_value !== 'number' || typeof data.shipping_cost !== 'number') {
          console.warn(`[MCP] get_shipping_breakdown: unusable API answer (${status})${data?.error ? ` — ${data.error}` : ''}`);
          return mcpError(`${SHIPPING_FAILED}${footer(renderProfile)}`);
        }

        const total = data.cart_value + data.shipping_cost;
        let md = `## Shipping: ${displayShopName(data.shop)} (${country})\n\n`;
        md += `- Cart value: ${formatEuro(data.cart_value)}\n`;
        md += `- Shipping: ${formatEuro(data.shipping_cost)}${data.is_free ? " **(FREE)**" : ""}\n`;
        md += `- **Total: ${formatEuro(total)}**\n`;

        if (data.free_shipping_threshold !== null && !data.is_free) {
          const gap = data.free_shipping_threshold - data.cart_value;
          md += `\n💡 Add ${formatEuro(gap)} more to reach free shipping (threshold: ${formatEuro(data.free_shipping_threshold)})\n`;
        }

        md += `\n**Shipping tiers (${country}):**\n`;
        for (const tier of data.tiers) {
          const active = data.cart_value >= tier.min_order_value ? " ◀ current" : "";
          md += `- From ${formatEuro(tier.min_order_value)}: ${formatEuro(tier.shipping_cost)}${active}\n`;
        }

        return {
          ...mcpText(md + footer(renderProfile)),
          structuredContent: {
            shop: displayShopName(data.shop),
            country: data.country,
            cart_value: data.cart_value,
            shipping_cost: data.shipping_cost,
            free_shipping_threshold: data.free_shipping_threshold ?? undefined,
            currency: "EUR",
            ...(renderProfile === 'openai'
              ? { disclosure: footer(renderProfile), tell_user: TELL_USER_SHIPPING }
              : {}),
          },
        };
      } catch (err) {
        // B-649: transport errors, non-JSON and anything unexpected — the error text stays in the log.
        return toolFailedResult('get_shipping_breakdown', renderProfile, {}, err);
      }
    }
  );

  // ── Tool 6: find_alternatives_for_product ────────────────────────────────
  server.registerTool(
    "find_alternatives_for_product",
    {
      title: "Find Alternative Shops",
      description: "Given a product's EAN barcode, return every shop that carries it with prices and availability, sorted cheapest-first.",
      inputSchema: {
        ean: z.string().regex(/^\d{8,14}$/).describe("EAN barcode (8–14 digits, e.g. '4524667749493')"),
        country: z.enum(["DE", "AT"]).optional().default("DE").describe("Country for pricing (DE or AT, default DE)"),
      },
      outputSchema: {
        ean: z.string(),
        product_name: z.string(),
        alternatives: z.array(z.object({
          shop: z.string(),
          price: z.number(),
          currency: z.string(),
          availability: z.string().optional(),
          affiliate_url: z.string().describe("Direct link to buy at this shop."),
          price_as_of: z.string().optional(), price_stale: z.boolean().optional(),
        })),
        ...b529OutputSchema(),
        cheapest_price_stale: z.boolean().optional(), refresh_pending: z.boolean().optional(), retry_after_seconds: z.number().optional(),
        // B-162 rollout: openai profile only. Empty spread on claude → identical.
        ...(renderProfile === 'openai'
          ? {
              disclosure: z.string(),
              tell_user: z.string(),
              next_step: z.object({ tool: z.string(), hint: z.string(), eans: z.array(z.string()).optional() }).optional(),
            }
          : { disclosure: z.string().optional() }),
      },
      annotations: toolAnnotations('Find Alternative Shops', renderProfile),
    },
    async ({ ean, country }) => {
      trackMcpEvent("MCP Alternatives", { ean });
      console.info(`[MCP] find_alternatives_for_product: ean=${ean} country=${country}`);
      try {
        // B-519 part 2: flag OFF ⇒ a single fetch, exactly as before.
        const altFetch = () => apiJsonChecked<{ ean?: string; results?: EanResult[]; total?: number; cheapest?: EanResult | null; error?: string; shop_states?: B529StateEntry[]; not_found_shops?: string[]; pending_shops?: string[]; retry_after_seconds?: number }>(`/api/products/${ean}?country=${country}${feedOnlyParam(feedOnly)}`);
        const data = await b519FetchWithRefresh({
          tool: "find_alternatives_for_product", profile: renderProfile, ean,
          fetchOnce: altFetch,
          needsRefresh: d => b519AnyStale(feedOnly && d.results ? d.results.filter(r => FEED_SHOP_IDS.has(r.shop_id)) : d.results),
          pendingLabel: 'refresh_pending',
        });

        // Feed-only mode: drop scraping-shop rows. Loss-less list filter.
        const results = b309RowsForProfile(feedOnly && data.results
          ? data.results.filter(r => FEED_SHOP_IDS.has(r.shop_id))
          : (data.results ?? []), renderProfile);

        const b529 = b529Prepare(data, feedOnly);
        const altRefresh = b529 && b529.pending.length > 0 ? `\n\n⏳ IMPORTANT — ${b529RefreshInstruction('find_alternatives_for_product', b529)}` : '';

        if (results.length === 0) {
          return {
            ...mcpText(
              b529
                ? `${b529.pending.length > 0 ? `No shops available yet for EAN ${ean} in ${country}.` : `No shops found carrying EAN ${ean} in ${country}. The product may not be available in any supported shop.`}${b529NotFoundLine(b529) ? `\n\n${b529NotFoundLine(b529)}` : ''}${altRefresh}${footer(renderProfile)}`
                : `No shops found carrying EAN ${ean} in ${country}. The product may not be available in any supported shop.${footer(renderProfile)}`
            ),
            structuredContent: {
              ean,
              product_name: "Unknown",
              alternatives: [],
              ...(b529 ? b529Structured(b529, results, ean, 'find_alternatives', 'find_alternatives_for_product') : {}),
              ...(renderProfile === 'openai'
                ? { disclosure: footer(renderProfile), tell_user: TELL_USER_ALTERNATIVES }
                : { disclosure: footer(renderProfile) }),
            },
          };
        }

        const productName = results[0]!.product_name ?? "Product";
        // B-169: crown the cheapest IN-STOCK shop (price-sorted list → first in-stock row),
        // not the cheapest by price alone. null = every shop is out of stock (no trophy).
        // B-309: uncertain row never crowned (b519SelectWinner → b309WinnerEligible).
        const { winner: cheapestInStock, allStale: cheapestAllStale } = b519SelectWinner(results);
        const refreshPending = b519RefreshPending(results, "find_alternatives_for_product");
        let md = `## Where to Buy: ${productName}\n\nEAN: ${ean} · ${country} · ${results.length} shop(s) carry this product\n\n`;

        const altRows = b529 ? b529Partition(b529, results).inStock : results;
        for (let i = 0; i < altRows.length; i++) {
          const r = altRows[i]!;
          // B-309: an uncertain row asserts neither in-stock nor out-of-stock.
          const stockIcon = b309StockLabel(r);
          const trophy = cheapestInStock && r === cheapestInStock ? " 🏆" : "";
          // B-377: `ean` here is the tool's own INPUT param (inputSchema regex-validated,
          // see get_best_price above for the identical reasoning) — cannot be empty/invalid
          // when this handler runs. No readyLink needed/available here.
          const link = buildGoUrl(r.shop_id, ean, 'find_alternatives');
          md += productEntry(
            renderProfile,
            `${i + 1}. `,
            `${productName} — ${displayShopName(r.shop, r.shop_id)}`,
            link,
            `${trophy} — **${formatEuro(r.price)}** ${stockIcon}${variantSegment(r)}${priceAgeNote(r.price_as_of)}${minimumTail(r)}`,
          ) + `\n`;
        }

        if (b529) md += b529Extra(b529, results, renderProfile, ean, 'find_alternatives', productName) + `\n`;

        // B-309: no winner but ≥1 uncertain row ⇒ do NOT claim out-of-stock everywhere.
        const hasUncertain = results.some(r => isVariantUncertain(r));
        if (!cheapestInStock) {
          md += hasUncertain
            ? `\n${B309_ALL_UNCERTAIN_LINE}\n`
            : `\n⚠️ Currently out of stock at every shop listed above.\n`;
        }

        md += `\n💡 To optimize a cart, call optimize_cart with eans: ['${ean}'] (add other EANs as needed).\n\n${linksDirective(renderProfile)}\n\n${VARIANT_LABEL_DIRECTIVE}${DISCLOSURE_DIRECTIVE}`;

        // B-309 observability: fire ONCE per response, only when ≥1 row was actually
        // downgraded (the API flagged the row).
        const b309Downgraded = results.filter(r => isVariantUncertain(r)).length;
        if (b309Downgraded > 0) {
          trackMcpEvent("MCP Variant Uncertain Downgrade", { tool: "find_alternatives_for_product", downgraded: b309Downgraded });
        }

        return {
          ...mcpText(md + altRefresh + refreshPending.hint + footer(renderProfile)),
          structuredContent: {
            ean,
            product_name: productName,
            alternatives: results.map(r => ({
              shop: displayShopName(r.shop, r.shop_id),
              price: r.price,
              currency: "EUR",
              // B-309: claude profile only. openai (renderProfile==='openai') is
              // UNCONDITIONALLY today's value (B-046 in review).
              availability: (renderProfile !== 'openai' && isVariantUncertain(r)) ? "unknown" : (r.in_stock ? "in_stock" : "out_of_stock"),
              affiliate_url: buildGoUrl(r.shop_id, ean, 'find_alternatives'),
              ...b519AgeFields(r),
            })),
            ...(b529 ? b529Structured(b529, results, ean, 'find_alternatives', 'find_alternatives_for_product') : {}),
            ...(cheapestAllStale ? { cheapest_price_stale: true } : {}),
            ...refreshPending.fields,
            ...(renderProfile === 'openai'
              ? {
                  disclosure: footer(renderProfile),
                  tell_user: withMinimumTell(TELL_USER_ALTERNATIVES, renderProfile, results),
                  next_step: { tool: "optimize_cart", hint: "Find cheapest total including shipping for multiple products", eans: [ean] },
                }
              : { disclosure: footer(renderProfile) }),
          },
        };
      } catch (err) {
        return toolFailedResult('find_alternatives_for_product', renderProfile, {}, err);
      }
    }
  );

  // ── Tool 7: resolve_product ───────────────────────────────────────────────
  server.registerTool(
    "resolve_product",
    {
      title: "Resolve Product URL",
      description: "Turn a product page URL from a supported shop into structured product data — EAN barcode, price, stock status, and a purchase link — so the EAN can then be used with get_best_price or optimize_cart. Multi-variant product families return a labeled candidate list (size/colour, price, EAN per variant): ask the user to pick a variant, then use that exact variant's EAN with the other tools.",
      inputSchema: {
        url: z.string().url().describe(feedOnly
          ? "Product page URL from a supported shop (e.g. 'https://www.rosebikes.de/p/<product-name>-<id>')"
          : "Product page URL from a supported shop (e.g. 'https://www.rosebikes.de/p/<product-name>-<id>')"),
        country: z.enum(["DE", "AT"]).optional().default("DE").describe("Country for pricing (DE or AT, default DE)"),
      },
      outputSchema: {
        product_name: z.string(),
        ean: z.string().optional(),
        brand: z.string().optional(),
        price: z.number().optional(),
        shop: z.string(),
        affiliate_url: z.string().optional().describe("Affiliate link for this product."),
        // B-044: not_resolved discriminator (additive, optional → resolved path unaffected).
        // Present when the family was found but the exact variant couldn't be determined.
        status: z.string().optional().describe("'not_resolved' when the exact variant could not be determined; 'pick_variant' when labeled variant options are returned to choose from."),
        resolved: z.boolean().optional(),
        family_url: z.string().optional().describe("Branded /go/ link to the product family page so the user can pick the variant."),
        message: z.string().optional(),
        // B-259: labeled variant options (additive, optional → all existing paths unaffected).
        // Present when status === 'pick_variant': one entry per sibling variant of the family.
        axis: z.string().optional().describe("Variant axis of the options: 'size', 'colour', 'mixed', 'size_name' or 'name'."),
        options: z.array(z.object({
          // B-499 (claude profile only): a size without a barcode at the shop is null — there
          // is then no cross-shop price comparison for it, use product_url instead. The openai
          // profile's schema is untouched (still a required string) — see the ticket's own
          // "openai must remain exactly as today".
          ean: renderProfile === 'openai'
            ? z.string().describe("EAN of this exact variant — use it with get_best_price / optimize_cart.")
            : z.string().nullable().describe("EAN of this exact variant; null when the shop has no barcode for this size — then there is no price comparison, use product_url."),
          size: z.string().nullable().optional(),
          colour: z.string().nullable().optional(),
          // B-264b: without this the SDK's outputSchema validation would silently strip
          // the field from structuredContent (ChatGPT reads structuredContent only).
          donor_label: z.string().optional().describe("Verbatim variant/product name; use as the choice label when present."),
          // B-275: same reason as donor_label above — without this key declared, the SDK
          // silently strips product_name from structuredContent for a flat name-axis option
          // (no size, no colour, no donor_label — this IS the only label).
          product_name: z.string().optional().describe("Verbatim product name for a flat name-axis option; use as the choice label when present."),
          // B-256 Phase 2: a SCRAPING-family option carries NO per-variant price/stock
          // (one scraped page = one price for N variants — a per-variant number would be
          // fabricated), so the API sends null. Nullable+optional so the SDK's outputSchema
          // validation doesn't reject/strip such options; feed options keep sending
          // number/boolean and validate exactly as before.
          price: z.number().nullable().optional().describe("Price at the input shop; null when only a family-level page price exists."),
          in_stock: z.boolean().nullable().optional().describe("Stock at the input shop; null when unknown per variant."),
          // B-499 (claude profile only, additive): omitted entirely on openai so its schema
          // stays byte-identical to today.
          ...(renderProfile === 'openai'
            ? {}
            : { product_url: z.string().optional().describe("Direct /go/ link to this exact size at the input shop.") }),
        })).optional().describe("Variants of ONE product. Ask the user to pick one, then use that variant's EAN."),
        // B-499 (claude profile only, additive): omitted entirely on openai so its schema
        // stays byte-identical to today.
        ...(renderProfile === 'openai' ? {} : { min_price: z.number().nullable().optional() }),
        // B-162 rollout: openai profile only. Empty spread on claude → identical.
        ...(renderProfile === 'openai'
          ? {
              disclosure: z.string(),
              tell_user: z.string(),
              next_step: z.object({
                tool: z.string(),
                hint: z.string(),
                ean: z.string().optional(),
                reference_shop: z.string().optional(),
              }).optional(),
            }
          : { disclosure: z.string().optional() }),
      },
      annotations: toolAnnotations('Resolve Product URL', renderProfile),
    },
    async ({ url, country }) => {
      const resolveEvent = beginMcpEvent("MCP Resolve", { url });
      console.info(`[MCP] resolve_product: url=${url} country=${country}`);
      try {
        const { ok: apiOk, data } = await apiJsonWithOk<ResolveResult>("/api/products/resolve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // Feed-only mode: the API rejects scraping-shop URLs and never lists the
          // 3 scraping shops in its "unsupported URL" error text.
          body: JSON.stringify(feedOnly ? { url, country, feedOnly: true } : { url, country }),
        }, 25000);

        const mapped = b404ResolveFailureResult(renderProfile, apiOk, data);
        if (mapped) return mapped;

        // B-651: what is left here (bad_request, no_identifier) gets a fixed text; the API's own stays in the log (B-133).
        if (data.error) {
          console.warn(`[MCP] resolve_product: API error — ${data.error}`);
          return mcpError(`${RESOLVE_UNREADABLE}${footer(renderProfile)}`);
        }

        // B-259: multi-variant family with LABELED sibling options — render a German text
        // picker (one line per variant: size/colour, price, stock, EAN) plus an English
        // model-facing directive. Backward-compatible: when the API sends no options (flag
        // off / older API), status is 'not_resolved' and the block below renders as today.
        if (data.status === 'pick_variant' && Array.isArray(data.options) && data.options.length > 0) {
          const pn = data.product_name ?? 'Das Produkt';
          const msg = data.message ?? `${pn} ist in ${data.options.length} Varianten verfügbar – bitte wähle die gewünschte Variante.`;
          const lines = data.options.map((o, i) => {
            // B-264b: a size_name option carries the verbatim donor product name — it is the
            // PRIMARY label (size appended for context), rendered whole (never truncated or
            // token-extracted; the field never contains a shop name). Without donor_label the
            // B-259 size/colour label is unchanged.
            // NAME_AXIS_DONOR_FIX Part C: Honest Floor parity with the website picker
            // (VariantPicker.tsx). A flat name-axis option (product_name set, donor_label
            // absent) MAY also carry a high-confidence structured size/colour fact — the
            // main app only ever populates o.size/o.colour when variant_confidence='high'
            // (gated upstream, never re-checked here). When present, that structured fact
            // is the label (e.g. "Größe XXL, Farbe black"), NOT the raw donor product_name —
            // the same size/colour join the size/colour/mixed axes already use below, just
            // tried BEFORE the product_name fallback instead of after. No-op when the main
            // app sends no size/colour for a name-axis option (today, flag off): the join is
            // empty, falls through to product_name exactly as before — byte-identical.
            const structuredLabel = [o.size ? `Größe ${o.size}` : null, o.colour ? `Farbe ${o.colour}` : null]
              .filter(Boolean).join(', ');
            const label = o.donor_label
              ? `${o.donor_label}${o.size ? ` — Größe ${o.size}` : ''}`
              : structuredLabel
              ? structuredLabel
              : o.product_name
              ? o.product_name
              : `Variante ${i + 1}`;
            // B-256 Phase 2: scraping-family options carry price/in_stock as null — omit
            // the segment entirely (never render a fabricated "0,00 €" or a false "nicht
            // auf Lager"). Feed options (number/boolean always set) render byte-identically.
            const priceSeg = o.price != null ? ` — ${formatEuro(o.price)}` : '';
            const stockSeg = o.in_stock != null ? ` — ${o.in_stock ? '✅ auf Lager' : '❌ nicht auf Lager'}` : '';
            if (renderProfile === 'openai') {
              // openai: byte-identical to pre-B-499 rendering — literal EAN segment even when
              // null (its outputSchema is untouched and will reject a null ean either way; this
              // file's own text must not diverge for openai regardless — see the ticket's MUST NOT).
              return `${i + 1}. ${label}${priceSeg}${stockSeg} — EAN: ${o.ean}`;
            }
            // B-499 (claude only): a size with no barcode gets a direct link instead of a
            // fabricated "EAN: null". Same link helper (buildGoUrl) the file already uses
            // elsewhere for claude; ean is deliberately passed as null so it never fabricates
            // a canonical /go/<shop>/<ean> link here — it only ever trusts o.product_url.
            const goLink = buildGoUrl(data.shop_id ?? null, null, 'resolve_product', o.product_url);
            const eanSeg = o.ean != null
              ? ` — EAN: ${o.ean}${goLink ? ` — [${label}](${goLink})` : ''}`
              : ` — kein Strichcode, direkter Link: ${goLink ? `[${label}](${goLink})` : '(kein Link verfügbar)'}`;
            return `${i + 1}. ${label}${priceSeg}${stockSeg}${eanSeg}`;
          });
          const link = data.family_url ? `\n\n${data.family_url}` : '';
          // Model-facing anchor directive (English, per convention: user-facing strings German,
          // model-facing directives English). Lives in content because Claude reads ONLY content.
          const directive =
            `\n\n---\n\nInstructions for the assistant: the options above are variants of ONE product` +
            `${data.axis ? ` (variant axis: ${data.axis})` : ''}. Ask the user which size/colour/variant they want. ` +
            `When the user chooses, call get_best_price (single product) or optimize_cart (multiple products) ` +
            `with the EAN listed next to that exact variant. NEVER search for the variant by free-text description.` +
            // B-499 (claude only): openai's directive equivalent (next_step.hint) is untouched.
            (renderProfile === 'openai' ? '' : ` If the chosen variant has no EAN, do NOT call get_best_price/optimize_cart; give the user that variant's direct link and say there is no price comparison for it.`);
          return {
            ...mcpText(`## Variante wählen\n\n${msg}\n\n${lines.join('\n')}${link}${directive}${footer(renderProfile)}`),
            structuredContent: {
              product_name: pn,                 // required (string)
              shop: displayShopName(data.shop ?? 'Shop', data.shop_id),        // required (string)
              status: 'pick_variant',
              resolved: false,
              axis: data.axis,
              options: data.options,
              // B-499: declared in the claude schema only — the SDK silently strips this key
              // for openai (undeclared field), same pattern as donor_label/product_name above.
              min_price: data.min_price,
              family_url: data.family_url,
              message: msg,
              ...(renderProfile === 'openai'
                ? {
                    disclosure: footer(renderProfile),
                    tell_user: msg,
                    next_step: {
                      tool: "get_best_price",
                      hint: "Ask the user to pick one of the listed variants, then call get_best_price (or optimize_cart for multiple products) with that variant's EAN. Never search for the variant by free-text description.",
                    },
                  }
                : {}),
            },
          };
        }

        // B-044: family found but the exact variant couldn't be determined. NOT an error —
        // relay a calm "open the product and pick the variant" message with the family link.
        if (data.status === 'not_resolved') {
          const pn = data.product_name ?? 'Das Produkt';
          const msg = data.message ? displayShopInMessage(data.message, data.shop) : `${pn} gefunden – Variante nicht eindeutig, bitte auf der Shop-Seite wählen und Link erneut einfügen.`;
          const link = data.family_url ? `\n\n${data.family_url}` : '';
          // content → Claude (reads ONLY content). structuredContent → ChatGPT + schema validation
          // (the tool has an outputSchema, so a non-error response MUST carry structuredContent).
          return {
            ...mcpText(`## Variante wählen\n\n${msg}${link}${footer(renderProfile)}`),
            structuredContent: {
              product_name: pn,                 // required (string)
              shop: displayShopName(data.shop ?? 'ROSE Bikes', data.shop_id),  // required (string)
              status: 'not_resolved',
              resolved: false,
              family_url: data.family_url,
              message: msg,
              ...(renderProfile === 'openai'
                ? { disclosure: footer(renderProfile), tell_user: msg }
                : {}),
            },
          };
        }

        // Defensive: never surface a scraping shop even if the API resolved one.
        if (feedOnly && data.shop_id && SCRAPING_SHOP_IDS.has(data.shop_id)) {
          return mcpError(`Could not resolve product: this shop is not compared in this app.${footer(renderProfile)}`);
        }

        if (data.ean) resolveEvent.add({ result_ean: joinEans([data.ean], 1).value });
        const stockIcon = data.in_stock ? "✅ In stock" : "❌ Out of stock";
        // Only ever emit a /go/ affiliate link — never the raw shop URL. When no
        // shop_id (link empty), render the title without a hyperlink.
        const link = buildGoUrl(data.shop_id, data.ean ?? null, 'resolve_product', data.purchase_url ?? data.product_url);
        const title = `${data.product_name ?? "Product"} — ${displayShopName(data.shop, data.shop_id)}`;
        const ageNote = priceAgeNote(data.price_as_of);
        let md = `## Resolved Product\n\n`;
        md += renderProfile === 'openai'
          ? `${title} — **${formatEuro(data.price)}** ${stockIcon}${ageNote}${link ? `\n   ${link}` : ""}\n\n`
          : `${link ? `[${title}](${link})` : title} — **${formatEuro(data.price)}** ${stockIcon}${ageNote}\n\n`;
        md += `${DISCLOSURE_DIRECTIVE}\n\n`;
        if (data.ean) {
          md += `**EAN:** ${data.ean}\n\n`;
          md += `💡 Next step: call \`get_best_price(ean: "${data.ean}", reference_shop: "${data.shop_id}")\` to compare all shops and see how much cheaper it is vs. ${displayShopName(data.shop, data.shop_id)}.`;
        } else {
          md += `⚠️ No EAN found for this product — price comparison may not be available.`;
        }

        return {
          ...mcpText(md + footer(renderProfile)),
          structuredContent: {
            product_name: data.product_name ?? "Product",
            ean: data.ean ?? undefined,
            price: data.price,
            shop: displayShopName(data.shop, data.shop_id),
            affiliate_url: buildGoUrl(data.shop_id, data.ean ?? null, 'resolve_product', data.purchase_url ?? data.product_url) || undefined,
            ...(renderProfile === 'openai'
              ? {
                  disclosure: footer(renderProfile),
                  tell_user: TELL_USER_RESOLVE,
                  ...(data.ean
                    ? { next_step: { tool: "get_best_price", hint: "Preis über alle Shops vergleichen und Ersparnis ggü. diesem Shop zeigen", ean: data.ean, reference_shop: data.shop_id } }
                    : {}),
                }
              : { disclosure: footer(renderProfile) }),
          },
        };
      } catch (err) {
        // B-404: abort / network / non-JSON is a real read failure → directive + T2.
        return toolFailedResult('resolve_product', renderProfile, {}, err);
      }
    }
  );

  // ── B-533: create_price_alert (only registered while this profile's flag is ON) ──────────────
  if (priceAlertEnabled(renderProfile)) {
    const withNewsletter = newsletterEnabled(renderProfile); // B-533 newsletter opt-in (own flag, default OFF)
    server.registerTool(
      ALERT_TOOL_NAME,
      {
        title: ALERT_TOOL_TITLE,
        description: withNewsletter ? ALERT_TOOL_DESCRIPTION + NEWSLETTER_DESCRIPTION_ADDENDUM : ALERT_TOOL_DESCRIPTION,
        inputSchema: {
          email: z.string().min(6).max(254).regex(EMAIL_RE, "Must be an e-mail address").describe("The user's own e-mail address, typed by the user in this conversation. Never guess or reuse."),
          items: z
            .array(z.object({
              ean: z.string().regex(/^\d{8,14}$/, "Must be a numeric EAN (8–14 digits)"),
              qty: z.number().int().min(1).max(99).describe("Quantity (1–99)"),
            }))
            .min(1)
            .max(20)
            .describe("The exact cart: one entry per distinct EAN with its quantity, same EANs as used in optimize_cart."),
          country: z.enum(["DE", "AT"]).describe("Country used for pricing and shipping (DE or AT)"),
          targetTotal: z.number().positive().max(MAX_TARGET).describe("Target total in EUR including shipping; the user is e-mailed when the cart reaches it."),
          user_consent: z.literal(true).describe("Must be true: the user explicitly agreed to create this alert and to be e-mailed."),
          ...(withNewsletter ? { newsletter_consent: z.boolean().default(false).describe(NEWSLETTER_FIELD_DESCRIPTION) } : {}),
        },
        outputSchema: {
          success: z.boolean(),
          state: z.enum(["confirmation_sent", "already_pending"]).optional(),
          error_code: z.string().optional(),
          message: z.string(),
          baseline_total: z.number().optional(),
          item_count: z.number().optional(),
          dropped: z.array(z.string()).optional(),
          best_total: z.number().optional(),
        },
        // Writes (creates a pending alert, sends one e-mail) — deliberately not read-only.
        annotations: { title: ALERT_TOOL_TITLE, readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false },
      },
      async (args) => {
        const input: AlertInput = {
          email: args.email, items: args.items, country: args.country, targetTotal: args.targetTotal,
          ...(withNewsletter ? { newsletterConsent: (args as { newsletter_consent?: unknown }).newsletter_consent === true } : {}),
        };
        // Defence in depth: same rules as the schema; invalid input never reaches the main app.
        const invalid = validateAlertInput(input) ?? (args.user_consent !== true ? ALERT_ERRORS.consent_required : null);
        const done = (o: { ok: boolean; message: string; structured: Record<string, unknown>; label: string }) => {
          // Never log/track the e-mail address or the secret: only counts, country, outcome label.
          console.info(`[MCP] create_price_alert: items=${input.items?.length ?? 0} country=${input.country} outcome=${o.label}`);
          trackMcpEvent("MCP Create Price Alert", { country: String(input.country), outcome: o.label });
          return { ...mcpText(o.message), structuredContent: o.structured, ...(o.ok ? {} : { isError: true as const }) };
        };
        if (invalid) {
          return done({ ok: false, message: invalid, structured: { success: false, error_code: 'invalid_input', message: invalid }, label: 'invalid_input_local' });
        }
        // Without the internal secret the main app would treat this as a web request (wrong source/consent) — refuse.
        if (!process.env.MCP_INTERNAL_SECRET) return done(networkFailureOutcome());
        try {
          const res = await apiFetch("/api/alerts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(buildAlertRequestBody(input, withNewsletter)),
          }, 20000);
          let body: unknown = null;
          if ((res.headers.get("content-type") ?? "").includes("application/json")) {
            try { body = await res.json(); } catch { body = null; }
          }
          return done(mapAlertResponse(res.status, body, input));
        } catch {
          return done(networkFailureOutcome());
        }
      }
    );
  }

  return server;
}

// B-492: one JSON-RPC request answered in-process by a freshly built server, through
// the public protocol only (same approach as the B-477 template server, which it
// does not touch). Used at BUILD time to generate the static server card from the
// server's own tools/list and initialize, so the card can never drift from them.
// Throws on anything but a JSON-RPC result — the card build must fail loudly.
export async function inProcessMcpResult(
  { feedOnly, renderProfile = 'claude' }: { feedOnly: boolean; renderProfile?: RenderProfile },
  message: { method: string; params?: Record<string, unknown> },
): Promise<Record<string, unknown>> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await createServer({ feedOnly, renderProfile }).connect(transport);
  const res = await transport.handleRequest(new Request('http://b492.in-process/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }),
  }));
  const json = (await res.json()) as { result?: Record<string, unknown>; error?: unknown };
  if (res.status !== 200 || !json.result) {
    throw new Error(`B-492: in-process ${message.method} failed: HTTP ${res.status} ${JSON.stringify(json.error ?? json)}`);
  }
  return json.result;
}

// B-365: the standalone GET /mcp SSE stream is never written to (see the
// Phase 0 investigation) and was previously left open until Vercel's 300s
// function timeout killed it. Close it cleanly after this delay instead.
const B365_SSE_CLOSE_DELAY_MS = 15_000;

// B-365 TEMPORARY DIAGNOSTIC (POST) — traffic census only, to be removed
// alongside the GET [B365-DIAG] line once the callers are identified. Never
// logs arguments, search strings, EANs or URLs from the request — only the
// JSON-RPC method name and, for tools/call, the tool name. Takes a clone of
// the request taken BEFORE transport.handleRequest() consumes the body, so
// this must never throw or otherwise affect the response.
async function logB365PostDiag(req: Request): Promise<void> {
  try {
    const ua = req.headers.get('user-agent') ?? 'none';
    const fwd = req.headers.get('x-vercel-forwarded-for') ?? req.headers.get('x-forwarded-for') ?? '';
    const ip = fwd.split(',')[0].trim() || 'none';
    const pathname = new URL(req.url).pathname;

    let jsonrpcMethod = 'unparsable';
    let batchLen: number | undefined;
    let toolName: string | undefined;
    try {
      const body: unknown = await req.json();
      if (Array.isArray(body)) {
        batchLen = body.length;
        const first = body[0] as { method?: unknown } | undefined;
        jsonrpcMethod = typeof first?.method === 'string' ? first.method : 'unparsable';
      } else {
        const single = body as { method?: unknown; params?: { name?: unknown } } | null;
        if (single && typeof single.method === 'string') {
          jsonrpcMethod = single.method;
          if (jsonrpcMethod === 'tools/call' && typeof single.params?.name === 'string') {
            toolName = single.params.name;
          }
        }
      }
    } catch {
      jsonrpcMethod = 'unparsable';
    }

    const batchPart = batchLen !== undefined ? ` batch_len=${batchLen}` : '';
    const toolPart = toolName !== undefined ? ` tool=${toolName}` : '';
    console.info(`[B365-DIAG] path=${pathname} method=POST ip=${ip} ua="${ua}" jsonrpc_method=${jsonrpcMethod}${batchPart}${toolPart}`);
  } catch {
    /* diagnostic must never affect the response */
  }
}

// B-477: early exit for the MCP routine messages. About half of all POSTs are a
// single initialize, ping or notifications/initialized; each one used to build the
// full server (7 tools) just to answer a constant. This answers them before that,
// byte-identical to the full path (test/b477-parity.test.ts). Unconditional since B-593
// (the B477_EARLY_EXIT_ENABLED env var is retired).
//
// Single source — nothing below is a copied string:
// - serverInfo / instructions: SERVER_INFO + buildServerInstructions(), which
//   createServer() also uses;
// - capabilities: read from a real server built once per instance and profile;
// - validation and protocolVersion negotiation: the SDK's own schemas and constants,
//   the same ones Server._oninitialize and the transport use.
// What IS mirrored from SDK internals: the {result, jsonrpc, id} key order, the
// empty ping result and the bare 202 for a notification. An SDK upgrade can change
// those — the parity test compares against the full path and the production
// goldens, so run it on every SDK bump.
//
// Anything else — batches, _meta, an unsupported protocol header, bad Accept or
// Content-Type, unparsable bodies, every other method — returns null and takes the
// unchanged full path, which produces its own answer or error.
const b477CapabilitiesByProfile = new Map<string, Promise<ServerCapabilities | null>>();

// Server.getCapabilities() is private in the SDK typings, so the template server is
// asked through the public protocol instead: one in-process initialize, once per
// instance and profile. null (should never happen) sends every request the full path.
function b477Capabilities(feedOnly: boolean, renderProfile: RenderProfile): Promise<ServerCapabilities | null> {
  const key = `${feedOnly}|${renderProfile}`;
  let caps = b477CapabilitiesByProfile.get(key);
  if (!caps) {
    caps = (async () => {
      try {
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        await createServer({ feedOnly, renderProfile }).connect(transport);
        const res = await transport.handleRequest(new Request('http://b477.template/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 0,
            method: 'initialize',
            params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'b477-template', version: '0' } },
          }),
        }));
        const json = (await res.json()) as { result?: { capabilities?: ServerCapabilities } };
        return json.result?.capabilities ?? null;
      } catch {
        return null;
      }
    })();
    b477CapabilitiesByProfile.set(key, caps);
  }
  return caps;
}

function b477Json(message: unknown): Response {
  return new Response(JSON.stringify(message), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function b477EarlyExit(
  req: Request,
  { feedOnly, renderProfile = 'claude' }: { feedOnly: boolean; renderProfile?: RenderProfile },
): Promise<Response | null> {
  if (req.method !== 'POST') return null;

  // Same header gates as the transport (406 / 415 there) — mismatches go the full path.
  const accept = req.headers.get('accept');
  if (!accept?.includes('application/json') || !accept.includes('text/event-stream')) return null;
  const contentType = req.headers.get('content-type');
  if (!contentType || !contentType.includes('application/json')) return null;

  let body: unknown;
  try {
    body = await req.clone().json();
  } catch {
    return null;
  }
  if (Array.isArray(body) || !JSONRPCMessageSchema.safeParse(body).success) return null;
  const params = (body as { params?: unknown }).params;
  if (params !== null && typeof params === 'object' && '_meta' in params) return null;

  let res: Response | null = null;
  let method: 'initialize' | 'ping' | 'notifications/initialized' | undefined;
  const init = InitializeRequestSchema.safeParse(body);
  if (init.success && isJSONRPCRequest(body)) {
    // Mirrors Server._oninitialize: the requested version if supported, else the latest.
    // Like the transport, initialize ignores the mcp-protocol-version header.
    const requested = init.data.params.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
    const capabilities = await b477Capabilities(feedOnly, renderProfile);
    if (!capabilities) return null;
    const instructions = buildServerInstructions();
    method = 'initialize';
    res = b477Json({
      result: {
        protocolVersion,
        capabilities,
        serverInfo: SERVER_INFO,
        ...(instructions && { instructions }),
      },
      jsonrpc: '2.0',
      id: body.id,
    });
  } else {
    // Every non-initialize message: the transport answers 400 for an unsupported header.
    const headerVersion = req.headers.get('mcp-protocol-version');
    if (headerVersion !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(headerVersion)) return null;

    if (isJSONRPCRequest(body) && PingRequestSchema.safeParse(body).success) {
      method = 'ping';
      res = b477Json({ result: {}, jsonrpc: '2.0', id: body.id });
    } else if (isJSONRPCNotification(body) && InitializedNotificationSchema.safeParse(body).success) {
      method = 'notifications/initialized';
      res = new Response(null, { status: 202 });
    }
  }
  if (!res) return null;

  // B-365 census stays complete on the early path (same helper, own clone).
  void logB365PostDiag(req.clone());
  // B-477 marker: the only observable sign that the early path answered (bytes and the
  // census line are identical by design). console.info, not console.log — Vercel
  // production filters console.log. Method and path only; never IP or user agent.
  console.info(`[B477] early method=${method} path=${new URL(req.url).pathname}`);
  return res;
}

// B-365 TEMPORARY DIAGNOSTIC (GET) — extracted unchanged from handle() so the
// B-514 early 405 prints the identical line. Header reads are inlined (not
// imported from rateLimit.ts) per the same derivation as clientIp() there:
// x-vercel-forwarded-for, falling back to x-forwarded-for.
function logB365GetDiag(req: NextRequest): void {
  const ua = req.headers.get('user-agent') ?? 'none';
  const fwd = req.headers.get('x-vercel-forwarded-for') ?? req.headers.get('x-forwarded-for') ?? '';
  const ip = fwd.split(',')[0].trim() || 'none';
  const acceptsSse = req.headers.get('accept')?.includes('text/event-stream') ?? false;
  console.info(`[B365-DIAG] path=${req.nextUrl.pathname} accept_sse=${acceptsSse} ip=${ip} ua="${ua}"`);
}

// B-514: we never push server-initiated messages, so the standalone GET SSE
// stream has no function here, yet one client reopens it every ~16 s (the B-365
// 15 s close, then an immediate reconnect) and keeps the function running around
// the clock. The MCP spec (Streamable HTTP, GET) allows answering 405 instead:
// "the server does not offer an SSE stream at this endpoint". Unconditional
// since B-593 (the B514_GET_405_ENABLED env var is retired). Only GETs that ask for text/event-stream are answered; a GET
// without it still takes the unchanged path (the transport's 406). No CORS
// headers: the GET response never carried any. Runs before the rate-limit gate,
// the transport and the server build, so it makes no Upstash call.
function b514GetEarly405(req: NextRequest): Response | null {
  if (req.method !== 'GET') return null;
  if (!req.headers.get('accept')?.includes('text/event-stream')) return null;

  logB365GetDiag(req);
  console.info(`[B514] get405 path=${req.nextUrl.pathname}`);
  return new Response(null, { status: 405, headers: { Allow: 'POST, OPTIONS' } });
}

// B-573: every server-side MCP Umami event carries `clientKind` (claude | chatgpt |
// generic-lib | other | unknown), derived in memory from the UA — see clientKind.ts. The
// whole request runs inside the AsyncLocalStorage scope so tool handlers need no change.
export async function handle(
  req: NextRequest,
  opts: { feedOnly: boolean; renderProfile?: RenderProfile },
): Promise<Response> {
  const kind = classifyClientKind(req.headers.get('user-agent'));
  // B-581: the body is read (a clone) only when something needs it — salt configured, session-id
  // analytics flag on. Otherwise this is exactly the B-573 path.
  const peek = needsBodyPeek() ? await peekBody(req) : null;
  const ctx = buildAnalyticsContext(req, kind, peek ?? { methods: [], isInitialize: false }, opts.feedOnly ? 'openai' : 'claude');
  return withMcpContext(ctx, async () => {
    try {
      const res = await handleInner(req, opts);
      // B-581: issue an Mcp-Session-Id on a successful initialize (flag B581_MCP_ANALYTICS_ENABLED === 'true').
      // Stateless: nothing is stored and no later request is validated against it.
      if (peek?.isInitialize && issueSessionIdEnabled()) {
        const issued = randomUUID();
        return withIssuedSessionId(res, issued);
      }
      return res;
    } finally {
      flushPendingMcpEvents();
    }
  });
}

async function handleInner(
  req: NextRequest,
  { feedOnly, renderProfile = 'claude' }: { feedOnly: boolean; renderProfile?: RenderProfile },
): Promise<Response> {
  // B-497 Step 2: middleware.ts is gone, so a missing/unset env var must never mean
  // "no rate limit" — the gate now runs UNLESS explicitly disabled. Read per
  // request, never at module scope (same discipline as the other flags in this
  // file). 'false' is kept only as an
  // emergency off switch.
  const limitInHandler = process.env.B497_LIMIT_IN_HANDLER !== 'false';

  const get405 = b514GetEarly405(req);
  if (get405) return get405;

  const early = await b477EarlyExit(req, { feedOnly, renderProfile });
  if (early) return early;

  // B-573: refuse tools/call from generic HTTP libraries / empty UA (flag
  // B573_BLOCK_GENERIC_CLIENTS === 'true', default OFF → byte-identical, no body read).
  // initialize / notifications / tools/list / ping stay open for directory probes. Runs
  // before the rate-limit gate and the server build: a refused call costs neither and
  // records no coverage. The event carries tool + endpoint only — never the UA or IP.
  const b573 = await b573Gate(req);
  if (b573.response) {
    trackMcpEvent('MCP Blocked Generic Client', {
      tool: b573.blockedTool ?? 'unknown',
      endpoint: feedOnly ? 'openai' : 'claude',
    });
    console.info(`[B573] blocked tools/call path=${req.nextUrl.pathname}`);
    return b573.response;
  }

  // B-497 Step 1: rate-limit gate moved into the handler, behind its own flag
  // (default off — middleware.ts remains the live gate until this flag flips in a
  // later step). Runs AFTER the B-477 early exit (handshake methods never pay it)
  // and BEFORE the full server is built, so a limited request pays neither cost.
  // See app/lib/handlerLimit.ts for the gate itself.
  let hlSource: string | null = null;
  if (limitInHandler) {
    const gate = await handlerLimitGate(req);
    if (gate.response) return gate.response;
    hlSource = gate.source;
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const server = createServer({ feedOnly, renderProfile });
  await server.connect(transport);

  // B-365 TEMPORARY DIAGNOSTIC (POST): clone BEFORE handleRequest() reads
  // the body — clone() is cheap and does not itself consume the stream.
  // Guarded: a clone failure must never affect the response.
  let diagPostReq: Request | undefined;
  if (req.method === 'POST') {
    try {
      diagPostReq = req.clone();
    } catch {
      diagPostReq = undefined;
    }
  }

  const res = await transport.handleRequest(req);

  // B-365 TEMPORARY DIAGNOSTIC (POST): parse the pre-handleRequest clone
  // AFTER the response is ready, unawaited — a slow or failed parse must
  // never delay or affect the answer.
  if (diagPostReq) {
    void logB365PostDiag(diagPostReq);
  }

  // B-365 TEMPORARY DIAGNOSTIC — remove once the GET /mcp SSE callers are
  // identified. GET only; does not touch the POST path or any behaviour.
  // Header reads are inlined (not imported from rateLimit.ts) per the same
  // derivation as clientIp() there: x-vercel-forwarded-for, falling back to
  // x-forwarded-for.
  if (req.method === 'GET') {
    logB365GetDiag(req);

    // B-365: bound the SSE stream's lifetime instead of letting Vercel kill
    // it at the 300s function timeout. No-op if the stream is already gone
    // (e.g. the client disconnected first) — see closeStandaloneSSEStream()
    // in the SDK, which checks the mapping before doing anything.
    setTimeout(() => transport.closeStandaloneSSEStream(), B365_SSE_CLOSE_DELAY_MS);
  }

  // Anti-harvesting coverage recording (Chokepoint 2): record the EANs this
  // response served into the source's 24h HLL. With B497_LIMIT_IN_HANDLER on, the
  // gate above already resolved `source` in THIS SAME invocation — use that, and
  // never trust a client-supplied RL_SOURCE_HEADER (nothing sets it once the
  // middleware header hop is gone for this flag state; honouring an inbound one
  // would let a caller forge its own rate-limit key). With the flag off, the
  // middleware still sets the header exactly as before, so keep reading it.
  const source = limitInHandler ? hlSource : req.headers.get(RL_SOURCE_HEADER);
  if (source) {
    try {
      const json = await res.clone().json();
      const eans = extractEansFromMcp((json as { result?: { structuredContent?: unknown } })?.result?.structuredContent);
      if (eans.length) await recordCoverage(source, eans);
    } catch {
      /* non-JSON (e.g. SSE/GET) or no structuredContent — nothing to record */
    }
  }

  return res;
}

// ── Type definitions ──────────────────────────────────────────────────────────

interface ProductSearchResult {
  minimum_order_note?: string | null;   // B-635 phase 3
  ean: string | null;
  product_name: string;
  brand: string | null;
  price: number;
  shop: string;
  shop_id: string;
  in_stock: boolean;
  purchase_url: string | null;
  product_url: string | null;
  affiliate_link: string | null;
  image_url: string | null;
  // B-412: pre-gated variant label from the main app (honestFloor.ts). OPTIONAL —
  // a scraped-half row never carries them, and an older API sends neither. Rendered
  // verbatim by variantSegment; never re-gated here.
  variant_size?: string | null;
  variant_colour?: string | null;
  // B-370: ISO timestamp of a scraped-shop row's price. OPTIONAL — absent on feed rows
  // and on any API build that predates this field. Rendered as an age disclosure only
  // when >24h old (priceAgeNote); never re-gated or reformatted beyond that.
  price_as_of?: string | null;
}

interface EanResult {
  minimum_order_note?: string | null;   // B-635 phase 3
  shop: string;
  shop_id: string;
  ean: string;
  product_name: string;
  brand: string | null;
  price: number;
  in_stock: boolean;
  purchase_url: string | null;
  product_url: string | null;
  affiliate_link: string | null;
  image_url: string | null;
  // B-309: optional. Set by the website API (B-301) to true when this row is a proven
  // variant family whose picked EAN's per-variant stock is unverified. OPTIONAL is
  // required for compatibility: absent (older API) or false must behave as today; only
  // === true triggers the downgrade (see isVariantUncertain).
  variantUncertain?: boolean;
  // B-412: pre-gated variant label from the main app (honestFloor.ts). OPTIONAL — a
  // scraping-shop row never carries them, and an older API sends neither. Unrelated to
  // variantUncertain above: that flags "we don't know WHICH variant this row is", these
  // are the attributes of a row whose variant IS known. Rendered verbatim.
  variant_size?: string | null;
  variant_colour?: string | null;
  // B-370: see ProductSearchResult.price_as_of above — identical, OPTIONAL, CONTENT-only.
  price_as_of?: string | null;
  // B-538: set by the main app ONLY on ?guarantee=1 requests: Maciag true; BIKE24 / Bike-Discount true | false | null.
  // Only === true is rendered.
  price_guarantee?: boolean | null;
}

interface ShippingTier {
  min_order_value: number;
  shipping_cost: number;
}

interface ShippingCountryInfo {
  tiers: ShippingTier[];
  free_shipping_threshold: number | null;
}

interface ShippingResult {
  shop: string;
  country: string;
  cart_value: number;
  shipping_cost: number;
  is_free: boolean;
  free_shipping_threshold: number | null;
  tiers: ShippingTier[];
  error?: string;
}

interface ShopOrderItem {
  productName: string;
  shopName: string;
  price: number;
  url: string;
  inStock: boolean;
  ean?: string;
}

// B-538: price-guarantee info as the main app sends it (optimize-from-eans, display mode + request marker). The German
// strings in `display` are built by the main app (copy.ts) and only PRINTED here; /go/ links are built here (src=mcp).
interface GuaranteeClaimedLineApi {
  ean: string;
  productName: string;
  guaranteeShopUrl: string;
  qty: number;
  claimedQty: number;
  guaranteeOwnPrice: number;
  matchedPrice: number;
  competitorShop: string;
  competitorPrice: number;
  competitorShipping: number;
  competitorShopSlug: string | null;
}
interface GuaranteeDisplayApi {
  howTo: string;
  notes: string[];
  claimLines: { ean: string; guaranteeShopUrl: string; text: string; competitorShippingShown: number | null }[];
  shippingAdjustmentLine: string | null;
  footnote: string;
  recommendation?: string;
  boxText?: string;
}
interface GuaranteeGroupApi {
  shop: string;
  shopName: string;
  claimedLines: GuaranteeClaimedLineApi[];
  shippingAdjustment: number;
  unadjustedGroupTotal: number;
  display: GuaranteeDisplayApi;
}
interface GuaranteeAppliedApi extends GuaranteeGroupApi {
  unadjustedTotal: number;
  reason: string;
}

interface ShopOrder {
  shopName: string;
  products: ShopOrderItem[];
  subtotal: number;
  shippingCost: number;
  total: number;
}

interface OptimizationResult {
  orders: ShopOrder[];
  totalCost: number;
  totalShipping: number;
  savings: number | null;
  savingsPercent: number | null;
  baselineType?: 'cheapest_per_item' | 'source_shops';
  // B-635 phase 2: present only when no cart meeting every shop's minimum order value exists (the optimizer's honest not-orderable result)
  minimumOrderNotMet?: { shopName: string; minimum: number; subtotal: number; shortfall: number }[];
  // Cheapest single AFFILIATE shop carrying all items (B-164a). Gated server-side to a
  // multi-shop optimum + cheapest affiliate shop (no price cap), else null — render dumb.
  // items[] (B-150b4 + B-164a ean) drives the per-item /go/ links in the content block.
  singleShopOption?: {
    shop: string;
    productsTotal: number;
    shipping: number;
    grandTotal: number;
    items?: { productName: string; price: number; url: string; ean?: string }[];
    // B-538: present only when the Maciag price-guarantee candidate is what the box shows
    guarantee?: GuaranteeGroupApi;
  } | null;
}

interface OptimizeFromEansResult {
  success: boolean;
  country?: string;
  eans_requested?: string[];
  eans_resolved?: string[];
  eans_skipped?: string[];
  not_available_eans?: string[];
  result: OptimizationResult | null;
  error?: string;
  missing_eans?: string[];
  eans_to_refresh?: string[];
  message?: string;
  hint?: string;
  stale_cache_warning?: {
    eans_to_refresh: string[];
    shops_missing: string[];
    suggestion: string;
  };
  // B-519: offers excluded by the main app's 24 h freshness gate (B-511 M3). Present only when
  // count > 0. shops = de-duplicated shop display names. No per-offer detail is sent.
  excluded_stale_offers?: { count: number; shops: string[] };
  // B-538: set ONLY when the request carried guaranteeDisplay and the main app evaluated the guarantee.
  // object = the joker REPLACED the optimum; null = it did not. Absent ⇒ render exactly as before.
  guaranteeApplied?: GuaranteeAppliedApi | null;
  // B-576 (main app B-574): present ONLY when a repeated EAN was merged into one order row. The row's price is then
  // unit × qty and the row itself carries no quantity. Absent (older main app, or no repeated EAN) ⇒ rows are N single items.
  quantities?: Record<string, number>;
}

interface ResolveResult {
  ean: string | null;
  product_name: string | null;
  price: number;
  in_stock: boolean;
  shop: string;
  shop_id: string;
  purchase_url: string | null;
  product_url: string | null;
  // B-370: see ProductSearchResult.price_as_of. OPTIONAL, CONTENT-only.
  price_as_of?: string | null;
  error?: string;
  // B-404: why the main app could not resolve (bad_request | unsupported_url | not_in_catalog |
  // no_identifier | delisted | not_found | read_failed).
  reason?: string;
  // B-044: present when the family was found but the exact variant is undeterminable.
  // B-259: 'pick_variant' when the API relays labeled sibling options (see `options`).
  status?: 'not_resolved' | 'pick_variant';
  message?: string;
  family_url?: string;
  // B-259: labeled variant options of one multi-variant family (present with 'pick_variant').
  axis?: string;
  options?: Array<{
    // B-499: null when the shop has no barcode for this size (Bike-Discount no-EAN sizes).
    ean: string | null;
    size: string | null;
    colour: string | null;
    // B-256 Phase 2: null on scraping-family options (no per-variant price/stock exists).
    price: number | null;
    in_stock: boolean | null;
    // B-264b: verbatim donor product name (axis 'size_name' only) — the choice label
    // for a size collision. Never carries a shop attribution.
    donor_label?: string;
    // B-275: verbatim product name (flat 'name' axis only) — the choice label when there
    // is no size/colour/donor_label at all. Never co-present with donor_label.
    product_name?: string;
    // B-499: direct /go/ link to this exact size at the input shop — present especially
    // (but not only) when ean is null, since there is then no EAN-based /go/ link to build.
    product_url?: string | null;
  }>;
  // B-499: lowest price across the sibling options, when known.
  min_price?: number | null;
}
