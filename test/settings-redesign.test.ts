import type { PrismaClient } from "@prisma/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { handleChatTurn, type ChatTurnInput } from "../app/assistant/chat.server";
import { DailyBudget, RateLimiter } from "../app/assistant/rate-limit";
import {
  CUSTOM_PREFIX,
  GREETING_PRESETS,
  MAX_CUSTOM_ANSWER,
  POLICY_CHOICES,
  POLICY_LABELS,
  RETURN_CONDITIONS,
  RETURN_CONDITION_GROUPS,
  RETURN_CONDITION_LABELS,
  RETURN_CONDITION_SHORT,
  SECTIONS,
  SECTION_FIELDS,
  TOPICS,
  UNSET,
  cleanTopicAnswers,
  conditionsInForce,
  describeReturnConditions,
  describeTopics,
  fieldsOf,
  isDeliveryTime,
  isReturnDays,
  isReturnWindow,
  isSectionKey,
  ownCondition,
  readOwnCondition,
  sectionsWithErrors,
  unsetToEmpty,
} from "../app/assistant/setting-options";
import {
  DEFAULT_SETTINGS,
  aboutBusiness,
  describeQuickPolicies,
  describeShippingPicks,
  shippingPicksText,
  getSettings,
  saveSettings,
  settingsFromForm,
  setupProgress,
  type AssistantSettings,
} from "../app/assistant/settings.server";
import {
  NO_FACTS,
  cleanStoreFacts,
  paymentNames,
  readStoreFacts,
  type StoreFacts,
} from "../app/assistant/store-facts";
import {
  getStoredFacts,
  refreshStoreFactsIfStale,
  syncStoreFacts,
  syncStoreFactsForPage,
} from "../app/assistant/store-facts.server";
import {
  addOwnCondition,
  commitOwnCondition,
  applyInput,
  initialDraft,
  openBox,
  removeOwnCondition,
  resolveDraft,
  sameDraft,
  type ControlInput,
} from "../app/components/settings/draft";
import { NO_SHIPPING_RATES, shippingForPage } from "../app/assistant/shipping";
import {
  DEFAULT_ACCENT,
  isAccent,
  isRightToLeft,
  positionFor,
} from "../app/assistant/widget-look";
import { SettingsFields } from "../app/components/settings/SettingsFields";
import { PreviewWindow, previewSuggestions } from "../app/components/settings/StorefrontPreview";
import { createTestDb } from "./helpers/db";
import { fakeGraphql, scriptedProvider, text } from "./helpers/fakes";

const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";

let db: PrismaClient;
let cleanup: () => Promise<void>;
beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
});
afterAll(async () => {
  await cleanup();
});
beforeEach(async () => {
  await db.conversation.deleteMany();
  await db.shopSettings.deleteMany();
});

/** What Shopify's two APIs answer for a small, complete store. */
const adminAnswer = (overrides: Record<string, unknown> = {}) => ({
  shop: { currencyCode: "CAD" },
  ...overrides,
});
const storefrontAnswer = (overrides: Record<string, unknown> = {}, language: string | null = "EN") => ({
  shop: {
    description: "Small-batch snowboards, built in Canada.",
    shipsToCountries: ["US", "CA"],
    ...overrides,
  },
  localization: { language: { isoCode: language } },
});
const FACTS: StoreFacts = {
  syncedAt: "2026-11-26T10:00:00.000Z",
  description: "Small-batch snowboards, built in Canada.",
  currencyCode: "CAD",
  language: "EN",
  shipsTo: ["US", "CA"],
};
const storeFacts = (shop: string, facts: StoreFacts) =>
  db.shopSettings.upsert({
    where: { shop },
    create: { shop, storeFacts: JSON.stringify(facts) },
    update: { storeFacts: JSON.stringify(facts) },
  });

describe("the four parts of Settings", () => {
  it("put every setting in exactly one part", () => {
    const placed = SECTIONS.flatMap((section) => [...SECTION_FIELDS[section.key]]);
    expect(new Set(placed).size).toBe(placed.length);
    expect([...placed].sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
    // No part for shopping: adding to the cart and the way to the checkout
    // are on for every store, so there is nothing to set.
    expect(SECTIONS.map((section) => section.key)).toEqual([
      "assistant",
      "orders",
      "policies",
      "knowledge",
    ]);
    expect(placed).not.toContain("allowAddToCart");
    expect(placed).not.toContain("allowCheckout");
    expect(fieldsOf(["assistant", "orders"])).toEqual([
      ...SECTION_FIELDS.assistant,
      ...SECTION_FIELDS.orders,
    ]);
  });

  it("know which part holds a field the server refused", () => {
    expect(sectionsWithErrors({})).toEqual([]);
    expect(sectionsWithErrors({ topics: "too long", shippingAmount: "not an amount" })).toEqual([
      "policies",
      "knowledge",
    ]);
    expect(isSectionKey("policies")).toBe(true);
    expect(isSectionKey("billing")).toBe(false);
    expect(isSectionKey(null)).toBe(false);
  });

  it("offer only choices the server accepts, each with words for the merchant", () => {
    for (const [field, choices] of Object.entries(POLICY_CHOICES)) {
      const labels = POLICY_LABELS[field as keyof typeof POLICY_CHOICES] as Record<string, string>;
      expect(Object.keys(labels).sort()).toEqual([...choices].sort());
      // The first choice is always "not set", and no two read the same.
      expect(choices[0]).toBe("");
      expect(new Set(Object.values(labels)).size).toBe(choices.length);
    }
    for (const topic of TOPICS) {
      const values: string[] = topic.options.map((option) => option.value);
      expect(new Set(values).size).toBe(values.length);
      // "" is "not set" and "custom" is the merchant's own words: neither is a listed answer.
      expect(values).not.toContain("");
      expect(values).not.toContain("custom");
      for (const option of topic.options) expect(option.says.length).toBeGreaterThan(20);
    }
    expect(new Set(TOPICS.map((topic) => topic.key)).size).toBe(TOPICS.length);
  });

  it("asks only what a store has to say for itself: its warranty and when its team answers", () => {
    // Sizing, care and compatibility were here once: properties of a product,
    // which the assistant reads from the product's own details. So were
    // discount codes and how to contact the store, taken out as well.
    expect(TOPICS.map((topic) => topic.key)).toEqual(["warranty", "hours"]);
    const said = TOPICS.flatMap((topic) => [topic.label, topic.asks, ...topic.options.map((option) => option.says)]);
    for (const line of said) {
      expect(line).not.toMatch(/sizing|size chart|care instructions|compatib|discount|contact|email/i);
    }
    // An answer saved for one of them is simply no longer read.
    const once = { sizing: "small", care: "page", compatibility: "ask", discounts: "none", contact: "email" };
    expect(cleanTopicAnswers(once)).toEqual({});
    expect(describeTopics(cleanTopicAnswers(once))).toBe("");
  });
});

describe("which corner the chat sits in", () => {
  it("knows which languages are written from right to left", () => {
    // As Shopify names a language, and as a page does.
    for (const language of ["AR", "UR", "HE", "FA", "PS", "ar", "ur-PK", "AR_EG", "he-IL"]) {
      expect(isRightToLeft(language), language).toBe(true);
      expect(positionFor(language), language).toBe("left");
    }
    for (const language of ["EN", "FR", "DE", "HI", "ZH_CN", "PT_BR", "ja", "en-GB", "tr"]) {
      expect(isRightToLeft(language), language).toBe(false);
      expect(positionFor(language), language).toBe("right");
    }
    // Not known, or not a language at all: the usual corner.
    for (const nothing of [undefined, "", "   ", "arabic language", "<script>", "a"]) {
      expect(positionFor(nothing), String(nothing)).toBe("right");
    }
  });

  it("is nobody's pick: no setting holds it, and one that is posted is not read", async () => {
    // It was a setting once. Now it follows the language of the page the
    // shopper is reading, which only the widget knows.
    expect(DEFAULT_SETTINGS).not.toHaveProperty("widgetPosition");
    expect(await getSettings(SHOP_A, db)).not.toHaveProperty("widgetPosition");
    expect(Object.values(SECTION_FIELDS).flat()).not.toContain("widgetPosition");

    // A page left open from before still posts it: the rest is saved, and it goes nowhere.
    const form = new FormData();
    form.set("accentColor", "#0F766E");
    form.set("widgetPosition", "left");
    const read = settingsFromForm(form, SECTION_FIELDS.assistant);
    expect(read).toMatchObject({ accentColor: "#0F766E" });
    expect(read).not.toHaveProperty("widgetPosition");
    const saved = await saveSettings(SHOP_A, { accentColor: "#0F766E", widgetPosition: "left" } as never, db);
    expect(saved.ok).toBe(true);
    expect(await getSettings(SHOP_A, db)).not.toHaveProperty("widgetPosition");
    expect(await db.shopSettings.findUnique({ where: { shop: SHOP_A } })).not.toHaveProperty("widgetPosition");
  });
});

describe("how the chat looks", () => {
  it("is the app's own color until the merchant picks", async () => {
    expect(DEFAULT_SETTINGS).toMatchObject({ accentColor: DEFAULT_ACCENT });
    expect(await getSettings(SHOP_A, db)).toMatchObject({ accentColor: DEFAULT_ACCENT });
    expect(isAccent(DEFAULT_ACCENT)).toBe(true);
  });

  it("is saved as picked, for this shop only", async () => {
    const saved = await saveSettings(SHOP_A, { accentColor: " #ab12cd " }, db);
    expect(saved.ok).toBe(true);
    // One spelling of a color, whatever was typed.
    expect(await getSettings(SHOP_A, db)).toMatchObject({ accentColor: "#AB12CD" });
    expect(await getSettings(SHOP_B, db)).toMatchObject({ accentColor: DEFAULT_ACCENT });
    // Read from the form like any other pick.
    const form = new FormData();
    form.set("accentColor", "#0F766E");
    expect(settingsFromForm(form, ["accentColor"])).toEqual({ accentColor: "#0F766E" });
  });

  it("refuses what is not a color, and keeps what the store had", async () => {
    await saveSettings(SHOP_A, { accentColor: "#2563EB" }, db);
    for (const accentColor of ["", "red", "#12", "#GGGGGG", "#2563EB; background: url(x)", "rgb(1, 2, 3)"]) {
      const refused = await saveSettings(SHOP_A, { accentColor }, db);
      expect(refused, accentColor).toEqual({
        ok: false,
        errors: { accentColor: "Pick a colour, or enter one like #1F3D2F." },
      });
    }
    expect(await getSettings(SHOP_A, db)).toMatchObject({ accentColor: "#2563EB" });

    // Something in the database that is not one is read as the default, never passed on.
    await db.shopSettings.update({
      where: { shop: SHOP_A },
      data: { accentColor: "javascript:alert(1)" },
    });
    expect(await getSettings(SHOP_A, db)).toMatchObject({ accentColor: DEFAULT_ACCENT });
  });
});

describe("store policies as picks", () => {
  it("saves the new picks and reads them back", async () => {
    const result = await saveSettings(
      SHOP_A,
      {
        returnWindow: "30",
        // Out of order, twice: stored once each, in the list's own order.
        returnConditions: ["tags", "packaging", "tags"],
        exchanges: "yes",
        refundMethod: "credit",
        shippingFee: "free_over",
        shippingAmount: " 75 ",
      },
      db,
    );
    expect(result.ok).toBe(true);
    expect(await getSettings(SHOP_A, db)).toMatchObject({
      returnWindow: "30",
      returnConditions: ["packaging", "tags"],
      exchanges: "yes",
      refundMethod: "credit",
      shippingFee: "free_over",
      shippingAmount: "75",
    });
    // Stored as plain text, and only for this shop.
    expect((await db.shopSettings.findUnique({ where: { shop: SHOP_A } }))!.returnConditions).toBe(
      '["packaging","tags"]',
    );
    expect(await getSettings(SHOP_B, db)).toEqual(DEFAULT_SETTINGS);
  });

  it("refuses a pick that is not offered, and an amount that is not one", async () => {
    const result = await saveSettings(
      SHOP_A,
      {
        exchanges: "maybe",
        refundMethod: "cash",
        shippingFee: "pigeon",
        returnConditions: ["packaging", "sniffed"],
      },
      db,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.errors).sort()).toEqual([
        "exchanges",
        "refundMethod",
        "returnConditions",
        "shippingFee",
      ]);
    }
    const amount = await saveSettings(SHOP_A, { shippingFee: "flat", shippingAmount: "about fifty" }, db);
    expect(amount.ok).toBe(false);
    if (!amount.ok) {
      expect(amount.errors).toEqual({ shippingAmount: "Enter an amount like 50 or 4.99." });
    }
    for (const amount of ["4.999", "-5", "1e3", "12,50"]) {
      expect((await saveSettings(SHOP_A, { shippingAmount: amount }, db)).ok).toBe(false);
    }
    for (const amount of ["", "0", "50", "4.99", "1234567.5"]) {
      expect((await saveSettings(SHOP_A, { shippingAmount: amount }, db)).ok).toBe(true);
    }
  });

  it("drops an amount saved with a shipping pick that has none, whatever was left in it", async () => {
    // Typed while "flat rate" was picked, then the pick was changed: the box
    // is hidden but still submitted. It must not block the save or linger.
    const saved = await saveSettings(SHOP_A, { shippingFee: "calculated", shippingAmount: "1.2345" }, db);
    expect(saved.ok).toBe(true);
    expect((await getSettings(SHOP_A, db)).shippingAmount).toBe("");

    // With a pick that takes one it is checked as before.
    expect((await saveSettings(SHOP_A, { shippingFee: "flat", shippingAmount: "1.2345" }, db)).ok).toBe(false);
    expect((await saveSettings(SHOP_A, { shippingFee: "flat", shippingAmount: "4.99" }, db)).ok).toBe(true);
    expect(await getSettings(SHOP_A, db)).toMatchObject({ shippingFee: "flat", shippingAmount: "4.99" });
  });

  it("drops what is stored but no longer offered, instead of failing", async () => {
    await db.shopSettings.create({
      data: {
        shop: SHOP_A,
        returnConditions: "packaging,sniffed,unused,no_custom,tags",
        exchanges: "maybe",
        shippingAmount: "lots",
        aboutStore: "telepathy",
        topics: "{not json",
      },
    });
    expect(await getSettings(SHOP_A, db)).toMatchObject({
      returnConditions: ["packaging", "tags"],
      exchanges: "",
      shippingAmount: "",
      aboutStore: "shopify",
      topics: {},
    });
  });

  it("has a sentence for every return condition a merchant can tick, in the list's order", () => {
    const all = describeReturnConditions(RETURN_CONDITIONS);
    // One sentence each, so nothing ticked is left unsaid.
    expect(all.match(/\.(?= |$)/g)).toHaveLength(RETURN_CONDITIONS.length);
    expect(Object.keys(RETURN_CONDITION_LABELS)).toEqual([...RETURN_CONDITIONS]);
    // Each is ticked in exactly one of the lists on the page, in the same order.
    expect(RETURN_CONDITION_GROUPS.flatMap((group) => [...group.conditions])).toEqual([...RETURN_CONDITIONS]);
    expect(Object.keys(RETURN_CONDITION_SHORT)).toEqual([...RETURN_CONDITIONS]);
    expect(
      describeReturnConditions(["faulty_ok", "no_gift_cards", "packaging", "no_hygiene", "complete"]),
    ).toBe(
      "Return conditions: Items must be in their original packaging. " +
        "Items must come back with all their parts, accessories and any free gift. " +
        "Gift cards cannot be returned. " +
        "For hygiene reasons, items such as underwear, swimwear, earrings and cosmetics cannot be returned once opened or worn. " +
        "An item that arrives faulty, damaged or not as ordered can always be returned, whatever the other conditions say.",
    );
    expect(describeReturnConditions(["no_sale", "no_digital"])).toBe(
      "Return conditions: Sale items cannot be returned. Digital products and downloads cannot be returned.",
    );
    // What is no longer offered says nothing.
    expect(describeReturnConditions(["unwashed", "no_perishable"])).toBe("");
  });

  it("takes return conditions in the store's own words, for either list", async () => {
    const saved = await saveSettings(
      SHOP_A,
      {
        returnConditions: [
          "never:Clearance items",
          "tags",
          // Tidied: spaces, an empty one, and the same words twice.
          "must:  In a   resaleable state ",
          "must:",
          "must:in a resaleable state",
          "never:Opened software, games and films",
          "packaging",
        ],
      },
      db,
    );
    expect(saved.ok).toBe(true);
    const kept = [
      "packaging",
      "tags",
      "must:In a resaleable state",
      "never:Clearance items",
      "never:Opened software, games and films",
    ];
    expect((await getSettings(SHOP_A, db)).returnConditions).toEqual(kept);
    // Kept as a list, so words with a comma in them stay whole; and only for this shop.
    expect(JSON.parse((await db.shopSettings.findUnique({ where: { shop: SHOP_A } }))!.returnConditions)).toEqual(kept);
    expect((await getSettings(SHOP_B, db)).returnConditions).toEqual([]);

    // Told to the assistant with the listed ones, each in its own list, without a full stop of the merchant's.
    expect(describeReturnConditions([...kept, "never:Final sale items.", "faulty_ok"])).toBe(
      "Return conditions: Items must be in their original packaging. Tags must still be attached. " +
        "Returned items must also be: In a resaleable state. " +
        "These cannot be returned either: Clearance items; Opened software, games and films; Final sale items. " +
        "An item that arrives faulty, damaged or not as ordered can always be returned, whatever the other conditions say.",
    );
    expect(describeReturnConditions(["never:Clearance items"])).toBe(
      "Return conditions: These cannot be returned either: Clearance items.",
    );

    // Refused by name: too long, too many in one list, and a list that does not exist.
    const refuse = async (returnConditions: unknown[]) => {
      const result = await saveSettings(SHOP_A, { returnConditions }, db);
      return result.ok ? "" : result.errors.returnConditions;
    };
    expect(await refuse([`must:${"x".repeat(81)}`])).toBe("Keep each of your own conditions under 80 characters.");
    expect(await refuse([`must:${"x".repeat(80)}`])).toBe("");
    expect(await refuse(["1", "2", "3", "4", "5", "6"].map((n) => `never:Thing ${n}`))).toBe(
      "Add up to 5 of your own to each list.",
    );
    expect(await refuse(["1", "2", "3", "4", "5"].flatMap((n) => [`never:Thing ${n}`, `must:Thing ${n}`]))).toBe("");
    expect(await refuse(["sometimes:Clearance items"])).toBe("Choose from the listed conditions.");
    expect(await refuse([null])).toBe("Choose from the listed conditions.");

    // The page sends them beside the ticks, as JSON: a comma in one is not a separator.
    const form = new FormData();
    form.append("returnConditions", "tags");
    form.append("returnConditions", "packaging");
    form.set("returnConditionsOwn", JSON.stringify(["never:Opened software, games and films"]));
    expect(settingsFromForm(form, ["returnConditions"])).toEqual({
      returnConditions: ["tags", "packaging", "never:Opened software, games and films"],
    });
    form.set("returnConditionsOwn", "{not json");
    expect(await refuse(settingsFromForm(form, ["returnConditions"]).returnConditions as unknown[])).toBe(
      "Choose from the listed conditions.",
    );

    // A row holding more than is allowed is cut to fit when read, never a reason to fail.
    await db.shopSettings.update({
      where: { shop: SHOP_A },
      data: {
        returnConditions: JSON.stringify([
          "tags",
          `must:${"y".repeat(120)}`,
          ...["1", "2", "3", "4", "5", "6", "7"].map((n) => `never:Thing ${n}`),
          42,
        ]),
      },
    });
    const read = (await getSettings(SHOP_A, db)).returnConditions;
    expect(read).toEqual(["tags", `must:${"y".repeat(80)}`, ...["1", "2", "3", "4", "5"].map((n) => `never:Thing ${n}`)]);
  });

  it("keeps one of the store's own that is unticked, and never tells the assistant it", async () => {
    const picked = [
      "tags",
      "must:In a resaleable state",
      "must-off:Not opened",
      "never-off:Clearance items",
      // The same words twice in a list are one, ticked or not: the first stands.
      "never-off:clearance items",
      "never:Final sale items",
    ];
    expect((await saveSettings(SHOP_A, { returnConditions: picked }, db)).ok).toBe(true);
    const kept = [
      "tags",
      "must:In a resaleable state",
      "must-off:Not opened",
      "never-off:Clearance items",
      "never:Final sale items",
    ];
    // Kept, so its tick box is still there to tick again.
    expect((await getSettings(SHOP_A, db)).returnConditions).toEqual(kept);
    expect(readOwnCondition("must-off:Not opened")).toEqual({ group: "must", text: "Not opened", on: false });
    expect(readOwnCondition("must:Not opened")).toEqual({ group: "must", text: "Not opened", on: true });
    expect(ownCondition("never", "Clearance items", false)).toBe("never-off:Clearance items");
    expect(conditionsInForce(kept)).toEqual(["tags", "must:In a resaleable state", "never:Final sale items"]);

    // The assistant hears only what holds.
    const told = describeReturnConditions(kept);
    expect(told).toBe(
      "Return conditions: Tags must still be attached. Returned items must also be: In a resaleable state. " +
        "These cannot be returned either: Final sale items.",
    );
    expect(told).not.toMatch(/Not opened|Clearance/);
    // Nothing but unticked ones is no condition at all.
    expect(describeReturnConditions(["must-off:Not opened", "never-off:Clearance items"])).toBe("");

    // An unticked one counts towards how many a list may hold, and its length is checked the same.
    const refuse = async (returnConditions: unknown[]) => {
      const result = await saveSettings(SHOP_A, { returnConditions }, db);
      return result.ok ? "" : result.errors.returnConditions;
    };
    expect(await refuse(["1", "2", "3", "4", "5", "6"].map((n) => `never-off:Thing ${n}`))).toBe(
      "Add up to 5 of your own to each list.",
    );
    expect(await refuse([`must-off:${"x".repeat(81)}`])).toBe("Keep each of your own conditions under 80 characters.");
    expect(await refuse(["must-on:Not opened"])).toBe("Choose from the listed conditions.");

    // Read back from the page's own post like the ticked ones.
    const form = new FormData();
    form.set("returnConditionsOwn", JSON.stringify(["must-off:Not opened", "never:Final sale items"]));
    expect(settingsFromForm(form, ["returnConditions"])).toEqual({
      returnConditions: ["must-off:Not opened", "never:Final sale items"],
    });
  });

  it("saves every return condition, and refuses one that is not on the list", async () => {
    expect((await saveSettings(SHOP_A, { returnConditions: [...RETURN_CONDITIONS] }, db)).ok).toBe(true);
    expect((await getSettings(SHOP_A, db)).returnConditions).toEqual([...RETURN_CONDITIONS]);
    const odd = await saveSettings(SHOP_A, { returnConditions: ["packaging", "whenever"] }, db);
    expect(odd.ok).toBe(false);
  });

  it("says each pick to the assistant in a plain sentence", () => {
    const settings: AssistantSettings = {
      ...DEFAULT_SETTINGS,
      returnWindow: "30",
      returnConditions: ["packaging", "tags", "no_sale"],
      returnShipping: "customer",
      exchanges: "yes",
      refundMethod: "either",
      shippingFee: "free_over",
      shippingAmount: "75",
    };
    expect(describeQuickPolicies(settings).split("\n")).toEqual([
      "Returns: accepted within 30 days of delivery.",
      "Return conditions: Items must be in their original packaging. Tags must still be attached. Sale items cannot be returned.",
      "Return shipping: paid by the customer.",
      "Refunds: the customer chooses between the original payment method and store credit, once the store approves the return.",
      "Exchanges: the store exchanges items. The shopper contacts the store to arrange one.",
    ]);
    // Nothing about paying on delivery: the checkout page shows what the store offers.
    expect(describeQuickPolicies(settings)).not.toMatch(/cash on delivery/i);
    // What delivery costs is asked of Shopify when a shopper asks. The pick is
    // kept apart, for when Shopify cannot say.
    expect(describeShippingPicks(settings, FACTS)).toEqual({
      cost: "Shipping cost: free on orders over 75 CAD. Below that, the checkout shows the cost.",
    });
    expect(describeReturnConditions([])).toBe("");
  });

  it("states a shipping amount only with the pick it belongs to, in the store's currency", () => {
    const cost = (overrides: Partial<AssistantSettings>, facts: StoreFacts = FACTS) =>
      describeShippingPicks({ ...DEFAULT_SETTINGS, ...overrides }, facts).cost;

    expect(cost({ shippingFee: "free", shippingAmount: "75" })).toBe("Shipping cost: free on every order.");
    expect(cost({ shippingFee: "flat", shippingAmount: "4.99" })).toBe(
      "Shipping cost: a flat 4.99 CAD per order.",
    );
    expect(cost({ shippingFee: "flat" })).toBe("Shipping cost: one flat rate per order, shown at checkout.");
    expect(cost({ shippingFee: "free_over" })).toMatch(/free above a minimum order value/);
    expect(cost({ shippingFee: "calculated", shippingAmount: "9" })).toBe(
      "Shipping cost: calculated at checkout from the delivery address.",
    );
    // Shopify has not said which currency: no currency is made up.
    expect(cost({ shippingFee: "flat", shippingAmount: "5" }, NO_FACTS)).toBe(
      "Shipping cost: a flat 5 in the store's currency per order.",
    );
  });

  it("leaves out what would contradict something else the assistant is told", () => {
    // No returns: nothing about how returns work.
    const noReturns = describeQuickPolicies({
      ...DEFAULT_SETTINGS,
      returnWindow: "none",
      returnConditions: ["packaging"],
      returnShipping: "free",
      refundMethod: "original",
      exchanges: "no",
    });
    expect(noReturns.split("\n")).toEqual([
      "Returns: this store does not accept returns.",
      "Exchanges: not offered.",
    ]);


    // Nothing about delivery is among the policies. Where the store ships, how
    // soon orders leave and how long they take are Shopify's to say, through
    // the shipping tool: each pick is only what that tool falls back on.
    const picked = {
      ...DEFAULT_SETTINGS,
      shipsTo: "international" as const,
      processingTime: "3_5" as const,
      deliveryTime: "5_8" as const,
    };
    expect(describeQuickPolicies(picked)).toBe("");
    expect(describeShippingPicks(picked)).toEqual({
      area: "Shipping area: ships internationally.",
      dispatch: "Dispatch: orders usually ship within 3 to 5 business days.",
      deliveryTime: "Delivery: usually 5 to 8 business days after the order ships.",
    });
    // A range of the merchant's own reads the same way; one number is not a range.
    expect(describeShippingPicks({ ...DEFAULT_SETTINGS, deliveryTime: "10_21" })).toEqual({
      deliveryTime: "Delivery: usually 10 to 21 business days after the order ships.",
    });
    expect(describeShippingPicks({ ...DEFAULT_SETTINGS, deliveryTime: "3_3" }).deliveryTime).toBe(
      "Delivery: usually 3 business days after the order ships.",
    );
    expect(describeShippingPicks({ ...DEFAULT_SETTINGS, deliveryTime: "1_1" }).deliveryTime).toBe(
      "Delivery: usually 1 business day after the order ships.",
    );
    expect(describeShippingPicks({ ...DEFAULT_SETTINGS, processingTime: "same_day" })).toEqual({
      dispatch: "Dispatch: orders usually ship the same business day.",
    });
    expect(describeShippingPicks(DEFAULT_SETTINGS)).toEqual({});
    // An assistant with no shipping tool to ask is told them as lines, in one order.
    expect(shippingPicksText(describeShippingPicks({ ...picked, shippingFee: "free" })).split("\n")).toEqual([
      "Shipping area: ships internationally.",
      "Shipping cost: free on every order.",
      "Dispatch: orders usually ship within 3 to 5 business days.",
      "Delivery: usually 5 to 8 business days after the order ships.",
    ]);
    expect(shippingPicksText({})).toBe("");
  });

  it("reads tick boxes, structured answers and switches out of a submitted form", () => {
    const form = new FormData();
    // One tick box per value under one name, or one field with commas: both arrive.
    form.append("returnConditions", "packaging");
    form.append("returnConditions", "tags,receipt");
    form.set("topics", JSON.stringify({ warranty: "1y" }));
    form.set("allowReturns", "on");
    form.set("shippingAmount", "75");

    expect(
      settingsFromForm(form, ["returnConditions", "topics", "allowReturns", "allowOrderEdit", "shippingAmount"]),
    ).toEqual({
      returnConditions: ["packaging", "tags", "receipt"],
      topics: { warranty: "1y" },
      allowReturns: true,
      allowOrderEdit: false,
      shippingAmount: "75",
    });
    // Nothing ticked, nothing answered.
    expect(settingsFromForm(new FormData(), ["returnConditions", "topics"])).toEqual({
      returnConditions: [],
      topics: {},
    });
  });

  it("saves a page whose picks are left on Not set, as a browser sends it", async () => {
    // What Chrome sent for the Settings page of a store with most picks not
    // set (read from the real page, drawn with Shopify's components). A list
    // on "Not set" sends the word for it, never an empty value: Shopify's
    // select sends an empty option's text instead ("Not set"), and with that
    // every save was refused, the picks out of sight included.
    const form = new FormData();
    const sent: Record<string, string> = {
      enabled: "on",
      assistantName: "Ava",
      greeting: "Hi there!",
      accentColor: "#1F3D2F",
      chatRatings: "on",
      retentionDays: "30",
      orderLookupEnabled: "on",
      addressChangeMode: "direct",
      orderFirstName: "optional",
      orderCompany: "hidden",
      orderAddress2: "optional",
      returnWindow: "14",
      exchanges: UNSET,
      returnShipping: "customer",
      refundMethod: UNSET,
      returnPolicy: "",
      shipsTo: UNSET,
      processingTime: UNSET,
      deliveryTime: "3_5",
      shippingFee: UNSET,
      shippingAmount: "",
      shippingInfo: "",
      aboutStore: "shopify",
      businessDescription: "",
      faq: "",
      instructions: "",
      topics: "{}",
    };
    for (const [name, value] of Object.entries(sent)) form.set(name, value);

    const fields = fieldsOf(SECTIONS.map((section) => section.key));
    const result = await saveSettings(SHOP_A, settingsFromForm(form, fields), db);
    expect(result).toMatchObject({ ok: true });
    expect(await getSettings(SHOP_A, db)).toMatchObject({
      returnWindow: "14",
      returnShipping: "customer",
      deliveryTime: "3_5",
      // Not set is stored as it always was.
      exchanges: "",
      refundMethod: "",
      shipsTo: "",
      processingTime: "",
      shippingFee: "",
    });

    // The text an empty option used to send is still no choice at all.
    form.set("exchanges", "Not set");
    const refused = await saveSettings(SHOP_A, settingsFromForm(form, fields), db);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(Object.keys(refused.errors)).toEqual(["exchanges"]);
  });

  it("takes a delivery time of the merchant's own, and refuses what is no range of days", async () => {
    for (const listed of POLICY_CHOICES.deliveryTime) expect(isDeliveryTime(listed), listed).toBe(true);
    expect((await saveSettings(SHOP_A, { deliveryTime: "10_21" }, db)).ok).toBe(true);
    expect((await getSettings(SHOP_A, db)).deliveryTime).toBe("10_21");

    for (const refused of ["21_10", "0_5", "5_0", "5_91", "05_08", "5", "5_8_9", "a_b", "2.5_4", "custom", "Not set"]) {
      const result = await saveSettings(SHOP_A, { deliveryTime: refused }, db);
      expect(result.ok, refused).toBe(false);
      if (!result.ok) expect(result.errors.deliveryTime).toBe("Enter days from 1 to 90, the shortest first.");
    }
    // Nothing refused was stored, and a row holding something else reads as not set.
    expect((await getSettings(SHOP_A, db)).deliveryTime).toBe("10_21");
    await db.shopSettings.update({ where: { shop: SHOP_A }, data: { deliveryTime: "soon" } });
    expect((await getSettings(SHOP_A, db)).deliveryTime).toBe("");
  });

  it("keeps which way an address change is made: on the order unless the merchant picks otherwise", async () => {
    expect(DEFAULT_SETTINGS.addressChangeMode).toBe("direct");
    expect((await getSettings(SHOP_A, db)).addressChangeMode).toBe("direct");

    expect((await saveSettings(SHOP_A, { addressChangeMode: "reorder" }, db)).ok).toBe(true);
    expect((await getSettings(SHOP_A, db)).addressChangeMode).toBe("reorder");

    const odd = await saveSettings(SHOP_A, { addressChangeMode: "teleport" }, db);
    expect(odd.ok).toBe(false);
    if (!odd.ok) expect(Object.keys(odd.errors)).toEqual(["addressChangeMode"]);
    expect((await getSettings(SHOP_A, db)).addressChangeMode).toBe("reorder");

    // A page drawn before the choice existed does not send it: what is stored
    // is kept, and the rest of the page is still saved.
    const form = new FormData();
    form.set("allowAddressChange", "on");
    const sent = settingsFromForm(form, ["allowAddressChange", "addressChangeMode"]);
    expect(sent).toEqual({ allowAddressChange: true });
    expect((await saveSettings(SHOP_A, sent, db)).ok).toBe(true);
    expect(await getSettings(SHOP_A, db)).toMatchObject({ allowAddressChange: true, addressChangeMode: "reorder" });

    form.set("addressChangeMode", "direct");
    expect(settingsFromForm(form, ["addressChangeMode"])).toEqual({ addressChangeMode: "direct" });
    expect(fieldsOf(["orders"])).toContain("addressChangeMode");
  });

  it("reads the word for Not set only from lists, never from what a merchant typed", () => {
    const form = new FormData();
    form.set("exchanges", UNSET);
    form.set("assistantName", UNSET);
    form.set("returnPolicy", UNSET);
    expect(settingsFromForm(form, ["exchanges", "assistantName", "returnPolicy"])).toEqual({
      exchanges: "",
      assistantName: "unset",
      returnPolicy: "unset",
    });
    // No list offers the word itself as an answer.
    for (const choices of Object.values(POLICY_CHOICES)) expect(choices).not.toContain(UNSET);
    expect(unsetToEmpty(UNSET)).toBe("");
    expect(unsetToEmpty("yes")).toBe("yes");
  });

  it("refuses answers that are not readable instead of saving something else", async () => {
    const form = new FormData();
    form.set("topics", "{oops");
    const result = await saveSettings(SHOP_A, settingsFromForm(form, ["topics"]), db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(Object.keys(result.errors)).toEqual(["topics"]);
    expect(await db.shopSettings.count()).toBe(0);
  });

  it("counts the new picks as progress in setup", () => {
    expect(setupProgress(DEFAULT_SETTINGS)).toEqual({ policies: false, details: false });
    expect(setupProgress({ ...DEFAULT_SETTINGS, returnConditions: ["packaging"] }).policies).toBe(true);
    expect(setupProgress({ ...DEFAULT_SETTINGS, exchanges: "yes" }).policies).toBe(true);
    expect(setupProgress({ ...DEFAULT_SETTINGS, topics: { warranty: "1y" } }).details).toBe(true);
    // Words left behind after switching back to Shopify's description are not in use.
    expect(setupProgress({ ...DEFAULT_SETTINGS, businessDescription: "old words" }).details).toBe(false);
  });
});

describe("answers picked for common questions", () => {
  it("keeps listed answers and the merchant's own words, and drops everything else", () => {
    expect(
      cleanTopicAnswers({
        warranty: "1y",
        horoscope: "true", // not a topic
        // Topics once, no longer.
        sizing: "small",
        care: "page",
        compatibility: "ask",
        discounts: "none",
        contact: "email",
        hours: `${CUSTOM_PREFIX}  Weekdays\n10 to 4  `,
      }),
    ).toEqual({ warranty: "1y", hours: `${CUSTOM_PREFIX}Weekdays 10 to 4` });
    expect(
      cleanTopicAnswers({
        warranty: "forever", // not an answer on the list
        hours: CUSTOM_PREFIX, // "custom" with nothing written
      }),
    ).toEqual({});
    expect(cleanTopicAnswers({ warranty: 42 })).toEqual({});
    for (const notAnswers of [null, "warranty", ["1y"], 7]) {
      expect(cleanTopicAnswers(notAnswers)).toEqual({});
    }
  });

  it("saves them, and refuses own words that run too long", async () => {
    const answers = { warranty: "2y", hours: `${CUSTOM_PREFIX}Weekdays 10 to 4, by chat.` };
    expect((await saveSettings(SHOP_A, { topics: { ...answers, horoscope: "x" } }, db)).ok).toBe(true);
    expect((await getSettings(SHOP_A, db)).topics).toEqual(answers);

    const tooLong = await saveSettings(
      SHOP_A,
      { topics: { hours: CUSTOM_PREFIX + "x".repeat(MAX_CUSTOM_ANSWER + 1) } },
      db,
    );
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.errors.topics).toBe("Keep your own answers under 300 characters.");
    // Refused, so what was saved before is still there.
    expect((await getSettings(SHOP_A, db)).topics).toEqual(answers);
  });

  it("tells the assistant only what was answered", () => {
    expect(describeTopics({})).toBe("");
    expect(
      describeTopics({ warranty: "1y", hours: `${CUSTOM_PREFIX}Weekdays 10 to 4.` }).split("\n"),
    ).toEqual(["Warranty: products have a 1-year warranty.", "Support hours: Weekdays 10 to 4."]);
  });
});

describe("what Shopify says about the store", () => {
  it("keeps only facts of the right shape", () => {
    expect(
      cleanStoreFacts({
        syncedAt: "2026-11-26T10:00:00Z",
        shopName: "  Alpine\n Outfitters ",
        description: "x".repeat(900),
        currencyCode: "cad",
        language: "arabic",
        contactEmail: "not an address",
        shipsTo: ["CA", "us", "CA", 7, "USA"],
        // Once kept to say on the page which policies are published: dropped.
        policies: { refund: true, shipping: "yes", privacy: true, terms: true },
        // Once kept here, now read live each time: a stored copy is dropped.
        processingDays: 2,
        // Once kept only to be shown in a panel that is gone: dropped too.
        cards: ["VISA"],
        wallets: ["SHOPIFY_PAY"],
        products: 42,
        productsCapped: true,
        giftCards: true,
        admin: true,
      }),
    ).toEqual({
      syncedAt: "2026-11-26T10:00:00.000Z",
      description: "x".repeat(400),
      shipsTo: ["CA"],
    });
    for (const nothing of [null, "facts", [], 5]) expect(cleanStoreFacts(nothing)).toEqual(NO_FACTS);
    expect(readStoreFacts("{not json")).toEqual(NO_FACTS);
    expect(readStoreFacts(undefined)).toEqual(NO_FACTS);
    expect(readStoreFacts(JSON.stringify(FACTS))).toEqual(FACTS);
  });

  it("names cards and wallets the way shoppers know them", () => {
    expect(
      paymentNames({
        cards: ["AMERICAN_EXPRESS", "SOME_NEW_CARD"],
        wallets: ["ANDROID_PAY", "GOOGLE_PAY"],
      }),
    ).toEqual({ cards: ["American Express", "Some New Card"], wallets: ["Google Pay"] });
    expect(paymentNames({})).toEqual({ cards: [], wallets: [] });
  });

  it("asks Shopify and stores the answer for the signed-in shop only", async () => {
    await saveSettings(SHOP_B, { assistantName: "Other" }, db);
    const admin = fakeGraphql(adminAnswer());
    const storefront = fakeGraphql(storefrontAnswer());
    const now = new Date("2026-11-26T10:00:00Z");

    const { facts, reached } = await syncStoreFacts(SHOP_A, { admin, storefront }, { db, now });
    expect(reached).toEqual({ admin: true, storefront: true });
    expect(facts).toEqual(FACTS);
    // One question for each of Shopify's two APIs.
    expect([admin.calls.length, storefront.calls.length]).toEqual([1, 1]);
    // Kept with the shop's settings, without touching the settings themselves.
    expect(await getStoredFacts(SHOP_A, db)).toEqual(FACTS);
    expect(await getSettings(SHOP_A, db)).toEqual(DEFAULT_SETTINGS);

    // How soon orders leave is not among the facts kept: it is read from
    // Shopify when a shopper asks, like everything else about delivery. A copy
    // stored by an earlier version is dropped when the facts are read.
    expect(admin.calls.map((call) => call.query).join()).not.toContain("deliveryPromiseSettings");
    await db.shopSettings.update({
      where: { shop: SHOP_A },
      data: { storeFacts: JSON.stringify({ ...FACTS, processingDays: 2 }) },
    });
    expect(await getStoredFacts(SHOP_A, db)).toEqual(FACTS);
    expect(await getStoredFacts(SHOP_B, db)).toEqual(NO_FACTS);
    expect((await getSettings(SHOP_B, db)).assistantName).toBe("Other");
  });

  it("does not ask again while what it has is fresh", async () => {
    const clients = () => ({ admin: fakeGraphql(adminAnswer()), storefront: fakeGraphql(storefrontAnswer()) });
    const first = clients();
    await syncStoreFacts(SHOP_A, first, { db, now: new Date("2026-11-26T10:00:00Z") });

    const soon = clients();
    const cached = await syncStoreFacts(SHOP_A, soon, {
      db,
      now: new Date("2026-11-26T10:00:30Z"),
      maxAgeMs: 60_000,
    });
    expect(cached).toEqual({ facts: FACTS, reached: null });
    expect([soon.admin.calls.length, soon.storefront.calls.length]).toEqual([0, 0]);

    const later = clients();
    const refreshed = await syncStoreFacts(SHOP_A, later, {
      db,
      now: new Date("2026-11-26T10:05:00Z"),
      maxAgeMs: 60_000,
    });
    expect(refreshed.reached).toEqual({ admin: true, storefront: true });
    expect(refreshed.facts.syncedAt).toBe("2026-11-26T10:05:00.000Z");
  });

  it("keeps what it knew from an API it could not reach, and forgets what Shopify no longer has", async () => {
    await syncStoreFacts(
      SHOP_A,
      { admin: fakeGraphql(adminAnswer()), storefront: fakeGraphql(storefrontAnswer()) },
      { db, now: new Date("2026-11-26T10:00:00Z") },
    );

    // The Admin API is down; the store dropped its description and a country.
    const partial = await syncStoreFacts(
      SHOP_A,
      {
        admin: fakeGraphql(new Error("Admin GraphQL error: throttled")),
        storefront: fakeGraphql(storefrontAnswer({ description: null, shipsToCountries: ["CA"] })),
      },
      { db, now: new Date("2026-11-27T10:00:00Z") },
    );
    expect(partial.reached).toEqual({ admin: false, storefront: true });
    expect(partial.facts).toMatchObject({
      // From the Admin API, as last known.
      currencyCode: "CAD",
      shipsTo: ["CA"],
      // Half an answer is not a sync: the time of the last full one stands.
      syncedAt: "2026-11-26T10:00:00.000Z",
    });
    expect(partial.facts).not.toHaveProperty("description");

    // Half an answer must not count as fresh either, or the missing half
    // would go unasked for as long as facts are trusted. On another shop: a
    // full sync, then one the Storefront API missed...
    const full = { admin: fakeGraphql(adminAnswer()), storefront: fakeGraphql(storefrontAnswer()) };
    const synced = await syncStoreFacts(SHOP_B, full, {
      db,
      now: new Date("2026-11-27T10:00:10Z"),
      maxAgeMs: 60_000,
    });
    expect(synced.reached).toEqual({ admin: true, storefront: true });
    await syncStoreFacts(
      SHOP_B,
      { admin: fakeGraphql(adminAnswer()), storefront: fakeGraphql(new Error("offline")) },
      { db, now: new Date("2026-11-27T10:02:00Z") },
    );
    // ...and five seconds after that, well inside the minute a full sync is
    // trusted for, the next page load asks Shopify again.
    const afterHalf = { admin: fakeGraphql(adminAnswer()), storefront: fakeGraphql(storefrontAnswer()) };
    await syncStoreFacts(SHOP_B, afterHalf, { db, now: new Date("2026-11-27T10:02:05Z"), maxAgeMs: 60_000 });
    expect(afterHalf.storefront.calls).toHaveLength(1);

    // Nothing reachable: nothing changes, and the time of the last answer stays.
    const down = await syncStoreFacts(
      SHOP_A,
      { admin: fakeGraphql(new Error("offline")), storefront: fakeGraphql(new Error("offline")) },
      { db, now: new Date("2026-11-28T10:00:00Z") },
    );
    expect(down.reached).toEqual({ admin: false, storefront: false });
    expect(down.facts).toEqual(partial.facts);
    expect(await getStoredFacts(SHOP_A, db)).toEqual(partial.facts);
  });

  it("never takes a page or a chat down when the facts cannot be read or stored", async () => {
    const broken = {
      shopSettings: {
        findUnique: async () => {
          throw new Error("database is locked");
        },
        upsert: async () => {
          throw new Error("database is locked");
        },
      },
    } as unknown as PrismaClient;

    expect(await getStoredFacts(SHOP_A, broken)).toEqual(NO_FACTS);

    // Facts that could not be read are never written over with half of them.
    await storeFacts(SHOP_A, FACTS);
    let written = 0;
    const unreadable = {
      shopSettings: {
        findUnique: async () => {
          throw new Error("database is locked");
        },
        upsert: async () => {
          written += 1;
        },
      },
    } as unknown as PrismaClient;
    await expect(
      syncStoreFacts(
        SHOP_A,
        { admin: fakeGraphql(adminAnswer()), storefront: fakeGraphql(new Error("offline")) },
        { db: unreadable },
      ),
    ).rejects.toThrow("database is locked");
    expect(written).toBe(0);
    expect(await getStoredFacts(SHOP_A, db)).toEqual(FACTS);

    const page = await syncStoreFactsForPage(
      SHOP_A,
      { admin: fakeGraphql(adminAnswer()), storefront: fakeGraphql(storefrontAnswer()) },
      { db: broken },
    );
    expect(page).toEqual({ facts: NO_FACTS, reached: { admin: false, storefront: false } });
  });

  it("reads the facts again once they are a few minutes old, and leaves a never-synced store alone", async () => {
    const clients = () => ({ admin: fakeGraphql(adminAnswer()), storefront: fakeGraphql(storefrontAnswer()) });
    const shop = "refresh-test.myshopify.com";
    const now = new Date("2026-11-28T12:00:00Z");

    // Never synced: the merchant opening the app does the first sync, not a chat.
    const untouched = clients();
    expect(refreshStoreFactsIfStale(shop, NO_FACTS, untouched, { db, now })).toBeNull();
    // Synced a few minutes ago: still good.
    expect(
      refreshStoreFactsIfStale(shop, { syncedAt: "2026-11-28T11:55:00.000Z" }, untouched, { db, now }),
    ).toBeNull();
    expect(untouched.admin.calls).toHaveLength(0);

    const stale: StoreFacts = { syncedAt: "2026-11-26T10:00:00.000Z", shipsTo: ["GB"] };
    const used = clients();
    const running = refreshStoreFactsIfStale(shop, stale, used, { db, now });
    expect(running).not.toBeNull();
    await running;
    expect((await getStoredFacts(shop, db)).shipsTo).toEqual(["US", "CA"]);

    // A second chat a minute later does not ask Shopify again.
    const again = clients();
    expect(
      refreshStoreFactsIfStale(shop, stale, again, { db, now: new Date(now.getTime() + 60_000) }),
    ).toBeNull();
    expect(again.storefront.calls).toHaveLength(0);
    // With no way to ask, nothing is started.
    expect(refreshStoreFactsIfStale("no-clients.myshopify.com", stale, {}, { db, now })).toBeNull();
  });

  it("describes the business in the merchant's words, Shopify's, or not at all, as chosen", () => {
    const written = { ...DEFAULT_SETTINGS, businessDescription: "We make snowboards." };
    expect(aboutBusiness({ ...written, aboutStore: "custom" }, FACTS)).toBe("We make snowboards.");
    expect(aboutBusiness({ ...written, aboutStore: "shopify" }, FACTS)).toBe(
      "Small-batch snowboards, built in Canada.",
    );
    expect(aboutBusiness({ ...written, aboutStore: "shopify" }, NO_FACTS)).toBe("");
    expect(aboutBusiness({ ...written, aboutStore: "none" }, FACTS)).toBe("");
  });

  it("asks Shopify only for what something uses", async () => {
    const admin = fakeGraphql(adminAnswer());
    const storefront = fakeGraphql(storefrontAnswer());
    await syncStoreFacts(SHOP_A, { admin, storefront }, { db });
    const asked = [...admin.calls, ...storefront.calls].map((call) => call.query).join("\n");
    // Facts once read only to be listed in a panel are not read at all now.
    for (const gone of [
      "productsCount",
      "gift_card",
      "paymentSettings",
      "privacyPolicy",
      "termsOfService",
      "refundPolicy",
      "shippingPolicy",
      "contactEmail",
      "name",
    ]) {
      expect(asked).not.toMatch(new RegExp(`\\b${gone}\\b`));
    }
    for (const kept of ["currencyCode", "description", "shipsToCountries", "language"]) {
      expect(asked).toContain(kept);
    }
    // The store's own language: asked with no country or language given.
    expect(asked).not.toContain("@inContext");
  });

  it("keeps the store's language as Shopify names it, or not at all", async () => {
    expect(cleanStoreFacts({ language: "AR" }).language).toBe("AR");
    expect(cleanStoreFacts({ language: "PT_BR" }).language).toBe("PT_BR");
    for (const odd of ["ar", "Arabic", "AR-EG", "<script>", "", 7, null]) {
      expect(cleanStoreFacts({ language: odd })).not.toHaveProperty("language");
    }

    const sync = (language: string | null, at: string) =>
      syncStoreFacts(
        SHOP_A,
        { admin: fakeGraphql(adminAnswer()), storefront: fakeGraphql(storefrontAnswer({}, language)) },
        { db, now: new Date(at) },
      );
    expect((await sync("UR", "2026-11-26T10:00:00Z")).facts.language).toBe("UR");
    // A store that changes its language is followed at the next read...
    expect((await sync("EN", "2026-11-26T11:00:00Z")).facts.language).toBe("EN");
    // ...and one Shopify gives no language for has none on record.
    expect((await sync(null, "2026-11-26T12:00:00Z")).facts).not.toHaveProperty("language");
  });
});

describe("what the assistant is told from Settings", () => {
  const turn = (overrides: Partial<ChatTurnInput> = {}, provider = scriptedProvider([text("ok")])) =>
    handleChatTurn(
      {
        shop: SHOP_A,
        audience: "shopper",
        visitorId: "visitor-0001",
        message: "hello",
        admin: fakeGraphql({ shop: { name: "Alpine Outfitters" } }),
        storefront: fakeGraphql({}),
        ...overrides,
      },
      { db, provider, rateLimiter: new RateLimiter(), tokenBudget: new DailyBudget() },
    ).then(() => provider.requests[0].messages[0].content as string);

  it("adds the picks, the answers and the store's own description to the owner's notes", async () => {
    await saveSettings(
      SHOP_A,
      {
        returnWindow: "30",
        shippingFee: "flat",
        shippingAmount: "4.99",
        topics: { warranty: "1y" },
      },
      db,
    );
    await storeFacts(SHOP_A, { ...FACTS, syncedAt: new Date().toISOString() });
    const storefront = fakeGraphql({});

    const system = await turn({ storefront });
    for (const line of [
      "Returns: accepted within 30 days of delivery.",
      "Warranty: products have a 1-year warranty.",
      // The store's own description, since the merchant wrote none.
      "Small-batch snowboards, built in Canada.",
    ]) {
      expect(system).toContain(line);
    }
    // Notes come after the rules they cannot override.
    expect(system.indexOf("Limits:")).toBeGreaterThan(-1);
    expect(system.indexOf("Limits:")).toBeLessThan(system.indexOf("Notes from the store owner"));
    // Fresh facts: nothing was asked of Shopify for this turn.
    expect(storefront.calls).toHaveLength(0);
  });

  it("is never told where the store delivers, what delivery costs or how to pay: it has to look", async () => {
    await saveSettings(
      SHOP_A,
      {
        // No description, so nothing the store wrote about itself is in the way.
        aboutStore: "none",
        shippingFee: "flat",
        shippingAmount: "4.99",
        shipsTo: "domestic",
        // A typed note that has fallen behind the store's settings.
        shippingInfo: "We also ship to Mexico. Shipping is 35 dollars.",
      },
      db,
    );
    await storeFacts(SHOP_A, { ...FACTS, syncedAt: new Date().toISOString() });

    const system = await turn();
    // Not from what was stored, and not from the merchant's own picks either.
    for (const stale of [
      "Canada",
      "United States",
      "Visa",
      "Mastercard",
      "Shop Pay",
      "4.99",
      "home country",
      "Mexico",
      "35 dollars",
    ]) {
      expect(system).not.toContain(stale);
    }
    expect(system).toMatch(
      /Delivery and ways of paying are read from the store's settings each time: use the tool again for every such question/,
    );
    expect(system).toContain("with no country, price or delivery time of your own");
  });

  it("keeps the store's description out unless the merchant chose it", async () => {
    await saveSettings(SHOP_A, { aboutStore: "none", topics: { warranty: "1y" } }, db);
    await storeFacts(SHOP_A, { ...FACTS, syncedAt: new Date().toISOString() });

    const system = await turn();
    expect(system).not.toContain("Small-batch snowboards");
    expect(system).toContain("Warranty: products have a 1-year warranty.");
  });

  it("adds no notes for a store that was never synced and has no picks", async () => {
    const system = await turn();
    expect(system).not.toContain("Notes from the store owner");
  });

  it("tells the merchant's own assistant none of it", async () => {
    await saveSettings(SHOP_A, { topics: { warranty: "1y" } }, db);
    await storeFacts(SHOP_A, { ...FACTS, syncedAt: new Date().toISOString() });
    const system = await turn({ audience: "merchant" });
    expect(system).not.toContain("Delivery and payment");
    expect(system).not.toContain("Warranty");
  });

  it("reads the store's facts again before using ones that have gone stale", async () => {
    const shop = "stale-chat.myshopify.com";
    // The store's own description is what the assistant is told of them.
    await saveSettings(shop, { aboutStore: "shopify" }, db);
    await storeFacts(shop, {
      syncedAt: "2026-01-01T00:00:00.000Z",
      description: "An old description.",
    });
    const admin = fakeGraphql(adminAnswer());
    const storefront = fakeGraphql(storefrontAnswer());

    // The very turn that found them stale answers with Shopify's current ones.
    const system = await turn({ shop, admin, storefront });
    expect(system).toContain("Small-batch snowboards, built in Canada.");
    expect(system).not.toContain("An old description.");
    expect((await getStoredFacts(shop, db)).description).toBe("Small-batch snowboards, built in Canada.");

    // And the next turn, a moment later, does not ask Shopify again.
    const quiet = fakeGraphql(storefrontAnswer());
    await turn({ shop, visitorId: "visitor-0002", storefront: quiet });
    expect(quiet.calls).toHaveLength(0);
  });

  it("goes ahead with what it has when Shopify cannot be reached for fresher facts", async () => {
    const shop = "stale-offline.myshopify.com";
    await saveSettings(shop, { aboutStore: "shopify" }, db);
    await storeFacts(shop, { syncedAt: "2026-01-01T00:00:00.000Z", description: "An old description." });

    const system = await turn({
      shop,
      admin: fakeGraphql(new Error("offline")),
      storefront: fakeGraphql(new Error("offline")),
    });
    expect(system).toContain("An old description.");
  });
});

describe("the settings pages on the server", () => {
  it("draw every part before any script runs, with only the open part and open options on show", () => {
    const state = initialDraft(DEFAULT_SETTINGS);
    const markup = renderToStaticMarkup(
      createElement(SettingsFields, {
        show: SECTIONS.map((section) => section.key),
        active: "policies",
        settings: DEFAULT_SETTINGS,
        facts: FACTS,
        // A store that keeps its shipping in zones and has not yet approved the
        // permission to read its rates: Shopify's list of countries is shown.
        shipping: shippingForPage({ ...NO_SHIPPING_RATES, state: "no_access", model: "profiles" }),
        errors: {},
        shop: SHOP_A,
        draft: {
          state,
          draft: resolveDraft(state),
          dirty: false,
          handleInput: () => {},
          open: () => {},
          addCondition: () => {},
          commitCondition: () => {},
          removeCondition: () => {},
          reset: () => {},
        },
      }),
    );

    // All four parts are in the page; three are out of sight.
    expect(markup.match(/data-section="\w+"( hidden="")?/g)).toEqual([
      'data-section="assistant" hidden=""',
      'data-section="orders" hidden=""',
      'data-section="policies"',
      'data-section="knowledge" hidden=""',
    ]);
    // What Shopify said is not reported on the page; the question it answers is hidden.
    expect(markup).not.toContain("Delivers to");
    // The fields worked out from several controls carry the saved values.
    expect(markup).toContain('name="topics" value="{}"');
    expect(markup).toContain(`name="greeting" value="${DEFAULT_SETTINGS.greeting}"`);
  });

  it("draw the storefront preview the same way", () => {
    const markup = renderToStaticMarkup(
      createElement(PreviewWindow, {
        name: "Ava",
        greeting: DEFAULT_SETTINGS.greeting,
        entries: [],
        pending: false,
        ratings: true,
        blocked: null,
        onSend: () => {},
        onReset: () => {},
      }),
    );
    expect(markup).toContain("Ava");
    expect(markup).toContain(DEFAULT_SETTINGS.greeting);
    expect(markup).toContain("AI assistant. Answers can contain mistakes.");
  });
});

describe("the merchant's unsaved picks", () => {
  const control = (name: string, tag: string, extra: Partial<ControlInput> = {}): ControlInput => ({
    name,
    tag,
    checked: false,
    value: "",
    values: [],
    ...extra,
  });
  const RICH: AssistantSettings = {
    ...DEFAULT_SETTINGS,
    greeting: "Hey there, welcome to Alpine!",
    returnPolicy: "Waxed boards are exchange only.",
    topics: { warranty: "2y", hours: `${CUSTOM_PREFIX}Weekdays 10 to 4` },
  };

  it("start from the saved settings and would save exactly those", () => {
    for (const settings of [DEFAULT_SETTINGS, RICH]) {
      expect(resolveDraft(initialDraft(settings))).toEqual(settings);
    }
    // A preset is shown as that preset, the merchant's own words as "custom".
    expect(initialDraft(DEFAULT_SETTINGS).ui).toMatchObject({ greetingMode: "0", greetingText: "" });
    expect(initialDraft(RICH).ui).toMatchObject({
      greetingMode: "custom",
      greetingText: "Hey there, welcome to Alpine!",
      topicPick: expect.objectContaining({ warranty: "2y", hours: "custom" }),
      topicText: expect.objectContaining({ hours: "Weekdays 10 to 4" }),
    });
    // A text box is on show from the start only where something was written.
    expect(initialDraft(RICH).ui.open).toEqual({
      returnPolicy: true,
      shippingInfo: false,
      faq: false,
      instructions: false,
      addressForm: false,
    });
    expect(openBox(initialDraft(DEFAULT_SETTINGS), "faq").ui.open.faq).toBe(true);
    // The address form's options are on show from the start only where one of
    // them is no longer what Shopify's checkout starts with.
    for (const changed of [
      { orderFirstName: "required" as const },
      { orderCompany: "optional" as const },
      { orderAddress2: "hidden" as const },
    ]) {
      expect(initialDraft({ ...DEFAULT_SETTINGS, ...changed }).ui.open.addressForm).toBe(true);
    }
    expect(openBox(initialDraft(DEFAULT_SETTINGS), "addressForm").ui.open.addressForm).toBe(true);
  });

  it("take the color as the color field reports it", () => {
    // The field starts from the color in use, whatever its letters' case.
    expect(initialDraft(DEFAULT_SETTINGS).ui.accentText).toBe(DEFAULT_ACCENT);
    const own = initialDraft({ ...DEFAULT_SETTINGS, accentColor: "#AB12CD" });
    expect(own.ui.accentText).toBe("#AB12CD");
    expect(resolveDraft(own).accentColor).toBe("#AB12CD");

    let state = initialDraft(DEFAULT_SETTINGS);
    const apply = (input: ControlInput) => {
      state = applyInput(state, input);
    };
    // Small letters or capitals: stored in capitals, so the color already in
    // use is no change.
    apply(control("ui.accentText", "s-color-field", { value: DEFAULT_ACCENT.toLowerCase() }));
    expect(resolveDraft(state).accentColor).toBe(DEFAULT_ACCENT);
    expect(sameDraft(resolveDraft(state), resolveDraft(initialDraft(DEFAULT_SETTINGS)))).toBe(true);
    apply(control("ui.accentText", "s-color-field", { value: "#0a0b0c" }));
    expect(resolveDraft(state).accentColor).toBe("#0A0B0C");
    // Spaces round a code are no part of it.
    apply(control("ui.accentText", "s-color-field", { value: " #ab12cd " }));
    expect(resolveDraft(state).accentColor).toBe("#AB12CD");
    // Half typed: handed on as it stands, never quietly swapped for another.
    apply(control("ui.accentText", "s-color-field", { value: "#ab1" }));
    expect(resolveDraft(state).accentColor).toBe("#ab1");
    // Not a color: handed on as it is, so the save is refused instead of
    // going through with a color nobody picked.
    apply(control("ui.accentText", "input", { value: "" }));
    expect(resolveDraft(state).accentColor).toBe("");
  });

  it("work out the return window from the list, or from the merchant's own number of days", () => {
    const from = (settings: AssistantSettings) => {
      let state = initialDraft(settings);
      return {
        ui: () => state.ui,
        set: (name: string, tag: string, value: string) => {
          state = applyInput(state, control(name, tag, { value }));
          return resolveDraft(state).returnWindow;
        },
        window: () => resolveDraft(state).returnWindow,
      };
    };

    // A listed length is itself; nothing is changed by opening the page.
    for (const listed of ["", "none", "7", "30", "90"]) {
      const draft = from({ ...DEFAULT_SETTINGS, returnWindow: listed });
      expect(draft.ui().returnWindowMode).toBe(listed);
      expect(draft.window()).toBe(listed);
    }

    // One of the merchant's own shows as Custom, with its number.
    const own = from({ ...DEFAULT_SETTINGS, returnWindow: "45" });
    expect(own.ui()).toMatchObject({ returnWindowMode: "custom", returnWindowDays: "45" });
    expect(own.window()).toBe("45");
    expect(own.set("ui.returnWindowDays", "s-number-field", "21")).toBe("21");
    expect(own.set("ui.returnWindowDays", "s-number-field", "021")).toBe("21");
    // Back to the list, and the number is kept for a change of mind.
    expect(own.set("ui.returnWindowMode", "s-select", "14")).toBe("14");
    expect(own.set("ui.returnWindowMode", "s-select", "custom")).toBe("21");

    // Picking Custom starts from the length in use, so it changes nothing by itself...
    const listed = from({ ...DEFAULT_SETTINGS, returnWindow: "14" });
    expect(listed.set("ui.returnWindowMode", "s-select", "custom")).toBe("14");
    // ...and from 30 days where there was none.
    const unset = from(DEFAULT_SETTINGS);
    expect(unset.set("ui.returnWindowMode", "s-select", "custom")).toBe("30");

    // Not a number of days: passed on for the server to refuse, never saved as "not set".
    expect(unset.set("ui.returnWindowDays", "s-number-field", "")).toBe("0");
    expect(unset.set("ui.returnWindowDays", "s-number-field", "0")).toBe("0");
    expect(unset.set("ui.returnWindowDays", "s-number-field", "4.5")).toBe("4.5");
    for (const refused of ["0", "4.5"]) expect(isReturnWindow(refused)).toBe(false);
    expect(isReturnDays("365")).toBe(true);
    expect(isReturnDays("366")).toBe(false);
  });

  it("keep the store's own return conditions as their boxes stand", () => {
    let state = initialDraft({
      ...DEFAULT_SETTINGS,
      returnConditions: ["tags", "must:In a resaleable state", "never:Clearance items"],
    });
    const saved = () => resolveDraft(state).returnConditions;
    const boxes = () => state.ui.ownConditions.map((own) => `${own.group}:${own.text}`);
    const typing = () => state.ui.ownConditions.filter((own) => own.typing).map((own) => own.id);
    // Opening the page changes nothing: the saved ones are tick boxes, ticked.
    expect(saved()).toEqual(["tags", "must:In a resaleable state", "never:Clearance items"]);
    expect(state.ui.ownConditions.map((own) => [own.on, own.typing])).toEqual([
      [true, false],
      [true, false],
    ]);

    // A new one is an empty text box, and an empty box is no condition.
    state = addOwnCondition(state, "never");
    expect(boxes()).toEqual(["must:In a resaleable state", "never:Clearance items", "never:"]);
    expect(saved()).toEqual(["tags", "must:In a resaleable state", "never:Clearance items"]);
    const added = state.ui.ownConditions.at(-1)!.id;
    expect(typing()).toEqual([added]);
    // One at a time in a list: asking again while it is open adds nothing.
    expect(addOwnCondition(state, "never")).toBe(state);
    state = applyInput(state, control(`ui.ownCondition.${added}`, "s-text-field", { value: " Final sale items " }));
    // Typed and not yet added, it already counts: saving now loses nothing.
    expect(saved()).toEqual(["tags", "must:In a resaleable state", "never:Clearance items", "never:Final sale items"]);
    // Added: a tick box, ticked, with its words tidied.
    state = commitOwnCondition(state, added);
    expect(typing()).toEqual([]);
    expect(state.ui.ownConditions.at(-1)).toMatchObject({ text: "Final sale items", on: true, typing: false });
    expect(commitOwnCondition(state, added)).toBe(state);

    // Unticked, it stays in its list and is kept as such; ticked again, it is as it was.
    state = applyInput(state, control(`ui.ownConditionOn.${added}`, "s-checkbox", { checked: false }));
    expect(saved()).toEqual(["tags", "must:In a resaleable state", "never:Clearance items", "never-off:Final sale items"]);
    expect(boxes()).toContain("never:Final sale items");
    state = applyInput(state, control(`ui.ownConditionOn.${added}`, "s-checkbox", { checked: true }));
    expect(saved()).toEqual(["tags", "must:In a resaleable state", "never:Clearance items", "never:Final sale items"]);

    // Added with nothing typed: the text box goes away.
    state = addOwnCondition(state, "must");
    state = commitOwnCondition(state, typing()[0]);
    expect(boxes()).toEqual(["must:In a resaleable state", "never:Clearance items", "never:Final sale items"]);
    // Words the list already has: no second box, and the one there is ticked.
    const there = state.ui.ownConditions.find((own) => own.text === "In a resaleable state")!.id;
    state = applyInput(state, control(`ui.ownConditionOn.${there}`, "s-checkbox", { checked: false }));
    state = addOwnCondition(state, "must");
    state = applyInput(state, control(`ui.ownCondition.${typing()[0]}`, "s-text-field", { value: "in a RESALEABLE state" }));
    state = commitOwnCondition(state, typing()[0]);
    expect(boxes()).toEqual(["must:In a resaleable state", "never:Clearance items", "never:Final sale items"]);
    expect(state.ui.ownConditions.find((own) => own.id === there)).toMatchObject({ on: true, typing: false });
    // Too long: it stays a text box, for the page to say so.
    state = addOwnCondition(state, "must");
    const long = typing()[0];
    state = applyInput(state, control(`ui.ownCondition.${long}`, "s-text-field", { value: "x".repeat(81) }));
    expect(commitOwnCondition(state, long)).toBe(state);
    state = removeOwnCondition(state, long);

    // Taking one away leaves the others as they are, each still its own box.
    const first = state.ui.ownConditions.find((own) => own.text === "Clearance items")!.id;
    state = removeOwnCondition(state, first);
    expect(saved()).toEqual(["tags", "must:In a resaleable state", "never:Final sale items"]);
    expect(state.ui.ownConditions.map((own) => own.id)).toContain(added);
    // Ticking a listed one off and on does not touch them.
    state = applyInput(state, control("returnConditions", "s-checkbox", { checked: false, value: "tags" }));
    expect(saved()).toEqual(["must:In a resaleable state", "never:Final sale items"]);

    // No more boxes than a list may hold, and never two with one id.
    for (let i = 0; i < 10; i += 1) {
      state = addOwnCondition(state, "must");
      const open = state.ui.ownConditions.find((own) => own.typing);
      if (!open) continue;
      state = applyInput(state, control(`ui.ownCondition.${open.id}`, "s-text-field", { value: `Thing ${i}` }));
      state = commitOwnCondition(state, open.id);
    }
    expect(state.ui.ownConditions.filter((own) => own.group === "must")).toHaveLength(5);
    expect(state.ui.ownConditions.some((own) => own.typing)).toBe(false);
    expect(new Set(state.ui.ownConditions.map((own) => own.id)).size).toBe(state.ui.ownConditions.length);
  });

  it("work out the delivery time from the list, or from the merchant's own two numbers of days", () => {
    const from = (settings: AssistantSettings) => {
      let state = initialDraft(settings);
      return {
        ui: () => state.ui,
        set: (name: string, tag: string, value: string) => {
          state = applyInput(state, control(name, tag, { value }));
          return resolveDraft(state).deliveryTime;
        },
        time: () => resolveDraft(state).deliveryTime,
      };
    };

    // A listed range is itself; nothing is changed by opening the page.
    for (const listed of POLICY_CHOICES.deliveryTime) {
      const draft = from({ ...DEFAULT_SETTINGS, deliveryTime: listed });
      expect(draft.ui().deliveryTimeMode).toBe(listed);
      expect(draft.time()).toBe(listed);
    }

    // One of the merchant's own shows as Custom, with its two numbers.
    const own = from({ ...DEFAULT_SETTINGS, deliveryTime: "10_21" });
    expect(own.ui()).toMatchObject({ deliveryTimeMode: "custom", deliveryFrom: "10", deliveryTo: "21" });
    expect(own.time()).toBe("10_21");
    expect(own.set("ui.deliveryFrom", "s-number-field", "012")).toBe("12_21");
    expect(own.set("ui.deliveryTo", "s-number-field", "30")).toBe("12_30");
    // Back to the list, and the numbers are kept for a change of mind.
    expect(own.set("ui.deliveryTimeMode", "s-select", "3_5")).toBe("3_5");
    expect(own.set("ui.deliveryTimeMode", "s-select", "custom")).toBe("12_30");

    // Picking Custom starts from the range in use, so it changes nothing by itself...
    const listed = from({ ...DEFAULT_SETTINGS, deliveryTime: "5_8" });
    expect(listed.set("ui.deliveryTimeMode", "s-select", "custom")).toBe("5_8");
    // ...and from 10 to 20 days where there was none.
    const unset = from(DEFAULT_SETTINGS);
    expect(unset.set("ui.deliveryTimeMode", "s-select", "custom")).toBe("10_20");

    // No range of days: passed on for the server to refuse, never saved as "not set".
    expect(unset.set("ui.deliveryFrom", "s-number-field", "")).toBe("0_20");
    expect(unset.set("ui.deliveryFrom", "s-number-field", "25")).toBe("25_20");
    expect(unset.set("ui.deliveryTo", "s-number-field", "4.5")).toBe("25_4.5");
    for (const refused of ["0_20", "25_20", "25_4.5"]) expect(isDeliveryTime(refused)).toBe(false);
  });

  it("follow each kind of control", () => {
    let state = initialDraft(DEFAULT_SETTINGS);
    const apply = (input: ControlInput) => {
      state = applyInput(state, input);
    };

    apply(control("orderLookupEnabled", "s-switch", { checked: true }));
    apply(control("ui.returnWindowMode", "s-select", { value: "30" }));
    apply(control("retentionDays", "s-select", { value: "90" }));
    apply(control("aboutStore", "s-choice-list", { values: ["none"] }));
    apply(control("assistantName", "s-text-field", { value: "Mia" }));
    // Tick boxes share a name: each adds or removes its own value.
    apply(control("returnConditions", "s-checkbox", { checked: true, value: "tags" }));
    apply(control("returnConditions", "s-checkbox", { checked: true, value: "packaging" }));
    apply(control("returnConditions", "s-checkbox", { checked: false, value: "tags" }));

    expect(resolveDraft(state)).toMatchObject({
      orderLookupEnabled: true,
      returnWindow: "30",
      retentionDays: 90,
      aboutStore: "none",
      assistantName: "Mia",
      returnConditions: ["packaging"],
    });
    expect(sameDraft(resolveDraft(state), DEFAULT_SETTINGS)).toBe(false);

    // Ticking a box off and on again is not a change, whatever order that leaves them in.
    let ticks = initialDraft({ ...DEFAULT_SETTINGS, returnConditions: ["packaging", "tags"] });
    ticks = applyInput(ticks, control("returnConditions", "s-checkbox", { checked: false, value: "packaging" }));
    ticks = applyInput(ticks, control("returnConditions", "s-checkbox", { checked: true, value: "packaging" }));
    expect(resolveDraft(ticks).returnConditions).toEqual(["packaging", "tags"]);

    // A control the page does not know changes nothing.
    const before = state;
    apply(control("shop", "s-text-field", { value: "victim.myshopify.com" }));
    apply(control("ui.somethingElse", "s-select", { value: "x" }));
    expect(state).toBe(before);
  });

  it("work out the welcome message and the answers from their controls", () => {
    let state = initialDraft(DEFAULT_SETTINGS);
    const apply = (input: ControlInput) => {
      state = applyInput(state, input);
    };

    apply(control("ui.greetingMode", "s-choice-list", { values: ["2"] }));
    expect(resolveDraft(state).greeting).toBe(GREETING_PRESETS[2]);
    // "Write my own" with nothing written saves nothing, which the server reads as the default.
    apply(control("ui.greetingMode", "s-choice-list", { values: ["custom"] }));
    expect(resolveDraft(state).greeting).toBe("");
    apply(control("ui.greetingText", "s-text-area", { value: "  Hello from Alpine!  " }));
    expect(resolveDraft(state).greeting).toBe("Hello from Alpine!");

    // A control of a setting that no longer exists changes nothing.
    const before = resolveDraft(state);
    apply(control("ui.paymentNameMode", "s-select", { value: "custom" }));
    apply(control("ui.paymentNameText", "s-text-field", { value: "Pay the courier" }));
    expect(resolveDraft(state)).toEqual(before);
    expect(resolveDraft(state)).not.toHaveProperty("orderPaymentName");

    apply(control("ui.topic.warranty", "s-select", { value: "1y" }));
    apply(control("ui.topic.hours", "s-select", { value: "custom" }));
    expect(resolveDraft(state).topics).toEqual({ warranty: "1y" });
    apply(control("ui.topicText.hours", "s-text-field", { value: " Weekdays 10 to 4 " }));
    expect(resolveDraft(state).topics).toEqual({
      warranty: "1y",
      hours: `${CUSTOM_PREFIX}Weekdays 10 to 4`,
    });
    apply(control("ui.topic.warranty", "s-select", { value: "" }));
    expect(resolveDraft(state).topics).toEqual({ hours: `${CUSTOM_PREFIX}Weekdays 10 to 4` });
    // What the page works out is what the server accepts.
    expect(cleanTopicAnswers(resolveDraft(state).topics)).toEqual(resolveDraft(state).topics);
  });

  it("change what the preview suggests asking", () => {
    expect(previewSuggestions(DEFAULT_SETTINGS)).toEqual([
      "What are your best sellers?",
      "Add your best seller to my cart",
      "What is your return policy?",
    ]);
    expect(
      previewSuggestions({ ...DEFAULT_SETTINGS, orderLookupEnabled: true, allowReturns: true }),
    ).toEqual([
      "What are your best sellers?",
      "Add your best seller to my cart",
      "Where is my order?",
      "I want to return an item",
    ]);
    // Four at most, so a cancellation is suggested where returns are not.
    expect(previewSuggestions({ ...DEFAULT_SETTINGS, allowOrderCancel: true })).toEqual([
      "What are your best sellers?",
      "Add your best seller to my cart",
      "What is your return policy?",
      "Cancel my order",
    ]);
  });
});
