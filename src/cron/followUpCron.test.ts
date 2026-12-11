import test from "node:test";
import assert from "node:assert/strict";
import {
  applyOrderedLabelString,
  buildCronFollowUpMessages,
  buildPhoneVariants,
  countUniqueFollowUpCustomers,
  evaluateFollowUpCandidate,
  fillCustomTemplate,
  isNonSellableShowcaseItem,
  type FollowUpProduct,
} from "./followUpCron.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PRODUCTS: FollowUpProduct[] = [
  { name: "Classic Black Shirt", price: 1500, description: "Black cotton shirt" },
  { name: "Denim Jeans", price: 3200, description: "Blue denim" },
];

test("buildPhoneVariants covers raw, digits, +digits, and Sri Lankan local 07x <-> 947x formats", () => {
  const variants = buildPhoneVariants("94771234567@s.whatsapp.net");
  assert.ok(variants.includes("94771234567"));
  assert.ok(variants.includes("+94771234567"));
  assert.ok(variants.includes("0771234567"));

  const localVariants = buildPhoneVariants("0771234567");
  assert.ok(localVariants.includes("0771234567"));
  assert.ok(localVariants.includes("94771234567"));
  assert.ok(localVariants.includes("+94771234567"));
});

test("applyOrderedLabelString removes sys-product-asked and keeps sys-ordered", () => {
  assert.equal(applyOrderedLabelString("sys-product-asked"), "sys-ordered");
  assert.equal(applyOrderedLabelString("sys-product-asked, sys-handover"), "sys-handover,sys-ordered");
  assert.equal(applyOrderedLabelString(""), "sys-ordered");
});

test("skips customer with a Confirmed order within 3 days even if they asked about a product earlier", () => {
  const now = Date.parse("2026-11-12T10:00:00Z");
  const result = evaluateFollowUpCandidate({
    msgsNewestFirst: [
      { role: "model", content: "Thank you! Order confirmed.", created_at: new Date(now - 6 * HOUR).toISOString() },
      { role: "user", content: "No 12 Main Rd, Colombo 0771234567", created_at: new Date(now - 6 * HOUR - 60_000).toISOString() },
      { role: "user", content: "Classic Black Shirt price kiyada?", created_at: new Date(now - 7 * HOUR).toISOString() },
    ],
    ordersNewestFirst: [
      { id: "ord-1", status: "Confirmed", created_at: new Date(now - 6 * HOUR).toISOString() },
    ],
    products: PRODUCTS,
    quietWindowMs: 4 * HOUR,
    reminderKind: "checkout",
    now,
  });

  assert.equal(result.eligible, false);
  assert.equal(result.reason, "ordered");
  assert.equal(result.clearReminder, true);
  assert.equal(result.ensureOrderedLabel, true);
});

test("skips customer whose Confirmed order was >3 days ago when only post-order acknowledgement exists", () => {
  const now = Date.parse("2026-11-12T10:00:00Z");
  const orderAt = now - 4 * DAY;
  const result = evaluateFollowUpCandidate({
    msgsNewestFirst: [
      { role: "model", content: "You're welcome!", created_at: new Date(now - 10 * HOUR).toISOString() },
      { role: "user", content: "Thanks delivery kawadada?", created_at: new Date(now - 10 * HOUR - 30_000).toISOString() },
      { role: "model", content: "[ORDER_CREATED] 1 x Classic Black Shirt", created_at: new Date(orderAt).toISOString() },
      { role: "user", content: "Classic Black Shirt price kiyada? Photo ewanna", created_at: new Date(orderAt - 2 * HOUR).toISOString() },
    ],
    ordersNewestFirst: [
      { id: "ord-old", status: "Confirmed", created_at: new Date(orderAt).toISOString() },
    ],
    products: PRODUCTS,
    quietWindowMs: 4 * HOUR,
    now,
  });

  assert.equal(result.eligible, false);
  assert.equal(result.reason, "ordered");
  assert.equal(result.clearReminder, true);
});

test("skips when [ORDER_CREATED] marker exists and customer has not sent a new product inquiry afterwards", () => {
  const now = Date.parse("2026-11-12T10:00:00Z");
  const result = evaluateFollowUpCandidate({
    msgsNewestFirst: [
      { role: "model", content: "[ORDER_CREATED] 1 x Denim Jeans", created_at: new Date(now - 5 * HOUR).toISOString() },
      { role: "user", content: "hari confirm karanna", created_at: new Date(now - 5 * HOUR - 5_000).toISOString() },
      { role: "user", content: "Denim Jeans price?", created_at: new Date(now - 6 * HOUR).toISOString() },
    ],
    ordersNewestFirst: [],
    products: PRODUCTS,
    quietWindowMs: 4 * HOUR,
    now,
  });

  assert.equal(result.eligible, false);
  assert.equal(result.reason, "ordered");
  assert.equal(result.clearReminder, true);
});

test("sends follow-up ONLY for asked product when no non-cancelled order exists", () => {
  const now = Date.parse("2026-11-12T10:00:00Z");
  const result = evaluateFollowUpCandidate({
    msgsNewestFirst: [
      { role: "model", content: "Classic Black Shirt is Rs.1,500", created_at: new Date(now - 5 * HOUR).toISOString() },
      { role: "user", content: "Classic Black Shirt price kiyada?", created_at: new Date(now - 5 * HOUR - 10_000).toISOString() },
    ],
    ordersNewestFirst: [
      { id: "ord-cancelled", status: "Cancelled", created_at: new Date(now - 2 * DAY).toISOString() },
    ],
    products: PRODUCTS,
    quietWindowMs: 4 * HOUR,
    now,
  });

  assert.equal(result.eligible, true);
  if (result.eligible) {
    assert.equal(result.matchedProduct?.name, "Classic Black Shirt");
  }
});

const AMEE_PRODUCTS: FollowUpProduct[] = [
  {
    id: "prod-panties",
    shop_id: "shop-amee",
    name: "Cotton Panties V Cut",
    price: 0,
    price_variants: [
      { label: "03 PCS PACK", price: 650 },
      { label: "10 PCS PACK (M,L,XL)", price: 1300 },
    ],
    description: "Ladies Cotton Panties V Cut",
    is_active: true,
  },
  {
    id: "prod-linen",
    shop_id: "shop-amee",
    name: "LINEN CARGO PANT",
    price: 0,
    price_variants: [{ label: "03 PCS PACK", price: 1650 }],
    description: "Ladies Linen Cargo Pant",
    is_active: true,
  },
  {
    id: "prod-skinny",
    shop_id: "shop-amee",
    name: "Ladies Skinny",
    price: 1250,
    description: "Ladies Skinny",
    is_active: true,
  },
  {
    id: "prod-foreign",
    shop_id: "shop-other",
    name: "Cotton Panties Foreign",
    price: 9999,
    is_active: true,
  },
];

test("+94763011744 reproduction in Baileys cron: resolves Cotton Panties V Cut and never LINEN CARGO PANT", () => {
  const now = Date.parse("2026-11-14T03:32:58Z");
  const base = now - 10 * HOUR;
  const res = evaluateFollowUpCandidate({
    shopId: "shop-amee",
    msgsNewestFirst: [
      { role: "model", content: "Yes, Cash on Delivery (COD) is available! 😊", created_at: new Date(base + 120_000).toISOString() },
      { role: "user", content: "Cash on delevery available ?", created_at: new Date(base + 110_000).toISOString() },
      { role: "model", content: "No problem! Let me know if you need more info 😊", created_at: new Date(base + 70_000).toISOString() },
      { role: "user", content: "No no", created_at: new Date(base + 60_000).toISOString() },
      { role: "model", content: "A pack of 10 is Rs. 1,300. Delivery is Rs. 350, total Rs. 1,650.", created_at: new Date(base + 20_000).toISOString() },
      { role: "user", content: "How much", created_at: new Date(base + 10_000).toISOString() },
      { role: "user", content: "Can you tell me more about V Cut Panties?", created_at: new Date(base).toISOString() },
    ],
    ordersNewestFirst: [],
    products: AMEE_PRODUCTS,
    quietWindowMs: 4 * HOUR,
    now,
  });

  assert.equal(res.eligible, true);
  if (res.eligible) {
    assert.equal(res.matchedProduct?.name, "Cotton Panties V Cut");
  }
});

test("Baileys cron suppresses follow-up on explicit decline and ignores bot promo items", () => {
  const now = Date.parse("2026-11-14T10:00:00Z");
  const base = now - 6 * HOUR;

  const declined = evaluateFollowUpCandidate({
    shopId: "shop-amee",
    msgsNewestFirst: [
      { role: "user", content: "Not interested", created_at: new Date(base + 20_000).toISOString() },
      { role: "model", content: "Rs. 1,300", created_at: new Date(base + 10_000).toISOString() },
      { role: "user", content: "V Cut Panties price?", created_at: new Date(base).toISOString() },
    ],
    ordersNewestFirst: [],
    products: AMEE_PRODUCTS,
    quietWindowMs: 4 * HOUR,
    now,
  });
  assert.equal(declined.eligible, false);
  if (!declined.eligible) assert.equal(declined.reason, "declined");

  const withBotPromo = evaluateFollowUpCandidate({
    shopId: "shop-amee",
    msgsNewestFirst: [
      { role: "user", content: "COD available?", created_at: new Date(base + 40_000).toISOString() },
      { role: "model", content: "You might also like LINEN CARGO PANT Rs. 1,650!", created_at: new Date(base + 20_000).toISOString() },
      { role: "user", content: "Ladies Skinny price?", created_at: new Date(base).toISOString() },
    ],
    ordersNewestFirst: [],
    products: AMEE_PRODUCTS,
    quietWindowMs: 4 * HOUR,
    now,
  });
  assert.equal(withBotPromo.eligible, true);
  if (withBotPromo.eligible) {
    assert.equal(withBotPromo.matchedProduct?.name, "Ladies Skinny");
  }
});

test("Baileys cron strictly requires Product Asked label, blocks Ordered/Cancelled/admin-replied, respects 4h/6h/12h wait, and excludes poster/size chart", () => {
  const now = Date.parse("2026-12-08T10:00:00Z");
  const arProducts: FollowUpProduct[] = [
    { id: "p1", shop_id: "shop-ar", name: "Pattu Sulvar set", price: 0, price_variants: [{ label: "S", price: 3550 }], is_active: true },
    { id: "p2", shop_id: "shop-ar", name: "poster", price: 0, is_active: true },
    { id: "p3", shop_id: "shop-ar", name: "size chart", price: 0, is_active: true },
  ];
  assert.equal(isNonSellableShowcaseItem(arProducts[1]), true);
  assert.equal(isNonSellableShowcaseItem(arProducts[2]), true);
  assert.equal(isNonSellableShowcaseItem(arProducts[0]), false);

  const msgs7hAgo = [
    { role: "model", content: "Here is our size chart and Pattu Sulvar set!", created_at: new Date(now - 7 * HOUR + 20_000).toISOString() },
    { role: "user", content: "Size chart?", created_at: new Date(now - 7 * HOUR + 10_000).toISOString() },
    { role: "user", content: "Pattu Sulvar set price kiyada?", created_at: new Date(now - 7 * HOUR).toISOString() },
  ];

  // Missing Product Asked label -> BLOCKED
  const noLabel = evaluateFollowUpCandidate({
    shopId: "shop-ar",
    msgsNewestFirst: msgs7hAgo,
    ordersNewestFirst: [],
    products: arProducts,
    quietWindowMs: 6 * HOUR,
    chatLabelIds: "",
    now,
  });
  assert.equal(noLabel.eligible, false);
  if (!noLabel.eligible) assert.equal(noLabel.reason, "no_interest");

  // Ordered or Cancelled label -> BLOCKED even if Product Asked present
  for (const label of ["sys-ordered", "sys-cancelled", "sys-ordered,sys-product-asked"]) {
    const blocked = evaluateFollowUpCandidate({
      shopId: "shop-ar",
      msgsNewestFirst: msgs7hAgo,
      ordersNewestFirst: [],
      products: arProducts,
      quietWindowMs: 6 * HOUR,
      chatLabelIds: label,
      now,
    });
    assert.equal(blocked.eligible, false);
    if (!blocked.eligible) assert.equal(blocked.reason, "ordered");
  }

  // Wait timeframe enforcement: 5h quiet fails 6h wait, passes 4h wait
  const msgs5hAgo = [
    { role: "model", content: "Rs. 3,550", created_at: new Date(now - 5 * HOUR + 10_000).toISOString() },
    { role: "user", content: "Pattu Sulvar set price?", created_at: new Date(now - 5 * HOUR).toISOString() },
  ];
  const tooEarly6h = evaluateFollowUpCandidate({
    shopId: "shop-ar",
    msgsNewestFirst: msgs5hAgo,
    ordersNewestFirst: [],
    products: arProducts,
    quietWindowMs: 6 * HOUR,
    chatLabelIds: "sys-product-asked",
    now,
  });
  assert.equal(tooEarly6h.eligible, false);
  if (!tooEarly6h.eligible) {
    assert.equal(tooEarly6h.reason, "quiet");
    assert.equal(tooEarly6h.clearReminder, false);
  }

  const ready4h = evaluateFollowUpCandidate({
    shopId: "shop-ar",
    msgsNewestFirst: msgs5hAgo,
    ordersNewestFirst: [],
    products: arProducts,
    quietWindowMs: 4 * HOUR,
    chatLabelIds: "sys-product-asked",
    now,
  });
  assert.equal(ready4h.eligible, true);

  // Admin manually replied after customer -> BLOCKED
  const withAdmin = [
    { role: "admin", content: "Facebook Link...", created_at: new Date(now - 10_000).toISOString() },
    ...msgs7hAgo,
  ];
  const adminBlocked = evaluateFollowUpCandidate({
    shopId: "shop-ar",
    msgsNewestFirst: withAdmin,
    ordersNewestFirst: [],
    products: arProducts,
    quietWindowMs: 6 * HOUR,
    chatLabelIds: "sys-product-asked",
    now,
  });
  assert.equal(adminBlocked.eligible, false);
  if (!adminBlocked.eligible) assert.equal(adminBlocked.reason, "admin_replied");

  // Eligible with Product Asked -> picks Pattu Sulvar set, NEVER "size chart" or "poster"
  const ok = evaluateFollowUpCandidate({
    shopId: "shop-ar",
    msgsNewestFirst: msgs7hAgo,
    ordersNewestFirst: [],
    products: arProducts,
    quietWindowMs: 6 * HOUR,
    chatLabelIds: "sys-product-asked",
    now,
  });
  assert.equal(ok.eligible, true);
  if (ok.eligible) {
    assert.equal(ok.matchedProduct?.name, "Pattu Sulvar set");
  }
});

test("buildCronFollowUpMessages handles Smart-only, Custom-only, Both (2 bubbles), and Neither cleanly", () => {
  const eligible = {
    eligible: true as const,
    matchedProduct: { id: "p1", name: "Pattu Sulvar set", price: 3550 },
    topics: ["price" as const],
    language: "en" as const,
    isCheckoutStage: false,
    score: 8,
    lastCustomerAt: Date.now() - 7 * HOUR,
  };
  const customTpl = "Facebook Link 👇🏻\nhttps://www.facebook.com/anrshoppingcorner\n\nInstagram Link 👇🏻\nhttps://instagram.com/anr";

  // 1. Smart only -> 1 bubble
  const smartOnly = buildCronFollowUpMessages(
    { followup_smart_enabled: true, followup_custom_enabled: false, followup_custom_template: customTpl },
    eligible,
  );
  assert.equal(smartOnly.length, 1);
  assert.equal(smartOnly[0].source, "template");

  // 2. Custom only -> 1 bubble (preserves newlines & links)
  const customOnly = buildCronFollowUpMessages(
    { followup_smart_enabled: false, followup_custom_enabled: true, followup_custom_template: customTpl },
    eligible,
  );
  assert.equal(customOnly.length, 1);
  assert.equal(customOnly[0].source, "custom");
  assert.equal(customOnly[0].text, customTpl);

  // 3. Both Smart + Custom -> 2 separate bubbles (Smart first, Custom second)
  const both = buildCronFollowUpMessages(
    { followup_smart_enabled: true, followup_custom_enabled: true, followup_custom_template: customTpl },
    eligible,
  );
  assert.equal(both.length, 2);
  assert.equal(both[0].source, "template");
  assert.equal(both[1].source, "custom");
  assert.equal(both[1].text, customTpl);

  // 4. Neither -> 0 bubbles
  const neither = buildCronFollowUpMessages(
    { followup_smart_enabled: false, followup_custom_enabled: false, followup_custom_template: customTpl },
    eligible,
  );
  assert.equal(neither.length, 0);

  // 5. fillCustomTemplate cleans empty {customer_name} without "dear there"
  assert.equal(
    fillCustomTemplate("Hii dear {customer_name}! 🥰\n\n{product_name} ගන්න කැමතිද?", eligible.matchedProduct, ""),
    "Hii dear! 🥰\n\nPattu Sulvar set ගන්න කැමතිද?",
  );
  assert.equal(
    fillCustomTemplate("Hii dear {customer_name}! 🥰\n\n{product_name} ගන්න කැමතිද?", eligible.matchedProduct, "Kavindi"),
    "Hii dear Kavindi! 🥰\n\nPattu Sulvar set ගන්න කැමතිද?",
  );
});

test("countUniqueFollowUpCustomers counts Smart + Custom pair to same customer as 1 (up to 30 unique customers)", () => {
  // 15 customers each receiving 2 messages (Smart + Custom = 30 rows) must count as 15, NOT 30
  const rows: Array<{ phone_number: string }> = [];
  for (let i = 1; i <= 15; i++) {
    const num = `947710000${String(i).padStart(2, "0")}`;
    rows.push({ phone_number: num });
    rows.push({ phone_number: num });
  }
  assert.equal(rows.length, 30);
  assert.equal(countUniqueFollowUpCustomers(rows), 15);

  // Also normalizes 07x / +947x / 947x@s.whatsapp.net to the same customer
  assert.equal(
    countUniqueFollowUpCustomers([
      { phone_number: "94771234567" },
      { phone_number: "0771234567" },
      { phone_number: "+94771234567" },
      { phone_number: "94771234567@s.whatsapp.net" },
      { phone_number: "94769999999" },
    ]),
    2,
  );
});


