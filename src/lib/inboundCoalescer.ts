/**
 * Unified per-customer inbound turn coalescer for WhatsApp (Baileys).
 *
 * Prevents split-turn race conditions when a customer sends:
 * - Text followed 1-2s later by a photo (e.g. "Meka thiyenwada" + photo)
 * - Photo followed 1-2s later by a text question
 * - Multi-photo WhatsApp albums (parallel media downloads)
 * - Rapid back-to-back text lines (e.g. name + address sent in 2 bubbles)
 *
 * Instead of firing a premature AI call on the first bubble without the
 * accompanying photo/line, all bubbles arriving inside the short debounce
 * window are coalesced into ONE single bot turn with both text AND media.
 */

export interface CoalescedInboundPayload<TQuoted = unknown> {
  text: string;
  mediaType: "audio" | "image" | "document" | null;
  mediaUrl: string | null;
  /** All unique inbound image URLs received in this burst in arrival order (up to 6). */
  mediaUrls: string[];
  messageId: string | null;
  quotedContext: TQuoted | null;
}

interface BurstState<TQuoted> {
  timer: ReturnType<typeof setTimeout> | null;
  inFlightMedia: number;
  shopId: string;
  phone: string;
  texts: string[];
  mediaType: "audio" | "image" | "document" | null;
  mediaUrl: string | null;
  mediaUrls: string[];
  messageId: string | null;
  quotedContext: TQuoted | null;
  hasMedia: boolean;
}

function isSubstantiveText(text: string): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  if (t === "📎 Media" || t === "🎤 Voice message") return false;
  if (/^https?:\/\/\S+$/i.test(t)) return false;
  return true;
}

export class InboundTurnCoalescer<TQuoted = unknown> {
  private readonly bursts = new Map<string, BurstState<TQuoted>>();
  private readonly textDelayMs: number;
  private readonly mediaDelayMs: number;
  private readonly onFlush: (
    shopId: string,
    phone: string,
    payload: CoalescedInboundPayload<TQuoted>,
  ) => void;

  constructor(opts: {
    textDelayMs?: number;
    mediaDelayMs?: number;
    onFlush: (shopId: string, phone: string, payload: CoalescedInboundPayload<TQuoted>) => void;
  }) {
    this.textDelayMs = opts.textDelayMs ?? 2200;
    this.mediaDelayMs = opts.mediaDelayMs ?? 2500;
    this.onFlush = opts.onFlush;
  }

  private key(shopId: string, phone: string): string {
    return `${shopId}:${phone}`;
  }

  private getOrCreate(shopId: string, phone: string): BurstState<TQuoted> {
    const k = this.key(shopId, phone);
    let burst = this.bursts.get(k);
    if (!burst) {
      burst = {
        timer: null,
        inFlightMedia: 0,
        shopId,
        phone,
        texts: [],
        mediaType: null,
        mediaUrl: null,
        mediaUrls: [],
        messageId: null,
        quotedContext: null,
        hasMedia: false,
      };
      this.bursts.set(k, burst);
    }
    return burst;
  }

  /**
   * Call BEFORE downloading/uploading an inbound media attachment so any
   * already-buffered text message (e.g. "Meka thiyenwada" sent 1.6s earlier)
   * pauses and merges with the arriving photo instead of firing separately!
   */
  beginMedia(shopId: string, phone: string): void {
    const burst = this.getOrCreate(shopId, phone);
    burst.inFlightMedia += 1;
    burst.hasMedia = true;
    if (burst.timer) {
      clearTimeout(burst.timer);
      burst.timer = null;
    }
  }

  /**
   * Attach a finished inbound media message (photo/audio/PDF) to the burst,
   * preserving any buffered text from preceding/accompanying messages.
   */
  queueMedia(
    shopId: string,
    phone: string,
    item: {
      text: string;
      mediaType: "audio" | "image" | "document" | null;
      mediaUrl: string | null;
      messageId: string | null;
      quotedContext?: TQuoted | null;
    },
  ): void {
    const burst = this.getOrCreate(shopId, phone);
    burst.hasMedia = true;
    if (item.mediaType && item.mediaUrl) {
      if (item.mediaType === "image") {
        if (!burst.mediaUrls.includes(item.mediaUrl) && burst.mediaUrls.length < 6) {
          burst.mediaUrls.push(item.mediaUrl);
        }
        burst.mediaType = "image";
        burst.mediaUrl = item.mediaUrl;
      } else {
        burst.mediaType = item.mediaType;
        burst.mediaUrl = item.mediaUrl;
      }
    }
    if (item.messageId) burst.messageId = item.messageId;
    if (item.quotedContext) burst.quotedContext = item.quotedContext;
    if (isSubstantiveText(item.text)) {
      const cleaned = item.text.trim();
      if (!burst.texts.includes(cleaned)) {
        burst.texts.push(cleaned);
      }
    } else if (burst.texts.length === 0 && item.text.trim()) {
      // Keep fallback media URL/marker only if no human text is buffered yet
      burst.texts.push(item.text.trim());
    }
  }

  /**
   * Call in `finally` after media download/upload completes.
   */
  endMedia(shopId: string, phone: string): void {
    const k = this.key(shopId, phone);
    const burst = this.bursts.get(k);
    if (!burst) return;
    burst.inFlightMedia = Math.max(0, burst.inFlightMedia - 1);
    if (burst.inFlightMedia === 0) {
      this.arm(k);
    }
  }

  /**
   * Enqueue a plain inbound text message. If media is already downloading or
   * settling for this customer, merges the text into the same burst; otherwise
   * buffers briefly so a follow-up photo or 2nd text bubble coalesces cleanly.
   */
  queueText(
    shopId: string,
    phone: string,
    item: {
      text: string;
      messageId: string | null;
      quotedContext?: TQuoted | null;
    },
  ): void {
    const trimmed = String(item.text || "").trim();
    if (!trimmed) return;
    const burst = this.getOrCreate(shopId, phone);
    // Replace bare URL/placeholder text when real human text arrives alongside media
    if (burst.texts.length === 1 && !isSubstantiveText(burst.texts[0])) {
      burst.texts = [trimmed];
    } else {
      burst.texts.push(trimmed);
    }
    if (item.messageId) burst.messageId = item.messageId;
    if (item.quotedContext) burst.quotedContext = item.quotedContext;
    if (burst.inFlightMedia === 0) {
      this.arm(this.key(shopId, phone));
    }
  }

  private arm(k: string): void {
    const burst = this.bursts.get(k);
    if (!burst) return;
    if (burst.timer) clearTimeout(burst.timer);
    const delay = burst.hasMedia ? this.mediaDelayMs : this.textDelayMs;
    burst.timer = setTimeout(() => {
      const current = this.bursts.get(k);
      if (!current) return;
      if (current.inFlightMedia > 0) {
        this.arm(k);
        return;
      }
      this.bursts.delete(k);

      const substantive = current.texts.filter(isSubstantiveText);
      const combinedText = (substantive.length > 0 ? substantive : current.texts).join("\n").trim();
      if (!combinedText && !current.mediaType) return;

      this.onFlush(current.shopId, current.phone, {
        text: combinedText,
        mediaType: current.mediaType,
        mediaUrl: current.mediaUrl,
        mediaUrls: [...current.mediaUrls],
        messageId: current.messageId,
        quotedContext: current.quotedContext,
      });
    }, delay);
  }

  clearAll(): void {
    for (const burst of this.bursts.values()) {
      if (burst.timer) clearTimeout(burst.timer);
    }
    this.bursts.clear();
  }
}
