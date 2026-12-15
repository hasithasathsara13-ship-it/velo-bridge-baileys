import test from "node:test";
import assert from "node:assert/strict";
import { InboundTurnCoalescer, type CoalescedInboundPayload } from "./inboundCoalescer.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("Text followed quickly by photo ('Meka thiyenwada' + photo) coalesces into ONE combined turn with photo", async () => {
  const flushes: Array<{ shopId: string; phone: string; payload: CoalescedInboundPayload }> = [];
  const coalescer = new InboundTurnCoalescer({
    textDelayMs: 60,
    mediaDelayMs: 60,
    onFlush: (shopId, phone, payload) => {
      flushes.push({ shopId, phone, payload });
    },
  });

  // t=0ms: Customer sends "Meka thiyenwada"
  coalescer.queueText("shop-1", "94789123159", {
    text: "Meka thiyenwada",
    messageId: "msg-text-1",
    quotedContext: null,
  });

  // t=30ms: Customer sends photo before text timer expires
  await sleep(30);
  coalescer.beginMedia("shop-1", "94789123159");
  await sleep(50); // Simulate media download/upload taking longer than textDelayMs
  coalescer.queueMedia("shop-1", "94789123159", {
    text: "https://cdn.example/cotton15.jpg",
    mediaType: "image",
    mediaUrl: "https://cdn.example/cotton15.jpg",
    messageId: "msg-img-1",
    quotedContext: null,
  });
  coalescer.endMedia("shop-1", "94789123159");

  await sleep(100);
  assert.equal(flushes.length, 1, "Should flush ONCE instead of splitting text and photo");
  assert.equal(flushes[0].payload.text, "Meka thiyenwada");
  assert.equal(flushes[0].payload.mediaType, "image");
  assert.equal(flushes[0].payload.mediaUrl, "https://cdn.example/cotton15.jpg");
});

test("Photo followed quickly by text question coalesces into ONE turn with both photo and text", async () => {
  const flushes: Array<CoalescedInboundPayload> = [];
  const coalescer = new InboundTurnCoalescer({
    textDelayMs: 50,
    mediaDelayMs: 60,
    onFlush: (_s, _p, payload) => flushes.push(payload),
  });

  coalescer.beginMedia("shop-1", "94771112222");
  await sleep(20);
  coalescer.queueMedia("shop-1", "94771112222", {
    text: "https://cdn.example/bag.jpg",
    mediaType: "image",
    mediaUrl: "https://cdn.example/bag.jpg",
    messageId: "m-1",
  });
  coalescer.endMedia("shop-1", "94771112222");

  await sleep(25);
  coalescer.queueText("shop-1", "94771112222", {
    text: "Price kiyada?",
    messageId: "m-2",
  });

  await sleep(100);
  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].text, "Price kiyada?");
  assert.equal(flushes[0].mediaType, "image");
  assert.equal(flushes[0].mediaUrl, "https://cdn.example/bag.jpg");
});

test("Two rapid text lines coalesce with newline into ONE turn", async () => {
  const flushes: Array<CoalescedInboundPayload> = [];
  const coalescer = new InboundTurnCoalescer({
    textDelayMs: 50,
    mediaDelayMs: 60,
    onFlush: (_s, _p, payload) => flushes.push(payload),
  });

  coalescer.queueText("shop-1", "94770001111", { text: "Kamal Perera", messageId: "t-1" });
  await sleep(20);
  coalescer.queueText("shop-1", "94770001111", { text: "No 45 Temple Rd, Kandy", messageId: "t-2" });

  await sleep(90);
  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].text, "Kamal Perera\nNo 45 Temple Rd, Kandy");
  assert.equal(flushes[0].mediaType, null);
  assert.deepEqual(flushes[0].mediaUrls, []);
});

test("Multi-photo burst (2 distinct photos + 'Me deka awnna') preserves ALL photo URLs in arrival order", async () => {
  const flushes: Array<CoalescedInboundPayload> = [];
  const coalescer = new InboundTurnCoalescer({
    textDelayMs: 50,
    mediaDelayMs: 60,
    onFlush: (_s, _p, payload) => flushes.push(payload),
  });

  // Two photos arrive 20ms apart (parallel album download)
  coalescer.beginMedia("shop-1", "94717581164");
  coalescer.beginMedia("shop-1", "94717581164");
  await sleep(15);
  coalescer.queueMedia("shop-1", "94717581164", {
    text: "https://cdn.example/design-s.jpg",
    mediaType: "image",
    mediaUrl: "https://cdn.example/design-s.jpg",
    messageId: "img-1",
  });
  coalescer.endMedia("shop-1", "94717581164");

  await sleep(15);
  coalescer.queueMedia("shop-1", "94717581164", {
    text: "https://cdn.example/design-t.jpg",
    mediaType: "image",
    mediaUrl: "https://cdn.example/design-t.jpg",
    messageId: "img-2",
  });
  coalescer.endMedia("shop-1", "94717581164");

  await sleep(20);
  coalescer.queueText("shop-1", "94717581164", {
    text: "Me deka awnna",
    messageId: "txt-1",
  });

  await sleep(100);
  assert.equal(flushes.length, 1, "Should coalesce both photos and text into ONE bot turn");
  assert.equal(flushes[0].text, "Me deka awnna");
  assert.equal(flushes[0].mediaType, "image");
  assert.equal(flushes[0].mediaUrl, "https://cdn.example/design-t.jpg");
  assert.deepEqual(flushes[0].mediaUrls, [
    "https://cdn.example/design-s.jpg",
    "https://cdn.example/design-t.jpg",
  ]);
});
