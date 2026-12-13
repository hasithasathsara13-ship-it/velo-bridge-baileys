/**
 * Safe 24/7 Follow-Up Engine running natively inside velo-bridge-baileys.
 *
 * Anti-Ban & WhatsApp Protection:
 * - Runs ONLY during daytime business hours (9:00 AM - 8:00 PM Sri Lanka time).
 * - Only sends to customers who messaged within the last 72h (WhatsApp-safe window).
 * - Never messages customers who already ordered or received a reminder in the last 3 days.
 * - Prioritizes the best 30 highest-intent leads per day per business.
 * - Follow-up wait timing selectable: 4 hours, 6 hours, or 12 hours.
 * - Uses session.queueProactive() which spaces messages with 20s-60s randomized jitter,
 *   simulates human typing presence, and limits to max 15 messages/hour per number.
 */

import { getSupabase } from "../lib/supabase.js";
import { getSession } from "../lib/sessionManager.js";
import { AB } from "../lib/antiBan.js";
import { matchProductInText, findDiscussedProduct } from "../lib/productMatch.js";
import {
  deriveCustomerProductInterestFromThread,
  productKey,
  type PersistedProductInterest,
} from "../lib/productInterest.js";

export type FollowUpProduct = {
  id?: string | null;
  shop_id?: string | null;
  name: string;
  price?: number | null;
  price_variants?: Array<{
    label: string;
    price: number;
    image_url?: string | null;
    is_unlimited_stock?: boolean | null;
    stock_count?: number | null;
  }> | null;
  description?: string | null;
  images?: unknown;
  image_url?: unknown;
  is_active?: boolean | null;
  is_unlimited_stock?: boolean | null;
  stock_count?: number | null;
};

type CronRichMediaSettings = {
  followup_media_mode: "text_only" | "fixed_product" | "smart_ai";
  followup_fixed_product_id: string | null;
  followup_cross_sell_enabled: boolean;
  followup_excluded_product_ids: string[];
};

function parseCronRichMediaSettings(row: Record<string, unknown>): CronRichMediaSettings {
  let tmplFallback: Record<string, unknown> | null = null;
  if (typeof row.delivery_message_template === "string") {
    const raw = row.delivery_message_template.trim();
    if (raw.startsWith("{") && raw.endsWith("}")) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          tmplFallback = parsed as Record<string, unknown>;
        }
      } catch {
        /* ignore malformed JSON */
      }
    }
  }
  const rawMode = String(row.followup_media_mode ?? tmplFallback?.followup_media_mode ?? "text_only")
    .trim()
    .toLowerCase();
  const mode: CronRichMediaSettings["followup_media_mode"] =
    rawMode === "smart_ai" || rawMode === "smart"
      ? "smart_ai"
      : rawMode === "fixed_product" || rawMode === "fixed"
        ? "fixed_product"
        : "text_only";
  const fixedId = String(row.followup_fixed_product_id ?? tmplFallback?.followup_fixed_product_id ?? "").trim() || null;
  const rawCrossSell =
    row.followup_cross_sell_enabled !== undefined && row.followup_cross_sell_enabled !== null
      ? row.followup_cross_sell_enabled
      : tmplFallback?.followup_cross_sell_enabled;
  const rawExcl = row.followup_excluded_product_ids ?? tmplFallback?.followup_excluded_product_ids;
  const excluded = Array.isArray(rawExcl)
    ? rawExcl.map((v) => String(v ?? "").trim()).filter(Boolean)
    : [];
  return {
    followup_media_mode: mode,
    followup_fixed_product_id: fixedId,
    followup_cross_sell_enabled: rawCrossSell === undefined || rawCrossSell === null ? true : Boolean(rawCrossSell),
    followup_excluded_product_ids: excluded,
  };
}

function extractHeroImageUrl(product?: FollowUpProduct | null): string | null {
  if (!product) return null;
  const valid = (v: unknown): v is string => typeof v === "string" && /^https?:\/\/\S+$/i.test(v.trim());
  if (Array.isArray(product.images)) {
    for (const entry of product.images) {
      if (valid(entry)) return entry.trim();
      if (entry && typeof entry === "object" && valid((entry as { url?: unknown }).url)) {
        return String((entry as { url: string }).url).trim();
      }
    }
  }
  if (valid(product.image_url)) return product.image_url.trim();
  if (Array.isArray(product.price_variants)) {
    for (const v of product.price_variants) {
      if (valid(v?.image_url)) return v.image_url.trim();
    }
  }
  return null;
}

export type Topic = "price" | "photos" | "size" | "colour" | "delivery" | "availability" | "details";
export type FollowUpLanguage = "si" | "ta" | "singlish" | "en";

const GREETING_ONLY = /^(?:hi+|hey+|hello+|helloo+|yo|good\s*(?:morning|afternoon|evening|day)|hi there|hey there|assalamu\s*alaikum|salam|vanakkam|ayubowan|ආයුබෝවන්|හලෝ|வணக்கம்|ok(?:ay)?|thanks?|thank you|ow|ඔව්|hari|හරි)$/iu;

const INTEREST = new RegExp(
  "\\b(?:price|prices|cost|how much|kiyada|kiyadha|kiyd|mila|gana|ganan|rate|photos?|pics?|pictures?|images?|sizes?|colou?rs?|stock|available|availability|thiyan\\w*|tiyan\\w*|thiyenawa\\w*|details?|info|ingredients?|wistara\\w*|wisthara\\w*|visthara\\w*|mokakda|monawada|hodama|best|suit\\w*|recommend\\w*|deliver\\w*|cod|ewanna\\w*|pennanna|balanna|show|send|want|need|buy|ganna|ona|oni|order\\w*|evlo|evvalavu|irukka|venum)\\b|[?？]|මිල|ගාන|කීයද|තියෙනවද|තියනවද|ඇතුයිද|පෙන්නන්න|බලන්න|විස්තර|දැනගැනීමට|අවශ්‍යයි|හදන|සකස්|භාවිතා|ගුණ|ප්‍රතිඵල|ඕන|ඕනේ|ෆොටෝ|ඇණවුම්|விலை|எவ்வளவு|வேணும்|படம்",
  "iu",
);

const TOPIC_PATTERNS: Array<[Topic, RegExp]> = [
  ["price", /\b(?:price|prices|cost|how much|kiyada|kiyadha|kiyd|mila|gana|ganan|rate|evlo|evvalavu)\b|මිල|ගාන|කීයද|விலை|எவ்வளவு/iu],
  ["photos", /\b(?:photos?|pics?|pictures?|images?|pennanna|balanna|show)\b|ෆොටෝ|පෙන්නන්න|බලන්න|படம்/iu],
  ["size", /\b(?:sizes?|big|small|large|medium|fit)\b|ප්‍රමාණ|සයිස්/iu],
  ["colour", /\b(?:colou?rs?|shade)\b|පාට|වර්ණ|நிறம்/iu],
  ["delivery", /\b(?:deliver\w*|courier|shipping|cod)\b|ඩිලිවරි/iu],
  ["availability", /\b(?:stock|available|availability|thiyan\w*|tiyan\w*|thiyenawa\w*|irukka)\b|තියනවද|තියෙනවද|ඇතුයිද/iu],
  ["details", /\b(?:details?|info|ingredients?|material|fabric|suit\w*|hodama|best|recommend\w*|wistara\w*|wisthara\w*|visthara\w*|benefits?|how to use|sakas|hadana)\b|විස්තර|දැනගැනීමට|හදන|සකස්|භාවිතා|ගුණ|ප්‍රතිඵල/iu],
];

const STALE_WINDOW_MS = 72 * 3_600_000; // > 72h -> WhatsApp spam risk
const FOLLOWUP_COOLDOWN_MS = 3 * 24 * 3_600_000; // 3 days
const BUYING_TOPICS = new Set<Topic>(["price", "size", "colour", "delivery", "availability"]);
const ORDER_CREATED_MARKER = /^\[ORDER_CREATED\]/i;
const SYS_ORDERED = "sys-ordered";
const SYS_PRODUCT_ASKED = "sys-product-asked";
const SYS_CANCELLED = "sys-cancelled";
const NON_SELLABLE_SHOWCASE_NAME = /^(?:size\s*chart|poster|banner|flyer|catalogue|catalog|menu|greeting|price\s*list|delivery\s*chart|customer\s*feedback|feedback|reviews?)$/i;

/** True for non-sellable reference images (e.g. "poster", "size chart") that must never be pitched as orders. */
export function isNonSellableShowcaseItem(p: FollowUpProduct): boolean {
  const cleanName = displayName(p);
  if (!NON_SELLABLE_SHOWCASE_NAME.test(cleanName)) return false;
  const basePrice = Number(p.price ?? 0);
  const hasVariantPrice = Array.isArray(p.price_variants) && p.price_variants.some((v) => Number(v?.price) > 0);
  return !(Number.isFinite(basePrice) && basePrice > 0) && !hasVariantPrice;
}

/** Build common WhatsApp / Sri Lankan stored phone variants for order matching. */
export function buildPhoneVariants(phone: string): string[] {
  const raw = String(phone || "").trim();
  const out = new Set<string>();
  if (raw) out.add(raw);
  const withoutJid = raw.replace(/@.*/g, "").trim();
  if (withoutJid) out.add(withoutJid);
  const digits = withoutJid.replace(/\D/g, "");
  if (digits) {
    out.add(digits);
    out.add(`+${digits}`);
    if (digits.startsWith("94") && digits.length === 11) {
      out.add(`0${digits.slice(2)}`);
    } else if (digits.startsWith("0") && digits.length === 10) {
      const intl = `94${digits.slice(1)}`;
      out.add(intl);
      out.add(`+${intl}`);
    }
  }
  return Array.from(out).filter(Boolean);
}

/**
 * Count unique customers contacted by follow-ups today so a Smart + Custom pair
 * (2 message rows to the same phone) counts as 1 customer, allowing up to 30 unique
 * customers per day.
 */
export function countUniqueFollowUpCustomers(
  rows: Array<{ phone_number?: string | null }>,
): number {
  const unique = new Set<string>();
  for (const row of rows) {
    const raw = String(row?.phone_number ?? "").trim();
    if (!raw) continue;
    const withoutJid = raw.replace(/@.*/g, "").trim();
    const digits = withoutJid.replace(/\D/g, "");
    const key =
      digits.startsWith("0") && digits.length === 10
        ? `94${digits.slice(1)}`
        : digits || withoutJid.toLowerCase();
    if (key) unique.add(key);
  }
  return unique.size;
}

/** Ensure Ordered supersedes Product Asked inside comma-separated chat_label_ids. */
export function applyOrderedLabelString(rawLabels: string | null | undefined): string {
  const current = String(rawLabels || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const next = current.filter((id) => id !== SYS_PRODUCT_ASKED && id !== SYS_ORDERED);
  next.push(SYS_ORDERED);
  return next.join(",");
}

export type CronMessageRow = {
  id?: string | null;
  role: string;
  content: string | null;
  created_at: string;
  metadata?: Record<string, unknown> | null;
};
export type CronOrderRow = { id?: string; status?: string | null; created_at?: string | null };

export type CandidateEvalResult =
  | {
      eligible: false;
      reason: "no_chat" | "stale" | "quiet" | "recent_followup" | "ordered" | "no_interest" | "declined" | "admin_replied";
      clearReminder: boolean;
      ensureOrderedLabel?: boolean;
    }
  | {
      eligible: true;
      matchedProduct: FollowUpProduct | null;
      topics: Topic[];
      language: FollowUpLanguage;
      isCheckoutStage: boolean;
      score: number;
      lastCustomerAt: number;
    };

/**
 * Pure follow-up eligibility evaluator shared by cron execution and tests.
 * Strictly blocks any customer with an active/recent order, declined offer,
 * or no new post-order product inquiry, and resolves product strictly from
 * verified CUSTOMER expressions.
 */
export function evaluateFollowUpCandidate(args: {
  msgsNewestFirst: CronMessageRow[];
  ordersNewestFirst: CronOrderRow[];
  products: FollowUpProduct[];
  quietWindowMs: number;
  reminderKind?: string | null;
  chatLabelIds?: string | null;
  shopId?: string | null;
  lastFollowupSentAt?: string | null;
  persistedInterests?: PersistedProductInterest[];
  now?: number;
}): CandidateEvalResult {
  const {
    msgsNewestFirst,
    ordersNewestFirst,
    products,
    quietWindowMs,
    reminderKind,
    chatLabelIds,
    shopId,
    lastFollowupSentAt,
    persistedInterests = [],
  } = args;
  const now = args.now ?? Date.now();

  // Strict label gate: follow-ups ONLY go to contacts tagged with "Product Asked"
  // and NEVER to contacts tagged "Ordered" or "Cancelled".
  if (chatLabelIds !== undefined) {
    const labelSet = new Set(
      String(chatLabelIds || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    if (labelSet.has(SYS_ORDERED) || labelSet.has(SYS_CANCELLED)) {
      return { eligible: false, reason: "ordered", clearReminder: true };
    }
    if (!labelSet.has(SYS_PRODUCT_ASKED)) {
      return { eligible: false, reason: "no_interest", clearReminder: true };
    }
  }

  const allActiveProducts = products.filter(
    (p) => Boolean(p?.name) && p.is_active !== false && (!shopId || !p.shop_id || p.shop_id === shopId),
  );
  const sellableProducts = allActiveProducts.filter((p) => !isNonSellableShowcaseItem(p));
  const activeProducts = sellableProducts.length > 0 ? sellableProducts : allActiveProducts;
  if (!msgsNewestFirst.length) {
    return { eligible: false, reason: "no_chat", clearReminder: true };
  }

  let lastCustomerAt: number | null = null;
  let lastAdminAt: number | null = null;
  let lastFollowUpAt: number | null =
    lastFollowupSentAt && Number.isFinite(Date.parse(lastFollowupSentAt)) ? Date.parse(lastFollowupSentAt) : null;
  let lastOrderMarkerAt: number | null = null;

  for (const m of msgsNewestFirst) {
    const at = Date.parse(m.created_at);
    if (!Number.isFinite(at)) continue;
    const isCustomer = m.role === "user";
    const isAdmin = m.role === "admin";
    const content = String(m.content ?? "").trim();
    const isMetaReminder = Boolean(m.metadata && m.metadata.is_followup_reminder === true);

    if (isAdmin) {
      if (lastAdminAt === null || at > lastAdminAt) lastAdminAt = at;
      continue;
    }
    if (!isCustomer && (isMetaReminder || /^\[(?:interest|checkout|custom) reminder\]/i.test(content))) {
      if (lastFollowUpAt === null || at > lastFollowUpAt) lastFollowUpAt = at;
    }
    if (!isCustomer && ORDER_CREATED_MARKER.test(content)) {
      if (lastOrderMarkerAt === null || at > lastOrderMarkerAt) lastOrderMarkerAt = at;
    }
    if (isCustomer && (lastCustomerAt === null || at > lastCustomerAt)) {
      lastCustomerAt = at;
    }
  }

  if (lastCustomerAt === null) {
    return { eligible: false, reason: "no_chat", clearReminder: true };
  }
  if (now - lastCustomerAt > STALE_WINDOW_MS) {
    return { eligible: false, reason: "stale", clearReminder: true };
  }
  if (now - lastCustomerAt < quietWindowMs) {
    return { eligible: false, reason: "quiet", clearReminder: false };
  }
  if (lastAdminAt !== null && lastAdminAt > lastCustomerAt) {
    return { eligible: false, reason: "admin_replied", clearReminder: true };
  }
  if (lastFollowUpAt !== null && lastCustomerAt <= lastFollowUpAt) {
    return { eligible: false, reason: "recent_followup", clearReminder: true };
  }

  // Filter to non-cancelled orders (Pending, Confirmed, Packed, Dispatched, Delivered, Completed, etc.)
  const nonCancelledOrders = ordersNewestFirst.filter(
    (o) => String(o.status ?? "").trim().toLowerCase() !== "cancelled"
  );
  const latestOrder = nonCancelledOrders[0];
  const latestOrderAt = latestOrder?.created_at && Number.isFinite(Date.parse(latestOrder.created_at))
    ? Date.parse(latestOrder.created_at)
    : null;

  // Never send a follow-up if the customer placed a non-cancelled order within the 3-day cooldown window
  if (latestOrder && (latestOrderAt === null || latestOrderAt >= now - FOLLOWUP_COOLDOWN_MS)) {
    return { eligible: false, reason: "ordered", clearReminder: true, ensureOrderedLabel: true };
  }

  const effectiveOrderAt = Math.max(lastOrderMarkerAt ?? 0, latestOrderAt ?? 0);
  if (effectiveOrderAt > 0 && lastCustomerAt <= effectiveOrderAt) {
    return { eligible: false, reason: "ordered", clearReminder: true, ensureOrderedLabel: true };
  }

  // Only inspect conversation messages occurring strictly AFTER any completed/confirmed order
  const activeMsgs = effectiveOrderAt > 0
    ? msgsNewestFirst.filter((m) => {
        const at = Date.parse(m.created_at);
        return Number.isFinite(at) && at > effectiveOrderAt;
      })
    : msgsNewestFirst;

  const activeCustomerTexts: string[] = [];
  for (const m of activeMsgs) {
    if (m.role !== "user") continue;
    const content = String(m.content ?? "").trim();
    if (content && !/^\[[A-Z_]+\]/.test(content)) activeCustomerTexts.push(content);
  }

  // If the customer already has an ordered label and no clear post-order product inquiry exists, skip safely
  const hasOrderedLabel = String(chatLabelIds || "")
    .split(",")
    .map((s) => s.trim())
    .includes(SYS_ORDERED);

  // If the customer already has a non-cancelled order in history, a generic "?" or "delivery?" post-order check-in
  // must NEVER re-trigger a product follow-up; require an explicit catalog product inquiry after the order.
  const showedInterest = effectiveOrderAt > 0
    ? (activeProducts.length > 0 && activeCustomerTexts.some((t) => Boolean(mentionsProduct(t, activeProducts))) && customerShowedProductInterest(activeCustomerTexts, activeProducts))
    : customerShowedProductInterest(activeCustomerTexts, activeProducts);
  if (!showedInterest) {
    const orderedReason = effectiveOrderAt > 0 || hasOrderedLabel;
    return {
      eligible: false,
      reason: orderedReason ? "ordered" : "no_interest",
      clearReminder: true,
      ensureOrderedLabel: Boolean(effectiveOrderAt > 0),
    };
  }

  const chronologicalMsgs = [...activeMsgs].reverse();
  const derived = deriveCustomerProductInterestFromThread(chronologicalMsgs, activeProducts);

  if (derived.status === "declined") {
    return { eligible: false, reason: "declined", clearReminder: true };
  }

  let matchedProduct: FollowUpProduct | null = derived.activeProduct;

  if (!matchedProduct && persistedInterests.length > 0) {
    const latestActive = persistedInterests.find((row) => row.status === "active");
    if (latestActive) {
      const matchFromCatalog =
        activeProducts.find((p) => p.id && p.id === latestActive.product_id) ??
        activeProducts.find((p) => p.name.toLowerCase() === latestActive.product_name.toLowerCase());
      if (
        matchFromCatalog &&
        !derived.declinedKeys.has(productKey(matchFromCatalog)) &&
        !derived.purchasedKeys.has(productKey(matchFromCatalog))
      ) {
        matchedProduct = matchFromCatalog;
      }
    }
  }

  if (!matchedProduct && !derived.isAmbiguous && activeProducts.length > 0) {
    const fallbackMatch = findDiscussedProduct(activeMsgs, activeProducts) ?? null;
    if (
      fallbackMatch &&
      !derived.declinedKeys.has(productKey(fallbackMatch)) &&
      !derived.purchasedKeys.has(productKey(fallbackMatch))
    ) {
      matchedProduct = fallbackMatch;
    }
  }

  if (effectiveOrderAt > 0 && !matchedProduct) {
    return {
      eligible: false,
      reason: "ordered",
      clearReminder: true,
      ensureOrderedLabel: true,
    };
  }

  const recentBotMsgs = activeMsgs.filter((m) => m.role === "model").slice(0, 4);
  const askedForAddress = recentBotMsgs.some((m) =>
    /\b(?:address|phone\s*numbers?|delivery\s*address|city|order\s*details|confirm)\b|ලිපිනය|දුරකථන|ඇණවුම\s*තහවුරු|නම,\s*සම්පූර්ණ/i.test(String(m.content ?? ""))
  );
  const recentCustMsgs = activeCustomerTexts.slice(0, 4);
  const customerAgreedToBuy = recentCustMsgs.some((m) =>
    /\b(?:ok|hari|address|danna|ewannam|order|oni|ona)\b|හරි|ඕන|ඕනේ|එවන්නම්|\d(?:\s+\d)+/i.test(m)
  );
  const isCheckoutStage = reminderKind === "checkout" || (askedForAddress && customerAgreedToBuy);

  const combinedTexts = activeCustomerTexts.join(" ");
  const topics = TOPIC_PATTERNS.filter(([, re]) => re.test(combinedTexts)).map(([t]) => t);
  const language = detectLanguage(activeCustomerTexts);
  const score = calculateLeadScore(topics, matchedProduct, activeCustomerTexts, lastCustomerAt, now);

  return {
    eligible: true,
    matchedProduct,
    topics,
    language,
    isCheckoutStage,
    score,
    lastCustomerAt,
  };
}

export function extractProductAliases(p: FollowUpProduct): string[] {
  const aliases: string[] = [p.name.trim().toLowerCase()];
  const desc = p.description || "";

  // 1. Bracketed expressions in description and name e.g. (කොහිල කැඳ), (කුරක්කන් කැඳ), (Ladies Panties V Cut), (සරම්)
  if (desc) {
    for (const m of desc.matchAll(/\(([^)]+)\)/g)) {
      const raw = m[1].trim();
      if (raw.length >= 2 && raw.length <= 50 && !/^(?:cod|easy method|traditional method|taste tips|waist|size|\d+)/i.test(raw)) {
        aliases.push(raw.toLowerCase());
      }
    }
  }

  for (const m of p.name.matchAll(/\(([^)]+)\)/g)) {
    const raw = m[1].trim();
    if (raw.length >= 2 && raw.length <= 50) {
      aliases.push(raw.toLowerCase());
    }
  }

  // 2. First line / title before newline or emojis, if short & clean
  if (desc) {
    const firstLine = desc.split("\n")[0].replace(/[🌿🔥⚡🍃💚✔️✅💵🥣\d–—\-\/]+/gu, " ").trim();
    if (firstLine.length >= 3 && firstLine.length <= 40 && !firstLine.includes(":") && !firstLine.includes("pack")) {
      aliases.push(firstLine.toLowerCase());
    }
  }

  return [...new Set(aliases.map((a) => a.toLowerCase().trim()).filter(Boolean))];
}

/** The product a piece of text is talking about, or null. Driven dynamically by the shop's catalog. */
export function mentionsProduct<T extends FollowUpProduct>(text: string, products: T[]): T | null {
  return matchProductInText(text, products) ?? null;
}

export function customerShowedProductInterest(customerTexts: string[], products: FollowUpProduct[] = []): boolean {
  const realTexts = customerTexts.filter((raw) => {
    const t = raw.trim().replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}\s!.,]+$/u, "").trim();
    return t && !GREETING_ONLY.test(t) && t !== "[sent an attachment]";
  });
  if (realTexts.length >= 3) return true;
  return realTexts.some((t) => (products.length > 0 && Boolean(mentionsProduct(t, products))) || INTEREST.test(t));
}

export function detectLanguage(customerTexts: string[]): FollowUpLanguage {
  const blob = customerTexts.join(" ");
  if (/[\u0D80-\u0DFF]/.test(blob)) return "si";
  if (/[\u0B80-\u0BFF]/.test(blob)) return "ta";
  if (/\b(?:eka|ekak|kiyada|kiyala|ewanna\w*|thiyenawa|tiyenawa|mokakda|ona|oni|nane|nehe|mata|oya|karanna|ganna|danna|balanna|pennanna|mila|gana|ko)\b/i.test(blob)) return "singlish";
  return "en";
}

function priceLine(product: FollowUpProduct): string {
  const base = Number(product.price);
  if (Number.isFinite(base) && base > 0) return `Rs.${base.toLocaleString("en-US")}`;
  const v = Array.isArray(product.price_variants) ? product.price_variants.map((x) => Number(x.price)).filter((n) => n > 0) : [];
  if (v.length) {
    const lo = Math.min(...v);
    const hi = Math.max(...v);
    return lo === hi ? `Rs.${lo.toLocaleString("en-US")}` : `Rs.${lo.toLocaleString("en-US")} - Rs.${hi.toLocaleString("en-US")}`;
  }
  return "";
}

export function displayName(product: FollowUpProduct): string {
  return product.name.replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, "").replace(/\s{2,}/g, " ").trim();
}

export function templateFollowUp(
  product: FollowUpProduct | null | undefined,
  topics: Topic[],
  language: FollowUpLanguage,
  stage: "interest" | "checkout" = "interest"
): string {
  const name = product ? displayName(product) : "";
  const price = product ? priceLine(product) : "";

  // 1. Checkout Stage Reminder (address & phone number request to complete order)
  if (stage === "checkout") {
    if (language === "si") {
      if (name) {
        return `Hi! ඔයා ඇණවුම් කිරීමට තෝරාගත් ${name} එක එවන්න delivery address එකයි phone numbers 2කුයි එවන්න පුළුවන්ද? 😊 ඉක්මනින්ම pack කරලා delivery කරන්නම්!`;
      }
      return `Hi! ඔයා ඇණවුම් කිරීමට තෝරාගත් items එවන්න delivery address එකයි phone numbers 2කුයි එවන්න පුළුවන්ද? 😊 ඉක්මනින්ම delivery කරන්නම්!`;
    }
    if (language === "singlish") {
      if (name) {
        return `Hi! Oya order karanna thoragaththa ${name} eka deliver karanna address ekai phone numbers 2i ewanna puluwanda? 😊 Ikmanatama pack karala ewannam!`;
      }
      return `Hi! Oya order karanna thoragaththa items deliver karanna address ekai phone numbers 2i ewanna puluwanda? 😊 Ikmanatama ewannam!`;
    }
    if (language === "ta") {
      if (name) {
        return `Hi! நீங்கள் தெரிவுசெய்த ${name} ஐ அனுப்ப உங்கள் delivery address மற்றும் phone number ஐ அனுப்ப முடியுமா? 😊 விரைவில் அனுப்பிவைப்போம்!`;
      }
      return `Hi! உங்கள் ஆர்டரை அனுப்ப delivery address மற்றும் phone number ஐ அனுப்ப முடியுமா? 😊 விரைவில் அனுப்பிவைப்போம்!`;
    }
    if (name) {
      return `Hi! Could you please share your delivery address and phone number so we can dispatch your ${name}? 😊`;
    }
    return `Hi! Could you please share your delivery address and phone number so we can dispatch your order? 😊`;
  }

  // 2. Interest Stage Reminder (inquiring / browsing stage)
  const topic = (["price", "size", "colour", "photos", "availability", "delivery", "details"] as Topic[]).find((t) => topics.includes(t));

  if (language === "si") {
    if (name) {
      const tail =
        topic === "price" && price ? `මිල ${price} යි.` :
        topic === "photos" ? "ඕන නම් තව photos එවන්නම්." :
        topic === "size" ? "ඔයාගේ size එක කියන්නකො, help කරන්නම්." :
        topic === "colour" ? "කැමති color එක කියන්නකො." :
        topic === "delivery" ? "Delivery ගැන දැනගන්න ඕන නම් කියන්නකො." :
        "තව විස්තර හෝ ඇණවුම දෙන්න ඕන නම් කියන්නකො.";
      return `Hi! ඔයා බැලූ ${name} ගැන තාම කැමතිද? ${tail} 😊`;
    }
    return `Hi! ඔයා කලින් විමසපු විස්තර ගැන තාම කැමතිද? තව විස්තර දැනගන්න හෝ ඇණවුම දෙන්න ඕන නම් කියන්නකො 😊`;
  }

  if (language === "singlish") {
    if (name) {
      const tail =
        topic === "price" && price ? `Price eka ${price} yi.` :
        topic === "photos" ? "Ona nam thawa photos ewannam." :
        topic === "size" ? "Oyage size eka kiyanna, help karannam." :
        topic === "colour" ? "Kamathi colour eka kiyanna." :
        topic === "delivery" ? "Delivery gana ona nam kiyanna." :
        "Thawa wistara hari order eka danna ona nam kiyanna.";
      return `Hi! Oya balapu ${name} gana tama interest da? ${tail} 😊`;
    }
    return `Hi! Oya kalin ahapu wistara gana tama interest da? Thawa wistara ona nam hari order eka danna ona nam kiyanna 😊`;
  }

  if (language === "ta") {
    if (name) {
      return `Hi! நீங்கள் பார்த்த ${name} பற்றி இன்னும் ஆர்வம் இருக்கிறதா? ${topic === "price" && price ? `விலை ${price}. ` : ""}தேவைப்பட்டால் சொல்லுங்கள் 😊`;
    }
    return `Hi! நீங்கள் கேட்ட விபரங்கள் பற்றி இன்னும் ஆர்வம் உள்ளதா? மேலும் விபரங்கள் அல்லது ஆர்டர் செய்ய விரும்பினால் சொல்லுங்கள் 😊`;
  }

  if (name) {
    const tail =
      topic === "price" && price ? `It's ${price}.` :
      topic === "photos" ? "Happy to send more photos if you'd like." :
      topic === "size" ? "Tell me your size and I'll help you pick." :
      topic === "colour" ? "Let me know which colour you like." :
      topic === "delivery" ? "Happy to explain delivery if you need." :
      "Happy to share more details or help you place an order.";
    return `Hi! Still interested in the ${name} you asked about? ${tail} 😊`;
  }
  return `Hi! Just following up on what you asked about earlier. Let us know if you need any details or would like to place an order! 😊`;
}

function formatVerifiedPrice(product?: FollowUpProduct | null): string {
  if (!product) return "";
  if (product.price != null && Number(product.price) > 0) {
    return `Rs. ${Number(product.price).toLocaleString()}`;
  }
  const nums = (product.price_variants ?? [])
    .map((v) => Number(v.price))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!nums.length) return "";
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  return min === max ? `Rs. ${min.toLocaleString()}` : `Rs. ${min.toLocaleString()} - Rs. ${max.toLocaleString()}`;
}

export function fillCustomTemplate(template: string, product?: FollowUpProduct | null, customerName: string = ""): string {
  const rawTemplate = String(template ?? "").trim();
  if (!rawTemplate) return "";
  if (/{product_name}/i.test(rawTemplate) && !product?.name) {
    return "";
  }
  const verifiedPrice = formatVerifiedPrice(product);
  if (/{price}/i.test(rawTemplate) && !verifiedPrice) {
    return "";
  }
  const cleanName = String(customerName ?? "")
    .replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  const safeCustomerName =
    cleanName && /\p{L}{2,}/u.test(cleanName) && !/^\+?\d[\d\s-]{5,}$/.test(cleanName) && cleanName.toLowerCase() !== "there"
      ? cleanName
      : "";

  let filled = rawTemplate
    .replace(/\r\n?/g, "\n")
    .replace(/{product_name}/gi, product ? displayName(product) : "")
    .replace(/{price}/gi, verifiedPrice);

  if (safeCustomerName) {
    filled = filled.replace(/{customer_name}/gi, safeCustomerName);
  } else {
    filled = filled
      .replace(/[ \t]*{customer_name}[ \t]*([!?,.;:])/gi, "$1")
      .replace(/{customer_name}/gi, "");
  }

  return filled
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Check if current time in Asia/Colombo is within daytime hours (9 AM - 8 PM). */
function isWithinActiveHours(): boolean {
  try {
    const colomboTimeStr = new Date().toLocaleString("en-US", { timeZone: "Asia/Colombo", hour12: false, hour: "numeric" });
    const hour = parseInt(colomboTimeStr, 10);
    return hour >= 9 && hour < 20;
  } catch {
    const utcHour = new Date().getUTCHours();
    return utcHour >= 4 && utcHour < 15;
  }
}

/** Calculate the start of today's 9:00 AM window in Asia/Colombo */
function getTodayWindowStart(): string {
  try {
    const colomboDate = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Colombo" });
    return new Date(`${colomboDate}T09:00:00+05:30`).toISOString();
  } catch {
    return new Date(Date.now() - 24 * 3_600_000).toISOString();
  }
}

/** Calculate lead quality score to prioritize the best leads */
export function calculateLeadScore(
  topics: Topic[],
  matchedProduct: FollowUpProduct | null,
  customerTexts: string[],
  lastCustomerAt: number | null,
  now: number,
): number {
  let score = 0;
  if (topics.some((t) => BUYING_TOPICS.has(t))) score += 4;
  else if (topics.length > 0) score += 2;

  if (matchedProduct) score += 3;

  const realCustMsgs = customerTexts.filter((t) => {
    const s = t.trim();
    return s && !GREETING_ONLY.test(s) && s !== "[sent an attachment]";
  }).length;

  if (realCustMsgs >= 4) score += 3;
  else if (realCustMsgs >= 2) score += 2;
  else score += 1;

  const hoursSinceCustomer = (now - (lastCustomerAt ?? 0)) / 3_600_000;
  if (hoursSinceCustomer <= 24) score += 2;
  else if (hoursSinceCustomer <= 48) score += 1;

  return score;
}

export interface FollowUpPlannedMessage {
  text: string;
  imageUrl?: string | null;
  kind: "checkout" | "interest" | "custom";
  source: "custom" | "template" | "ai";
  strategy?: string;
  productId?: string | null;
  productName?: string | null;
}

/**
 * Ask the frontend's shared Gemini Smart AI follow-up planner for rich-media messages.
 * Fails open to `null` so the bridge always falls back cleanly to local templates.
 */
async function requestAiFollowUpPlanFromFrontend(args: {
  shopId: string;
  phone: string;
  customerName: string;
  chatLabelIds: string;
  lastFollowupSentAt: string | null;
  reminderKind: string | null;
}): Promise<FollowUpPlannedMessage[] | null> {
  const frontendUrl = process.env.FRONTEND_URL?.trim()?.replace(/\/+$/, "");
  if (!frontendUrl) return null;
  const bridgeSecret = process.env.BRIDGE_SECRET?.trim() || process.env.BAILEYS_BRIDGE_SECRET?.trim() || "velo-bridge-dev-secret";
  try {
    const res = await fetch(`${frontendUrl}/api/followup/plan`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bridge-secret": bridgeSecret,
      },
      body: JSON.stringify({
        shop_id: args.shopId,
        phone_number: args.phone,
        customer_name: args.customerName,
        chat_label_ids: args.chatLabelIds,
        last_followup_sent_at: args.lastFollowupSentAt,
        reminder_kind: args.reminderKind,
      }),
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      ok?: boolean;
      eligible?: boolean;
      messages?: Array<{
        text?: string;
        imageUrl?: string | null;
        kind?: "checkout" | "interest" | "custom";
        source?: "custom" | "template" | "ai";
        strategy?: string;
        productId?: string | null;
        productName?: string | null;
      }>;
    };
    if (!data?.ok || !Array.isArray(data.messages) || data.messages.length === 0) {
      return null;
    }
    const planned: FollowUpPlannedMessage[] = data.messages
      .map((m) => ({
        text: String(m.text ?? "").trim(),
        imageUrl: typeof m.imageUrl === "string" && /^https?:\/\/\S+$/i.test(m.imageUrl.trim()) ? m.imageUrl.trim() : null,
        kind: m.kind === "checkout" || m.kind === "custom" ? m.kind : ("interest" as const),
        source: m.source === "ai" || m.source === "custom" ? m.source : ("template" as const),
        strategy: m.strategy,
        productId: m.productId ?? null,
        productName: m.productName ?? null,
      }))
      .filter((m) => m.text.length > 0);
    return planned.length > 0 ? planned : null;
  } catch (err) {
    console.warn("[followup-cron] AI plan request failed, using local fallback:", (err as Error)?.message || err);
    return null;
  }
}

interface QualifiedCandidate {
  candidateId: string;
  phone: string;
  score: number;
  lastCustomerAt: number;
  messages: FollowUpPlannedMessage[];
  productId: string | null;
  productName: string | null;
  reminderKind: string | null;
  chatLabelIds: string | null;
  customerName: string;
  lastFollowupSentAt: string | null;
}

/**
 * Build all follow-up messages for a qualified lead:
 * - When ONLY Smart Follow-Up is enabled -> sends Smart message (1 message).
 * - When ONLY Custom Follow-Up is enabled -> sends Custom template (1 message).
 * - When BOTH Smart AND Custom Follow-Up are enabled -> sends BOTH as 2 separate
 *   messages (Smart first, then Custom; deduplicated only if identical text).
 */
export function buildCronFollowUpMessages(
  biz: {
    followup_smart_enabled?: boolean | null;
    followup_custom_enabled?: boolean | null;
    followup_custom_template?: string | null;
    delivery_message_template?: string | null;
    followup_media_mode?: string | null;
    followup_fixed_product_id?: string | null;
    followup_cross_sell_enabled?: boolean | null;
    followup_excluded_product_ids?: unknown;
  },
  evalResult: Extract<CandidateEvalResult, { eligible: true }>,
  customerName: string = "",
  catalogProducts: FollowUpProduct[] = [],
): FollowUpPlannedMessage[] {
  const { matchedProduct, topics, language, isCheckoutStage } = evalResult;
  const out: FollowUpPlannedMessage[] = [];
  const smartEnabled = biz.followup_smart_enabled !== false;
  const customEnabled = Boolean(biz.followup_custom_enabled && biz.followup_custom_template?.trim());
  const mediaSettings = parseCronRichMediaSettings(biz as Record<string, unknown>);
  const excludedSet = new Set(mediaSettings.followup_excluded_product_ids);

  const fixedProduct =
    mediaSettings.followup_media_mode === "fixed_product" && mediaSettings.followup_fixed_product_id
      ? catalogProducts.find(
          (p) => p.id === mediaSettings.followup_fixed_product_id && !excludedSet.has(String(p.id ?? "")),
        ) ?? null
      : null;

  const fallbackMediaProduct =
    mediaSettings.followup_media_mode === "text_only"
      ? null
      : fixedProduct ??
        (matchedProduct && (!matchedProduct.id || !excludedSet.has(String(matchedProduct.id)))
          ? matchedProduct
          : null);
  const fallbackImageUrl = extractHeroImageUrl(fallbackMediaProduct);

  if (smartEnabled) {
    const smartText = templateFollowUp(
      matchedProduct,
      topics,
      language,
      isCheckoutStage ? "checkout" : "interest",
    ).trim();
    if (smartText) {
      out.push({
        text: smartText,
        imageUrl: fallbackImageUrl,
        kind: isCheckoutStage ? "checkout" : "interest",
        source: "template",
        strategy: fallbackImageUrl
          ? mediaSettings.followup_media_mode === "fixed_product" && fixedProduct
            ? "fixed_product"
            : "same_product"
          : "text_only",
        productId: (fallbackMediaProduct ?? matchedProduct)?.id ?? null,
        productName: (fallbackMediaProduct ?? matchedProduct)?.name ?? null,
      });
    }
  }

  if (customEnabled && biz.followup_custom_template) {
    const customText = fillCustomTemplate(biz.followup_custom_template, matchedProduct, customerName).trim();
    if (customText && !out.some((m) => m.text === customText)) {
      const attachCustomImg = !out.some((m) => Boolean(m.imageUrl)) ? fallbackImageUrl : null;
      out.push({
        text: customText,
        imageUrl: attachCustomImg,
        kind: "custom",
        source: "custom",
        strategy: attachCustomImg
          ? mediaSettings.followup_media_mode === "fixed_product" && fixedProduct
            ? "fixed_product"
            : "same_product"
          : "text_only",
        productId: (attachCustomImg ? fallbackMediaProduct : matchedProduct)?.id ?? null,
        productName: (attachCustomImg ? fallbackMediaProduct : matchedProduct)?.name ?? null,
      });
    }
  }

  return out;
}

/**
 * Main cron function executed 24/7 on Zeabur/VPS.
 * Strictly limits to max 30 follow-up messages per day per business,
 * sending to the best-scoring leads first.
 */
export async function runFollowUpJob(): Promise<{ examined: number; queued: number; skipped: number }> {
  const sb = getSupabase();
  const now = Date.now();
  const nowIso = new Date().toISOString();

  // 1. Anti-Ban Daytime Check (Strict Protection)
  if (!isWithinActiveHours()) {
    console.log("[followup-cron] 🌙 Outside active messaging hours (9 AM - 8 PM Colombo). Skipping run for anti-ban safety.");
    return { examined: 0, queued: 0, skipped: 0 };
  }

  console.log("[followup-cron] 🚀 Starting 24/7 follow-up check...");

  // 2. Load active businesses connected via whatsapp_web (select * so rich media columns & delivery_message_template fallback both work)
  const { data: businesses, error: bizErr } = await sb
    .from("businesses")
    .select("*")
    .eq("bot_enabled", true)
    .eq("connection_mode", "whatsapp_web");

  if (bizErr || !businesses) {
    console.error("[followup-cron] Failed to fetch businesses:", bizErr);
    return { examined: 0, queued: 0, skipped: 0 };
  }

  let totalExamined = 0;
  let totalQueued = 0;
  let totalSkipped = 0;

  for (const biz of businesses) {
    const shopId = biz.id;
    const session = getSession(shopId);

    // Only process shops whose WhatsApp session is connected AND at least one follow-up mode is enabled
    if (!session || session.getInfo().status !== "connected") {
      continue;
    }
    const shopSmartEnabled = biz.followup_smart_enabled !== false;
    const shopCustomEnabled = Boolean(biz.followup_custom_enabled && biz.followup_custom_template?.trim());
    if (!shopSmartEnabled && !shopCustomEnabled) {
      continue;
    }

    // 3. Daily Cap: strictly at most 30 UNIQUE CUSTOMERS per day per shop (resets at 9:00 AM today).
    //    When both Smart + Custom follow-ups are enabled, both bubbles to the same customer count as 1.
    const MAX_DAILY_FOLLOWUPS = 30;
    const windowStart = getTodayWindowStart();
    let sentToday = 0;
    try {
      const { data: recentMeta, error: metaErr } = await sb
        .from("messages")
        .select("phone_number")
        .eq("shop_id", shopId)
        .eq("role", "model")
        .or("content.like.[% reminder]%,metadata->>is_followup_reminder.eq.true")
        .gte("created_at", windowStart)
        .limit(120);
      if (!metaErr && recentMeta) {
        sentToday = countUniqueFollowUpCustomers(recentMeta as Array<{ phone_number?: string | null }>);
      } else {
        const [{ data: recentLegacy }, { data: recentCust }] = await Promise.all([
          sb
            .from("messages")
            .select("phone_number")
            .eq("shop_id", shopId)
            .eq("role", "model")
            .like("content", "[% reminder]%")
            .gte("created_at", windowStart)
            .limit(120),
          sb
            .from("customers")
            .select("phone_number")
            .eq("shop_id", shopId)
            .eq("checkout_reminder_sent", true)
            .gte("checkout_reminder_at", windowStart)
            .limit(60),
        ]);
        sentToday = Math.max(
          countUniqueFollowUpCustomers((recentLegacy ?? []) as Array<{ phone_number?: string | null }>),
          countUniqueFollowUpCustomers((recentCust ?? []) as Array<{ phone_number?: string | null }>),
        );
      }
    } catch {
      sentToday = 0;
    }

    const room = Math.max(0, MAX_DAILY_FOLLOWUPS - sentToday);

    if (room <= 0) {
      console.log(`[followup-cron] Shop "${biz.business_name}" reached daily follow-up limit (${sentToday}/${MAX_DAILY_FOLLOWUPS}).`);
      continue;
    }

    // Wait hours chosen by business: 4, 6, or 12 hours (defaults to 4)
    const waitHours = [4, 6, 12].includes(Number(biz.followup_wait_hours)) ? Number(biz.followup_wait_hours) : 4;
    const quietWindowMs = waitHours * 3_600_000;

    // 4. Fetch Products for catalog matching & hero photo selection (strictly scoped to this shop & active)
    const { data: productsRaw } = await sb
      .from("products")
      .select("id, shop_id, name, price, price_variants, description, images, is_active, is_unlimited_stock, stock_count")
      .eq("shop_id", shopId)
      .eq("is_active", true);
    const products: FollowUpProduct[] = ((productsRaw ?? []) as FollowUpProduct[]).filter(
      (p) => Boolean(p.name) && p.is_active !== false && (!p.shop_id || p.shop_id === shopId),
    );

    // Optional pre-load of persisted customer product interests (fails open before SQL migration)
    const persistedByPhone = new Map<string, PersistedProductInterest[]>();
    try {
      const { data: interestsRaw, error: intErr } = await sb
        .from("customer_product_interests")
        .select("id, shop_id, customer_id, phone_number, product_id, product_name, variant_label, quantity, last_customer_interest_at, source_customer_message_id, status, checkout_context, followup_sent_at")
        .eq("shop_id", shopId)
        .order("last_customer_interest_at", { ascending: false })
        .limit(200);
      if (!intErr && interestsRaw) {
        for (const row of interestsRaw as PersistedProductInterest[]) {
          const list = persistedByPhone.get(row.phone_number) ?? [];
          list.push(row);
          persistedByPhone.set(row.phone_number, list);
        }
      }
    } catch {
      // safe pre-migration fallback
    }

    // 5. Fetch Candidates Due for this shop (fetch up to 60 to evaluate and pick the best)
    const { data: candidates, error: cErr } = await sb
      .from("customers")
      .select("id, phone_number, checkout_reminder_at, reminder_kind, chat_label_ids, wa_push_name, last_followup_sent_at")
      .eq("shop_id", shopId)
      .eq("bot_active", true)
      .or("checkout_reminder_sent.eq.false,checkout_reminder_sent.is.null")
      .not("checkout_reminder_at", "is", null)
      .lte("checkout_reminder_at", nowIso)
      .order("checkout_reminder_at", { ascending: false })
      .limit(60);

    if (cErr || !candidates?.length) {
      continue;
    }

    totalExamined += candidates.length;
    const qualified: QualifiedCandidate[] = [];

    const loadCandidateMsgs = async (phoneVariants: string[]): Promise<CronMessageRow[]> => {
      const { data, error } = await sb
        .from("messages")
        .select("id, role, content, created_at, metadata")
        .eq("shop_id", shopId)
        .in("phone_number", phoneVariants)
        .order("created_at", { ascending: false })
        .limit(40);
      if (!error && data) return data as CronMessageRow[];
      const { data: fallback } = await sb
        .from("messages")
        .select("role, content, created_at")
        .eq("shop_id", shopId)
        .in("phone_number", phoneVariants)
        .order("created_at", { ascending: false })
        .limit(40);
      return (fallback ?? []) as CronMessageRow[];
    };

    const gatherPersisted = (phoneVariants: string[]): PersistedProductInterest[] => {
      const items: PersistedProductInterest[] = [];
      for (const pv of phoneVariants) {
        const hit = persistedByPhone.get(pv);
        if (hit) items.push(...hit);
      }
      return items.sort(
        (a, b) => Date.parse(b.last_customer_interest_at) - Date.parse(a.last_customer_interest_at),
      );
    };

    const buildLeadMessages = (
      evalResult: Extract<CandidateEvalResult, { eligible: true }>,
      customerName: string = "",
    ): FollowUpPlannedMessage[] => buildCronFollowUpMessages(biz, evalResult, customerName, products);

    for (const c of candidates) {
      try {
        const phone = c.phone_number;
        const phoneVariants = buildPhoneVariants(phone);
        const custMeta = c as {
          chat_label_ids?: string | null;
          wa_push_name?: string | null;
          last_followup_sent_at?: string | null;
        };

        const [rawMsgs, { data: recentOrdersRaw }] = await Promise.all([
          loadCandidateMsgs(phoneVariants),
          sb
            .from("orders")
            .select("id, status, created_at")
            .eq("shop_id", shopId)
            .in("customer_phone", phoneVariants)
            .order("created_at", { ascending: false })
            .limit(10),
        ]);

        const evaluation = evaluateFollowUpCandidate({
          msgsNewestFirst: rawMsgs,
          ordersNewestFirst: (recentOrdersRaw ?? []) as CronOrderRow[],
          products,
          quietWindowMs,
          reminderKind: c.reminder_kind,
          chatLabelIds: custMeta.chat_label_ids ?? "",
          shopId,
          lastFollowupSentAt: custMeta.last_followup_sent_at ?? null,
          persistedInterests: gatherPersisted(phoneVariants),
          now,
        });

        if (!evaluation.eligible) {
          if (evaluation.clearReminder) {
            const patch: Record<string, unknown> = {
              checkout_reminder_sent: true,
              checkout_reminder_at: null,
              reminder_kind: null,
            };
            if (evaluation.ensureOrderedLabel) {
              patch.chat_label_ids = applyOrderedLabelString(custMeta.chat_label_ids);
            }
            await sb.from("customers").update(patch).eq("id", c.id);
            totalSkipped++;
          }
          continue;
        }

        const customerName = String(custMeta.wa_push_name ?? "").trim();
        const builtMessages = buildLeadMessages(evaluation, customerName);
        if (builtMessages.length === 0) {
          continue;
        }

        qualified.push({
          candidateId: c.id,
          phone,
          score: evaluation.score,
          lastCustomerAt: evaluation.lastCustomerAt,
          messages: builtMessages,
          productId: evaluation.matchedProduct?.id ?? null,
          productName: evaluation.matchedProduct?.name ?? null,
          reminderKind: c.reminder_kind ?? null,
          chatLabelIds: custMeta.chat_label_ids ?? "",
          customerName,
          lastFollowupSentAt: custMeta.last_followup_sent_at ?? null,
        });
      } catch (err: unknown) {
        console.warn(`[followup-cron] Failed to evaluate customer ${c.id}:`, (err as Error)?.message || err);
      }
    }

    // Sort qualified leads: highest intent score first, then most recent interaction
    qualified.sort((a, b) => b.score - a.score || b.lastCustomerAt - a.lastCustomerAt);

    // Pick the best leads up to room and single-run batch limit (max 10 per run to pace safely)
    const batchLimit = Math.min(room, 10);
    const toSend = qualified.slice(0, batchLimit);

    for (const lead of toSend) {
      try {
        const phoneVariants = buildPhoneVariants(lead.phone);

        // Live pre-send revalidation before queuing
        const [freshMsgs, { data: freshOrders }, { data: freshCust }] = await Promise.all([
          loadCandidateMsgs(phoneVariants),
          sb
            .from("orders")
            .select("id, status, created_at")
            .eq("shop_id", shopId)
            .in("customer_phone", phoneVariants)
            .order("created_at", { ascending: false })
            .limit(10),
          sb
            .from("customers")
            .select("checkout_reminder_sent, chat_label_ids, wa_push_name, last_followup_sent_at")
            .eq("id", lead.candidateId)
            .maybeSingle(),
        ]);

        if (!freshCust || freshCust.checkout_reminder_sent === true) {
          continue;
        }

        const freshCustMeta = freshCust as {
          chat_label_ids?: string | null;
          wa_push_name?: string | null;
          last_followup_sent_at?: string | null;
        };

        const freshEval = evaluateFollowUpCandidate({
          msgsNewestFirst: freshMsgs,
          ordersNewestFirst: (freshOrders ?? []) as CronOrderRow[],
          products,
          quietWindowMs,
          reminderKind: lead.reminderKind,
          chatLabelIds: freshCustMeta.chat_label_ids ?? "",
          shopId,
          lastFollowupSentAt: freshCustMeta.last_followup_sent_at ?? lead.lastFollowupSentAt,
          persistedInterests: gatherPersisted(phoneVariants),
          now: Date.now(),
        });

        if (!freshEval.eligible) {
          if (freshEval.clearReminder) {
            const patch: Record<string, unknown> = {
              checkout_reminder_sent: true,
              checkout_reminder_at: null,
              reminder_kind: null,
            };
            if (freshEval.ensureOrderedLabel) {
              patch.chat_label_ids = applyOrderedLabelString(
                freshCustMeta.chat_label_ids ?? lead.chatLabelIds,
              );
            }
            await sb.from("customers").update(patch).eq("id", lead.candidateId);
            totalSkipped++;
          }
          continue;
        }

        let finalMessages = lead.messages;
        let finalProductId = lead.productId;
        let finalProductName = lead.productName;
        const freshCustomerName = String(freshCustMeta.wa_push_name ?? lead.customerName ?? "").trim();

        if ((freshEval.matchedProduct?.name ?? null) !== lead.productName || (freshEval.matchedProduct?.id ?? null) !== lead.productId) {
          const rebuilt = buildLeadMessages(freshEval, freshCustomerName);
          if (rebuilt.length === 0) continue;
          finalMessages = rebuilt;
          finalProductId = freshEval.matchedProduct?.id ?? null;
          finalProductName = freshEval.matchedProduct?.name ?? null;
        }

        // Upgrade selected leads with the frontend's shared Gemini Smart AI Rich Media planner
        // (supports all 4 AI strategies: Checkout->Same Product, Browsed->Cross-Sell, Price Drop-Off->Budget Alternative, Single-Product->Same Product).
        const mediaSettings = parseCronRichMediaSettings(biz as Record<string, unknown>);
        if (shopSmartEnabled || mediaSettings.followup_media_mode !== "text_only") {
          const aiPlanned = await requestAiFollowUpPlanFromFrontend({
            shopId,
            phone: lead.phone,
            customerName: freshCustomerName,
            chatLabelIds: freshCustMeta.chat_label_ids ?? lead.chatLabelIds ?? "",
            lastFollowupSentAt: freshCustMeta.last_followup_sent_at ?? lead.lastFollowupSentAt,
            reminderKind: lead.reminderKind,
          });
          if (aiPlanned && aiPlanned.length > 0) {
            finalMessages = aiPlanned;
            const primaryWithProduct = aiPlanned.find((m) => m.productId || m.productName);
            if (primaryWithProduct) {
              finalProductId = primaryWithProduct.productId ?? finalProductId;
              finalProductName = primaryWithProduct.productName ?? finalProductName;
            }
          }
        }

        // Atomic conditional claim so concurrent cron runners cannot double-send
        const { data: claimed } = await sb
          .from("customers")
          .update({ checkout_reminder_sent: true })
          .eq("id", lead.candidateId)
          .or("checkout_reminder_sent.eq.false,checkout_reminder_sent.is.null")
          .select("id")
          .maybeSingle();

        if (!claimed?.id) {
          continue;
        }

        try {
          // Queue ALL messages for this lead (captioned hero photo + optional custom bubble)
          // into ONE anti-ban proactive slot so they deliver cleanly without tripping the 24h guard.
          await session.queueProactive(
            lead.phone,
            finalMessages.map((m) => ({ text: m.text, imageUrl: m.imageUrl ?? null })),
          );
        } catch (queueErr) {
          await sb.from("customers").update({ checkout_reminder_sent: false }).eq("id", lead.candidateId);
          throw queueErr;
        }

        // Record each follow-up message (and attached hero image URL for Inbox display) in messages table
        for (const msg of finalMessages) {
          const metadata = {
            is_followup_reminder: true,
            reminder_kind: msg.kind,
            source: msg.source,
            strategy: msg.strategy ?? "text_only",
            product_id: msg.productId ?? finalProductId,
            product_name: msg.productName ?? finalProductName,
            image_url: msg.imageUrl ?? null,
          };
          const rowsToInsert: Array<Record<string, unknown>> = [];
          if (msg.imageUrl && /^https?:\/\/\S+$/i.test(msg.imageUrl)) {
            rowsToInsert.push({
              shop_id: shopId,
              phone_number: lead.phone,
              role: "model",
              content: msg.imageUrl,
              metadata: { ...metadata, is_followup_media: true },
            });
          }
          rowsToInsert.push({
            shop_id: shopId,
            phone_number: lead.phone,
            role: "model",
            content: msg.text,
            metadata,
          });
          const { error: msgErr } = await sb.from("messages").insert(rowsToInsert);
          if (msgErr && /metadata|PGRST204|42703/i.test(msgErr.message)) {
            const fallbackRows = rowsToInsert.map(({ shop_id, phone_number, role, content }) => ({
              shop_id,
              phone_number,
              role,
              content,
            }));
            await sb.from("messages").insert(fallbackRows);
          }
        }

        try {
          await sb
            .from("customers")
            .update({ last_followup_sent_at: new Date().toISOString() })
            .eq("id", lead.candidateId);
        } catch {
          // safe pre-migration fallback
        }

        totalQueued++;
        console.log(`[followup-cron] ✅ Queued best lead (score ${lead.score}) for ${biz.business_name} -> ${lead.phone}`);
      } catch (err: unknown) {
        console.warn(`[followup-cron] Failed to queue lead ${lead.candidateId}:`, (err as Error)?.message || err);
      }
    }
  }

  console.log(`[followup-cron] ✨ Finished run: ${totalExamined} examined, ${totalQueued} queued safely, ${totalSkipped} skipped.`);
  return { examined: totalExamined, queued: totalQueued, skipped: totalSkipped };
}
