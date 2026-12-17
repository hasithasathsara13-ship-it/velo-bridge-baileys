import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  proto,
  type WASocket,
  type WAMessage,
  type WAMessageKey,
  type ConnectionState,
  type Contact,
  type WACallEvent,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import { pino } from "pino";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import * as QRCode from "qrcode";
import { getSupabase } from "./supabase.js";
import { AB, SendBlockedError, SendGuard } from "./antiBan.js";
import { InboundTurnCoalescer } from "./inboundCoalescer.js";

export { SendBlockedError } from "./antiBan.js";

/** Per-call options for outbound sends. */
export interface SendOpts {
  /** Longest this call may wait in the pacing queue before giving up (ms). */
  maxWaitMs?: number;
}
/** Bot/queue sends can wait a while; HTTP callers pass a shorter value. */
const DEFAULT_SEND_WAIT_MS = 60_000;
/** Hard cap on text bubbles per bot turn (a runaway model must not flood a chat). */
const MAX_BOT_BUBBLES = 8;

// ─── Disk-Cached Streaming Product Video Helpers (Zero RAM Spike / Low Egress) ──
const VIDEO_CACHE_DIR = path.resolve(process.cwd(), "cache", "videos");
const MAX_VIDEO_CACHE_BYTES = 500 * 1024 * 1024; // 500 MB LRU cap on VPS disk
const MAX_PRODUCT_VIDEO_BYTES = 22 * 1024 * 1024; // 20 MB product cap + small headroom
const MAX_CONCURRENT_VIDEO_SENDS = 2; // Cap global concurrent uploads so other businesses never slow down
const videoDownloadInFlight = new Map<string, Promise<{ filePath: string; mimetype: string }>>();
let activeVideoSends = 0;
const videoSendWaiters: Array<() => void> = [];

async function withVideoSendSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeVideoSends >= MAX_CONCURRENT_VIDEO_SENDS) {
    await new Promise<void>((resolve) => videoSendWaiters.push(resolve));
  }
  activeVideoSends++;
  try {
    return await fn();
  } finally {
    activeVideoSends = Math.max(0, activeVideoSends - 1);
    const next = videoSendWaiters.shift();
    if (next) next();
  }
}

function pruneVideoCacheIfNeeded(): void {
  try {
    if (!fs.existsSync(VIDEO_CACHE_DIR)) return;
    const entries = fs
      .readdirSync(VIDEO_CACHE_DIR)
      .filter((f) => !f.endsWith(".tmp"))
      .map((name) => {
        const full = path.join(VIDEO_CACHE_DIR, name);
        try {
          const st = fs.statSync(full);
          return { full, size: st.size, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((e): e is { full: string; size: number; mtimeMs: number } => Boolean(e));
    let total = entries.reduce((sum, e) => sum + e.size, 0);
    if (total <= MAX_VIDEO_CACHE_BYTES) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of entries) {
      if (total <= MAX_VIDEO_CACHE_BYTES * 0.8) break;
      try {
        fs.unlinkSync(e.full);
        total -= e.size;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* non-fatal */
  }
}

function inferVideoMetaFromUrl(videoUrl: string): { ext: string; mimetype: string } {
  const lower = videoUrl.toLowerCase();
  if (/\.mov(?:$|[?#])/.test(lower)) return { ext: "mov", mimetype: "video/quicktime" };
  if (/\.webm(?:$|[?#])/.test(lower)) return { ext: "webm", mimetype: "video/webm" };
  if (/\.3gp(?:$|[?#])/.test(lower)) return { ext: "3gp", mimetype: "video/3gpp" };
  return { ext: "mp4", mimetype: "video/mp4" };
}

async function ensureCachedProductVideo(
  videoUrl: string,
): Promise<{ filePath: string; mimetype: string }> {
  const cleanUrl = videoUrl.trim();
  const { ext, mimetype } = inferVideoMetaFromUrl(cleanUrl);
  const hash = crypto.createHash("sha256").update(cleanUrl).digest("hex").slice(0, 24);
  const filePath = path.join(VIDEO_CACHE_DIR, `${hash}.${ext}`);

  try {
    const st = fs.statSync(filePath);
    if (st.size > 0) {
      // Touch mtime for LRU freshness
      const now = new Date();
      fs.utimesSync(filePath, now, now);
      return { filePath, mimetype };
    }
  } catch {
    /* cache miss */
  }

  const existing = videoDownloadInFlight.get(cleanUrl);
  if (existing) return existing;

  const downloadPromise = (async () => {
    fs.mkdirSync(VIDEO_CACHE_DIR, { recursive: true });
    const tmpPath = `${filePath}.${Date.now()}.tmp`;
    try {
      const res = await fetch(cleanUrl, { signal: AbortSignal.timeout(45_000) });
      if (!res.ok || !res.body) {
        throw new Error(`Failed to fetch product video_url: HTTP ${res.status}`);
      }
      const declaredLen = Number(res.headers.get("content-length") || 0);
      if (declaredLen > MAX_PRODUCT_VIDEO_BYTES) {
        throw new Error(`Product video exceeds 20 MB limit (${(declaredLen / (1024 * 1024)).toFixed(1)} MB)`);
      }
      const contentType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      const resolvedMime = contentType.startsWith("video/") ? contentType : mimetype;
      const nodeStream = Readable.fromWeb(res.body as unknown as import("stream/web").ReadableStream);
      await pipeline(nodeStream, fs.createWriteStream(tmpPath));
      const stat = fs.statSync(tmpPath);
      if (stat.size <= 0 || stat.size > MAX_PRODUCT_VIDEO_BYTES) {
        fs.unlinkSync(tmpPath);
        throw new Error(`Downloaded product video invalid size (${stat.size} bytes)`);
      }
      fs.renameSync(tmpPath, filePath);
      pruneVideoCacheIfNeeded();
      return { filePath, mimetype: resolvedMime };
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
      throw err;
    } finally {
      videoDownloadInFlight.delete(cleanUrl);
    }
  })();

  videoDownloadInFlight.set(cleanUrl, downloadPromise);
  return downloadPromise;
}

// ─── Types ───────────────────────────────────────────────────────────────────

interface QuotedContextResult {
  replyToId: string | null;
  replySnippet: string | null;
  productName?: string;
  variantLabel?: string;
  imageIndex?: number;
  totalImages?: number;
  imageUrl?: string;
  quotedText?: string;
  color?: string;
}

/** Pre-mapped color variants per product photo (1-based index) */
const PRODUCT_IMAGE_COLORS: Record<string, string[]> = {
  "bag design 1": [
    "Dark Brown (තද දුඹුරු)",
    "Black (කළු)",
    "Beige / Cream (ක්‍රීම් / බේජ්)",
    "Tan Brown (ටෑන් දුඹුරු)",
    "Olive Grey (ඔලිව් අළු)",
    "Navy Blue (තද නිල්)",
    "Rose Pink (රෝස)",
    "Light Grey (ලා අළු)",
    "Maroon (මැරූන්)",
    "Mocha Brown (මෝකා දුඹුරු)",
  ],
  "bag design 2": [
    "Beige / Cream (ක්‍රීම් / බේජ්)",
    "Maroon (මැරූන්)",
    "Rose Pink (රෝස)",
    "Dark Brown (තද දුඹුරු)",
    "Black (කළු)",
    "Magenta Pink (මැජෙන්ටා රෝස)",
    "Light Ash / Grey (ලා අළු)",
    "Dark Grey (තද අළු)",
    "Navy Blue (තද නිල්)",
    "Mocha Brown (මෝකා දුඹුරු)",
  ],
};

export type SessionStatus = "disconnected" | "connecting" | "qr" | "connected";

export interface SessionInfo {
  shopId: string;
  status: SessionStatus;
  qrCode: string | null;
  pairingCode: string | null;
  phoneNumber: string | null;
}

// ─── Constants ───────────────────────────────────────────────────────────────

const SESSIONS_DIR = path.join(process.cwd(), "sessions");
if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const STORAGE_BUCKET = "product-images";

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });

const DELIVERY_RANK: Record<string, number> = { sent: 1, delivered: 2, read: 3 };

function statusToDelivery(status: number): "sent" | "delivered" | "read" | null {
  if (status === proto.WebMessageInfo.Status.SERVER_ACK) return "sent";
  if (status === proto.WebMessageInfo.Status.DELIVERY_ACK) return "delivered";
  if (
    status === proto.WebMessageInfo.Status.READ ||
    status === proto.WebMessageInfo.Status.PLAYED
  ) {
    return "read";
  }
  return null;
}

// ─── Media Helpers ───────────────────────────────────────────────────────────

function extForMime(mime: string): string {
  const m = (mime || "").toLowerCase().split(";")[0].trim();
  if (m === "image/jpeg") return "jpg";
  if (m === "image/png") return "png";
  if (m === "image/webp") return "webp";
  if (m === "application/pdf") return "pdf";
  if (m.includes("ogg") || m.includes("opus")) return "ogg";
  if (m.includes("mpeg")) return "mp3";
  if (m.includes("mp4") || m.includes("m4a")) return "m4a";
  if (m.startsWith("image/")) return "jpg";
  if (m.startsWith("audio/")) return "ogg";
  return "bin";
}

/** Extract just the digits of a jid's user part, dropping any device suffix
 *  (`user:12@server`) and the server domain. Used as a stable map key so the
 *  same contact matches whether addressed via @lid or @s.whatsapp.net. */
function jidUserDigits(jid: string | null | undefined): string {
  return String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
}

// ─── Concurrency / timeout helpers ───────────────────────────────────────────

/** Resolve with `p`'s value, or `fallback` if it has not settled within `ms`.
 *  Never rejects. Used so a slow database can't stall connection handling. */
function withTimeout<T>(p: PromiseLike<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    Promise.resolve(p).then(
      (v) => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}

/** Tiny FIFO limiter: at most `concurrency` jobs run at once, the rest queue. */
function createLimiter(concurrency: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const pump = () => {
    while (active < concurrency && queue.length) {
      const job = queue.shift()!;
      active++;
      job();
    }
  };
  return function limit<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      queue.push(() => {
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => { active--; pump(); });
      });
      pump();
    });
  };
}

/** Process-wide cap on background contact-sync DB work. A freshly paired
 *  number can deliver thousands of contacts at once; without this each one
 *  fired its own concurrent Supabase queries and starved every other business. */
const contactSyncLimit = createLimiter(3);

/** Max time to wait for an image/audio/file download before giving up. */
const MEDIA_FETCH_TIMEOUT_MS = 30_000;
/** Bot HTTP call: the frontend route may run up to 60s (maxDuration), so wait a bit longer. */
const BOT_FETCH_TIMEOUT_MS = 65_000;
/** Pauses before retry #1 and #2 when the bot endpoint fails fast (network error / 5xx / 429). */
const BOT_RETRY_DELAYS_MS = [2000, 5000];
/** Safety net: a single customer turn (AI call + typed replies) must never hold its chat queue longer than this. */
const BOT_TURN_WATCHDOG_MS = 240_000;
/** How many customers of ONE business may have a bot turn running at once. The rest wait their turn. */
const BOT_MAX_CONCURRENT_PER_SESSION = Math.max(1, Number(process.env.BOT_MAX_CONCURRENT_PER_SESSION) || 4);

// ─── Dynamic WhatsApp Web Version Cache ──────────────────────────────────────
// WhatsApp periodically rejects stale bundled Baileys versions with HTTP 405.
// Cache the live version from web.whatsapp.com across all sessions (30m TTL)
// and automatically invalidate on any 405 close so reconnects self-heal.
const WA_VERSION_TTL_MS = 30 * 60 * 1000;
let cachedWaVersion: { version: [number, number, number]; fetchedAt: number } | null = null;
let waVersionInFlight: Promise<[number, number, number] | undefined> | null = null;

function invalidateWaWebVersionCache(): void {
  cachedWaVersion = null;
}

async function getWaWebVersion(forceRefresh = false): Promise<[number, number, number] | undefined> {
  if (!forceRefresh && cachedWaVersion && Date.now() - cachedWaVersion.fetchedAt < WA_VERSION_TTL_MS) {
    return cachedWaVersion.version;
  }
  if (waVersionInFlight) return waVersionInFlight;

  waVersionInFlight = (async () => {
    try {
      const res = await withTimeout(fetchLatestWaWebVersion({}), 8_000, null);
      if (res?.version && Array.isArray(res.version) && res.version.length === 3) {
        const ver = res.version as [number, number, number];
        const prev = cachedWaVersion?.version?.join(".");
        cachedWaVersion = { version: ver, fetchedAt: Date.now() };
        if (prev !== ver.join(".")) {
          console.log(`[bridge-baileys] Using live WA Web version: ${ver.join(".")} (isLatest=${res.isLatest})`);
        }
        return ver;
      }
    } catch (err: any) {
      console.warn("[bridge-baileys] fetchLatestWaWebVersion failed:", err?.message || err);
    }

    if (cachedWaVersion) return cachedWaVersion.version;

    try {
      const fb = await withTimeout(fetchLatestBaileysVersion(), 5_000, null);
      if (fb?.version && Array.isArray(fb.version) && fb.version.length === 3) {
        return fb.version as [number, number, number];
      }
    } catch {
      /* fall back to Baileys default */
    }
    return undefined;
  })().finally(() => {
    waVersionInFlight = null;
  });

  return waVersionInFlight;
}

async function uploadInboundMedia(shopId: string, buffer: Buffer, mime: string): Promise<string | null> {
  try {
    const sb = getSupabase();
    const ext = extForMime(mime);
    const fileName = `wa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const storagePath = `bridge/${shopId}/inbound/${fileName}`;
    const { error } = await sb.storage.from(STORAGE_BUCKET).upload(storagePath, buffer, {
      contentType: mime.split(";")[0].trim(),
      upsert: false,
    });
    if (error) {
      console.error("[sm] upload failed:", error.message);
      return null;
    }
    const { data } = sb.storage.from(STORAGE_BUCKET).getPublicUrl(storagePath);
    return data?.publicUrl || null;
  } catch (e) {
    console.error("[sm] uploadInboundMedia:", e);
    return null;
  }
}

// ─── Session Class ───────────────────────────────────────────────────────────

export class Session {
  private sock: WASocket | null = null;
  private info: SessionInfo;
  private pairingPhone: string | null = null;
  private pairingRequested = false;
  private authDir: string;
  private saveCreds: (() => Promise<void>) | null = null;
  private reconnecting = false;
  // Consecutive reconnects since the socket last reached a healthy state
  // (QR shown or connection open). Drives exponential backoff.
  private reconnectAttempts = 0;
  // Set when this Session object is deliberately discarded (closeSocket/destroy).
  // Ending the socket fires a 'close' event; without this guard that event would
  // schedule a reconnect on the discarded object and it would fight the
  // replacement Session for the same credentials.
  private stopped = false;
  // Anti-ban: pacing, caps, warm-up, opt-out and circuit breaker for this number.
  readonly guard: SendGuard;
  // True when the first connect() of this Session started from unregistered
  // credentials (i.e. a brand-new QR/pairing) — that starts the warm-up clock.
  private wasUnpaired = false;
  // Consecutive "this number is being rejected" closes (403/411/500).
  private fatalStrikes = 0;
  // Last inbound message key per customer so we can mark it read before replying.
  private lastInboundKey = new Map<string, { key: WAMessageKey; at: number }>();
  private proactiveQueue: Array<{ phone: string; items: Array<{ text: string; imageUrl?: string | null }> }> = [];
  private proactiveDraining = false;
  private proactiveTimer: ReturnType<typeof setTimeout> | null = null;
  private proactiveWake: (() => void) | null = null;
  private lidMapTimer: ReturnType<typeof setTimeout> | null = null;
  private chatJidTimer: ReturnType<typeof setTimeout> | null = null;
  private processedMsgIds = new Set<string>();
  /** Fast in-memory map of WhatsApp message id -> image URL for instant quoted message resolution */
  private sentImageUrls = new Map<string, string>();
  // Remember the exact jid a phone number last messaged from (handles @lid
  // contacts that can only be reached via their lid jid, not phone@s.whatsapp.net).
  private phoneToChatJid = new Map<string, string>();
  private chatJidPath: string;
  private chatJidDirty = false;
  // Maps a contact's LID digits -> their real phone number. Needed because
  // WhatsApp only ever exposes a *sender's* phone number, never a recipient's:
  // for an owner-sent (fromMe) message to a privacy-mode contact, the only
  // addressing we get is the contact's @lid jid. Persisted to disk so it
  // survives restarts.
  private lidToPhone = new Map<string, string>();
  private lidMapPath: string;
  private lidMapDirty = false;
  // Reverse index of lidToPhone's values — lets resolveLidViaUsync skip phones
  // whose LID we already know instead of re-querying them on every miss.
  private mappedPhones = new Set<string>();
  // Per-chat in-flight bridge-send counter, and resolved ids of bridge-initiated
  // sends. Distinguishes messages the bridge itself sent (admin-panel sends, bot
  // replies) from messages the owner typed manually on their paired phone.
  private pendingBridgeSends = new Map<string, number>();
  private bridgeSentMessageIds = new Set<string>();
  // Outbound/inbound proto bodies so Baileys can satisfy retry receipts
  // (fixes "Waiting for this message" when the phone asks for a resend).
  private recentMessages = new Map<string, proto.IMessage>();
  private placeholderResendRequested = new Set<string>();

  constructor(shopId: string, phoneForPairing?: string) {
    this.info = { shopId, status: "connecting", qrCode: null, pairingCode: null, phoneNumber: null };
    this.pairingPhone = phoneForPairing?.replace(/[^\d]/g, "") || null;
    this.authDir = path.join(SESSIONS_DIR, shopId);
    this.lidMapPath = path.join(this.authDir, "lid-map.json");
    this.chatJidPath = path.join(this.authDir, "chat-jids.json");
    if (!fs.existsSync(this.authDir)) fs.mkdirSync(this.authDir, { recursive: true });
    this.guard = new SendGuard(shopId, path.join(this.authDir, "antiban.json"));
    this.guard.load();
  }

  // ─── LID ↔ phone map (persisted) ─────────────────────────────────────────

  private loadLidMap(): void {
    try {
      if (!fs.existsSync(this.lidMapPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.lidMapPath, "utf8")) as Record<string, string>;
      for (const [lid, phone] of Object.entries(raw)) {
        if (lid && phone) {
          this.lidToPhone.set(lid, phone);
          this.mappedPhones.add(phone);
        }
      }
      console.log(`[session ${this.info.shopId}] loaded ${this.lidToPhone.size} lid->phone mappings`);
    } catch (e: any) {
      console.warn(`[session ${this.info.shopId}] failed to load lid map:`, e?.message || e);
    }
  }

  /** Schedule a coalesced write. Mappings arrive in bursts (thousands during
   *  the first contact sync); writing the whole file synchronously for each
   *  one blocked the shared event loop and froze every business. */
  private saveLidMap(): void {
    if (!this.lidMapDirty || this.lidMapTimer) return;
    this.lidMapTimer = setTimeout(() => {
      this.lidMapTimer = null;
      this.flushLidMap();
    }, 2000);
  }

  private flushLidMap(): void {
    if (this.lidMapTimer) {
      clearTimeout(this.lidMapTimer);
      this.lidMapTimer = null;
    }
    if (!this.lidMapDirty) return;
    this.lidMapDirty = false;
    try {
      const obj: Record<string, string> = {};
      for (const [lid, phone] of this.lidToPhone) obj[lid] = phone;
      fs.writeFileSync(this.lidMapPath, JSON.stringify(obj), "utf8");
    } catch (e: any) {
      console.warn(`[session ${this.info.shopId}] failed to save lid map:`, e?.message || e);
    }
  }

  private loadChatJids(): void {
    try {
      if (!fs.existsSync(this.chatJidPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.chatJidPath, "utf8")) as Record<string, string>;
      for (const [phone, jid] of Object.entries(raw)) {
        if (phone && jid) this.phoneToChatJid.set(phone, jid);
      }
      console.log(`[session ${this.info.shopId}] loaded ${this.phoneToChatJid.size} chat jids`);
    } catch (e: any) {
      console.warn(`[session ${this.info.shopId}] failed to load chat jids:`, e?.message || e);
    }
  }

  private saveChatJids(): void {
    if (!this.chatJidDirty || this.chatJidTimer) return;
    this.chatJidTimer = setTimeout(() => {
      this.chatJidTimer = null;
      this.flushChatJids();
    }, 2000);
  }

  private flushChatJids(): void {
    if (this.chatJidTimer) {
      clearTimeout(this.chatJidTimer);
      this.chatJidTimer = null;
    }
    if (!this.chatJidDirty) return;
    this.chatJidDirty = false;
    try {
      const obj: Record<string, string> = {};
      for (const [phone, jid] of this.phoneToChatJid) obj[phone] = jid;
      fs.writeFileSync(this.chatJidPath, JSON.stringify(obj), "utf8");
    } catch (e: any) {
      console.warn(`[session ${this.info.shopId}] failed to save chat jids:`, e?.message || e);
    }
  }

  /** Drop pending debounced writes (used when the auth dir is being wiped). */
  private cancelPendingSaves(): void {
    this.guard.cancel();
    this.stopProactive();
    if (this.lidMapTimer) { clearTimeout(this.lidMapTimer); this.lidMapTimer = null; }
    if (this.chatJidTimer) { clearTimeout(this.chatJidTimer); this.chatJidTimer = null; }
    this.lidMapDirty = false;
    this.chatJidDirty = false;
  }

  /** Remember the outbound jid for a phone. Real mobiles stay on @s.whatsapp.net.
   *  Sending those chats to @lid is rejected with 479 (smax-invalid). */
  private rememberChatJid(phoneDigits: string, jid: string): void {
    const phone = String(phoneDigits || "").replace(/\D/g, "");
    if (!phone || !jid || jid === "status@broadcast" || jid.endsWith("@g.us")) return;
    let dest = jid;
    if (dest.includes("@lid") && this.phoneFromPn(phone)) {
      dest = `${phone}@s.whatsapp.net`;
    }
    if (this.phoneToChatJid.get(phone) === dest) return;
    this.phoneToChatJid.set(phone, dest);
    this.chatJidDirty = true;
    this.saveChatJids();
  }

  /** A PN jid's digits, or "" when this is a LID / not a real mobile number. */
  private phoneFromPn(pn: string | null | undefined): string {
    const raw = String(pn || "");
    if (!raw || raw.includes("@lid")) return "";
    const digits = jidUserDigits(raw);
    if (digits.length < 8 || digits.length > 15) return "";
    // Bare 14–15 digit ids are usually LIDs, not E.164 mobiles.
    if (!raw.includes("@s.whatsapp.net") && !raw.includes("@c.us") && digits.length >= 14) return "";
    return digits;
  }

  /** waId -> highest delivery rank already written (skips duplicate receipts). */
  private deliveryRankCache = new Map<string, number>();

  private async applyDeliveryStatus(
    waId: string,
    next: "sent" | "delivered" | "read",
  ): Promise<void> {
    if (!waId) return;
    // WhatsApp fires several receipts per message (server ack, delivered, read,
    // and duplicates from both messages.update and message-receipt.update).
    // Skip anything that is not an upgrade over what this process already
    // wrote, so repeated events never touch the database.
    const nextRank = DELIVERY_RANK[next] || 0;
    if ((this.deliveryRankCache.get(waId) || 0) >= nextRank) return;
    try {
      const sb = getSupabase();
      // ONE conditional UPDATE instead of SELECT + UPDATE: only rows whose
      // status is lower than `next` (or empty) are changed, so a tick can never
      // move backwards (read -> delivered) and a no-op costs no write.
      const sameOrHigher = Object.keys(DELIVERY_RANK).filter((s) => (DELIVERY_RANK[s] || 0) >= nextRank);
      const { data: updatedRows, error } = await sb
        .from("messages")
        .update({ delivery_status: next })
        .eq("shop_id", this.info.shopId)
        .eq("wa_message_id", waId)
        .or(`delivery_status.is.null,delivery_status.not.in.(${sameOrHigher.join(",")})`)
        .select("id");
      if (!error && Array.isArray(updatedRows) && updatedRows.length > 0) {
        this.deliveryRankCache.set(waId, nextRank);
        if (this.deliveryRankCache.size > 3000) {
          const oldest = this.deliveryRankCache.keys().next().value;
          if (oldest !== undefined) this.deliveryRankCache.delete(oldest);
        }
      }
      if (error) {
        console.warn(`[session ${this.info.shopId}] delivery_status ${next} failed:`, error.message);
      }
    } catch (e) {
      console.warn(`[session ${this.info.shopId}] delivery_status update error:`, e);
    }
  }

  /** Link a just-sent WhatsApp id onto the dashboard row so ticks can update. */
  private async attachOutgoingWaId(
    phone: string,
    waId: string,
    contentHint?: string | null,
  ): Promise<void> {
    if (!waId) return;
    const digits = String(phone || "").replace(/\D/g, "");
    try {
      const sb = getSupabase();
      const shopId = this.info.shopId;
      if (contentHint) {
        const { data } = await sb
          .from("messages")
          .select("id")
          .eq("shop_id", shopId)
          .eq("phone_number", digits)
          .in("role", ["model", "admin"])
          .eq("content", contentHint)
          .is("wa_message_id", null)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (data?.id) {
          await sb
            .from("messages")
            .update({ wa_message_id: waId, delivery_status: "sent" })
            .eq("id", data.id);
          return;
        }
      }
      const hint = String(contentHint || "");
      const allowPending =
        Boolean(hint) &&
        !/^https?:\/\//i.test(hint) &&
        !hint.includes("wa-media:");
      if (allowPending) {
        const since = new Date(Date.now() - 2 * 60 * 1000).toISOString();
        const { data: pending } = await sb
          .from("messages")
          .select("id")
          .eq("shop_id", shopId)
          .eq("phone_number", digits)
          .in("role", ["model", "admin"])
          .is("wa_message_id", null)
          .gte("created_at", since)
          .order("created_at", { ascending: true })
          .limit(1)
          .maybeSingle();
        if (pending?.id) {
          await sb
            .from("messages")
            .update({ wa_message_id: waId, delivery_status: "sent" })
            .eq("id", pending.id);
          return;
        }
      }
      await this.applyDeliveryStatus(waId, "sent");
    } catch (e) {
      console.warn(`[session ${this.info.shopId}] attachOutgoingWaId failed:`, e);
    }
  }

  private cacheMessage(id: string | null | undefined, message: proto.IMessage | null | undefined): void {
    if (!id || !message) return;
    this.recentMessages.set(id, message);
    if (this.recentMessages.size > 300) {
      const first = this.recentMessages.keys().next().value;
      if (first) this.recentMessages.delete(first);
    }
  }

  private keyFields(key: WAMessageKey): Record<string, string | undefined> {
    return key as unknown as Record<string, string | undefined>;
  }

  private lidMapping(): {
    getPNForLID?: (jid: string) => Promise<string | null>;
    getLIDForPN?: (jid: string) => Promise<string | null>;
    storeLIDPNMappings?: (pairs: Array<{ lid: string; pn: string }>) => Promise<void>;
  } | undefined {
    return (this.sock as { signalRepository?: { lidMapping?: ReturnType<Session["lidMapping"]> } } | null)?.signalRepository?.lidMapping;
  }

  private keyPn(key: WAMessageKey): string {
    const extra = this.keyFields(key);
    return (
      this.phoneFromPn(extra.remoteJidAlt) ||
      this.phoneFromPn(extra.senderPn) ||
      this.phoneFromPn(extra.participantPn) ||
      this.phoneFromPn(extra.participantAlt) ||
      ""
    );
  }

  private keyLid(key: WAMessageKey): string {
    const extra = this.keyFields(key);
    const jid = key.remoteJid || "";
    if (jid.includes("@lid")) return jid;
    if (String(extra.remoteJidAlt || "").includes("@lid")) return String(extra.remoteJidAlt);
    if (extra.senderLid) return extra.senderLid;
    if (extra.participantLid) return extra.participantLid;
    return "";
  }

  private async persistLidPn(lidJid: string | null | undefined, phone: string): Promise<void> {
    const ph = String(phone || "").replace(/\D/g, "");
    if (!lidJid || !ph) return;
    this.rememberLid(lidJid, ph);
    try {
      const mapping = this.lidMapping();
      if (!mapping?.storeLIDPNMappings) return;
      const lid = lidJid.includes("@") ? lidJid : `${jidUserDigits(lidJid)}@lid`;
      await mapping.storeLIDPNMappings([{ lid, pn: `${ph}@s.whatsapp.net` }]);
    } catch {
      /* mapping store is best-effort */
    }
  }

  /**
   * If the first messages were stored under a LID (no phone yet) and WhatsApp
   * later reveals the real number, move that chat onto the real number so the
   * dashboard and bot don't stay stuck on the LID.
   */
  private async migrateStoredPhone(fromDigits: string, toDigits: string): Promise<void> {
    if (!fromDigits || !toDigits || fromDigits === toDigits) return;
    try {
      const sb = getSupabase();
      const shopId = this.info.shopId;
      const { data: taken } = await sb
        .from("customers")
        .select("phone_number")
        .eq("shop_id", shopId)
        .eq("phone_number", toDigits)
        .maybeSingle();
      await sb.from("messages").update({ phone_number: toDigits }).eq("shop_id", shopId).eq("phone_number", fromDigits);
      if (taken) {
        await sb.from("customers").delete().eq("shop_id", shopId).eq("phone_number", fromDigits);
      } else {
        await sb.from("customers").update({ phone_number: toDigits }).eq("shop_id", shopId).eq("phone_number", fromDigits);
      }
      console.log(`[session ${shopId}] moved chat ${fromDigits} -> ${toDigits}`);
    } catch (e: any) {
      console.warn(`[session ${this.info.shopId}] lid phone migrate failed:`, e?.message || e);
    }
  }

  /** Record a lid<->phone association from any source. */
  private rememberLid(lidJidOrDigits: string | null | undefined, phone: string): void {
    const lid = jidUserDigits(lidJidOrDigits);
    const ph = String(phone || "").replace(/\D/g, "");
    if (!lid || !ph || lid === ph) return;
    if (this.lidToPhone.get(lid) === ph) return;
    this.lidToPhone.set(lid, ph);
    this.mappedPhones.add(ph);
    this.lidMapDirty = true;
    this.saveLidMap();
  }

  getInfo(): SessionInfo {
    return { ...this.info };
  }

  // ─── Connection lifecycle ────────────────────────────────────────────────

  async connect(): Promise<void> {
    // connect() is re-entered on every reconnect — only read from disk once.
    if (this.lidToPhone.size === 0) this.loadLidMap();
    if (this.phoneToChatJid.size === 0) this.loadChatJids();

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    this.saveCreds = saveCreds;
    // Sticky: once true it stays true for this Session (the post-scan restart
    // reconnects with registered creds, but it is still a brand-new number).
    if (!state.creds.registered) this.wasUnpaired = true;

    const waVersion = await getWaWebVersion();
    const sock = makeWASocket({
      ...(waVersion ? { version: waVersion } : {}),
      logger,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      maxMsgRetryCount: 8,
      shouldIgnoreJid: (jid) => jid === "status@broadcast",
      getMessage: async (key) => {
        const id = key?.id || "";
        return (id && this.recentMessages.get(id)) || undefined;
      },
    });
    this.sock = sock;

    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("connection.update", (update) => this.onConnectionUpdate(update));
    sock.ev.on("messages.upsert", ({ messages, type }) => {
      for (const msg of messages) {
        // Newly paired numbers often deliver live chats as "append" during the
        // first sync. Older sessions only see "notify", so they were unaffected.
        // Accept recent appends; skip the historical backlog so the bot doesn't
        // reply to old conversations.
        if (type === "append") {
          const rawTs = Number(msg.messageTimestamp || 0);
          const tsMs = rawTs > 1e12 ? rawTs : rawTs * 1000;
          if (!tsMs || Date.now() - tsMs > 3 * 60 * 1000) continue;
        } else if (type !== "notify") {
          continue;
        }
        this.dispatchWaMessage(msg);
      }
    });
    sock.ev.on("messages.update", (updates) => {
      for (const u of updates || []) {
        if (u?.update && u.key && (u.update.message || (u.update as any).messageStubType)) {
          this.dispatchWaMessage({ key: u.key, ...u.update } as WAMessage);
        }
        const waId = u?.key?.id;
        const st = u?.update?.status;
        if (waId && u.key?.fromMe && typeof st === "number") {
          const mapped = statusToDelivery(st);
          if (mapped) void this.applyDeliveryStatus(waId, mapped);
        }
      }
    });
    sock.ev.on("message-receipt.update", (updates) => {
      for (const u of updates || []) {
        const waId = u?.key?.id;
        if (!waId || u.key?.fromMe === false) continue;
        const r = u.receipt;
        const mapped =
          r?.readTimestamp || r?.playedTimestamp
            ? "read"
            : r?.receiptTimestamp
              ? "delivered"
              : null;
        if (mapped) void this.applyDeliveryStatus(waId, mapped);
      }
    });

    // Contact syncs are the richest source of lid<->phone pairs. Baileys 7
    // Contact is { id, lid?, phoneNumber? }.
    const onContacts = (contacts: Array<Partial<Contact> & { id?: string }>) => {
      for (const c of contacts || []) {
        const id = c.id || "";
        const phoneJid = c.phoneNumber || (!id.includes("@lid") ? id : "");
        const lidJid = c.lid || (id.includes("@lid") ? id : "");
        const phone = this.phoneFromPn(phoneJid);
        const profileName = c.notify || c.verifiedName || c.name || "";
        // Bulk syncs (first scan, reconnects) can carry thousands of contacts.
        // Push them through a process-wide limiter so they can't flood
        // Supabase or starve other businesses' live traffic.
        if (phone && profileName) {
          void contactSyncLimit(() => this.rememberPushName(phone, profileName, true)).catch(() => {});
        }
        if (lidJid && phone) {
          const lidDigits = jidUserDigits(lidJid);
          // A mapping we already knew was migrated when first learned; redoing
          // the 3-query migration for every contact on each resync is what
          // hammered the database after reconnects. Compute BEFORE
          // persistLidPn, which records the mapping synchronously.
          const alreadyMapped = this.lidToPhone.get(lidDigits) === phone;
          void this.persistLidPn(lidJid.includes("@") ? lidJid : `${lidDigits}@lid`, phone);
          if (!alreadyMapped) {
            void contactSyncLimit(() => this.migrateStoredPhone(lidDigits, phone)).catch(() => {});
          }
        }
      }
    };
    sock.ev.on("contacts.upsert", onContacts);
    sock.ev.on("contacts.update", onContacts);
    sock.ev.on("messaging-history.set", ({ contacts }) => {
      if (contacts?.length) onContacts(contacts);
    });

    sock.ev.on("lid-mapping.update" as any, (pair: { pn?: string; lid?: string }) => {
      const phone = this.phoneFromPn(pair?.pn);
      if (pair?.lid && phone) {
        void this.persistLidPn(pair.lid, phone);
        void this.migrateStoredPhone(jidUserDigits(pair.lid), phone);
      }
    });

    // Emitted when a contact shares their phone number for a LID chat.
    sock.ev.on("chats.phoneNumberShare" as any, (update: { lid?: string; jid?: string }) => {
      const phone = this.phoneFromPn(update?.jid);
      if (update?.lid && phone) {
        void this.persistLidPn(update.lid, phone);
        void this.migrateStoredPhone(jidUserDigits(update.lid), phone);
      }
    });

    // Handle incoming calls (missed calls / rejected without answering) — currently disabled for later implementation
    sock.ev.on("call", (calls: WACallEvent[]) => {
      if (!Session.ENABLE_MISSED_CALL_AUTO_REPLY) return;
      this.onCallUpdate(calls).catch((err) => console.error(`[session ${this.info.shopId}] call error:`, err));
    });

    // Phone pairing: request the code once creds are not yet registered.
    if (this.pairingPhone && !sock.authState.creds.registered && !this.pairingRequested) {
      this.pairingRequested = true;
      // Small delay lets the socket establish before requesting a code.
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(this.pairingPhone!);
          this.info.pairingCode = code;
          this.info.status = "qr";
          this.info.qrCode = null;
          console.log(`[session ${this.info.shopId}] PAIRING CODE: ${code}`);
        } catch (err: any) {
          console.error(`[session ${this.info.shopId}] pairing request failed:`, err?.message || err);
          this.pairingRequested = false;
        }
      }, 3000);
    }
  }

  private async onConnectionUpdate(update: Partial<ConnectionState>): Promise<void> {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !this.pairingPhone) {
      try {
        this.info.qrCode = await QRCode.toDataURL(qr);
        this.info.status = "qr";
        // The socket reached WhatsApp fine; keep QR refresh cycles fast.
        this.reconnectAttempts = 0;
      } catch (err) {
        console.error(`[session ${this.info.shopId}] QR encode error:`, err);
      }
    }

    if (connection === "open") {
      this.info.status = "connected";
      this.info.qrCode = null;
      this.info.pairingCode = null;
      this.reconnectAttempts = 0;
      this.fatalStrikes = 0;
      this.guard.onConnectionOpen(this.wasUnpaired);
      try {
        const me = this.sock?.authState?.creds?.me as { id?: string; jid?: string; phoneNumber?: string } | undefined;
        const id = me?.id || this.sock?.user?.id || "";
        const phoneJid =
          this.phoneFromPn(me?.phoneNumber) ||
          this.phoneFromPn(me?.jid) ||
          (!id.includes("@lid") ? jidUserDigits(id) : "");
        this.info.phoneNumber = phoneJid || null;
        if (!this.info.phoneNumber && id.includes("@lid")) {
          console.warn(`[session ${this.info.shopId}] connected identity is a LID (${id}); waiting for the phone jid`);
        }
      } catch {
        this.info.phoneNumber = null;
      }
      console.log(`[session ${this.info.shopId}] ready (${this.info.phoneNumber})`);
      await this.markConnected(true);
    }

    if (connection === "close") {
      const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      const timedOut = statusCode === DisconnectReason.timedOut || statusCode === 515;

      // These codes mean WhatsApp itself is refusing this login: another
      // connection took the session over (440), or the number/session is being
      // rejected (403 / 411 / 500). Retrying in a loop only makes it worse —
      // two instances fighting over one login is a well-known way to get a
      // number flagged, and a restricted number must not be hammered. Stop
      // reconnecting and surface it; the credentials are kept, so the owner can
      // resume from the dashboard once the cause is fixed.
      const replaced = statusCode === DisconnectReason.connectionReplaced;
      const rejected =
        statusCode === DisconnectReason.forbidden ||
        statusCode === DisconnectReason.multideviceMismatch ||
        statusCode === DisconnectReason.badSession;
      if (!loggedOut && (replaced || (rejected && ++this.fatalStrikes >= 3))) {
        this.stopped = true;
        this.stopProactive();
        this.guard.flush();
        this.info.status = "disconnected";
        console.error(
          `[session ${this.info.shopId}] STOPPED — WhatsApp closed the connection with code ${statusCode} ` +
            `(${replaced ? "the login was taken over by another connection; make sure only one bridge uses this number" : "the login was rejected; check the number in WhatsApp"}). ` +
            `Not reconnecting automatically — reconnect from the dashboard once resolved.`,
        );
        void this.markConnected(false);
        return;
      }

      if (loggedOut) {
        this.info.status = "disconnected";
        await this.markConnected(false);
        console.log(`[session ${this.info.shopId}] logged out — clearing auth`);
        this.cancelPendingSaves();
        try {
          fs.rmSync(this.authDir, { recursive: true, force: true });
          fs.mkdirSync(this.authDir, { recursive: true });
        } catch { /* ignore */ }
        return;
      }

      // Timeout errors (515) should NOT clear auth - just reconnect
      if (timedOut) {
        console.warn(`[session ${this.info.shopId}] connection timed out — reconnecting with existing auth`);
        this.info.status = "connecting";
        // Fire-and-forget: a slow database must never delay the reconnect.
        void this.markConnected(false);
        
        this.scheduleReconnect(5000); // first retry after 5s, then backs off
        return;
      }

      // Any other close reason (including the expected "restart required"
      // Baileys sends right after a QR/pairing scan) means we're about to
      // open a fresh socket and reconnect automatically. Report "connecting"
      // rather than "disconnected" here — the frontend treats "disconnected"
      // as a final state and stops polling, which would otherwise strand the
      // UI on the QR screen even though the bridge goes on to connect
      // successfully a few seconds later.
      this.info.status = "connecting";
      // Fire-and-forget: a slow database must never delay the reconnect.
      void this.markConnected(false);

      // HTTP 405 means WhatsApp rejected the client version — clear the cached
      // WA Web version so the very next reconnect fetches the newest live build.
      if (statusCode === 405) {
        invalidateWaWebVersionCache();
      }

      if (!this.reconnecting) {
        console.warn(`[session ${this.info.shopId}] connection closed (reconnecting) — reason: ${statusCode ?? "unknown"}`);
      }
      this.scheduleReconnect(3000); // first retry after 3s, then backs off
    }
  }

  /** Reconnect with exponential backoff (base, 2x, 4x ... capped at 60s).
   *  Resets once the socket shows a QR or opens. If connect() itself throws
   *  (e.g. a disk error) no 'close' event will ever arrive, so retry here
   *  instead of leaving the session stuck on "connecting" forever. */
  /** Feature flag for unanswered/ended call auto-reply (disabled for now; restore to true later). */
  private static readonly ENABLE_MISSED_CALL_AUTO_REPLY = false;
  /** Track incoming calls to detect if answered or missed. */
  private callStates = new Map<string, { answered: boolean; handled: boolean; callerPn?: string; timestamp: number }>();
  /** Cooldown: max 1 missed-call auto-reply per customer phone every 10 minutes. */
  private lastMissedCallReplyAt = new Map<string, number>();

  private async onCallUpdate(calls: WACallEvent[]): Promise<void> {
    if (!Session.ENABLE_MISSED_CALL_AUTO_REPLY) return;
    for (const call of calls || []) {
      const callId = call?.id;
      if (!callId) continue;

      // Ignore old call events (older than 3 minutes) e.g. during reconnect/history sync
      if (call.date && Date.now() - call.date.getTime() > 3 * 60 * 1000) continue;

      let state = this.callStates.get(callId);
      if (!state) {
        state = { answered: false, handled: false, callerPn: call.callerPn, timestamp: Date.now() };
        this.callStates.set(callId, state);
      }
      if (call.callerPn && !state.callerPn) {
        state.callerPn = call.callerPn;
      }

      // An answered call on the phone arrives here as terminate with
      // reason "accepted_elsewhere", not as "accept". That must not send
      // the busy message. A plain terminate is the call ending, not a miss.
      const reason = String((call as { reason?: string }).reason || "").toLowerCase();
      const answered =
        call.status === "accept" ||
        call.status === "preaccept" ||
        reason.includes("accept");
      if (answered) {
        state.answered = true;
        continue;
      }

      const ownerCut =
        call.status === "reject" ||
        reason.includes("reject") ||
        reason.includes("declin");
      const notAnswered = call.status === "timeout" || reason === "timeout" || reason === "busy";
      const isMissed = (ownerCut || notAnswered) && !state.answered;

      if (isMissed && !state.answered && !state.handled) {
        state.handled = true;
        if (call.isGroup) continue;

        const fromJid = call.from || call.chatId || "";
        let phone = this.phoneFromPn(call.callerPn) || this.phoneFromPn(fromJid);
        if (!phone && fromJid.includes("@lid")) {
          phone = this.lidToPhone.get(jidUserDigits(fromJid)) || "";
          if (!phone) {
            phone = await this.resolveLidViaUsync(jidUserDigits(fromJid)).catch(() => "");
          }
        }
        if (!phone) {
          phone = jidUserDigits(fromJid);
        }
        if (!phone || phone.length < 8) continue;

        const now = Date.now();
        const lastReply = this.lastMissedCallReplyAt.get(phone) || 0;
        if (now - lastReply < 10 * 60 * 1000) continue; // 10-minute cooldown
        this.lastMissedCallReplyAt.set(phone, now);

        if (this.callStates.size > 500) {
          const oldest = this.callStates.keys().next().value;
          if (oldest !== undefined) this.callStates.delete(oldest);
        }
        if (this.lastMissedCallReplyAt.size > 500) {
          const oldest = this.lastMissedCallReplyAt.keys().next().value;
          if (oldest !== undefined) this.lastMissedCallReplyAt.delete(oldest);
        }

        console.log(`[call] Unanswered call detected via call-event (${call.status}${reason ? `/${reason}` : ""}) from ${phone}`);
        void this.handleMissedCallAutoReply(phone);
      }
    }
  }

  private async handleMissedCallAutoReply(phone: string): Promise<void> {
    if (!Session.ENABLE_MISSED_CALL_AUTO_REPLY) return;
    try {
      const sb = getSupabase();
      const shopId = this.info.shopId;

      // Ensure customer record exists
      await sb.from("customers").upsert(
        { shop_id: shopId, phone_number: phone, bot_active: true },
        { onConflict: "shop_id,phone_number", ignoreDuplicates: true },
      );

      // Check language from recent messages with this customer
      const { data: recentMsgs } = await sb
        .from("messages")
        .select("content")
        .eq("shop_id", shopId)
        .eq("phone_number", phone)
        .order("created_at", { ascending: false })
        .limit(6);

      const recentText = (recentMsgs || []).map((m: any) => m.content || "").join(" ");
      const hasSinhala = /[\u0D80-\u0DFF]/.test(recentText);
      const hasSinglish = /\b(meka|eka|denna|puluwanda|kiyada|thiyenawada|ow|neha|mata|oyata|karanna|enna)\b/i.test(recentText);
      const isSinhala = hasSinhala || hasSinglish || ((recentMsgs?.length || 0) === 0 && phone.startsWith("94"));

      const replyText = isSinhala
        ? "Sorry, මේ මොහොතේ අප කාර්යබහුල බැවින් ඔබගේ ඇමතුමට සම්බන්ධ වීමට නොහැකි. අප ඉක්මනින්ම ඔබව සම්බන්ධ කරගන්නෙමු. Thanks!"
        : "Sorry, we missed your call as we are busy at the moment. We will get back to you shortly. Thanks!";

      console.log(`[call] Missed call from ${phone} -> sending ${isSinhala ? "Sinhala" : "English"} auto-reply`);

      let sentId = "";
      await this.sendReplyPiece(phone, "missed call auto-reply", async () => {
        const res = await this.sendText(phone, replyText);
        sentId = res?.id || "";
        return res;
      });

      await sb.from("messages").insert({
        shop_id: shopId,
        phone_number: phone,
        role: "model",
        content: replyText,
        delivery_status: "sent",
        ...(sentId ? { wa_message_id: sentId } : {}),
      });
    } catch (e: any) {
      console.error(`[call] Failed to send missed call auto-reply to ${phone}:`, e?.message || e);
    }
  }

  private scheduleReconnect(baseMs: number): void {
    if (this.reconnecting || this.stopped) return;
    this.reconnecting = true;
    const delay = Math.min(baseMs * 2 ** this.reconnectAttempts, 60_000);
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 10);
    setTimeout(() => {
      this.reconnecting = false;
      if (this.stopped) return;
      this.connect().catch((e) => {
        console.error(`[session ${this.info.shopId}] reconnect failed:`, e);
        this.scheduleReconnect(baseMs);
      });
    }, delay);
  }

  /** Initial connect that keeps retrying if it throws before any socket exists. */
  startConnect(): void {
    this.connect().catch((e) => {
      console.error(`[session ${this.info.shopId}] connect failed:`, e?.message || e);
      this.scheduleReconnect(3000);
    });
  }

  private dispatchWaMessage(msg: WAMessage): void {
    const jid = msg.key.remoteJid || "";
    if (!jid || jid === "status@broadcast" || jid.endsWith("@g.us")) return;
    if (msg.key.fromMe) {
      if (this.isBridgeInitiated(msg)) return;
      this.handleOwnerSentMessage(msg).catch((e) => console.error("[msg-owner]", e));
      return;
    }
    this.handleIncoming(msg).catch((e) => console.error("[msg]", e));
  }

  private isChatContent(content: proto.IMessage | null | undefined): content is proto.IMessage {
    if (!content) return false;
    if (content.protocolMessage || content.senderKeyDistributionMessage || content.reactionMessage) return false;
    return Boolean(
      content.conversation ||
      content.extendedTextMessage ||
      content.imageMessage ||
      content.audioMessage ||
      content.videoMessage ||
      content.documentMessage ||
      content.stickerMessage,
    );
  }

  // ─── Bridge-send tracking ────────────────────────────────────────────────

  private async trackBridgeSend<T extends { key?: { id?: string | null } } | null | undefined>(
    jid: string,
    fn: () => Promise<T>
  ): Promise<T> {
    this.pendingBridgeSends.set(jid, (this.pendingBridgeSends.get(jid) || 0) + 1);
    try {
      let result: T;
      try {
        result = await fn();
        this.guard.recordSuccess();
      } catch (err) {
        // Feeds the circuit breaker (connectivity blips are ignored there).
        this.guard.recordFailure(err);
        throw err;
      }
      const sent = result as { key?: { id?: string | null }; message?: proto.IMessage } | null | undefined;
      const id = sent?.key?.id || "";
      if (id) {
        this.bridgeSentMessageIds.add(id);
        this.cacheMessage(id, sent?.message);
        setTimeout(() => this.bridgeSentMessageIds.delete(id), 15000);
      }
      return result;
    } finally {
      setTimeout(() => {
        const cur = this.pendingBridgeSends.get(jid) || 0;
        if (cur <= 1) this.pendingBridgeSends.delete(jid);
        else this.pendingBridgeSends.set(jid, cur - 1);
      }, 2000);
    }
  }

  private isBridgeInitiated(msg: WAMessage): boolean {
    const id = msg.key.id || "";
    const jid = msg.key.remoteJid || "";
    if (id && this.bridgeSentMessageIds.has(id)) {
      this.bridgeSentMessageIds.delete(id);
      return true;
    }
    return (this.pendingBridgeSends.get(jid) || 0) > 0;
  }

  // ─── Incoming Message Handler ────────────────────────────────────────────

  private resolveRealNumber(msg: WAMessage): string {
    const jid = msg.key.remoteJid || "";
    // Baileys 7 puts the PN on remoteJidAlt when the chat is @lid.
    const fromPn = this.keyPn(msg.key);
    if (fromPn) return fromPn;
    if (jid.includes("@lid")) {
      const known = this.lidToPhone.get(jidUserDigits(jid));
      if (known) return known;
    }
    if (!jid.includes("@lid")) return jidUserDigits(jid);
    return jidUserDigits(jid);
  }

  private async resolveRealNumberAsync(msg: WAMessage): Promise<string> {
    const jid = msg.key.remoteJid || "";
    const sync = this.resolveRealNumber(msg);
    const lidDigits = jid.includes("@lid") ? jidUserDigits(jid) : "";
    if (!lidDigits || (sync && sync !== lidDigits && this.phoneFromPn(sync))) return sync;
    try {
      const pn = await this.lidMapping()?.getPNForLID?.(jid);
      const mapped = this.phoneFromPn(pn);
      if (mapped) {
        void this.persistLidPn(jid, mapped);
        return mapped;
      }
    } catch {
      /* fall through */
    }
    return sync;
  }

  private async resolveOwnerCounterpartyNumber(msg: WAMessage): Promise<string> {
    const fromPn = this.resolveRealNumber(msg);
    if (fromPn && this.phoneFromPn(fromPn)) return fromPn;

    const jid = msg.key.remoteJid || "";
    if (!jid.includes("@lid")) return fromPn;

    const lid = jidUserDigits(jid);
    const known = this.lidToPhone.get(lid);
    if (known) return known;

    const resolved = await this.resolveLidViaUsync(lid).catch(() => "");
    if (resolved) return resolved;

    console.warn(`[session ${this.info.shopId}] could not map lid ${lid} to a phone number; falling back to lid digits`);
    return fromPn;
  }

  /** Look up this shop's known customer numbers via usync and find which one
   *  owns the given LID. Caches every mapping it learns. */
  private async resolveLidViaUsync(lid: string): Promise<string> {
    if (!this.sock) return "";
    try {
      const sb = getSupabase();
      const { data } = await sb
        .from("customers")
        .select("phone_number")
        .eq("shop_id", this.info.shopId)
        .order("created_at", { ascending: false })
        .limit(200);

      const phones = (data || [])
        .map((r) => String((r as { phone_number?: string }).phone_number || "").replace(/\D/g, ""))
        .filter((p) => p.length >= 8 && p.length <= 13);
      if (phones.length === 0) return "";

      const mapping = this.lidMapping();
      if (mapping?.getLIDForPN) {
        for (const p of phones) {
          const lidJid = await mapping.getLIDForPN(`${p}@s.whatsapp.net`);
          if (lidJid) {
            this.rememberLid(lidJid, p);
            if (jidUserDigits(lidJid) === lid) return p;
          }
          const hit = this.lidToPhone.get(lid);
          if (hit) return hit;
        }
      }

      const onWhatsApp = (this.sock as { onWhatsApp?: (...jids: string[]) => Promise<Array<{ jid?: string; lid?: string }> | undefined> }).onWhatsApp;
      if (onWhatsApp) {
        for (let i = 0; i < phones.length; i += 20) {
          const batch = phones.slice(i, i + 20);
          const results = await onWhatsApp(...batch.map((p) => `${p}@s.whatsapp.net`));
          for (const r of results || []) {
            const phone = this.phoneFromPn(r?.jid) || jidUserDigits(r?.jid);
            const rLid = jidUserDigits(r?.lid);
            if (rLid && phone) this.rememberLid(rLid, phone);
          }
          const hit = this.lidToPhone.get(lid);
          if (hit) return hit;
        }
      }
    } catch (e: any) {
      console.warn(`[session ${this.info.shopId}] usync lid lookup failed:`, e?.message || e);
    }
    return "";
  }

  private async resolveQuotedMessageContext(
    shopId: string,
    contextInfo: proto.IContextInfo | null | undefined,
  ): Promise<QuotedContextResult | null> {
    if (!contextInfo?.stanzaId) return null;
    const waId = String(contextInfo.stanzaId).trim();
    if (!waId) return null;

    try {
      const sb = getSupabase();
      const { data: quotedRow } = await sb
        .from("messages")
        .select("id, content, role, reply_snippet")
        .eq("shop_id", shopId)
        .eq("wa_message_id", waId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      let replyToId: string | null = quotedRow?.id || null;
      let replySnippet: string | null = null;
      let productName: string | undefined;
      let variantLabel: string | undefined;
      let variantPrice: number | undefined;
      let imageIndex: number | undefined;
      let totalImages: number | undefined;
      let imageUrl: string | undefined;
      let quotedText: string | undefined;
      let color: string | undefined;

      if (quotedRow?.content && /^https?:\/\//i.test(quotedRow.content)) {
        imageUrl = quotedRow.content.trim();
      } else if (this.sentImageUrls.has(waId)) {
        imageUrl = this.sentImageUrls.get(waId);
      }

      if (imageUrl) {
        if (!replyToId) {
          try {
            const { data: rowByUrl } = await sb
              .from("messages")
              .select("id")
              .eq("shop_id", shopId)
              .eq("content", imageUrl)
              .order("created_at", { ascending: false })
              .limit(1)
              .maybeSingle();
            if (rowByUrl?.id) replyToId = rowByUrl.id;
          } catch {}
        }

        try {
          const { data: prods } = await sb
            .from("products")
            .select("id, name, images, price_variants")
            .eq("shop_id", shopId)
            .eq("is_active", true);

          if (prods && prods.length > 0) {
            for (const prod of prods) {
              // 1. Check per-variant photos first
              const variants = Array.isArray((prod as any).price_variants) ? (prod as any).price_variants : [];
              const variantsWithPhoto = variants.filter(
                (v: any) => v && typeof v.image_url === "string" && /^https?:\/\//i.test(v.image_url.trim()),
              );
              const matchedVarIdx = variantsWithPhoto.findIndex((v: any) => {
                const vUrl = v.image_url.trim();
                return vUrl === imageUrl || vUrl.includes(imageUrl!) || imageUrl!.includes(vUrl);
              });
              if (matchedVarIdx >= 0) {
                const matchedVar = variantsWithPhoto[matchedVarIdx];
                productName = prod.name;
                variantLabel = typeof matchedVar.label === "string" ? matchedVar.label.trim() : undefined;
                if (typeof matchedVar.price === "number" && Number.isFinite(matchedVar.price)) {
                  variantPrice = matchedVar.price;
                }
                imageIndex = matchedVarIdx + 1;
                totalImages = variantsWithPhoto.length;
                break;
              }

              // 2. Fallback to main product images[]
              const rawImages = Array.isArray(prod.images)
                ? prod.images
                : (typeof prod.images === "string"
                    ? prod.images.replace(/[{}]/g, "").split(",").map((s: string) => s.trim().replace(/^"|"$/g, ""))
                    : []);
              const matchIdx = rawImages.findIndex((imgUrl: string) =>
                imgUrl && imageUrl && (imgUrl === imageUrl || imgUrl.includes(imageUrl) || imageUrl.includes(imgUrl))
              );
              if (matchIdx >= 0) {
                productName = prod.name;
                imageIndex = matchIdx + 1;
                totalImages = rawImages.length;
                break;
              }
            }
          }
        } catch (prodErr) {
          console.warn(`[quoted] product lookup failed for shop ${shopId}:`, prodErr);
        }

        if (productName && variantLabel) {
          const priceNote = variantPrice !== undefined ? ` — Rs.${variantPrice}` : "";
          replySnippet = `📷 Variant photo: ${productName} (${variantLabel}${priceNote})`;
        } else if (productName) {
          const normName = productName.toLowerCase().trim();
          const colorList = PRODUCT_IMAGE_COLORS[normName];
          color = (imageIndex && colorList && colorList[imageIndex - 1]) ? colorList[imageIndex - 1] : undefined;
          const colorLabel = color ? ` (${color})` : "";
          replySnippet = `📷 Photo ${imageIndex}${colorLabel} of ${productName}${totalImages ? ` (${imageIndex}/${totalImages})` : ""}`;
        } else {
          replySnippet = "📷 Photo";
        }
      } else if (quotedRow?.content) {
        quotedText = quotedRow.content;
        replySnippet = quotedRow.content.slice(0, 100);
      } else {
        const qm = contextInfo.quotedMessage;
        if (qm?.imageMessage) {
          const cap = qm.imageMessage.caption?.trim();
          replySnippet = cap ? `📷 ${cap.slice(0, 100)}` : "📷 Photo";
          quotedText = cap || "Photo";
        } else if (qm?.conversation || qm?.extendedTextMessage?.text) {
          const txt = (qm.conversation || qm.extendedTextMessage?.text || "").trim();
          quotedText = txt;
          replySnippet = txt.slice(0, 100);
        }
      }

      console.log(`[quoted] resolved quoted msg for waId=${waId}: snippet="${replySnippet}", prod="${productName || "-"}", variant="${variantLabel || "-"}", idx=${imageIndex || "-"}`);
      return {
        replyToId,
        replySnippet,
        productName,
        variantLabel,
        imageIndex,
        totalImages,
        imageUrl,
        quotedText,
        color,
      };
    } catch (err) {
      console.warn(`[quoted] error resolving quoted message for wa_id ${waId}:`, err);
      return null;
    }
  }

  private async handleIncoming(msg: WAMessage): Promise<void> {
    const jid = msg.key.remoteJid || "";
    if (!jid || jid === "status@broadcast" || jid.endsWith("@g.us") || msg.key.fromMe) return;

    const msgId = msg.key.id || "";

    // Check for missed call / unanswered call stub message
    const stub = (msg as any).messageStubType;
    const isMissedStub =
      stub === 40 || // CALL_MISSED_VOICE
      stub === 41 || // CALL_MISSED_VIDEO
      stub === 45 || // CALL_MISSED_GROUP_VOICE
      stub === 46 || // CALL_MISSED_GROUP_VIDEO
      stub === 169 || // SILENCED_UNKNOWN_CALLER_AUDIO
      stub === 170 || // SILENCED_UNKNOWN_CALLER_VIDEO
      stub === proto.WebMessageInfo.StubType.CALL_MISSED_VOICE ||
      stub === proto.WebMessageInfo.StubType.CALL_MISSED_VIDEO ||
      stub === proto.WebMessageInfo.StubType.CALL_MISSED_GROUP_VOICE ||
      stub === proto.WebMessageInfo.StubType.CALL_MISSED_GROUP_VIDEO ||
      stub === proto.WebMessageInfo.StubType.SILENCED_UNKNOWN_CALLER_AUDIO ||
      stub === proto.WebMessageInfo.StubType.SILENCED_UNKNOWN_CALLER_VIDEO;

    if (isMissedStub) {
      if (msgId) {
        if (this.processedMsgIds.has(msgId)) return;
        this.processedMsgIds.add(msgId);
      }
      // Missed/unanswered call auto-reply is currently disabled for later implementation;
      // keep consuming the stub so it is not processed as a normal chat message.
      if (!Session.ENABLE_MISSED_CALL_AUTO_REPLY) return;

      // Check message age: ignore stubs older than 3 minutes (e.g. during sync/reconnect)
      const rawTs = Number(msg.messageTimestamp || 0);
      const tsMs = rawTs > 1e12 ? rawTs : rawTs * 1000;
      if (tsMs && Date.now() - tsMs > 3 * 60 * 1000) return;

      const phone = await this.resolveRealNumberAsync(msg);
      if (phone && phone.length >= 8) {
        const now = Date.now();
        const lastReply = this.lastMissedCallReplyAt.get(phone) || 0;
        if (now - lastReply >= 10 * 60 * 1000) {
          this.lastMissedCallReplyAt.set(phone, now);
          console.log(`[call] Missed call stub (${stub}) for ${phone} -> triggering auto-reply`);
          void this.handleMissedCallAutoReply(phone);
        }
      }
      return;
    }

    // Unwrap envelope types (documentWithCaptionMessage, viewOnceMessage,
    // ephemeralMessage, editedMessage, …) so the real content (e.g. the
    // actual documentMessage) is what we check below. Without this, a PDF
    // sent normally from the WhatsApp app arrives wrapped in
    // documentWithCaptionMessage and is silently dropped as an empty text
    // message.
    const content = normalizeMessageContent(msg.message);
    if (!this.isChatContent(content)) {
      if (!content && msgId && !this.placeholderResendRequested.has(msgId)) {
        this.placeholderResendRequested.add(msgId);
        setTimeout(() => this.placeholderResendRequested.delete(msgId), 120000);
        console.warn(`[msg] still encrypted, asking phone to resend: jid=${jid} id=${msgId}`);
        void (this.sock as { requestPlaceholderResend?: (key: WAMessageKey) => Promise<unknown> } | null)
          ?.requestPlaceholderResend?.(msg.key)
          .catch((e: { message?: string }) =>
            console.warn(`[msg] placeholder resend failed:`, e?.message || e),
          );
      }
      return;
    }
    if (msgId) {
      if (this.processedMsgIds.has(msgId)) return;
      this.processedMsgIds.add(msgId);
      if (this.processedMsgIds.size > 1000) this.processedMsgIds.clear();
    }

    const type = Object.keys(content)[0] || "";
    console.log(
      `[msg] incoming: type=${type}, jid=${jid}, alt=${this.keyFields(msg.key).remoteJidAlt || "-"}`,
    );

    const sb = getSupabase();
    const shopId = this.info.shopId;
    const phone = await this.resolveRealNumberAsync(msg);
    if (!phone) return;

    this.cacheMessage(msgId, msg.message);

    const lidDigits = jid.includes("@lid") ? jidUserDigits(jid) : "";
    // Remember which exact jid this phone number messaged from, so replies
    // (especially to @lid contacts) go back to the correct chat after a restart.
    this.rememberChatJid(phone, jid);
    if (lidDigits && phone !== lidDigits) {
      this.rememberChatJid(lidDigits, jid);
      void this.migrateStoredPhone(lidDigits, phone);
    }
    const extraLid = this.keyLid(msg.key);
    if (extraLid) void this.persistLidPn(extraLid, phone);
    if (jid.includes("@lid")) void this.persistLidPn(jid, phone);

    let textContent = "";
    let mediaUrl: string | null = null;
    let mediaType: "audio" | "image" | "document" | null = null;
    let caption = "";

    const isMedia = Boolean(content.imageMessage || content.audioMessage || content.videoMessage || content.documentMessage);
    const MAX_MEDIA_BYTES = 10 * 1024 * 1024; // 10MB limit
    const mediaMsg = content.imageMessage || content.audioMessage || content.videoMessage || content.documentMessage;
    const declaredMediaSize = Number((mediaMsg as any)?.fileLength || 0);

    if (isMedia && declaredMediaSize > MAX_MEDIA_BYTES) {
      console.warn(`[msg] rejected media from ${phone}: declared size ${(declaredMediaSize / (1024 * 1024)).toFixed(1)}MB exceeds 10MB limit`);
      const { data: recentMsgs } = await sb
        .from("messages")
        .select("content")
        .eq("shop_id", shopId)
        .eq("phone_number", phone)
        .order("created_at", { ascending: false })
        .limit(5);
      const recentText = [(mediaMsg as any)?.caption || "", ...(recentMsgs || []).map((m: any) => m.content || "")].join(" ");
      const isSinhala = /[\u0D80-\u0DFF]/.test(recentText);

      const tooLargeReply = isSinhala
        ? "File size එක විශාල වැඩියි (10MB ට වඩා වැඩියි). කරුණාකර 10MB ට අඩු ගොනුවක් හෝ ඡායාරූපයක් එවන්න"
        : "The file size is too large (over 10MB). Please send a file or photo smaller than 10MB.";

      await this.sendReplyPiece(phone, "file size limit notice", () => this.sendText(phone, tooLargeReply));
      await sb.from("messages").insert([
        {
          shop_id: shopId,
          phone_number: phone,
          role: "user",
          content: `📎 [File too large to process: ${(declaredMediaSize / (1024 * 1024)).toFixed(1)}MB]`,
        },
        {
          shop_id: shopId,
          phone_number: phone,
          role: "model",
          content: tooLargeReply,
          delivery_status: "sent",
        },
      ]);
      return;
    }

    // Count this photo/file before download. Album items are handled in
    // parallel; if we only debounce after upload, 10 photos finish seconds
    // apart and still produce 10 bot replies.
    if (isMedia) this.beginMediaBotBurst(shopId, phone);

    try {
      if (isMedia) {
        caption =
          content.imageMessage?.caption ||
          content.videoMessage?.caption ||
          content.documentMessage?.caption ||
          "";
        try {
          const buffer = (await downloadMediaMessage(
            msg,
            "buffer",
            {},
            { logger, reuploadRequest: this.sock!.updateMediaMessage },
          )) as Buffer;

          const mime =
            content.imageMessage?.mimetype ||
            content.audioMessage?.mimetype ||
            content.videoMessage?.mimetype ||
            content.documentMessage?.mimetype ||
            "";

          const url = await uploadInboundMedia(shopId, buffer, mime);
          if (url) {
            mediaUrl = url;
            textContent = url;
            if (content.audioMessage || mime.includes("audio") || mime.includes("ogg") || mime.includes("opus")) {
              mediaType = "audio";
            } else if (content.imageMessage || mime.startsWith("image/")) {
              mediaType = "image";
            } else if (mime === "application/pdf" || content.documentMessage) {
              // Bank receipts and invoices are usually PDFs — pass them to the
              // bot so it can read and verify them (Gemini handles PDF natively).
              mediaType = "document";
            }
            console.log(`[msg] media uploaded: type=${mediaType}, mime=${mime}, url=${url.slice(0, 80)}`);
          } else {
            console.warn(`[msg] media upload returned no URL — mime=${mime}`);
          }
        } catch (e: any) {
          console.warn(`[msg] media download failed:`, e?.message || e);
        }
        if (!textContent) {
          textContent = content.audioMessage ? "🎤 Voice message" : "📎 Media";
        }
      } else {
        textContent = (content.conversation || content.extendedTextMessage?.text || "").trim();
      }

      if (!textContent) return;

      const contextInfo =
        content.extendedTextMessage?.contextInfo ||
        content.imageMessage?.contextInfo ||
        content.videoMessage?.contextInfo ||
        content.audioMessage?.contextInfo ||
        content.documentMessage?.contextInfo ||
        (msg.message as any)?.extendedTextMessage?.contextInfo ||
        (msg.message as any)?.imageMessage?.contextInfo ||
        (msg.message as any)?.contextInfo;
      const quotedContext = await this.resolveQuotedMessageContext(shopId, contextInfo);

      // Anti-ban bookkeeping: this person wrote to us (makes them eligible for
      // follow-ups, and lets us honour "stop"), and remember the message key so
      // the bot can mark it read before replying, like a human would.
      this.guard.noteInbound(phone, isMedia ? "" : textContent);
      this.lastInboundKey.set(phone, { key: msg.key, at: Date.now() });
      if (this.lastInboundKey.size > 500) {
        const oldest = this.lastInboundKey.keys().next().value;
        if (oldest !== undefined) this.lastInboundKey.delete(oldest);
      }

      await sb.from("customers").upsert(
        { shop_id: shopId, phone_number: phone, bot_active: true },
        { onConflict: "shop_id,phone_number", ignoreDuplicates: true },
      );
      await this.rememberPushName(phone, msg.pushName || (msg as { verifiedBizName?: string }).verifiedBizName);

      const row: Record<string, unknown> = { shop_id: shopId, phone_number: phone, role: "user", content: textContent };
      if (msgId) row.wa_message_id = msgId;
      if (quotedContext?.replyToId) row.reply_to_id = quotedContext.replyToId;
      if (quotedContext?.replySnippet) row.reply_snippet = quotedContext.replySnippet;
      await sb.from("messages").insert(row);

      // Text sent to the bot: the caption for media, or the plain text body otherwise.
      const rawTextForBot = isMedia && !mediaType ? "" : (caption.trim() || textContent);
      const textForBot = quotedContext?.replySnippet
        ? `[Replying to: ${quotedContext.replySnippet}] ${rawTextForBot}`
        : rawTextForBot;

      if (isMedia) {
        this.queueMediaBotBurst(shopId, phone, {
          text: textForBot,
          mediaType,
          mediaUrl,
          messageId: msgId || null,
          quotedContext,
        });
      } else if (textForBot || mediaType) {
        if (this.isRepeatedAutoText(phone, textForBot)) {
          console.warn(`[bot] no AI call for ${phone}: the same long message arrived 3+ times in 30 min (likely another bot's auto-reply)`);
        } else {
          this.inboundCoalescer.queueText(shopId, phone, {
            text: textForBot,
            messageId: msgId || null,
            quotedContext,
          });
        }
      }
    } finally {
      if (isMedia) this.endMediaBotBurst(shopId, phone);
    }
  }

  // Recent inbound texts per customer, to spot another bot's auto-reply loop.
  private recentInboundTexts = new Map<string, Array<{ text: string; at: number }>>();

  /**
   * True when this exact long text already arrived twice from this number in
   * the last 30 minutes. A person rarely sends the same 20+ character message
   * three times; an auto-responder answering our bot does, and each copy would
   * otherwise cost a full AI reply (and feed a bot-to-bot loop).
   */
  private isRepeatedAutoText(phone: string, text: string): boolean {
    const t = String(text || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (t.length < 20) return false;
    const now = Date.now();
    const list = (this.recentInboundTexts.get(phone) ?? []).filter((e) => now - e.at < 30 * 60_000);
    const repeats = list.filter((e) => e.text === t).length;
    list.push({ text: t, at: now });
    this.recentInboundTexts.set(phone, list.slice(-10));
    if (this.recentInboundTexts.size > 2000) {
      for (const [k, v] of this.recentInboundTexts) if (!v.some((e) => now - e.at < 30 * 60_000)) this.recentInboundTexts.delete(k);
    }
    return repeats >= 2;
  }

  // ── Unified Inbound Turn Coalescer (text + media) ───────────────────────
  // Prevents split-turn races when a customer sends a short text ("Meka thiyenwada")
  // followed 1-2s later by a photo, or a photo followed by a text question, or rapid
  // multi-line address bubbles / multi-photo albums.
  private static readonly TEXT_BOT_BURST_MS = 2200;
  private static readonly MEDIA_BOT_BURST_MS = 2500;

  private inboundCoalescer = new InboundTurnCoalescer<QuotedContextResult>({
    textDelayMs: Session.TEXT_BOT_BURST_MS,
    mediaDelayMs: Session.MEDIA_BOT_BURST_MS,
    onFlush: (shopId, phone, payload) => {
      if (payload.mediaType) {
        const mediaDesc =
          payload.mediaType === "image" && payload.mediaUrls.length > 1
            ? `${payload.mediaUrls.length} images`
            : payload.mediaType;
        console.log(`[bot] inbound burst settled for ${phone} (with ${mediaDesc}) — one reply`);
      }
      this.triggerBot(
        shopId,
        phone,
        payload.text,
        payload.mediaType,
        payload.mediaUrl,
        payload.messageId,
        payload.quotedContext || null,
        payload.mediaUrls,
      ).catch((e) => console.error("[bot]", e));
    },
  });

  private beginMediaBotBurst(shopId: string, phone: string): void {
    this.inboundCoalescer.beginMedia(shopId, phone);
  }

  private queueMediaBotBurst(
    shopId: string,
    phone: string,
    pending: {
      text: string;
      mediaType: "audio" | "image" | "document" | null;
      mediaUrl: string | null;
      messageId: string | null;
      quotedContext?: QuotedContextResult | null;
    },
  ): void {
    this.inboundCoalescer.queueMedia(shopId, phone, pending);
  }

  private endMediaBotBurst(shopId: string, phone: string): void {
    this.inboundCoalescer.endMedia(shopId, phone);
  }

  private async handleOwnerSentMessage(msg: WAMessage): Promise<void> {
    const jid = msg.key.remoteJid || "";
    if (!jid || jid === "status@broadcast" || jid.endsWith("@g.us")) return;

    const msgId = msg.key.id || "";
    const content = normalizeMessageContent(msg.message);
    if (!this.isChatContent(content)) return;
    if (msgId) {
      if (this.processedMsgIds.has(msgId)) return;
      this.processedMsgIds.add(msgId);
      if (this.processedMsgIds.size > 1000) this.processedMsgIds.clear();
    }

    const type = Object.keys(content)[0] || "";
    console.log(`[msg] owner-sent (manual): type=${type}, jid=${jid.slice(0, 40)}, alt=${this.keyFields(msg.key).remoteJidAlt || "-"}`);

    const sb = getSupabase();
    const shopId = this.info.shopId;
    const phone = await this.resolveOwnerCounterpartyNumber(msg);
    if (!phone) return;

    this.rememberChatJid(phone, jid);
    const lidDigits = jid.includes("@lid") ? jidUserDigits(jid) : "";
    if (lidDigits && phone !== lidDigits) void this.migrateStoredPhone(lidDigits, phone);
    if (jid.includes("@lid")) this.rememberLid(jid, phone);

    let textContent = "";
    const isMedia = Boolean(content.imageMessage || content.audioMessage || content.videoMessage || content.documentMessage);

    if (isMedia) {
      const caption = content.imageMessage?.caption || content.videoMessage?.caption || "";
      try {
        const buffer = (await downloadMediaMessage(
          msg,
          "buffer",
          {},
          { logger, reuploadRequest: this.sock!.updateMediaMessage },
        )) as Buffer;

        const mime =
          content.imageMessage?.mimetype ||
          content.audioMessage?.mimetype ||
          content.videoMessage?.mimetype ||
          content.documentMessage?.mimetype ||
          "";

        const url = await uploadInboundMedia(shopId, buffer, mime);
        if (url) {
          textContent = url;
        }
      } catch (e: any) {
        console.warn(`[msg] owner-sent media download failed:`, e?.message || e);
      }
      if (!textContent) {
        textContent = content.audioMessage ? "🎤 Voice message" : "📎 Media";
      }
      // caption is currently unused for the persisted row (mirrors handleIncoming,
      // which stores the media URL as content and only forwards caption to the bot —
      // owner-sent messages never go to the bot, so caption is intentionally dropped
      // here rather than silently duplicated into content).
    } else {
      textContent = (content.conversation || content.extendedTextMessage?.text || "").trim();
    }

    if (!textContent) return;

    const contextInfo =
      content.extendedTextMessage?.contextInfo ||
      content.imageMessage?.contextInfo ||
      content.videoMessage?.contextInfo ||
      content.audioMessage?.contextInfo ||
      content.documentMessage?.contextInfo ||
      (msg.message as any)?.extendedTextMessage?.contextInfo ||
      (msg.message as any)?.imageMessage?.contextInfo ||
      (msg.message as any)?.contextInfo;
    const quotedContext = await this.resolveQuotedMessageContext(shopId, contextInfo);

    await sb.from("customers").upsert(
      { shop_id: shopId, phone_number: phone, bot_active: true },
      { onConflict: "shop_id,phone_number", ignoreDuplicates: true },
    );

    const row: Record<string, unknown> = {
      shop_id: shopId,
      phone_number: phone,
      role: "admin",
      content: textContent,
      delivery_status: "sent",
    };
    if (msgId) row.wa_message_id = msgId;
    if (quotedContext?.replyToId) row.reply_to_id = quotedContext.replyToId;
    if (quotedContext?.replySnippet) row.reply_snippet = quotedContext.replySnippet;
    await sb.from("messages").insert(row);
    // Deliberately no triggerBot call — an owner's manual message must never
    // cause an automated bot reply.
  }

  // ─── Bot Trigger ─────────────────────────────────────────────────────────

  // Per-chat FIFO: a customer's second message is answered only after the first
  // reply has been fully sent. Otherwise two parallel bot runs both saw the same
  // history and produced duplicate/contradictory replies (or two orders).
  private botChains = new Map<string, Promise<void>>();
  // Per-session cap on simultaneous bot turns (slot hand-off semaphore).
  private botActive = 0;
  private botWaiters: Array<() => void> = [];

  private async acquireBotSlot(): Promise<void> {
    if (this.botActive < BOT_MAX_CONCURRENT_PER_SESSION) {
      this.botActive++;
      return;
    }
    // releaseBotSlot() hands its slot straight to us, so the count stays correct.
    await new Promise<void>((resolve) => this.botWaiters.push(resolve));
  }

  private releaseBotSlot(): void {
    const next = this.botWaiters.shift();
    if (next) next();
    else this.botActive = Math.max(0, this.botActive - 1);
  }

  /** Queue a bot turn for this customer. Same signature/behavior as before for
   *  callers; the turn just runs in order and within the concurrency cap. */
  // Newest bot trigger per chat. A text turn still waiting in the queue when a
  // newer message arrives is skipped: the newer turn reads the full chat history
  // (the skipped text is already saved there) and answers everything at once.
  // That saves a whole AI call when a customer sends several short messages.
  private botSeq = new Map<string, number>();
  private botSeqCounter = 0;

  private triggerBot(
    shopId: string,
    phone: string,
    text: string,
    mediaType: "audio" | "image" | "document" | null,
    mediaUrl: string | null,
    messageId: string | null = null,
    quotedContext: QuotedContextResult | null = null,
    mediaUrls: string[] = [],
  ): Promise<void> {
    const key = `${shopId}:${phone}`;
    const seq = ++this.botSeqCounter;
    this.botSeq.set(key, seq);
    // Only a turn that is WAITING behind another turn of the same chat may be
    // skipped. The first message of a burst always runs, so a new customer's
    // first-contact greeting is never lost.
    const queuedBehind = this.botChains.has(key);
    const prev = this.botChains.get(key) ?? Promise.resolve();
    const run = prev.then(async () => {
      await this.acquireBotSlot();
      try {
        // Media turns are never skipped: the image/voice/PDF itself is only
        // handed to the AI on its own turn.
        if (queuedBehind && !mediaType && this.botSeq.get(key) !== seq) {
          console.log(`[bot] skipped a queued turn for ${phone}: a newer message will answer everything`);
          return;
        }
        // Don't pay for an AI reply that the anti-ban guard would refuse to send.
        const blocked = this.guard.replyBlockedReason(phone);
        if (blocked) {
          console.warn(`[bot] no AI call for ${phone}: reply would be blocked (${blocked})`);
          return;
        }
        await withTimeout(this.runBotTurn(shopId, phone, text, mediaType, mediaUrl, messageId, quotedContext, mediaUrls), BOT_TURN_WATCHDOG_MS, undefined);
      } finally {
        this.releaseBotSlot();
        if (this.botSeq.get(key) === seq) this.botSeq.delete(key);
      }
    });
    const tail = run.catch(() => {});
    this.botChains.set(key, tail);
    void tail.then(() => {
      if (this.botChains.get(key) === tail) this.botChains.delete(key);
    });
    return run;
  }

  /** POST to the frontend bot. Retries only when the endpoint fails FAST
   *  (connection error, 5xx, 429). A timeout is never retried: the original
   *  request may still be running server-side and a retry could double-reply. */
  private async callBotWithRetry(url: string, secret: string, payload: Record<string, unknown>): Promise<Response | null> {
    let res: Response | null = null;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-bridge-secret": secret, "x-bridge-supports": "showcase,media-ack" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(BOT_FETCH_TIMEOUT_MS),
        });
        // Retry ONLY when the request was refused before any AI work was done
        // (rate limit / gateway unavailable). A 500 or a 504 timeout usually means
        // the model calls already ran and were billed, so replaying the whole turn
        // would pay for them again (up to 3x) — those are not retried.
        const retryable = res.status === 429 || res.status === 502 || res.status === 503;
        if (!retryable) return res;
        console.warn(`[bot] endpoint returned ${res.status} (attempt ${attempt + 1}) for ${String(payload.phone_number || "")}`);
      } catch (e) {
        const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
        console.warn(`[bot] request failed (attempt ${attempt + 1}) for ${String(payload.phone_number || "")}:`, (e as Error)?.message || e);
        res = null;
        if (timedOut) return null;
      }
      const delay = BOT_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) return res;
      await sleep(delay);
    }
  }

  private async runBotTurn(
    shopId: string,
    phone: string,
    text: string,
    mediaType: "audio" | "image" | "document" | null,
    mediaUrl: string | null,
    messageId: string | null = null,
    quotedContext: QuotedContextResult | null = null,
    mediaUrls: string[] = [],
  ): Promise<void> {
    const frontendUrl = process.env.FRONTEND_URL?.trim();
    const bridgeSecret = process.env.BRIDGE_SECRET?.trim() || "";
    if (!frontendUrl) return;

    try {
      const payload: Record<string, unknown> = { shop_id: shopId, phone_number: phone, text };
      // Pass the WhatsApp message id so /api/wa-web-bot can deduplicate retried
      // or duplicate deliveries of the same message (idempotency guard).
      if (messageId) payload.message_id = messageId;
      if (mediaType && mediaUrl) {
        payload.media_type = mediaType;
        payload.media_url = mediaUrl;
        if (mediaType === "image" && mediaUrls.length > 0) {
          payload.media_urls = mediaUrls;
        }
      }
      if (quotedContext) {
        payload.quoted_context = quotedContext;
      }

      const res = await this.callBotWithRetry(`${frontendUrl}/api/wa-web-bot`, bridgeSecret, payload);
      if (!res) return;

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        bubbles?: string[];
        images?: string[];
        videos?: string[];
        audios?: string[];
        reviews_link?: string;
        // Ordered product cards: each is ONE WhatsApp message = photo + its own
        // caption (name, description, price). Sent one at a time, text FIRST, so
        // the greeting leads and each product arrives as a tidy single bubble
        // instead of a photo album followed by a wall of captions.
        captioned_images?: Array<{ url?: string; caption?: string }>;
        post_reply_images?: Array<{ url?: string; caption?: string }>;
        greeting_bubbles?: string[];
        media_dispatches?: Array<{
          dispatchId?: string;
          productId?: string;
          productName?: string;
          deliveryMode?: "full_gallery" | "showcase_preview" | "explicit_resend";
          expectedUrls?: string[];
        }>;
      };

      if (!res.ok || !data?.ok) return;

      const captionedImages = (data.captioned_images || []).filter((c) => c && typeof c.url === "string" && c.url.trim());
      const postReplyImages = (data.post_reply_images || []).filter((c) => c && typeof c.url === "string" && c.url.trim());
      const rawDispatches = Array.isArray(data.media_dispatches) ? data.media_dispatches : [];

      // Nothing to send (paused bot, duplicate, quota…) — don't mark as read.
      const videos = (data.videos || []).filter((url) => url && typeof url === "string" && url.trim());
      const hasOutput =
        (data.bubbles || []).some((b) => b.trim()) ||
        (data.greeting_bubbles || []).some((b) => b.trim()) ||
        (data.images || []).length > 0 ||
        videos.length > 0 ||
        captionedImages.length > 0 ||
        postReplyImages.length > 0 ||
        (data.audios || []).length > 0;
      if (hasOutput) await this.markReadBeforeReply(phone);

      // Small random delay before starting to send (simulates bot "thinking")
      await randomDelay(800, 1500);

      // Extract greeting bubbles, images, and reply bubbles.
      // Order required on first contact:
      // 1. Greeting -> 2. Showcase cards (or product photos) -> 3. AI reply / answer
      const greetingBubbles = (data.greeting_bubbles || []).filter((b) => b && typeof b === "string" && b.trim());
      const greetingSet = new Set(greetingBubbles.map((b) => b.trim()));
      const replyBubbles = (data.bubbles || []).filter((b) => b && typeof b === "string" && b.trim() && !greetingSet.has(b.trim()));
      const images = (data.images || []).filter((url) => url && typeof url === "string" && url.trim());

      const sentOutcomeByUrl = new Map<string, { ok: boolean; waId?: string; error?: string }>();
      const recordSendOutcome = (
        url: string,
        outcome: { ok: boolean; value?: { id?: string }; error?: string },
      ) => {
        sentOutcomeByUrl.set(url.trim(), {
          ok: outcome.ok,
          waId: outcome.value?.id || undefined,
          error: outcome.error,
        });
      };

      const flushMediaAck = async () => {
        if (rawDispatches.length === 0) return;
        const outcomes = rawDispatches
          .filter((d) => d && d.dispatchId && d.productId && Array.isArray(d.expectedUrls))
          .map((d) => {
            const expectedUrls = (d.expectedUrls || []).map((u) => String(u).trim()).filter(Boolean);
            const sentUrls: string[] = [];
            const failedUrls: string[] = [];
            const waMessageIds: string[] = [];
            const waIdByUrl: Record<string, string> = {};
            let lastError: string | null = null;
            for (const u of expectedUrls) {
              const out = sentOutcomeByUrl.get(u);
              if (out?.ok) {
                sentUrls.push(u);
                if (out.waId) {
                  waMessageIds.push(out.waId);
                  waIdByUrl[u] = out.waId;
                }
              } else {
                failedUrls.push(u);
                if (out?.error) lastError = out.error;
              }
            }
            return {
              dispatch_id: d.dispatchId!,
              product_id: d.productId!,
              delivery_mode: d.deliveryMode || "full_gallery",
              expected_urls: expectedUrls,
              sent_urls: sentUrls,
              failed_urls: failedUrls,
              wa_message_ids: waMessageIds,
              wa_id_by_url: waIdByUrl,
              error: lastError,
            };
          });
        if (outcomes.length > 0) {
          await this.reportMediaOutcomes(frontendUrl, bridgeSecret, shopId, phone, outcomes);
        }
      };

      // Greeting / lead text goes out FIRST, then captioned showcase/variant product cards,
      // and finally any AI reply answering the customer's question.
      if (captionedImages.length > 0) {
        if (greetingBubbles.length > 0) {
          for (const b of greetingBubbles.slice(0, MAX_BOT_BUBBLES)) {
            if (!b.trim()) continue;
            if (await this.sendReplyPiece(phone, "greeting text", () => this.sendText(phone, b))) {
              await randomDelay(800, 1500);
            }
          }
        }
        // Then each product as a single photo+caption message, 1-2s apart (no typing bubble for photos).
        for (const card of captionedImages.slice(0, 30)) {
          const url = String(card.url).trim();
          const outcome = await this.sendReplyPieceDetailed(phone, "product card", () =>
            this.sendImage(phone, url, (card.caption || "").trim() || undefined, false),
          );
          recordSendOutcome(url, outcome);
          if (outcome.ok) {
            await randomDelay(1200, 2200);
          }
        }
        await flushMediaAck();

        // Send product videos right after captioned product cards
        for (const url of videos.slice(0, 2)) {
          if (await this.sendReplyPiece(phone, "video", () => this.sendVideo(phone, url))) {
            await randomDelay(1200, 2200);
          }
        }

        // Send audio voices for showcase products
        for (const url of (data.audios || []).slice(0, 5)) {
          if (await this.sendReplyPiece(phone, "audio", () => this.sendAudio(phone, { url }))) {
            await randomDelay(1000, 2000);
          }
        }

        // Send any reply bubble(s) AFTER the captioned images!
        if (replyBubbles.length > 0) {
          for (const b of replyBubbles.slice(0, MAX_BOT_BUBBLES)) {
            if (!b.trim()) continue;
            if (await this.sendReplyPiece(phone, "reply text", () => this.sendText(phone, b))) {
              await randomDelay(800, 1500);
            }
          }
        }

        // Send any post-reply image cards (e.g. Customer Feedback banner + link) AFTER reply text
        for (const card of postReplyImages.slice(0, 5)) {
          const url = String(card.url).trim();
          if (
            await this.sendReplyPiece(phone, "post-reply card", () =>
              this.sendImage(phone, url, (card.caption || "").trim() || undefined, false),
            )
          ) {
            await randomDelay(1000, 1800);
          }
        }

        if (data.reviews_link) {
          await randomDelay(800, 1200);
          await this.sendReplyPiece(phone, "reviews link", () => this.sendText(phone, `⭐ More reviews: ${data.reviews_link}`));
        }
        return;
      }

      // 1. Send greeting bubbles first
      if (greetingBubbles.length > 0) {
        for (const b of greetingBubbles.slice(0, MAX_BOT_BUBBLES)) {
          if (await this.sendReplyPiece(phone, "greeting text", () => this.sendText(phone, b))) {
            await randomDelay(800, 1500);
          }
        }
      }

      // 2. Send images (product photos) second (no typing bubble for photos)
      for (const url of images.slice(0, 30)) {
        const outcome = await this.sendReplyPieceDetailed(phone, "image", () =>
          this.sendImage(phone, url, undefined, false),
        );
        recordSendOutcome(url, outcome);
        if (outcome.ok) {
          await randomDelay(1000, 2000);
        }
      }
      await flushMediaAck();

      // 2b. Send product video(s) (streamed from disk cache with global concurrency cap)
      for (const url of videos.slice(0, 2)) {
        if (await this.sendReplyPiece(phone, "video", () => this.sendVideo(phone, url))) {
          await randomDelay(1200, 2200);
        }
      }

      // 3. Send answer / product description bubbles third
      for (const b of replyBubbles.slice(0, MAX_BOT_BUBBLES)) {
        if (await this.sendReplyPiece(phone, "reply text", () => this.sendText(phone, b))) {
          await randomDelay(800, 1500);
        }
      }

      // 4. Send any post-reply image cards AFTER reply text
      for (const card of postReplyImages.slice(0, 5)) {
        const url = String(card.url).trim();
        if (
          await this.sendReplyPiece(phone, "post-reply card", () =>
            this.sendImage(phone, url, (card.caption || "").trim() || undefined, false),
          )
        ) {
          await randomDelay(1000, 1800);
        }
      }

      // Send audio with random delays (typing indicator shown automatically)
      for (const url of (data.audios || []).slice(0, 5)) {
        if (await this.sendReplyPiece(phone, "audio", () => this.sendAudio(phone, { url }))) { // Typing indicator built-in
          await randomDelay(1000, 2000); // Random 1-2 seconds between audio
        }
      }

      if (data.reviews_link) {
        await randomDelay(800, 1200); // Small pause before review link
        await this.sendReplyPiece(phone, "reviews link", () => this.sendText(phone, `⭐ More reviews: ${data.reviews_link}`));
      }
    } catch (e) {
      console.error("[triggerBot]", e);
    }
  }

  /**
   * Send ONE piece of a bot reply without silently losing it. Returns true if it
   * went out.
   *
   *  - A cap/pacing refusal (SendBlockedError rate_limit / recipient_limit /
   *    busy) means "not right now": wait the suggested time (only if it is short)
   *    and try again, up to 4 attempts.
   *  - "Connection closed / not connected" means nothing was sent, so one retry
   *    after a short wait is safe. Any other error is NOT retried: a timeout can
   *    happen after WhatsApp already accepted the message, and a retry would send
   *    the customer a duplicate.
   *  - Breaker-open, opt-out and the rest are real stops: logged, not retried.
   *
   * A piece that is finally dropped is logged with the word DROPPED so it is easy
   * to find in `pm2 logs` (the dashboard has already shown the reply by then).
   */
  private async sendReplyPiece(phone: string, label: string, send: () => Promise<unknown>): Promise<boolean> {
    const res = await this.sendReplyPieceDetailed(phone, label, send);
    return res.ok;
  }

  private async sendReplyPieceDetailed<T>(
    phone: string,
    label: string,
    send: () => Promise<T>,
  ): Promise<{ ok: boolean; value?: T; error?: string }> {
    const MAX_TRIES = 4;
    const MAX_WAIT_MS = 70_000;
    let lastError = "";
    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
      try {
        const value = await send();
        if (attempt > 1) console.log(`[bot] ${label} for ${phone} sent on attempt ${attempt}`);
        return { ok: true, value };
      } catch (e) {
        if (e instanceof SendBlockedError) {
          lastError = `${e.code}: ${e.message}`;
          const retryable = !e.permanent && (e.code === "rate_limit" || e.code === "recipient_limit" || e.code === "busy");
          const waitMs = Math.max(e.retryAfterMs ?? 3000, 1000) + 500;
          if (!retryable || attempt === MAX_TRIES || waitMs > MAX_WAIT_MS) {
            console.error(`[bot] ${label} DROPPED for ${phone}: ${e.code} — ${e.message}${waitMs > MAX_WAIT_MS ? ` (would need ${Math.round(waitMs / 1000)}s)` : ""}`);
            return { ok: false, error: lastError };
          }
          console.warn(`[bot] ${label} held for ${phone}: ${e.code}; retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt}/${MAX_TRIES})`);
          await sleep(waitMs);
          continue;
        }
        const msg = e instanceof Error ? e.message : String(e);
        lastError = msg;
        const isPermanentHttpClientError =
          /Failed to fetch image_url: HTTP 4\d\d\b/i.test(msg) && !/HTTP 429\b/i.test(msg);
        const isPreSendTransientError =
          !isPermanentHttpClientError &&
          /connection (closed|lost|terminated)|not connected|session not connected|TimeoutError|aborted due to timeout|ECONNRESET|ETIMEDOUT|fetch failed|Failed to fetch image_url after retries/i.test(
            msg,
          );
        if (attempt === 1 && isPreSendTransientError) {
          console.warn(`[bot] ${label} for ${phone} hit "${msg}" — nothing was sent, retrying once in 2s`);
          await sleep(2000);
          continue;
        }
        console.error(`[bot] ${label} FAILED for ${phone} (not retried to avoid a duplicate):`, e);
        return { ok: false, error: lastError };
      }
    }
    return { ok: false, error: lastError || "max retries reached" };
  }

  private async reportMediaOutcomes(
    frontendUrl: string,
    bridgeSecret: string,
    shopId: string,
    phone: string,
    dispatches: Array<{
      dispatch_id: string;
      product_id: string;
      delivery_mode: string;
      expected_urls: string[];
      sent_urls: string[];
      failed_urls: string[];
      wa_message_ids: string[];
      wa_id_by_url: Record<string, string>;
      error: string | null;
    }>,
  ): Promise<void> {
    if (!frontendUrl || !bridgeSecret || dispatches.length === 0) return;
    const statusUrl = `${frontendUrl.replace(/\/$/, "")}/api/wa-web-bot/media-status`;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(statusUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-bridge-secret": bridgeSecret,
          },
          body: JSON.stringify({ shop_id: shopId, phone_number: phone, dispatches }),
          signal: AbortSignal.timeout(8_000),
        });
        if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
          return;
        }
      } catch (err) {
        if (attempt === 2) {
          console.warn(`[bot] media-status callback failed after retries for ${phone}:`, err);
        }
      }
      await sleep(350 * (attempt + 1));
    }
  }

  // ─── Send Methods ────────────────────────────────────────────────────────

  /**
   * Resolve a bare phone number to the correct outbound JID. Prefers the exact
   * jid we last saw this phone number message from — critical for @lid
   * contacts, since phone@s.whatsapp.net does not reach them.
   */
  private toJid(phone: string): string {
    const digits = phone.replace(/\D/g, "");
    const remembered = this.phoneToChatJid.get(digits);
    // Real phone numbers must be sent as @s.whatsapp.net. Baileys 7 maps LID
    // internally. Forcing @lid made WhatsApp ack 479 and drop the message.
    if (this.phoneFromPn(digits) || (digits.length >= 8 && digits.length <= 13)) {
      if (remembered && !remembered.includes("@lid")) return remembered;
      return `${digits}@s.whatsapp.net`;
    }
    if (remembered) return remembered;
    const mappedPhone = this.lidToPhone.get(digits);
    if (mappedPhone) return `${mappedPhone}@s.whatsapp.net`;
    if (digits.length >= 14) return `${digits}@lid`;
    return `${digits}@s.whatsapp.net`;
  }

  /**
   * Show typing indicator to customer (makes bot look more human).
   * Simulates "typing..." bubble in WhatsApp.
   */
  private async showTyping(phone: string, durationMs: number = 2000): Promise<void> {
    if (!this.sock) return;
    const jid = this.toJid(phone);
    try {
      // Start composing (typing indicator)
      await this.sock.sendPresenceUpdate("composing", jid);
      
      // Wait for the typing duration
      await sleep(durationMs);
      
      // Stop composing (remove typing indicator)
      await this.sock.sendPresenceUpdate("paused", jid);
    } catch (e) {
      // Typing indicators are non-critical, ignore errors
      console.warn(`[session ${this.info.shopId}] typing indicator failed:`, e);
    }
  }

  /** Enforce anti-ban caps + pacing for one outbound message. Throws SendBlockedError. */
  private async reserveSend(phone: string, opts?: SendOpts): Promise<void> {
    await this.guard.reserveSend(phone, opts?.maxWaitMs ?? DEFAULT_SEND_WAIT_MS);
  }

  /** Mark the customer's latest message as read (once), just before we answer. */
  private async markReadBeforeReply(phone: string): Promise<void> {
    if (!AB.enabled || !AB.markRead || !this.sock) return;
    const entry = this.lastInboundKey.get(phone);
    if (!entry) return;
    this.lastInboundKey.delete(phone);
    if (Date.now() - entry.at > 10 * 60_000) return; // stale — don't mark old chats read
    try {
      await this.sock.readMessages([entry.key]);
    } catch (e) {
      console.warn(`[session ${this.info.shopId}] mark-read failed:`, (e as Error)?.message || e);
    }
  }

  // ─── Proactive (follow-up) messages ──────────────────────────────────────
  // Anything NOT sent in direct response to a customer message (e.g. "still
  // interested?" reminders) goes through here instead of being sent at once.
  // It is the highest-risk traffic for a ban, so it is slow, limited to people
  // who wrote to us recently, kept inside business hours, capped per day by how
  // old the number is, and re-checked right before each send.

  /** When this customer last wrote to us: local record first, then the database. */
  private async lastInboundFor(phone: string): Promise<number | null> {
    const local = this.guard.lastInboundAt(phone);
    if (local) return local;
    try {
      const res = await withTimeout(
        getSupabase()
          .from("messages")
          .select("created_at")
          .eq("shop_id", this.info.shopId)
          .eq("phone_number", phone)
          .eq("role", "user")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
        5000,
        null,
      );
      const iso = (res as { data?: { created_at?: string } | null } | null)?.data?.created_at;
      const ts = iso ? Date.parse(iso) : NaN;
      if (Number.isFinite(ts)) {
        this.guard.seedInbound(phone, ts);
        return ts;
      }
    } catch {
      /* fall through */
    }
    return null;
  }

  /**
   * Accept one or more proactive messages (text or captioned hero photo) for
   * slow, guarded delivery as separate WhatsApp bubbles counted as ONE proactive
   * contact against the 24h anti-ban window. Throws SendBlockedError (check
   * `.permanent`) when it must not be sent. Resolves as soon as it is queued.
   */
  async queueProactive(
    phone: string,
    payload: string | string[] | Array<{ text: string; imageUrl?: string | null }>,
  ): Promise<{ queued: true; position: number }> {
    const digits = phone.replace(/\D/g, "");
    if (!digits) throw new Error("Invalid phone number");
    const rawList = Array.isArray(payload) ? payload : [payload];
    const items = rawList
      .map((entry) => {
        if (typeof entry === "string") {
          return { text: entry.trim(), imageUrl: null as string | null };
        }
        const rawImg = String(entry?.imageUrl ?? "").trim();
        return {
          text: String(entry?.text ?? "").trim(),
          imageUrl: /^https?:\/\/\S+$/i.test(rawImg) ? rawImg : null,
        };
      })
      .filter((item) => item.text.length > 0)
      .slice(0, 3);
    if (items.length === 0) throw new Error("Empty proactive message");
    if (AB.enabled) {
      await this.lastInboundFor(digits);
      this.guard.checkProactive(digits, this.proactiveQueue.length);
      if (this.proactiveQueue.some((q) => q.phone === digits)) {
        throw new SendBlockedError("duplicate", "Already queued for this customer", undefined, true);
      }
    }
    this.proactiveQueue.push({ phone: digits, items });
    void this.drainProactive();
    return { queued: true, position: this.proactiveQueue.length };
  }

  /** Sleep that can be cut short when the session shuts down. */
  private proactiveSleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        if (this.proactiveTimer) clearTimeout(this.proactiveTimer);
        this.proactiveTimer = null;
        this.proactiveWake = null;
        resolve();
      };
      this.proactiveWake = done;
      this.proactiveTimer = setTimeout(done, ms);
    });
  }

  private stopProactive(): void {
    this.proactiveQueue.length = 0;
    this.proactiveWake?.();
  }

  private async drainProactive(): Promise<void> {
    if (this.proactiveDraining) return;
    this.proactiveDraining = true;
    try {
      let first = true;
      while (this.proactiveQueue.length && !this.stopped) {
        if (this.info.status !== "connected" || !this.sock) {
          await this.proactiveSleep(30_000);
          continue;
        }
        if (AB.enabled && (!this.guard.inProactiveHours() || !this.guard.proactiveHourHasRoom())) {
          await this.proactiveSleep(5 * 60_000);
          continue;
        }
        // Space these out like a person would — never back-to-back.
        await this.proactiveSleep(first ? 5_000 + Math.random() * 10_000 : this.guard.randomProactiveGapMs());
        first = false;
        if (this.stopped) break;
        const item = this.proactiveQueue.shift();
        if (!item) break;

        // Conditions may have changed while it waited (opt-out, quota, breaker…).
        const blocked = AB.enabled ? this.guard.canSendProactiveNow(item.phone) : null;
        if (blocked) {
          console.log(`[session ${this.info.shopId}] dropped queued follow-up to ${item.phone}: ${blocked.code}`);
          continue;
        }
        try {
          let sentAny = false;
          for (let idx = 0; idx < item.items.length; idx++) {
            if (this.stopped) break;
            if (idx > 0) {
              // Natural human pause between Bubble 1 (e.g. Smart) and Bubble 2 (e.g. Custom)
              await this.proactiveSleep(2_000 + Math.random() * 1_500);
              if (this.stopped) break;
            }
            const entry = item.items[idx];
            if (entry.imageUrl) {
              try {
                await this.sendImage(
                  item.phone,
                  entry.imageUrl,
                  entry.text.slice(0, 1000),
                  true,
                  { maxWaitMs: DEFAULT_SEND_WAIT_MS },
                );
              } catch (imgErr) {
                console.warn(
                  `[session ${this.info.shopId}] follow-up image failed for ${item.phone}, falling back to text:`,
                  (imgErr as Error)?.message || imgErr,
                );
                await this.sendText(item.phone, entry.text, true, { maxWaitMs: DEFAULT_SEND_WAIT_MS });
              }
            } else {
              await this.sendText(item.phone, entry.text, true, { maxWaitMs: DEFAULT_SEND_WAIT_MS });
            }
            sentAny = true;
          }
          if (sentAny) {
            this.guard.noteProactiveSent(item.phone);
          }
        } catch (e) {
          console.warn(`[session ${this.info.shopId}] follow-up to ${item.phone} failed:`, (e as Error)?.message || e);
        }
      }
    } finally {
      this.proactiveDraining = false;
    }
  }

  getGuardSnapshot() {
    return this.guard.snapshot(this.proactiveQueue.length);
  }

  async sendText(phone: string, message: string, showTyping: boolean = true, opts?: SendOpts): Promise<{ id: string }> {
    if (!this.sock) throw new Error("Session not connected");
    const jid = this.toJid(phone);

    // Caps + pacing first, so the typing bubble is followed straight by the message.
    await this.reserveSend(phone, opts);

    // Show typing indicator before sending (simulate human typing)
    if (showTyping) {
      const typingDuration = Math.min(Math.max(message.length * 30, 800), 3000) + Math.floor(Math.random() * 500);
      await this.showTyping(phone, typingDuration);
    }
    
    console.log(`[send] text to ${jid} (from ${phone})`);
    const sent = await this.trackBridgeSend(jid, () => this.sock!.sendMessage(jid, { text: message }));
    const id = sent?.key?.id || "";
    void this.attachOutgoingWaId(phone, id, message);
    return { id };
  }

  async sendImage(phone: string, imageUrl: string, caption?: string, showTyping: boolean = false, opts?: SendOpts): Promise<{ id: string }> {
    if (!this.sock) throw new Error("Session not connected");
    const jid = this.toJid(phone);
    await this.reserveSend(phone, opts);

    // Do not show typing bubble for photos by default (including photo+caption product cards).
    if (showTyping) {
      await this.showTyping(phone, 1500);
    }

    // Separate buffer download (safe to retry) from sock.sendMessage (never duplicated on timeout)
    let buffer: Buffer | null = null;
    if (imageUrl.startsWith("data:image/")) {
      const commaIdx = imageUrl.indexOf(",");
      const base64Part = commaIdx >= 0 ? imageUrl.slice(commaIdx + 1) : imageUrl;
      buffer = Buffer.from(base64Part, "base64");
    } else {
      let lastFetchErr: string | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(imageUrl, { signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS) });
          if (res.ok) {
            buffer = Buffer.from(await res.arrayBuffer());
            break;
          }
          lastFetchErr = `Failed to fetch image_url: HTTP ${res.status} (${imageUrl})`;
          if (res.status !== 429 && res.status < 500) {
            // Permanent client/storage error (400/403/404): never retry or fall back to raw URL
            throw new Error(lastFetchErr);
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          lastFetchErr = errMsg;
          if (/Failed to fetch image_url: HTTP 4\d\d\b/i.test(errMsg) && !/HTTP 429\b/i.test(errMsg)) {
            throw err;
          }
          if (attempt < 2) {
            await sleep(attempt === 0 ? 400 : 1000);
          }
        }
      }
      if (!buffer) {
        throw new Error(lastFetchErr || `Failed to fetch image_url after retries: ${imageUrl}`);
      }
    }

    const mediaPayload = { image: buffer, caption: caption || undefined };

    const sent = await this.trackBridgeSend(jid, () =>
      this.sock!.sendMessage(jid, mediaPayload),
    );
    const id = sent?.key?.id || "";
    if (!id && !sent) {
      throw new Error("WhatsApp sendMessage returned empty response");
    }
    if (id && imageUrl) {
      this.sentImageUrls.set(id, imageUrl);
      if (this.sentImageUrls.size > 1000) {
        const oldest = this.sentImageUrls.keys().next().value;
        if (oldest !== undefined) this.sentImageUrls.delete(oldest);
      }
    }
    if (!imageUrl.startsWith("data:") && id) {
      void this.attachOutgoingWaId(phone, id, imageUrl);
    }
    return { id };
  }

  async sendVideo(
    phone: string,
    videoUrl: string,
    caption?: string,
    showTyping: boolean = true,
    opts?: SendOpts,
  ): Promise<{ id: string }> {
    if (!this.sock) throw new Error("Session not connected");
    const jid = this.toJid(phone);
    await this.reserveSend(phone, opts);

    if (showTyping) {
      await this.showTyping(phone, 1500);
    }

    return withVideoSendSlot(async () => {
      const { filePath, mimetype } = await ensureCachedProductVideo(videoUrl);
      const sent = await this.trackBridgeSend(jid, () =>
        this.sock!.sendMessage(jid, {
          video: { url: filePath },
          mimetype,
          ...(caption ? { caption } : {}),
        }),
      );
      const id = sent?.key?.id || "";
      if (!id && !sent) {
        throw new Error("WhatsApp sendMessage (video) returned empty response");
      }
      if (id && videoUrl) {
        void this.attachOutgoingWaId(phone, id, videoUrl);
      }
      return { id };
    });
  }

  async sendAudio(
    phone: string,
    audio: { url?: string; base64?: string; mimetype?: string },
    showTyping: boolean = true,
    opts?: SendOpts,
  ): Promise<{ id: string }> {
    if (!this.sock) throw new Error("Session not connected");
    const jid = this.toJid(phone);
    await this.reserveSend(phone, opts);

    // Show typing indicator before sending audio
    if (showTyping) {
      await this.showTyping(phone, 1500); // 1.5 seconds typing for audio
    }

    // Baileys needs the actual audio bytes (a Buffer), not a remote URL, to
    // reliably produce a playable voice note with the correct waveform/ptt
    // flag. Prefer base64 bytes; only fetch the URL as a fallback.
    let buffer: Buffer;
    if (audio.base64) {
      buffer = Buffer.from(audio.base64, "base64");
    } else if (audio.url) {
      const res = await fetch(audio.url, { signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`Failed to fetch audio_url: ${res.status}`);
      buffer = Buffer.from(await res.arrayBuffer());
    } else {
      throw new Error("No audio data provided");
    }

    const sent = await this.trackBridgeSend(jid, () =>
      this.sock!.sendMessage(jid, {
        audio: buffer,
        mimetype: "audio/ogg; codecs=opus",
        ptt: true,
      }),
    );
    const id = sent?.key?.id || "";
    void this.attachOutgoingWaId(phone, id, audio.url);
    return { id };
  }

  async sendFile(
    phone: string,
    kind: "document" | "video",
    fileUrl: string,
    mimetype: string,
    fileName: string,
    opts?: SendOpts,
    caption?: string,
  ): Promise<{ id: string }> {
    if (!this.sock) throw new Error("Session not connected");
    const jid = this.toJid(phone);
    await this.reserveSend(phone, opts);
    const res = await fetch(fileUrl, { signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Failed to fetch file: ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    const resolvedName = fileName || "file";
    const resolvedDocMime =
      mimetype ||
      (resolvedName.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/octet-stream");
    const sent = await this.trackBridgeSend(jid, () =>
      kind === "video"
        ? this.sock!.sendMessage(jid, { video: buffer, mimetype: mimetype || "video/mp4", ...(caption ? { caption } : {}) })
        : this.sock!.sendMessage(jid, {
            document: buffer,
            mimetype: resolvedDocMime,
            fileName: resolvedName,
            ...(caption ? { caption } : {}),
          }),
    );
    const id = sent?.key?.id || "";
    void this.attachOutgoingWaId(phone, id, fileUrl);
    return { id };
  }

  private pushNames = new Map<string, string>();

  listPushNames(): Array<{ phone: string; name: string }> {
    const extra = (this.sock as { store?: { contacts?: Record<string, Contact> } } | null)?.store?.contacts;
    if (extra) {
      for (const c of Object.values(extra)) {
        const phone = this.phoneFromPn(c.phoneNumber || c.id);
        const name = String(c.notify || c.verifiedName || c.name || "").trim();
        if (phone && name && !/^\+?\d[\d\s-]{6,}$/.test(name)) this.pushNames.set(phone, name);
      }
    }
    return [...this.pushNames.entries()].map(([phone, name]) => ({ phone, name }));
  }

  /** `bulk` = called from a contact sync rather than a live message. Bulk calls
   *  skip names we already stored and never fall back to loading every customer
   *  of the shop (live messages keep the full, slower matching). */
  private async rememberPushName(phone: string, raw: string | null | undefined, bulk = false): Promise<void> {
    const name = String(raw || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!name || /^\+?\d[\d\s-]{6,}$/.test(name)) return;
    const unchanged = this.pushNames.get(phone) === name;
    this.pushNames.set(phone, name);
    if (bulk && unchanged) return;
    const sb = getSupabase();
    const shopId = this.info.shopId;
    const { data, error } = await sb
      .from("customers")
      .update({ wa_push_name: name })
      .eq("shop_id", shopId)
      .eq("phone_number", phone)
      .select("phone_number");
    if (error && !/wa_push_name/.test(error.message)) {
      console.warn(`[session ${shopId}] push name save failed:`, error.message);
      return;
    }
    if (data && data.length) return;
    if (bulk) return;
    const digits = phone.replace(/\D/g, "");
    const { data: rows } = await sb.from("customers").select("phone_number").eq("shop_id", shopId);
    const match = (rows as Array<{ phone_number?: string }> | null)?.find((row) => String(row.phone_number || "").replace(/\D/g, "") === digits);
    if (match?.phone_number) {
      await sb.from("customers").update({ wa_push_name: name }).eq("shop_id", shopId).eq("phone_number", match.phone_number);
    }
  }

  async editMessage(waMessageId: string, phone: string, newText: string): Promise<void> {
    if (!this.sock) throw new Error("Session not connected");
    const jid = this.toJid(phone);
    await this.sock.sendMessage(jid, {
      text: newText,
      edit: { remoteJid: jid, id: waMessageId, fromMe: true },
    });
  }

  async deleteMessage(waMessageId: string, phone: string): Promise<void> {
    if (!this.sock) throw new Error("Session not connected");
    const jid = this.toJid(phone);
    await this.sock.sendMessage(jid, {
      delete: { remoteJid: jid, id: waMessageId, fromMe: true },
    });
  }

  // ─── Lifecycle ───────────────────────────────────────────────────────────

  private async markConnected(connected: boolean): Promise<void> {
    try {
      // Bounded: a hung Supabase call must not wedge whatever awaits this.
      await withTimeout(
        getSupabase().from("businesses").update({ wa_web_connected: connected }).eq("id", this.info.shopId),
        5000,
        null,
      );
    } catch { /* ignore */ }
  }

  /** Close the local socket WITHOUT telling WhatsApp's servers to invalidate
   *  the session. Safe to call on process shutdown/restart — the on-disk
   *  creds remain valid and the session reconnects automatically next boot,
   *  with no QR/pairing re-scan required. */
  async closeSocket(): Promise<void> {
    this.stopped = true;
    // Flush immediately — the debounced writer may still be holding changes.
    this.flushLidMap();
    this.flushChatJids();
    this.guard.flush();
    this.stopProactive();
    try { this.sock?.end(undefined as any); } catch { /* ignore */ }
    this.info.status = "disconnected";
    await this.markConnected(false);
  }

  /** Fully unlink this WhatsApp session: logs out via WhatsApp's servers
   *  (invalidating the credentials) and closes the local socket. Only call
   *  this for a genuine user-requested disconnect — after this, the business
   *  MUST re-scan a QR code / re-enter a pairing code to reconnect. */
  async destroy(): Promise<void> {
    this.stopped = true;
    this.inboundCoalescer.clearAll();
    this.cancelPendingSaves();
    try { await this.sock?.logout(); } catch { /* ignore */ }
    try { this.sock?.end(undefined as any); } catch { /* ignore */ }
    this.info.status = "disconnected";
    await this.markConnected(false);
  }
}

// ─── Session Store ───────────────────────────────────────────────────────────

const sessions = new Map<string, Session>();

export function getSession(shopId: string): Session | undefined {
  return sessions.get(shopId);
}

export async function createSession(shopId: string, phoneForPairing?: string): Promise<Session> {
  const existing = sessions.get(shopId);
  if (existing) {
    const s = existing.getInfo().status;
    if (s === "connected" || s === "qr" || s === "connecting") return existing;
    await existing.closeSocket().catch(() => {});
    sessions.delete(shopId);
  }

  const session = new Session(shopId, phoneForPairing);
  sessions.set(shopId, session);
  session.startConnect();
  return session;
}

export async function destroySession(shopId: string): Promise<void> {
  const session = sessions.get(shopId);
  if (session) {
    await session.destroy();
    sessions.delete(shopId);
  }
  try {
    const authDir = path.join(SESSIONS_DIR, shopId);
    if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
  } catch { /* ignore */ }
}

export function getAllSessions(): SessionInfo[] {
  return Array.from(sessions.values()).map((s) => s.getInfo());
}

export async function restoreSessions(): Promise<void> {
  if (!fs.existsSync(SESSIONS_DIR)) return;
  const entries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const shopId = entry.name;
    // Only restore if there's an actual credentials file — an empty dir means
    // a session that never got past QR/pairing.
    const credsPath = path.join(SESSIONS_DIR, shopId, "creds.json");
    if (!fs.existsSync(credsPath)) continue;
    if (sessions.has(shopId)) continue;

    console.log(`[restore] ${shopId}`);
    try {
      const session = new Session(shopId);
      sessions.set(shopId, session);
      session.startConnect();
      // Stagger restores to avoid connecting many sockets at once.
      await sleep(1500);
    } catch (e: any) {
      console.error(`[restore] ${shopId} failed to create:`, e?.message || e);
    }
  }
}

// ─── Utility ─────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Random delay to mimic human typing behavior and avoid WhatsApp ban detection.
 * Adds randomness to make message timing look more natural.
 */
function randomDelay(min: number, max: number): Promise<void> {
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  return sleep(ms);
}
