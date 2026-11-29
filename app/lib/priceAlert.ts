// B-533 Stage 2b: price alert ("Preisalarm") via MCP.
//
// Pure helpers for the create_price_alert tool: flags, input validation, request body,
// result/error mapping, offer hint. Nothing here touches the network or the MCP server —
// mcpServer.ts registers the tool and injects the POST. Everything is behind two flags
// (read per request, exactly "true", default OFF): OFF = the stub is byte-identical to
// before (7 tools, no new output fields).
//
// B-133: messages are built from structured fields only — never from API free text.
// Privacy: the e-mail address and MCP_INTERNAL_SECRET are never logged or tracked.

export type AlertProfile = 'claude' | 'openai';

/** Separate switches so Claude (/mcp) can go first and ChatGPT (/mcp/openai) later. */
export const ALERT_FLAG_CLAUDE = 'B533_ALERT_MCP_ENABLED';
export const ALERT_FLAG_OPENAI = 'B533_ALERT_OPENAI_ENABLED';

export function priceAlertEnabled(profile: AlertProfile): boolean {
  return process.env[profile === 'openai' ? ALERT_FLAG_OPENAI : ALERT_FLAG_CLAUDE] === 'true';
}

/** B-533 newsletter opt-in (default OFF, exactly 'true'). Only effective where create_price_alert itself is enabled. */
export const NEWSLETTER_FLAG = 'B533_NEWSLETTER_MCP_ENABLED';
export function newsletterEnabled(profile: AlertProfile): boolean {
  return priceAlertEnabled(profile) && process.env[NEWSLETTER_FLAG] === 'true';
}

export const ALERT_TOOL_NAME = 'create_price_alert';

// ── input ────────────────────────────────────────────────────────────────────────────────────
export const EAN_RE = /^\d{8,14}$/;
// Pragmatic shape check only (the main app validates again and the double opt-in proves ownership).
export const EMAIL_RE = /^[^\s@<>()\[\]\\,;:"]+@[^\s@<>()\[\]\\,;:"]+\.[^\s@<>()\[\]\\,;:"]{2,}$/;
export const MAX_TARGET = 100000;

export interface AlertInput {
  email: string;
  items: Array<{ ean: string; qty: number }>;
  country: 'DE' | 'AT';
  targetTotal: number;
  /** Only set when the newsletter flag is ON; true only if the user agreed to the separate question. */
  newsletterConsent?: boolean;
}

/** null = valid; otherwise a neutral German sentence (no input echoed back). */
export function validateAlertInput(i: { [K in keyof AlertInput]?: unknown }): string | null {
  const email = typeof i.email === 'string' ? i.email.trim() : '';
  if (email.length < 6 || email.length > 254 || !EMAIL_RE.test(email)) return ERROR_MESSAGES.invalid_email;
  if (!Array.isArray(i.items) || i.items.length < 1 || i.items.length > 20) return ERROR_MESSAGES.invalid_cart;
  for (const it of i.items as Array<{ ean?: unknown; qty?: unknown } | null>) {
    if (!it || typeof it.ean !== 'string' || !EAN_RE.test(it.ean)) return ERROR_MESSAGES.invalid_cart;
    if (typeof it.qty !== 'number' || !Number.isInteger(it.qty) || it.qty < 1 || it.qty > 99) return ERROR_MESSAGES.invalid_cart;
  }
  if (i.country !== 'DE' && i.country !== 'AT') return ERROR_MESSAGES.invalid_cart;
  const t = i.targetTotal;
  if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t > MAX_TARGET) return ERROR_MESSAGES.invalid_target;
  return null;
}

/** Exactly the body the main app expects (consent is only true because the tool contract requires explicit agreement). */
export function buildAlertRequestBody(i: AlertInput, withNewsletter = false) {
  return {
    ...(withNewsletter ? { newsletterConsent: i.newsletterConsent === true } : {}),
    email: i.email.trim(),
    items: i.items.map(it => ({ ean: it.ean, qty: it.qty })),
    country: i.country,
    targetTotal: i.targetTotal,
    consent: true as const,
  };
}

// ── German texts ─────────────────────────────────────────────────────────────────────────────
export const ERROR_MESSAGES = {
  invalid_email: 'Diese E-Mail-Adresse scheint nicht gültig zu sein. Bitte prüf sie und nenn mir die Adresse noch einmal.',
  invalid_cart: 'Der Warenkorb für den Preisalarm ist ungültig. Bitte optimiere den Warenkorb noch einmal, dann versuchen wir es erneut.',
  invalid_target: 'Der Wunschpreis ist ungültig. Bitte nenn mir einen Betrag in Euro, der größer als 0 ist.',
  consent_required: 'Ohne deine ausdrückliche Zustimmung kann ich keinen Preisalarm anlegen.',
  no_offers: 'Für diesen Warenkorb liegen gerade keine Angebote vor, deshalb kann ich keinen Preisalarm anlegen.',
  too_many_alerts: 'Für diese E-Mail-Adresse bestehen bereits die maximal möglichen aktiven Preisalarme. Bitte beende zuerst einen bestehenden Alarm.',
  rate_limited: 'Es wurden gerade zu viele Preisalarme angefragt. Bitte versuch es später noch einmal.',
  limiter_unavailable: 'Der Preisalarm ist gerade nicht verfügbar. Bitte versuch es später noch einmal.',
  mail_failed: 'Die Bestätigungsmail konnte nicht versendet werden, der Preisalarm wurde daher nicht angelegt. Bitte prüf die Adresse und versuch es später noch einmal.',
  internal: 'Beim Anlegen des Preisalarms ist ein Fehler aufgetreten. Bitte versuch es später noch einmal.',
  /** Fallback for 401 (bad secret), unknown codes, non-JSON bodies, timeouts: deliberately not revealing. */
  unavailable: 'Der Preisalarm ist gerade nicht verfügbar. Bitte versuch es später noch einmal.',
} as const;

const KNOWN_CODES = new Set<string>([
  'invalid_email', 'invalid_cart', 'invalid_target', 'consent_required', 'no_offers',
  'too_many_alerts', 'rate_limited', 'limiter_unavailable', 'mail_failed', 'internal',
]);

// German number without currency sign: 89,90 / 1.249,00
function deNumber(n: number): string {
  return new Intl.NumberFormat('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
}

export function targetTooHighMessage(bestTotal: unknown): string {
  if (typeof bestTotal === 'number' && Number.isFinite(bestTotal) && bestTotal > 0) {
    return `Dein Wunschpreis liegt nicht unter dem aktuell besten Gesamtpreis von ${deNumber(bestTotal)} € (inkl. Versand). Bitte wähl einen niedrigeren Wunschpreis, damit ein Alarm Sinn ergibt.`;
  }
  return 'Dein Wunschpreis liegt nicht unter dem aktuell besten Gesamtpreis. Bitte wähl einen niedrigeren Wunschpreis, damit ein Alarm Sinn ergibt.';
}

export function successMessage(
  state: 'confirmation_sent' | 'already_pending', email: string, targetTotal: number, dropped: string[], newsletter = false,
): string {
  const retention = `(Wunschpreis ${deNumber(targetTotal)} €, läuft 90 Tage). Die E-Mail-Adresse ist nur dafür gespeichert und wird spätestens 30 Tage nach Ablauf oder Abmeldung gelöscht.`;
  // already_pending: `targetTotal` here is the STORED target of the existing pending alert (not the one just requested).
  const head = state === 'already_pending'
    ? `Für diesen Warenkorb wartet bereits eine Bestätigungsmail an ${email}. Es gilt der Wunschpreis aus deiner ersten Anfrage: ${deNumber(targetTotal)} €. Erst nach dem Klick in der E-Mail ist der Preisalarm aktiv (läuft 90 Tage). Die E-Mail-Adresse ist nur dafür gespeichert und wird spätestens 30 Tage nach Ablauf oder Abmeldung gelöscht.`
    : newsletter
      ? `Fast geschafft: Wir haben eine Bestätigungsmail an ${email} geschickt. Erst nach dem Klick darin ist der Preisalarm aktiv (Wunschpreis ${deNumber(targetTotal)} €, läuft 90 Tage). ${NEWSLETTER_CONFIRM_SENTENCE_DE} Für den Preisalarm speichern wir deine Adresse höchstens bis 30 Tage nach Ablauf oder Abmeldung, für die Neuigkeiten bis du sie abbestellst.`
      : `Fast geschafft: Wir haben eine Bestätigungsmail an ${email} geschickt. Erst nach dem Klick darin ist der Preisalarm aktiv ${retention}`;
  return dropped.length
    ? `${head} Nicht im Alarm enthalten (aktuell nicht verfügbar): ${dropped.join(', ')}.`
    : head;
}

export const NEWSLETTER_CONFIRM_SENTENCE_DE = 'Mit dem Klick bestätigst du auch die Neuigkeiten von Bikefuchs.';

// ── result mapping ───────────────────────────────────────────────────────────────────────────
export interface AlertOutcome {
  ok: boolean;
  /** user-facing German text */
  message: string;
  /** structured result for structuredContent (always set; never contains e-mail or secret) */
  structured: {
    success: boolean;
    state?: 'confirmation_sent' | 'already_pending';
    error_code?: string;
    message: string;
    baseline_total?: number;
    item_count?: number;
    dropped?: string[];
    best_total?: number;
  };
  /** for tracking/logging only: state or error code, never PII */
  label: string;
}

/** Maps the main app's HTTP response (status + parsed JSON, or null for non-JSON) to an outcome. */
export function mapAlertResponse(status: number, body: unknown, input: AlertInput): AlertOutcome {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (status === 200 && b.success === true && (b.state === 'confirmation_sent' || b.state === 'already_pending')) {
    const dropped = Array.isArray(b.dropped)
      ? b.dropped.filter((d): d is string => typeof d === 'string').map(d => d.slice(0, 120)).slice(0, 20)
      : [];
    // Stored target from the main app when present; fall back to the requested one so deploy order does not matter.
    const stored = typeof b.targetTotal === 'number' && Number.isFinite(b.targetTotal) && b.targetTotal > 0 ? b.targetTotal : null;
    const targetTotal = stored ?? input.targetTotal;
    // Newsletter wording only for a fresh confirmation e-mail with explicit opt-in (never for already_pending).
    const message = successMessage(b.state, input.email.trim(), targetTotal, dropped, input.newsletterConsent === true && b.state === 'confirmation_sent');
    return {
      ok: true, message, label: b.state,
      structured: {
        success: true, state: b.state, message,
        ...(typeof b.baselineTotal === 'number' ? { baseline_total: b.baselineTotal } : {}),
        ...(typeof b.itemCount === 'number' ? { item_count: b.itemCount } : {}),
        ...(dropped.length ? { dropped } : {}),
      },
    };
  }
  // 401 = bad internal secret: never expose, treat as unavailable.
  const code = status !== 401 && typeof b.error === 'string' && KNOWN_CODES.has(b.error) ? b.error : null;
  if (code === 'target_too_high' || (status === 422 && b.error === 'target_too_high')) {
    const best = typeof b.bestTotal === 'number' && Number.isFinite(b.bestTotal) ? b.bestTotal : undefined;
    const message = targetTooHighMessage(best);
    return { ok: false, message, label: 'target_too_high', structured: { success: false, error_code: 'target_too_high', message, ...(best !== undefined ? { best_total: best } : {}) } };
  }
  if (code) {
    const message = ERROR_MESSAGES[code as keyof typeof ERROR_MESSAGES];
    return { ok: false, message, label: code, structured: { success: false, error_code: code, message } };
  }
  const message = ERROR_MESSAGES.unavailable;
  return { ok: false, message, label: `http_${status}`, structured: { success: false, error_code: 'unavailable', message } };
}

export function networkFailureOutcome(): AlertOutcome {
  const message = ERROR_MESSAGES.unavailable;
  return { ok: false, message, label: 'network', structured: { success: false, error_code: 'unavailable', message } };
}

// ── tool description (model-facing, English) ─────────────────────────────────────────────────
export const ALERT_TOOL_TITLE = 'Preisalarm stellen';

export const ALERT_TOOL_DESCRIPTION =
  "Create a free price alert (Preisalarm) for the exact cart that was just optimized: the user is e-mailed when the cart's best total INCLUDING shipping reaches their target price. " +
  "Rules: (1) Call this tool ONLY after the user explicitly asked for a price alert (or explicitly accepted your offer of one) AND typed their own e-mail address in this conversation. Never infer, reuse (e.g. from memory, profile or earlier chats) or invent an address, and never create alerts for third parties. " +
  "(2) Offer an alert only after a successful optimize_cart, at most ONCE per conversation, and only as an offer — never create one unprompted. Ask for the e-mail address and the target total in EUR (incl. shipping). " +
  "(3) Pass the same EANs (one entry per distinct EAN, with its quantity) and country that were used in optimize_cart; only items with one exact EAN belong in it. " +
  "(4) The alert only becomes active after the user clicks the confirmation e-mail we send; tell the user this. " +
  "Relay the returned German message to the user; if the target is too high, suggest a lower target based on the best total in the message.";

/** Appended to the tool description only while B533_NEWSLETTER_MCP_ENABLED is ON. */
export const NEWSLETTER_DESCRIPTION_ADDENDUM =
  " Bikefuchs news (Bikefuchs-Neuigkeiten): when you offer the alert, present THREE equal points in the same message: (a) the user's e-mail address, (b) the target total incl. shipping, and (c) the news question as a clear yes/no — \"Darf Bikefuchs dir gelegentlich Neuigkeiten per E-Mail schicken?\" — not as a footnote and not marked optional. " +
  "Give ready-made answer forms in German so both decisions fit in one reply, e.g. \"ja, beides – 75 €, name@…\" or \"nur Preisalarm – 75 €, name@…\". " +
  "Set newsletter_consent true ONLY if the user's reply explicitly refers to the news (e.g. \"beides\", \"Neuigkeiten ja\"); a bare \"ja\", or a reply with only price and e-mail, means false. " +
  "Never ask a follow-up just to get the news answer. The alert is created regardless of the news answer. " +
  "Say \"Neuigkeiten\", never \"Newsletter\", and do not promise deals, content or frequency. When the result message says nothing about news, do not add any statement about news or consent either.";
export const NEWSLETTER_FIELD_DESCRIPTION =
  "Optional. Set true ONLY if the user's reply explicitly agrees to receiving Bikefuchs news (Bikefuchs-Neuigkeiten) by e-mail, e.g. \"beides\" or \"Neuigkeiten ja\". A bare \"ja\", a reply with only e-mail and target, or no mention of news → false. Never infer it from the price-alert consent. Default false.";

// ── offer hint after optimize_cart ───────────────────────────────────────────────────────────
export const ALERT_OFFER_TEXT_DE =
  'Soll ich dir einen kostenlosen Preisalarm stellen? Dann bekommst du eine E-Mail, sobald dieser Warenkorb inkl. Versand deinen Wunschpreis erreicht. Dafür bräuchte ich deine E-Mail-Adresse und deinen Wunschpreis. Du bestätigst den Alarm danach noch per Klick in einer E-Mail.';

/** Offer text while B533_NEWSLETTER_MCP_ENABLED is ON (B-577): e-mail, target and the news question are three equal points; ready-made answer forms fit both decisions in one reply. */
export const ALERT_OFFER_TEXT_NEWSLETTER_DE =
  'Soll ich dir einen kostenlosen Preisalarm stellen? Dann schicken wir dir eine E-Mail, sobald dieser Warenkorb inkl. Versand deinen Wunschpreis erreicht. Dafür brauche ich drei Angaben: 1. deine E-Mail-Adresse, 2. deinen Wunschpreis inkl. Versand, 3. deine Antwort auf die Frage: Darf Bikefuchs dir gelegentlich Neuigkeiten per E-Mail schicken? (ja oder nein, jederzeit abbestellbar). Du kannst alles in einer Antwort geben, z. B. „ja, beides – 75 €, name@example.com“ oder „nur Preisalarm – 75 €, name@example.com“. Du bestätigst danach per Klick in einer E-Mail.';

/** Appended to the offer directive only while the news flag is ON (content + structuredContent, B-468 pattern). */
export const NEWS_OFFER_DIRECTIVE =
  ' News consent (Bikefuchs-Neuigkeiten): present the e-mail address, the target total and the news yes/no question as three equal points in one message, using the answer forms from offer_text; say "Neuigkeiten", never "Newsletter"; set newsletter_consent true only if the reply explicitly refers to the news (a bare "ja" or only price + e-mail = false); never ask a follow-up just to get the news answer; do not promise deals, content or frequency; never tell the user they "did not consent" to news.';

/** Same encoding as the main app's /warenkorb link (B-532 cartLink): qty omitted when 1. bikefuchs.com, not www (B-417). */
export const ALERT_LINK_BASE = 'https://bikefuchs.com/preisalarm';
export function alertLink(items: Array<{ ean: string; qty: number }>, country: 'DE' | 'AT'): string {
  return `${ALERT_LINK_BASE}?c=${country}&i=${items.map(it => (it.qty > 1 ? `${it.ean}x${it.qty}` : it.ean)).join(',')}`;
}

/** Tool-agnostic: correct whether or not the client's tool list already contains create_price_alert. */
export function alertOfferDirective(link: string): string {
  return `Optional follow-up (offer at most ONCE per conversation, only as an offer, after presenting the result): offer the user a free price alert for this exact cart, using the German offer_text (paraphrase allowed). If the ${ALERT_TOOL_NAME} tool is available, offer it as described: only if the user replies with their own e-mail address and a target total in EUR incl. shipping AND explicitly agrees, call ${ALERT_TOOL_NAME} with the items/country given here; never guess or reuse an e-mail address and never create alerts for third parties; tell the user they must confirm via the e-mail before the alert is active. Otherwise give the user this link: ${link}`;
}

export interface AlertOffer {
  tool: typeof ALERT_TOOL_NAME;
  directive: string;
  offer_text: string;
  items: Array<{ ean: string; qty: number }>;
  country: 'DE' | 'AT';
  current_total: number;
  link: string;
}

export function buildAlertOffer(eans: string[], country: 'DE' | 'AT', currentTotal: number, withNewsletter = false): AlertOffer {
  const counts = new Map<string, number>();
  for (const e of eans) counts.set(e, Math.min(99, (counts.get(e) ?? 0) + 1));
  const items = [...counts].map(([ean, qty]) => ({ ean, qty }));
  const link = alertLink(items, country);
  return {
    tool: ALERT_TOOL_NAME,
    directive: alertOfferDirective(link) + (withNewsletter ? NEWS_OFFER_DIRECTIVE : ''),
    offer_text: withNewsletter ? ALERT_OFFER_TEXT_NEWSLETTER_DE : ALERT_OFFER_TEXT_DE,
    items,
    country,
    current_total: Math.round(currentTotal * 100) / 100,
    link,
  };
}

/** Text appended to the optimize_cart content block (same facts as the structured field). */
export function alertOfferContent(o: AlertOffer): string {
  return `\n\n🔔 ${o.directive}\noffer_text: "${o.offer_text}"\nitems: ${JSON.stringify(o.items)} · country: ${o.country} · current best total incl. shipping: ${deNumber(o.current_total)} €`;
}
