# B-585 / B-582 / B-588 — Phase 1 notes (investigation only, no code change)

Base: origin/main 0da406e. All line numbers: app/lib/mcpServer.ts unless stated.

## Layout
- api/    raw main-app API payloads captured 2026-12-06 (read-only GET, bikefuchs.com). *_bcpending.json and search_magicmary_SYNTHETIC.json are SYNTHETIC (edited / hand-built).
- before/ real output of the UNMODIFIED handler for those payloads (render.ts), content + structured.
- after/  PROPOSED output, produced by text substitution on before/ (not by code). Hand-composed, for A/B only.
- render.ts.txt  harness, stored as .txt so the Next/TS build never compiles it (it imports an absolute path on the author's machine; copy it to a .ts file, fix the import, then run: node --import tsx render.ts <api.json> <ean|query> <tool> <claude|openai> <outprefix>).

## Findings
1. Warm directive: for any current API (shop_states present) b529Prepare() is non-null, so line 1137-1139 uses
   b529RefreshInstruction() (l.510-516) on BOTH profiles; the legacy WARMING_REFRESH_DIRECTIVE (l.66) only runs when
   shop_states is absent AND !feedOnly. CLAUDE.md ("gated off on openai") is outdated for the b529 path.
   Fires when pending_shops (API: [[ean]]/route.ts:208-214) has >=1 name that survives the profile filter (l.528:
   scraping names hidden on openai). On openai only feed shops count -> in practice bike-components (feed shop with
   scraper fallback, "warming" when its scrape is in flight). That is why EAN 4026495880756 showed it on /mcp/openai (by design, not a bug).
2. Root cause of B-585: instruction text (l.511-513) says "Some shops" without naming them; content block never lists
   pending names (pending shops are in no state line); structuredContent has pending_shops + refresh_required on BOTH
   profiles already (b529Structured l.585-598) but the instruction inside carries no names either. The model fills the
   gap from the adjacent "Nicht gefunden bei" line.
3. B-582 signals: search API row (main app search/route.ts:131-143) = ean, product_name, brand, price, shop, in_stock,
   urls, variant_size, variant_colour (feed rows, high confidence only; never on scraped rows). NO variant_master_key,
   no family id, no width field. Stub renders variant label in content only (variantSegment l.259); structuredContent
   results (l.1037-1047) drop it. ChatGPT clamp to 8 results (l.995) and TELL_USER_SEARCH ("offer next_steps as a choice")
   don't ask for comparison.
4. B-588 hook: get_best_price has none. alert_offer exists only in optimize_cart (l.1330, 1657-1667; priceAlert.ts
   buildAlertOffer/alertOfferContent) behind B533_ALERT_MCP_ENABLED / B533_ALERT_OPENAI_ENABLED. create_price_alert's
   own description (priceAlert.ts:187) requires "offer only after a successful optimize_cart" -> hint must route via optimize_cart.

## Proposed texts (model-facing English; German only where marked "verbatim, German")
### B-585 (get_best_price; also find_alternatives_for_product uses the same helper -> same change)
Content, new line after "Nicht gefunden bei" (verbatim, German):  `Preis noch ausstehend bei: <names>`
Instruction (replaces b529RefreshInstruction body, content + structuredContent.refresh_required.instruction; openai also appended to tell_user):
> Only <names> has/have not answered yet (pending). Every shop in the "Nicht gefunden bei" line (openai: not_found_shops) was checked and does not carry this EAN — treat that line as final and never describe any shop on it as slow, unanswered or unchecked. You MUST call <tool> again with the same EAN in about 25 seconds BEFORE you answer the user, and base your answer on that second result. Do this refresh only ONCE — if <names> is still pending after it, present the best result you have and say only that the price at <names> could not be confirmed right now.
Names = displayShopName() of the already-filtered pending list (so openai never names a scraping shop). No reason for pending is given.
### B-582 (search_product, both endpoints; shown when results contain >=2 distinct EANs)
See after/claude_search_magicmary_SYNTHETIC_B582.content.txt ("VARIANT CHECK"). Content: before PRESENT_LIST_DIRECTIVE.
structuredContent: claude -> appended to next_steps[0].hint (declared string); openai -> appended to tell_user. No schema change.
Deliberately no stub-side name parsing in v1 (see risks).
### B-588 (get_best_price; only if the profile's create_price_alert flag is ON)
See "Conditional hint (B-588)" in after/*.content.txt. Content: after the Cart Optimization block; structuredContent:
appended to next_step.hint (claude+openai) and to tell_user (openai). Routes via optimize_cart(eans:[ean]) -> existing alert_offer. No offer payload built here.

## Flags (default OFF, read at call time, === 'true', separate per endpoint like B-533)
B585_PENDING_NAMED_MCP / B585_PENDING_NAMED_OPENAI
B582_VARIANT_CHECK_MCP / B582_VARIANT_CHECK_OPENAI
B588_ALERT_HINT_MCP / B588_ALERT_HINT_OPENAI  (additionally requires priceAlertEnabled(profile))
Flag OFF => byte-identical content, structuredContent and tools/list.

## tools/list impact
Byte-identical: tool descriptions, inputSchema and outputSchema unchanged (all texts go into already-declared string
fields: refresh_required.instruction, next_step.hint, next_steps[].hint, tell_user). b477-parity hashes stay valid.

## Constraint check
- content AND structuredContent: yes for all three (fields above). B-468: for get_best_price/find_alternatives, claude
  structuredContent already carries refresh_required today (shared b529Structured); search_product claude carries
  hint inside next_steps (the only declared free-text field there).
- Stateless: yes. "Same EAN again" is inferred by the model from the conversation; hint says so.
- IP hygiene: only shop names, no reason for pending. Existing test asserts no scrap/feed/cache/warming/railway words — new texts keep that ("pending" only).
- Warm refresh unchanged (still MUST call once after ~25 s).

## Risks / open questions
- B-588 usage pattern (~535 calls, same 5 EANs hourly, no clicks) looks like a scheduled script/poller, not a model reading hints; the text can't fix that. Rate limit / B-581 uid is the real lever.
- B-582: a text-only directive depends on the model complying; a server-side signal (family key / width) would need the main-app API (out of scope, not changed). Optional v2: stub-side per-row annotation "Breite im Namen: nicht angegeben" via regex on product_name — needs CTO ok (matching-methodology / IP question).
- search_product structuredContent omits variant_size/colour; exposing them needs an outputSchema change (tools/list changes) — not proposed.
- openai pending naming only ever shows bike-components/feed shops, by design.
- Variant directive length adds tokens to every multi-EAN search; A/B should measure call count (ChatGPT 3 vs Claude 9).
