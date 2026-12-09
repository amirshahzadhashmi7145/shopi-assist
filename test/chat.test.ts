import { readFileSync } from "node:fs";

import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ChatError,
  RETURN_NOT_CHECKED,
  RETURN_NOT_CHECKED_NO_ORDER,
  RETURN_NOT_CHECKED_OWN,
  TRACKING_NOT_CONFIRMED,
  handleChatTurn,
  maskForStorage,
  readCart,
  type ChatTurnInput,
} from "../app/assistant/chat.server";
import { DailyBudget, RateLimiter } from "../app/assistant/rate-limit";
import {
  MARKET_SHIPPING_QUERY,
  SHIPPING_MODEL_QUERY,
  SHIPPING_RATES_QUERY,
  SHIPPING_SETUP_QUERY,
} from "../app/assistant/shipping.server";
import { defineTool } from "../app/assistant/tools/registry";
import { z } from "zod";
import { fieldsOf } from "../app/assistant/setting-options";
import {
  DEFAULT_SETTINGS,
  describeQuickPolicies,
  describeShippingPicks,
  getSettings,
  getSetupState,
  markSetupCompleted,
  markSetupStarted,
  saveSettings,
  settingsFromForm,
  setupProgress,
} from "../app/assistant/settings.server";
import {
  countConversationsSince,
  deleteCustomerConversations,
  deleteShopData,
  getConversationTranscript,
  listConversations,
  purgeAllExpiredConversations,
  purgeExpiredConversations,
  knownOrders,
  recentMessages,
  rememberOrder,
} from "../app/assistant/store.server";
import { createTestDb } from "./helpers/db";
import { callTool, fakeGraphql, scriptedProvider, storefrontProduct, text } from "./helpers/fakes";

const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";
const VISITOR = "visitor-0001";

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

const turn = (
  overrides: Partial<ChatTurnInput> = {},
  deps: Parameters<typeof handleChatTurn>[1] = {},
) =>
  handleChatTurn(
    {
      shop: SHOP_A,
      audience: "shopper",
      visitorId: VISITOR,
      message: "hello",
      storefront: fakeGraphql({}),
      ...overrides,
    },
    {
      db,
      provider: scriptedProvider([text("Hi! How can I help?")]),
      rateLimiter: new RateLimiter(),
      tokenBudget: new DailyBudget(),
      ...deps,
    },
  );

const expectChatError = async (promise: Promise<unknown>, code: string, status: number) => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ChatError);
  expect((error as ChatError).code).toBe(code);
  expect((error as ChatError).status).toBe(status);
};

describe("handleChatTurn", () => {
  it("turns a question's answers into buttons only for a widget that can draw them", async () => {
    const listed =
      "What is the reason for the return? You can choose from these options:\n\n- Changed my mind\n- Too big\n- Other";
    const provider = () => scriptedProvider([text(listed)]);

    // An older widget, still open in a shopper's browser, says nothing about
    // buttons: it gets the reply exactly as written, answers included.
    const old = await turn({ message: "1012" }, { provider: provider() });
    expect(old.reply).toBe(listed);
    expect(old.actions).toEqual([]);

    // Anything but a short list of plain names counts as saying nothing.
    for (const supports of ["choices", [42], [{ choices: true }], ["CHOICES!"]]) {
      const odd = await turn({ message: "1012", supports }, { provider: provider() });
      expect(odd.reply).toBe(listed);
    }

    const current = await turn({ message: "1012", supports: ["choices"] }, { provider: provider() });
    expect(current.reply).toBe("What is the reason for the return?");
    expect(current.actions).toEqual([
      { type: "choices", options: ["Changed my mind", "Too big", "Other"], other: true },
    ]);
    // The model still sees what it offered: the saved reply keeps the list.
    const transcript = await getConversationTranscript(db, SHOP_A, current.conversationId);
    expect(transcript!.messages.at(-1)!.content).toBe(listed);

    // A plain yes-or-no question gets its two buttons the same way.
    const yesNo = await turn(
      { message: "ok", supports: ["choices"] },
      { provider: scriptedProvider([text("It has not shipped yet. Would you like to cancel it instead?")]) },
    );
    expect(yesNo.actions).toEqual([{ type: "choices", options: ["Yes", "No"], other: true }]);
    expect(yesNo.reply).toBe("It has not shipped yet. Would you like to cancel it instead?");
  });

  it("offers a signed-in shopper only the orders that can be returned right now", async () => {
    await saveSettings(
      SHOP_A,
      { orderLookupEnabled: true, allowReturns: true },
      db,
    );
    const order = (number: number) => ({ id: `gid://shopify/Order/${number}`, name: `#${number}` });
    const returnChecks: string[] = [];
    // Their account has three orders; #3002 has not shipped.
    const admin = (async (query: string, variables?: Record<string, unknown>) => {
      if (query.includes("ShopiAssistCustomerOrders")) {
        return { orders: { nodes: [order(3001), order(3002), order(3003)] } };
      }
      if (query.includes("ShopiAssistReturnableOrder")) {
        const id = String(variables!.orderId);
        returnChecks.push(id);
        const shipped = !id.endsWith("/3002");
        return {
          order: { name: "x", cancelledAt: null, returnStatus: "NO_RETURN", fulfillments: shipped ? [{ id: "f" }] : [] },
          returnableFulfillments: {
            nodes: shipped
              ? [
                  {
                    returnableFulfillmentLineItems: {
                      nodes: [{ quantity: 1, fulfillmentLineItem: { lineItem: { title: "Trail Mug" } } }],
                    },
                  },
                ]
              : [],
          },
        };
      }
      return { shop: { name: "Shop A" } };
    }) as NonNullable<ChatTurnInput["admin"]>;
    const ask = (reply: string, visitorId: string) =>
      turn(
        { message: "i want to return an order", customerId: "7100", admin, supports: ["choices"], visitorId },
        { provider: scriptedProvider([text(reply)]) },
      );

    const forReturn = await ask("Which order would you like to return?", "visitor-return-1");
    expect(forReturn.actions).toEqual([{ type: "choices", options: ["#3001", "#3003"], other: true }]);
    expect(returnChecks).toHaveLength(3);

    // Any other question about their orders offers them all, and asks Shopify nothing more.
    const other = await ask("Which order do you mean?", "visitor-return-2");
    expect(other.actions).toEqual([
      { type: "choices", options: ["#3001", "#3002", "#3003"], other: true },
    ]);
    expect(returnChecks).toHaveLength(3);
  });

  describe("a tracking number the model made up", () => {
    const shipped = (name: string, trackingInfo: unknown[]) => ({
      id: `gid://shopify/Order/${name.slice(1)}`,
      name,
      email: "buyer@example.com",
      processedAt: "2026-11-20T09:00:00Z",
      cancelledAt: null,
      displayFinancialStatus: "PAID",
      displayFulfillmentStatus: "FULFILLED",
      fulfillments: [{ status: "SUCCESS", displayStatus: "DELIVERED", deliveredAt: "2026-11-26T10:00:00Z", estimatedDeliveryAt: null, trackingInfo }],
    });
    const adminFor = (order: ReturnType<typeof shipped>) =>
      fakeGraphql({ shop: { name: "Shop A" }, orders: { nodes: [order] } });
    const lookUp = (number: string) => callTool("get_order_status", { orderNumber: number, email: "buyer@example.com" });
    // What a shopper was really told for an order with no tracking: the
    // number of the order before it, with its last digit changed.
    const madeUp =
      "Order #1010 was delivered on November 26, 2026. The tracking number is 1010100101010, and you can track it [here](https://track.example/p/1010100101010).";
    const honest = "Order #1010 was delivered on November 26, 2026. No tracking number has been added to it yet.";
    const usage = { inputTokens: 100, outputTokens: 10 };

    it("is not sent: the model is told, looks the order up again and answers from what it finds", async () => {
      await saveSettings(SHOP_A, { orderLookupEnabled: true }, db);
      const provider = scriptedProvider([
        { ...lookUp("1010"), usage },
        { ...text(madeUp), usage },
        { ...lookUp("1010"), usage },
        { ...text(honest), usage },
      ]);
      const result = await turn(
        { message: "tracking for 1010, buyer@example.com", admin: adminFor(shipped("#1010", [])) },
        { provider },
      );

      expect(result.reply).toBe(honest);
      expect(result.reply).not.toContain("1010100101010");
      // The second run carries the correction, on top of the same instructions.
      const [first, , third] = provider.requests.map((request) => request.messages[0].content as string);
      expect(first).not.toMatch(/Correction:/);
      expect(third).toMatch(/Correction: your draft reply gave a tracking number or tracking link that your tools did not return/);
      expect(third.startsWith(first)).toBe(true);
      // The tool told the model in words that there is none.
      const told = provider.requests[1].messages.at(-1)!.content as string;
      expect(told).toContain("No tracking number or tracking link has been added to this shipment.");
      // Only what was sent is kept, so the made-up number cannot be read back later.
      const transcript = await getConversationTranscript(db, SHOP_A, result.conversationId);
      expect(transcript!.messages.map((message) => message.content).join(" ")).not.toContain("1010100101010");
    });

    it("is replaced by a plain sentence when the model gives it a second time", async () => {
      await saveSettings(SHOP_A, { orderLookupEnabled: true }, db);
      const provider = scriptedProvider([{ ...text(madeUp), usage }]);
      const result = await turn(
        { message: "tracking for 1010", admin: adminFor(shipped("#1010", [])) },
        { provider },
      );

      expect(provider.requests).toHaveLength(2);
      expect(result.reply).toBe(TRACKING_NOT_CONFIRMED);
      expect(result.reply).not.toMatch(/\d{6}/);
      const transcript = await getConversationTranscript(db, SHOP_A, result.conversationId);
      expect(transcript!.messages.at(-1)!.content).toBe(TRACKING_NOT_CONFIRMED);
    });

    it("leaves a real tracking number alone, and asks the model nothing twice", async () => {
      await saveSettings(SHOP_A, { orderLookupEnabled: true }, db);
      const real =
        "Your order #1011 was delivered on November 26, 2026. The tracking number is 1010100101011, and you can track it [here](https://track.example/p/1010100101011).";
      const provider = scriptedProvider([lookUp("1011"), text(real)]);
      const tracked = shipped("#1011", [
        { company: "Other", number: "1010100101011", url: "https://track.example/p/1010100101011" },
      ]);
      const result = await turn(
        { message: "tracking for 1011, buyer@example.com", admin: adminFor(tracked) },
        { provider },
      );

      expect(result.reply).toBe(real);
      expect(provider.requests).toHaveLength(2);
      for (const request of provider.requests) {
        expect(request.messages[0].content as string).not.toMatch(/Correction:/);
      }
    });

    it("sends a list of products as written, whatever their names hold", async () => {
      // Asked for black watches, a shopper was told their tracking details
      // could not be confirmed: the brand "Fastrack" was read as "track" and
      // the model number in the title as a tracking number.
      const watch = "Fastrack Men Black Brass Dial & Black Stainless Steel Straps Analogue Watch 3247NM03";
      const pacer = "Pacer GPS Tracking Watch SM-R8701234";
      const listed = `Here are two black watches with something to say for each:\n\n- ${watch}: a brass dial on a steel strap.\n- ${pacer}: step tracking and GPS.`;
      const provider = scriptedProvider([callTool("search_products", { query: "black watch" }), text(listed)]);
      const storefront = fakeGraphql({
        search: {
          nodes: [
            storefrontProduct({ id: "gid://shopify/Product/7", title: watch, handle: "fastrack-3247nm03" }),
            storefrontProduct({ id: "gid://shopify/Product/8", title: pacer, handle: "pacer-gps" }),
          ],
        },
      });
      const result = await turn({ message: "hiii, show some hot watches n black", storefront }, { provider });

      expect(result.reply).toBe(listed);
      expect(result.cards.map((card) => card.title)).toEqual([watch, pacer]);
      // Answered once: the model was not sent back to look up an order nobody asked about.
      expect(provider.requests).toHaveLength(2);
      for (const request of provider.requests) {
        expect(request.messages[0].content as string).not.toMatch(/Correction:/);
      }
    });

    it("does not let a number from an earlier answer stand in for one looked up now", async () => {
      await saveSettings(SHOP_A, { orderLookupEnabled: true }, db);
      const tracked = shipped("#1011", [
        { company: "Other", number: "1010100101011", url: "https://track.example/p/1010100101011" },
      ]);
      const first = await turn(
        { message: "tracking for 1011, buyer@example.com", admin: adminFor(tracked) },
        { provider: scriptedProvider([lookUp("1011"), text("The tracking number is 1010100101011.")]) },
      );

      // Next message, nothing looked up: the same number from memory is not
      // good enough either. The model has to look the order up again.
      const provider = scriptedProvider([
        text("As I said, the tracking number is 1010100101011."),
        lookUp("1011"),
        text("The tracking number is 1010100101011."),
      ]);
      const again = await turn(
        { message: "what was the tracking number?", conversationId: first.conversationId, admin: adminFor(tracked) },
        { provider },
      );
      expect(again.reply).toBe("The tracking number is 1010100101011.");
      expect(provider.requests).toHaveLength(3);
    });
  });

  describe("an answer about returning an order that did not come from the return tools", () => {
    const usage = { inputTokens: 100, outputTokens: 10 };
    const shipped = (name: string) => ({
      id: `gid://shopify/Order/${name.slice(1)}`,
      name,
      email: "buyer@example.com",
      processedAt: "2026-11-20T09:00:00Z",
      cancelledAt: null,
      displayFinancialStatus: "PAID",
      displayFulfillmentStatus: "FULFILLED",
      fulfillments: [{ status: "SUCCESS", displayStatus: "DELIVERED", deliveredAt: "2026-11-26T10:00:00Z", estimatedDeliveryAt: null, trackingInfo: [] }],
    });
    const adminFor = (name: string) =>
      fakeGraphql({
        shop: { name: "Shop A" },
        orders: { nodes: [shipped(name)] },
        order: { name, cancelledAt: null, returnStatus: "RETURN_REQUESTED", fulfillments: [{ id: "f1" }] },
        returnableFulfillments: { nodes: [] },
      });

    it("is not sent when the answer came from the order's status: the model is told to ask the return tool", async () => {
      await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
      // What a shopper was really told: the status looked up by number alone, then a guess.
      const guess =
        "Order #1011 has been delivered, but I cannot confirm whether it can be returned without knowing the items in it.";
      const provider = scriptedProvider([
        { ...callTool("get_order_status", { orderNumber: "1011" }), usage },
        { ...text(guess), usage },
        { ...callTool("request_return", { orderNumber: "1011", email: "buyer@example.com" }), usage },
        { ...text("Order #1011 cannot be returned right now because a return request for it is already waiting for the store's answer."), usage },
      ]);
      const result = await turn({ message: "can i return order 1011", admin: adminFor("#1011") }, { provider });

      expect(result.reply).toMatch(/cannot be returned right now because a return request for it is already waiting/);
      const prompts = provider.requests.map((request) => request.messages[0].content as string);
      expect(prompts[0]).not.toMatch(/Correction:/);
      expect(prompts[2]).toMatch(/Correction: your draft reply spoke about returning order #1011, but you did not ask your return tool about that order/);
      expect(prompts[2]).toMatch(/call the return tool with that order number, and with the email address or phone number the shopper gave earlier/);
      // The guess is not kept: it cannot be read back later as something said.
      const transcript = await getConversationTranscript(db, SHOP_A, result.conversationId);
      expect(transcript!.messages.map((message) => message.content).join(" ")).not.toContain("cannot confirm whether");
    });

    it("is not sent when the answer came from memory, for an order this chat already knows", async () => {
      await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
      // The order is proved first, so the chat knows it.
      const first = await turn(
        { message: "1010 buyer@example.com", admin: adminFor("#1010") },
        { provider: scriptedProvider([callTool("get_order_status", { orderNumber: "1010", email: "buyer@example.com" }), text("Order #1010 was delivered.")]) },
      );

      // Then, from memory: an order to return and its item, with no tool asked.
      const remembered = "You can return order #1010, which includes 1 × The Collection Snowboard: Liquid.";
      const provider = scriptedProvider([
        { ...text(remembered), usage },
        { ...callTool("list_returnable_orders", {}), usage },
        { ...text("Order #1010 cannot be returned: a return request for it is already waiting for the store's answer. Is it another order you mean?"), usage },
      ]);
      const again = await turn(
        { message: "i want to return a order", conversationId: first.conversationId, admin: adminFor("#1010") },
        { provider },
      );

      expect(again.reply).toMatch(/already waiting for the store's answer/);
      expect(again.reply).not.toContain("You can return order #1010");
      const corrected = provider.requests[1].messages[0].content as string;
      expect(corrected).toMatch(/Correction: your draft reply spoke about returning order #1010, but you did not ask your return tool about that order/);
    });

    it("is not sent when the shopper's message never says return: 'and for order 1008'", async () => {
      await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
      // What a shopper was really told, after returns of other orders: the
      // order's bare status, and a reason made up from it. The order was
      // never shown to be theirs, and its phone number was a different one.
      const madeUp = "Order #1008 cannot be returned right now because it has already been delivered.";
      const provider = scriptedProvider([
        { ...callTool("get_order_status", { orderNumber: "1008" }), usage },
        { ...text(madeUp), usage },
        { ...callTool("request_return", { orderNumber: "1008", phone: "+15550001111" }), usage },
        { ...text("I couldn't match order #1008 with that phone number. Could you give me the email address or phone number used on that order?"), usage },
      ]);
      // The store's system knows no order with that number and that phone.
      const admin = fakeGraphql(
        { shop: { name: "Shop A" }, orders: { nodes: [shipped("#1008")] } },
        { orders: { nodes: [{ ...shipped("#1008"), phone: null, shippingAddress: { phone: "+15559998888" } }] } },
      );
      const result = await turn({ message: "and for order 1008", admin }, { provider });

      expect(result.reply).toMatch(/couldn't match order #1008 with that phone number/);
      expect(result.reply).not.toContain("already been delivered");
      expect(provider.requests[2].messages[0].content as string).toMatch(
        /Correction: your draft reply spoke about returning order #1008, but you did not ask your return tool about that order/,
      );
      // The return tool refused the phone number: nothing about the order was given out.
      const refused = provider.requests[3].messages.at(-1)!.content as string;
      expect(refused).toMatch(/No order matches that order number with that email or phone number/);
    });

    it("is not sent when another order was checked instead: someone else's order is not answered from this shopper's", async () => {
      await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
      const first = await turn(
        { message: "1014 buyer@example.com", admin: adminFor("#1014") },
        { provider: scriptedProvider([callTool("get_order_status", { orderNumber: "1014", email: "buyer@example.com" }), text("Order #1014 was delivered.")]) },
      );

      // What a shopper was really told about another customer's order: the
      // model checked the order this chat knows, and answered for both.
      const mixedUp =
        "You cannot return anything from order #1015 right now, as there are no items eligible for return. Additionally, order #1014 has a pending return request.";
      const provider = scriptedProvider([
        { ...callTool("list_returnable_orders", {}), usage },
        { ...text(mixedUp), usage },
        { ...callTool("request_return", { orderNumber: "1015", email: "buyer@example.com" }), usage },
        { ...text("I couldn't find order #1015 with that email address. Could you give me the email address or phone number used on that order?"), usage },
      ]);
      // The store's system has no order 1015 with this shopper's email.
      const admin = fakeGraphql(
        { order: { name: "#1014", cancelledAt: null, returnStatus: "RETURN_REQUESTED", fulfillments: [{ id: "f1" }] }, returnableFulfillments: { nodes: [] } },
        { orders: { nodes: [{ ...shipped("#1015"), email: "someone-else@example.com" }] } },
      );
      const result = await turn(
        { message: "and for order 1015", conversationId: first.conversationId, admin },
        { provider },
      );

      expect(result.reply).toMatch(/couldn't find order #1015 with that email address/);
      expect(result.reply).not.toContain("no items eligible");
      const corrected = provider.requests[2].messages[0].content as string;
      // Told which order it did not ask about.
      expect(corrected).toMatch(/Correction: your draft reply spoke about returning order #1015, but you did not ask your return tool about that order/);
      expect(corrected).not.toMatch(/returning order #1014/);
    });

    it("leaves alone a shopper who is cancelling: being told a return can be asked for later is not a claim", async () => {
      await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true, allowOrderCancel: true }, db);
      const told =
        "Order #1020 has already shipped, so it can no longer be cancelled. Once it arrives, you can ask for a return, which I can help with.";
      const provider = scriptedProvider([text(told)]);
      const result = await turn({ message: "cancel order 1020", admin: adminFor("#1020") }, { provider });
      expect(result.reply).toBe(told);
      expect(provider.requests).toHaveLength(1);
    });

    it("is replaced by a plain sentence when the model says it a second time without checking", async () => {
      await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
      const provider = scriptedProvider([{ ...text("Order #1015 cannot be returned because it was delivered too long ago."), usage }]);
      const result = await turn({ message: "can i return order 1015", admin: adminFor("#1015") }, { provider });

      expect(provider.requests).toHaveLength(2);
      expect(result.reply).toBe(RETURN_NOT_CHECKED);
      const transcript = await getConversationTranscript(db, SHOP_A, result.conversationId);
      expect(transcript!.messages.at(-1)!.content).toBe(RETURN_NOT_CHECKED);
    });

    it("leaves alone an answer the return tools gave, a question for the order number, and the store's policy", async () => {
      await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
      const fromTool = scriptedProvider([
        callTool("request_return", { orderNumber: "1011", email: "buyer@example.com" }),
        text("Order #1011 cannot be returned right now because a return request for it is already waiting."),
      ]);
      await turn({ message: "can i return order 1011, buyer@example.com", admin: adminFor("#1011") }, { provider: fromTool });
      expect(fromTool.requests).toHaveLength(2);

      for (const reply of [
        "Please provide your order number so I can help with the return.",
        "You can return unused items within 30 days of delivery.",
      ]) {
        const provider = scriptedProvider([text(reply)]);
        const result = await turn(
          { message: "i want to return a order", visitorId: `visitor-${reply.length}`, admin: adminFor("#1011") },
          { provider },
        );
        expect(result.reply).toBe(reply);
        expect(provider.requests).toHaveLength(1);
      }

      // Not about a return at all: an order's status may mention one in passing.
      const status = scriptedProvider([
        callTool("get_order_status", { orderNumber: "1011" }),
        text("Order #1011 was delivered. If you would like to return something from it, tell me."),
      ]);
      await turn({ message: "where is order 1011", visitorId: "visitor-status", admin: adminFor("#1011") }, { provider: status });
      expect(status.requests).toHaveLength(2);
    });
  });

  it("lets the assistant ask a signed-in customer which of their own orders they mean", async () => {
    await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
    const admin = fakeGraphql({
      shop: { name: "Alpine" },
      orders: { nodes: [{ id: "gid://shopify/Order/1", name: "#1012" }, { id: "gid://shopify/Order/2", name: "#1008" }] },
    });
    const ask = (drafts: string[]) => {
      const provider = scriptedProvider(drafts.map((draft) => text(draft)));
      return turn(
        { message: "i want to return an order", admin, customerId: "777", supports: ["choices", "return_form"], visitorId: `visitor-${drafts.length}-${drafts[0].length}` },
        { provider },
      ).then((result) => ({ result, provider }));
    };

    // A question that names their orders claims nothing about them: it is sent as it is.
    const question = "Which order would you like to return: #1012 or #1008?";
    const asked = await ask([question]);
    expect(asked.result.reply).toBe(question);
    expect(asked.provider.requests).toHaveLength(1);

    // Saying one of them can be returned, without the check, is still not sent.
    // The model is told to check all of their orders, and a signed-in customer
    // is never asked for an email address or phone number, nor told of "that order".
    const claim = "You can return order #1012. Shall I start?";
    const claimed = await ask([claim, claim]);
    expect(claimed.provider.requests).toHaveLength(2);
    expect(claimed.provider.requests[1].messages[0].content as string).toMatch(
      /Correction: your draft reply spoke about returning order #1012.*call list_returnable_orders, which checks the shopper's own recent orders/s,
    );
    expect(claimed.result.reply).toBe(RETURN_NOT_CHECKED_OWN);
    expect(claimed.result.reply).not.toMatch(/that order|email|phone/);

    // However the claim is worded: none of these was checked, so none is sent.
    for (const worded of [
      "Order #1012 is too old to return now.",
      "Orders #1012 and #1008 are both returnable. Which one?",
      "I've sent your return request for order #1012.",
    ]) {
      const said = await ask([worded, `${worded} `]);
      expect(said.provider.requests, worded).toHaveLength(2);
      expect(said.result.reply, worded).toBe(RETURN_NOT_CHECKED_OWN);
    }

    // Offering help before the question is still only a question.
    const offer = "Sure, I can help with a return. Which order is it: #1012 or #1008?";
    const offered = await ask([offer]);
    expect(offered.result.reply).toBe(offer);
    expect(offered.provider.requests).toHaveLength(1);
  });

  it("asks a signed-in customer for proof of an order that is not on their account", async () => {
    await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
    const admin = fakeGraphql({
      shop: { name: "Alpine" },
      orders: { nodes: [{ id: "gid://shopify/Order/1", name: "#1012" }, { id: "gid://shopify/Order/2", name: "#1008" }] },
    });
    const claim = "Order #1015 cannot be returned.";
    const provider = scriptedProvider([text(claim), text(claim)]);
    const result = await turn(
      { message: "can i return order 1015", admin, customerId: "777", supports: ["choices", "return_form"] },
      { provider },
    );
    // Not the sentence about "your orders": #1015 is not known to be theirs.
    expect(result.reply).toBe(RETURN_NOT_CHECKED);
    expect(provider.requests[1].messages[0].content as string).toMatch(/call the return tool with that order number/);
  });

  it("takes buttons off a question that has to be answered by typing", async () => {
    await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
    const ask = (reply: string, options: string[]) =>
      turn(
        { message: "i want to cancel my order", admin: fakeGraphql({ shop: { name: "Alpine" } }), supports: ["choices"], visitorId: `visitor-${reply.length}-${options[0].length}` },
        { provider: scriptedProvider([callTool("offer_choices", { options }), text(reply)]) },
      );

    // "I have the order number" does not answer "What is your order number?".
    const typed = await ask("What is your order number?", ["I have the order number", "I need help finding it"]);
    expect(typed.reply).toBe("What is your order number?");
    expect(typed.actions ?? []).toEqual([]);

    // Order numbers to pick from do answer it, and other questions keep their buttons.
    const picked = await ask("Which order number do you mean?", ["#1012", "#1008"]);
    expect(picked.actions).toEqual([{ type: "choices", options: ["#1012", "#1008"] }]);
    const reason = await ask("Why do you want to cancel it?", ["Ordered by mistake", "Found it cheaper"]);
    expect(reason.actions).toEqual([{ type: "choices", options: ["Ordered by mistake", "Found it cheaper"] }]);

    // Naming an email in passing is not asking for one: the sizes stay.
    const sizes = await ask("We'll send a confirmation email once it ships. Which size would you like?", ["Small", "Large"]);
    expect(sizes.actions).toEqual([{ type: "choices", options: ["Small", "Large"] }]);
    // Real things to pick from that happen to hold the words.
    const kinds = await ask("Which kind are you looking for?", ["Phone cases", "Email gift card"]);
    expect(kinds.actions).toEqual([{ type: "choices", options: ["Phone cases", "Email gift card"] }]);
  });

  it("does not ask why something is being returned where the return form asks", async () => {
    await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
    const admin = () => fakeGraphql({ shop: { name: "Alpine" } });
    const asked = "Please send me your order number. What is the reason for the return?";

    // The form is given only where its request can be signed.
    const before = process.env.SHOPIFY_API_SECRET;
    process.env.SHOPIFY_API_SECRET = "test-signing-secret";
    try {
      // A widget with the form: the model is told, and its second answer is the one sent.
      const provider = scriptedProvider([text(asked), text("Please send me your order number.")]);
      const form = await turn(
        { message: "i want to return an order", admin: admin(), supports: ["choices", "return_form"], visitorId: "visitor-form-1" },
        { provider },
      );
      expect(provider.requests).toHaveLength(2);
      expect(provider.requests[1].messages[0].content as string).toMatch(
        /Correction: your draft reply asked the shopper why they are returning something\. Do not ask that: they pick the reason in the return form/,
      );
      expect(form.reply).toBe("Please send me your order number.");
      expect(form.actions ?? []).toEqual([]);

      // Asked a second time, it is sent as it is, once, and without the reasons as buttons.
      const twice = scriptedProvider([text(asked), text(asked)]);
      const stubborn = await turn(
        { message: "i want to return an order", admin: admin(), supports: ["choices", "return_form"], visitorId: "visitor-form-2" },
        { provider: twice },
      );
      expect(twice.requests).toHaveLength(2);
      expect(stubborn.reply).toBe(asked);
      expect(stubborn.actions ?? []).toEqual([]);
      // With the form already on its way the reply is left alone: answering
      // again would lose the form.
      const form_ = { type: "order_action" as const, kind: "return" as const, order: "#1012", token: "t", title: "Return items", lines: [], confirmLabel: "Request return" };
      const shows = defineTool({
        name: "request_return",
        description: "stands in for the return tool",
        audiences: ["shopper"],
        schema: z.object({}),
        async run() {
          return { output: { status: "form_shown" }, actions: [form_] };
        },
      });
      const shown = scriptedProvider([
        { content: null, toolCalls: [{ id: "c1", name: "request_return", arguments: "{}" }] },
        text("Please fill in the return form below. What is the reason for the return?"),
      ]);
      const kept = await turn(
        { message: "i want to return order 1012", admin: admin(), supports: ["choices", "return_form"], visitorId: "visitor-form-4" },
        { provider: shown, tools: [shows] },
      );
      expect(shown.requests).toHaveLength(2);
      expect(kept.actions).toEqual([form_]);
    } finally {
      if (before === undefined) delete process.env.SHOPIFY_API_SECRET;
      else process.env.SHOPIFY_API_SECRET = before;
    }

    // A widget without the form is asked in the chat, with the store's reasons to pick from.
    const old = scriptedProvider([text("Why would you like to return it?")]);
    const words = await turn(
      { message: "i want to return order 1012", admin: admin(), supports: ["choices"], visitorId: "visitor-form-3" },
      { provider: old },
    );
    expect(old.requests).toHaveLength(1);
    expect(words.actions?.[0]).toMatchObject({ type: "choices", other: true });
    expect((words.actions![0] as { options: string[] }).options).toContain("Changed my mind");
  });

  it("makes no buttons of its own for a question that has to be answered by typing", async () => {
    await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
    const say = (reply: string) =>
      turn(
        { message: "where is my order", admin: fakeGraphql({ shop: { name: "Alpine" } }), supports: ["choices"], visitorId: `visitor-typed-${reply.length}` },
        { provider: scriptedProvider([text(reply)]) },
      );

    // Answers written as a list: not lifted into buttons, and the reply is left whole.
    const listed = "What is your order number?\n\n- I have the order number\n- I need help finding it";
    const kept = await say(listed);
    expect(kept.reply).toBe(listed);
    expect(kept.actions ?? []).toEqual([]);

    // "Would you like to provide it?" is answered by typing it, not by Yes.
    const yesNo = await say("I need the email address used on the order. Would you like to provide it?");
    expect(yesNo.actions ?? []).toEqual([]);

    // A plain yes-or-no question still gets its two buttons.
    const plain = await say("Shall I show you our best sellers?");
    expect(plain.actions).toEqual([{ type: "choices", options: ["Yes", "No"], other: true }]);
  });

  it("tells a guest who named no order what is needed, not about 'that order'", async () => {
    await saveSettings(SHOP_A, { orderLookupEnabled: true, allowReturns: true }, db);
    // A made-up claim about an order nobody named, twice.
    const claim = "Order #1015 cannot be returned.";
    const provider = scriptedProvider([text(claim), text(claim)]);
    const result = await turn(
      { message: "i want to return an order", admin: fakeGraphql({ shop: { name: "Alpine" } }), supports: ["choices", "return_form"] },
      { provider },
    );
    expect(result.reply).toBe(RETURN_NOT_CHECKED_NO_ORDER);
    expect(result.reply).not.toMatch(/that order/);
    // The retry is told to use the return tool with the order's number, as before.
    expect(provider.requests[1].messages[0].content as string).toMatch(/call the return tool with that order number/);
  });

  it("answers again when the model asks a known shopper for an email or phone number", async () => {
    await saveSettings(SHOP_A, { orderLookupEnabled: true }, db);
    const admin = () =>
      fakeGraphql({
        shop: { name: "Shop A" },
        orders: { nodes: [{ id: "gid://shopify/Order/4001", name: "#4001" }] },
      });
    const asking = "I'll need to confirm the order is yours. Could you give me the email address or phone number used on it?";
    const usage = { inputTokens: 100, outputTokens: 10 };

    // Signed in, the order is on their account: the draft is not sent.
    const corrected = scriptedProvider([
      { ...text(asking), usage },
      { ...text("What is the reason for the return?"), usage },
    ]);
    const result = await turn(
      { message: "it is damaged", customerId: "7200", admin: admin() },
      { provider: corrected },
    );
    expect(result.reply).toBe("What is the reason for the return?");
    expect(corrected.requests).toHaveLength(2);
    const [first, second] = corrected.requests.map((request) => request.messages[0].content as string);
    expect(first).not.toMatch(/Correction:/);
    expect(second).toMatch(/Correction: your draft reply asked the shopper for an email address or phone number/);
    expect(second.startsWith(first)).toBe(true);
    // Only what was sent to the shopper is kept.
    const transcript = await getConversationTranscript(db, SHOP_A, result.conversationId);
    expect(transcript!.messages.map((message) => message.content)).toEqual([
      "it is damaged",
      "What is the reason for the return?",
    ]);

    // An order number that is not one of theirs may well need proof: asking is right.
    const stranger = scriptedProvider([text(asking)]);
    const other = await turn(
      { message: "return order 9999", customerId: "7200", admin: admin(), visitorId: "visitor-proof-2" },
      { provider: stranger },
    );
    expect(other.reply).toBe(asking);
    expect(stranger.requests).toHaveLength(1);

    // So is asking a guest this chat knows nothing about.
    const guestProvider = scriptedProvider([text(asking)]);
    const guest = await turn(
      { message: "it is damaged", admin: admin(), visitorId: "visitor-proof-3" },
      { provider: guestProvider },
    );
    expect(guest.reply).toBe(asking);
    expect(guestProvider.requests).toHaveLength(1);
  });

  it("answers, creates a conversation and stores the exchange", async () => {
    const result = await turn({ message: "  hello  " });

    expect(result.reply).toBe("Hi! How can I help?");
    const transcript = await getConversationTranscript(db, SHOP_A, result.conversationId);
    expect(transcript!.messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "hello"],
      ["assistant", "Hi! How can I help?"],
    ]);
  });

  it("sends earlier turns of the same conversation back to the model", async () => {
    const first = await turn({ message: "I like mugs" });
    const provider = scriptedProvider([text("Sure.")]);

    const second = await turn(
      { message: "show me some", conversationId: first.conversationId },
      { provider },
    );

    expect(second.conversationId).toBe(first.conversationId);
    expect(provider.requests[0].messages.slice(1)).toEqual([
      { role: "user", content: "I like mugs" },
      { role: "assistant", content: "Hi! How can I help?" },
      { role: "user", content: "show me some" },
    ]);
  });

  it("does not let another shop continue or read a conversation", async () => {
    const first = await turn({ message: "my secret question" });
    const provider = scriptedProvider([text("Hello from B.")]);

    const other = await turn(
      { shop: SHOP_B, conversationId: first.conversationId, message: "hi" },
      { provider },
    );

    expect(other.conversationId).not.toBe(first.conversationId);
    expect(JSON.stringify(provider.requests[0].messages)).not.toContain("my secret question");
    expect(await getConversationTranscript(db, SHOP_B, first.conversationId)).toBeNull();
    expect((await getConversationTranscript(db, SHOP_A, first.conversationId))!.messages).toHaveLength(2);
  });

  it("does not let another visitor of the same shop continue a conversation", async () => {
    const first = await turn({ message: "my secret question" });
    const provider = scriptedProvider([text("Hello.")]);

    const other = await turn(
      { visitorId: "visitor-9999", conversationId: first.conversationId, message: "hi" },
      { provider },
    );

    expect(other.conversationId).not.toBe(first.conversationId);
    expect(JSON.stringify(provider.requests[0].messages)).not.toContain("my secret question");
  });

  it("keeps shopper and merchant conversations apart", async () => {
    const shopper = await turn({ message: "shopper question" });
    const provider = scriptedProvider([text("Merchant answer.")]);

    const merchant = await turn(
      {
        audience: "merchant",
        conversationId: shopper.conversationId,
        admin: fakeGraphql({ shop: { name: "Shop A" } }),
        storefront: undefined,
      },
      { provider },
    );

    expect(merchant.conversationId).not.toBe(shopper.conversationId);
    // Merchant threads are not listed among shopper conversations.
    const listed = await listConversations(db, SHOP_A, { audience: "shopper" });
    expect(listed.map((c) => c.id)).toEqual([shopper.conversationId]);
  });

  it("gives each audience only its own tools", async () => {
    const shopperProvider = scriptedProvider([text("ok")]);
    await turn(
      { admin: fakeGraphql({ shop: { name: "Shop A" } }) },
      { provider: shopperProvider },
    );
    const shopperTools = shopperProvider.requests[0].tools.map((tool) => tool.name);
    expect(shopperTools).toContain("get_best_sellers");
    expect(shopperTools).not.toContain("get_top_selling_products");
    expect(shopperTools).not.toContain("get_order_status");

    const merchantProvider = scriptedProvider([text("ok")]);
    await turn(
      {
        audience: "merchant",
        admin: fakeGraphql({ shop: { name: "Shop A" } }),
        storefront: undefined,
      },
      { provider: merchantProvider },
    );
    const merchantToolNames = merchantProvider.requests[0].tools.map((tool) => tool.name);
    expect(merchantToolNames).toContain("get_top_selling_products");
    expect(merchantToolNames).not.toContain("add_to_cart");
  });

  it("offers order lookup only after the merchant enables it", async () => {
    await saveSettings(
      SHOP_A,
      { enabled: true, instructions: "", orderLookupEnabled: true, retentionDays: 30 },
      db,
    );
    const provider = scriptedProvider([text("ok")]);
    await turn({ admin: fakeGraphql({ shop: { name: "Shop A" } }) }, { provider });

    expect(provider.requests[0].tools.map((tool) => tool.name)).toContain("get_order_status");
    expect(provider.requests[0].messages[0].content).toContain("An order number alone gives an order's basics");
  });

  it("puts the merchant's guidance and the server-side shop name in the prompt", async () => {
    await saveSettings(
      SHOP_A,
      { enabled: true, instructions: "Always mention free shipping over $50.", orderLookupEnabled: false, retentionDays: 30 },
      db,
    );
    const provider = scriptedProvider([text("ok")]);
    await turn(
      { shop: SHOP_A, admin: fakeGraphql({ shop: { name: "Alpine Outfitters" } }) },
      { provider, now: () => new Date("2031-01-01T00:00:00Z") },
    );

    const system = provider.requests[0].messages[0].content as string;
    expect(system).toContain("Alpine Outfitters");
    expect(system).toContain("Always mention free shipping over $50.");
  });

  it("teaches the assistant what the merchant wrote in setup", async () => {
    await saveSettings(
      SHOP_A,
      {
        // "Write my own", as the Settings page saves it with the words.
        aboutStore: "custom",
        businessDescription: "Small-batch snowboards for beginners.",
        returnPolicy: "30 days, unused, free return label.",
        shippingInfo: "Ships next business day from Calgary.",
        faq: "Do you wax boards? Yes, free on request.",
        assistantName: "Mia",
      },
      db,
    );
    const provider = scriptedProvider([text("ok")]);
    await turn({}, { provider });

    const system = provider.requests[0].messages[0].content as string;
    expect(system).toContain("You are Mia, the shopping assistant");
    expect(system).toContain("Tone: Professional, polite and precise.");
    for (const fact of [
      "Small-batch snowboards for beginners.",
      "30 days, unused, free return label.",
      "Do you wax boards? Yes, free on request.",
    ]) {
      expect(system).toContain(fact);
    }
    // What the owner wrote about shipping is not among the standing notes:
    // delivery is read from the store's settings when a shopper asks, and
    // the note is only what the shipping tool falls back on.
    expect(system).not.toContain("Ships next business day from Calgary.");
    // Owner notes come after the fixed rules, which they cannot override.
    expect(system.indexOf("Limits:")).toBeGreaterThan(-1);
    expect(system.indexOf("Limits:")).toBeLessThan(system.indexOf("Notes from the store owner"));
  });

  it("reads the store's delivery settings once in a turn, and again in the next", async () => {
    const asked: string[] = [];
    // A store that keeps its shipping with its markets.
    const admin = (async (query: string) => {
      asked.push(query);
      if (query === SHIPPING_MODEL_QUERY) return { shop: { features: { marketDrivenShipping: true } } };
      if (query === SHIPPING_SETUP_QUERY) {
        return {
          deliveryPromiseSettings: { processingTime: "P1D" },
          all: { pageInfo: { hasNextPage: false }, nodes: [] },
          own: { pageInfo: { hasNextPage: false }, nodes: [] },
        };
      }
      if (query === MARKET_SHIPPING_QUERY) {
        return {
          markets: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                id: "gid://shopify/Market/1",
                name: "Canada",
                status: "ACTIVE",
                conditions: {
                  regionsCondition: {
                    applicationLevel: "SPECIFIED",
                    regions: {
                      pageInfo: { hasNextPage: false },
                      nodes: [{ __typename: "MarketRegionCountry", name: "Canada", code: "CA" }],
                    },
                  },
                },
                parentMarkets: { nodes: [] },
                delivery: {
                  shipping: {
                    isEnabled: true,
                    optionDefinitions: {
                      pageInfo: { hasNextPage: false },
                      nodes: [
                        {
                          __typename: "DeliveryFlatRateOptionDefinition",
                          description: null,
                          isActive: true,
                          freeDeliveryMinimumValue: null,
                          name: "International Shipping",
                          flatGroups: {
                            pageInfo: { hasNextPage: false },
                            nodes: [
                              {
                                conditions: { collectionsCount: null },
                                rate: {
                                  price: { amount: "30.0", currencyCode: "USD" },
                                  transitTimeMinSeconds: null,
                                  transitTimeMaxSeconds: null,
                                },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        };
      }
      return { shop: { name: "Shop A" } };
    }) as NonNullable<ChatTurnInput["admin"]>;
    const reads = () => asked.filter((query) => query === MARKET_SHIPPING_QUERY).length;

    // The assistant asks twice in one turn: once for a country, once for all of them.
    const provider = scriptedProvider([
      callTool("get_shipping_info", { country: "CA" }, "call_1"),
      callTool("get_shipping_info", {}, "call_2"),
      text("Delivery to Canada is 30.00 USD."),
    ]);
    await turn({ message: "what is delivery to Canada?", admin }, { provider });
    expect(reads()).toBe(1);
    // Both answers came from that one read, and from the markets, never the old profiles.
    const results = provider.requests[2].messages.filter((entry) => entry.role === "tool");
    expect(results).toHaveLength(2);
    for (const result of results) expect(result.content).toContain("30.00 USD");
    expect(asked).not.toContain(SHIPPING_RATES_QUERY);

    // The next message reads Shopify again: nothing is kept between turns.
    await turn(
      { message: "and now?", admin },
      { provider: scriptedProvider([callTool("get_shipping_info", { country: "CA" }), text("Still 30.00 USD.")]) },
    );
    expect(reads()).toBe(2);
  });

  it("tells the assistant the owner's delivery picks itself only when it has no shipping tool to ask", async () => {
    await saveSettings(
      SHOP_A,
      { shipsTo: "domestic", shippingFee: "free", processingTime: "same_day", deliveryTime: "5_8", returnWindow: "30" },
      db,
    );
    const picks = [
      "Shipping area: the store's home country only. No international shipping.",
      "Shipping cost: free on every order.",
      "Dispatch: orders usually ship the same business day.",
      "Delivery: usually 5 to 8 business days after the order ships.",
    ];
    const system = async (overrides: Partial<ChatTurnInput>) => {
      const provider = scriptedProvider([text("ok")]);
      await turn(overrides, { provider });
      return {
        tools: provider.requests[0].tools.map((tool) => tool.name),
        prompt: provider.requests[0].messages[0].content as string,
      };
    };

    // With the tool, delivery is the tool's to answer: the picks are its
    // fallback and are not standing notes, where they could contradict Shopify.
    const withTool = await system({});
    expect(withTool.tools).toContain("get_shipping_info");
    for (const pick of picks) expect(withTool.prompt).not.toContain(pick);
    expect(withTool.prompt).toContain("Returns: accepted within 30 days of delivery.");

    // Without it, the picks are all there is, so the assistant is told them.
    const without = await system({ storefront: undefined });
    expect(without.tools).not.toContain("get_shipping_info");
    for (const pick of picks) expect(without.prompt).toContain(pick);
  });

  it("gives the assistant only the abilities the merchant ticked", async () => {
    const names = async () => {
      const provider = scriptedProvider([text("ok")]);
      await turn({ admin: fakeGraphql({ shop: { name: "Shop A" } }) }, { provider });
      return {
        tools: provider.requests[0].tools.map((tool) => tool.name),
        system: provider.requests[0].messages[0].content as string,
      };
    };

    // Defaults: order status and returns off. The cart, ordering and the way
    // to the checkout are not settings: every store has them.
    const SHOPPING = ["add_to_cart", "remove_from_cart", "clear_cart", "place_order", "start_checkout"];
    const byDefault = await names();
    expect(byDefault.tools).toEqual(expect.arrayContaining(SHOPPING));
    expect(byDefault.system).toContain("start the order at once with every item");
    expect(byDefault.system).toContain("never say an order has been placed");
    expect(byDefault.tools).not.toContain("request_return");
    expect(byDefault.tools).not.toContain("get_order_status");
    expect(byDefault.system).toContain("You cannot start a return");

    await saveSettings(SHOP_A, { allowReturns: true, returnWindow: "14" }, db);
    const changed = await names();
    expect(changed.tools).toEqual(expect.arrayContaining(SHOPPING));
    // No store's assistant takes an order in the chat: paying on delivery,
    // like any way of paying, is picked on the checkout page.
    for (const prompt of [byDefault.system, changed.system]) {
      expect(prompt).not.toContain("Order here");
      expect(prompt).not.toContain("order form");
      // Nor is any store's assistant told it cannot add to the cart or start a checkout.
      expect(prompt).not.toMatch(/cannot add items to the cart|cannot start a checkout|cannot change the cart/i);
    }
    expect(byDefault.system).toContain("An order is placed and paid for only on the store's checkout page");
    expect(byDefault.tools).not.toContain("place_chat_order");
    expect(changed.tools).toContain("request_return");
    expect(changed.system).toContain("A return is a request the store reviews, never an approval");
    expect(changed.system).toContain("Returns: accepted within 14 days of delivery.");
  });

  it("remembers a proved order, so follow-up questions need no email", async () => {
    await saveSettings(SHOP_A, { orderLookupEnabled: true }, db);
    const shopifyOrder = {
      id: "gid://shopify/Order/1001",
      name: "#1001",
      email: "buyer@example.com",
      processedAt: "2026-11-10T09:00:00Z",
      cancelledAt: null,
      displayFinancialStatus: "PAID",
      displayFulfillmentStatus: "FULFILLED",
      fulfillments: [],
    };
    // One answer that serves both the shop-name lookup and the order lookup.
    const admin = () =>
      fakeGraphql({ shop: { name: "Shop A" }, orders: { nodes: [shopifyOrder] } });

    // Turn 1: number and email, checked against Shopify.
    const first = await turn(
      { message: "1001 buyer@example.com", admin: admin() },
      {
        provider: scriptedProvider([
          callTool("get_order_status", { orderNumber: "1001", email: "buyer@example.com" }),
          text("Order #1001 is paid and fulfilled."),
        ]),
        rateLimiter: new RateLimiter(),
      },
    );
    expect(await knownOrders(db, SHOP_A, first.conversationId)).toEqual([
      { id: "gid://shopify/Order/1001", name: "#1001", source: "verified" },
    ]);

    // Turn 2: "where is it?" names no order, so the assistant is told which
    // order the chat has already proved and looks it up with the number alone.
    const provider = scriptedProvider([
      callTool("get_order_status", { orderNumber: "1001" }),
      text("It has shipped."),
    ]);
    await turn(
      { message: "where is it?", conversationId: first.conversationId, admin: admin() },
      { provider },
    );
    const system = provider.requests[0].messages[0].content as string;
    expect(system).toContain("it names no order number. #1001 (proved earlier in this chat) is an order already proved to be theirs");
    expect(system).toMatch(/Orders placed or proved earlier in this chat need none/);
    const toolResult = provider.requests[1].messages.at(-1)!;
    expect(toolResult.content).toContain('"fulfillmentStatus":"FULFILLED"');

    // Another visitor's chat knows nothing about it.
    const other = scriptedProvider([text("ok")]);
    await turn({ visitorId: "visitor-0002", admin: admin() }, { provider: other });
    expect(other.requests[0].messages[0].content).not.toContain("#1001");
  });

  it("keeps known orders within their own shop and conversation", async () => {
    const mine = await turn();
    const order = { id: "gid://shopify/Order/5", name: "#1005", source: "placed" as const };
    await rememberOrder(db, SHOP_A, mine.conversationId, order);
    // Looking it up again later does not change how it became known.
    await rememberOrder(db, SHOP_A, mine.conversationId, { ...order, source: "verified" });

    expect(await knownOrders(db, SHOP_A, mine.conversationId)).toEqual([order]);
    expect(await knownOrders(db, SHOP_B, mine.conversationId)).toEqual([]);
    await expect(rememberOrder(db, SHOP_B, mine.conversationId, order)).rejects.toThrow(
      /does not belong/,
    );

    // Deleting the conversation takes its orders with it.
    await db.conversation.deleteMany({ where: { shop: SHOP_A } });
    expect(await db.conversationOrder.count()).toBe(0);
  });

  it("allows lookups by order number alone on every store with order status on, and on no other", async () => {
    const system = async () => {
      const provider = scriptedProvider([text("ok")]);
      await turn({ admin: fakeGraphql({ shop: { name: "Shop A" } }) }, { provider });
      return provider.requests[0].messages[0].content as string;
    };

    await saveSettings(SHOP_A, { orderLookupEnabled: false }, db);
    expect(await system()).toMatch(/You cannot look up orders/);

    await saveSettings(SHOP_A, { orderLookupEnabled: true }, db);
    expect(await system()).toMatch(/An order number alone gives an order's basics/);
  });

  it("recognises a signed-in customer's own orders, on every store with order status on", async () => {
    const adminFor = (name: string) =>
      fakeGraphql({
        shop: { name: "Shop A" },
        orders: { nodes: [{ id: `gid://shopify/Order/${name.slice(1)}`, name }] },
      });
    const prompt = async (overrides: Partial<ChatTurnInput>) => {
      const provider = scriptedProvider([text("ok")]);
      const admin = overrides.admin as ReturnType<typeof fakeGraphql>;
      await turn(overrides, { provider });
      return { system: provider.requests[0].messages[0].content as string, admin };
    };

    await saveSettings(SHOP_A, { orderLookupEnabled: true }, db);
    const signedIn = await prompt({ customerId: "7001", admin: adminFor("#2001") });
    expect(signedIn.system).toContain("#2001 (on their account: they are signed in)");
    expect(signedIn.system).toMatch(/This shopper is signed in/);
    // Asked of Shopify by the customer id Shopify signed, and nothing else.
    expect(signedIn.admin.calls.at(-1)!.variables).toEqual({ query: "customer_id:7001" });

    // Asked again on every message, never remembered: an order that has since
    // left the account, or joined it, is known at once.
    const before = adminFor("#2001");
    await prompt({ customerId: "7001", admin: before });
    const later = adminFor("#2009");
    const next = await prompt({ customerId: "7001", admin: later });
    expect(later.calls.some((call) => call.variables?.query === "customer_id:7001")).toBe(true);
    expect(next.system).toContain("#2009 (on their account: they are signed in)");
    expect(next.system).not.toContain("#2001");

    // Shopify gives them newest first, and the first is marked as their latest.
    const two = fakeGraphql({
      shop: { name: "Shop A" },
      orders: { nodes: [{ id: "gid://shopify/Order/2012", name: "#2012" }, { id: "gid://shopify/Order/2008", name: "#2008" }] },
    });
    const both = await prompt({ customerId: "7001", admin: two, message: "where is my latest order?", visitorId: "visitor-0003" });
    expect(both.system).toContain("#2012 (on their account: they are signed in; the latest order on their account), #2008 (on their account: they are signed in)");

    // A guest gets no such list.
    const guest = await prompt({ visitorId: "visitor-0002", admin: adminFor("#2002") });
    expect(guest.system).not.toMatch(/signed in/);
    expect(guest.system).not.toContain("#2002");

    // Nor does anyone while the merchant has order status switched off.
    await saveSettings(SHOP_A, { orderLookupEnabled: false }, db);
    const off = await prompt({ visitorId: "visitor-0003", customerId: "7003", admin: adminFor("#2003") });
    expect(off.system).not.toContain("#2003");

    // Staff trying the assistant in the admin are not a customer.
    await saveSettings(SHOP_A, { orderLookupEnabled: true }, db);
    const preview = await prompt({ preview: true, customerId: "7004", admin: adminFor("#2004") });
    expect(preview.system).not.toContain("#2004");
  });

  it("offers order changes only to shoppers on a server that can sign a grant", async () => {
    await saveSettings(
      SHOP_A,
      { allowOrderCancel: true, allowAddressChange: true, allowOrderEdit: true },
      db,
    );
    const tools = async (overrides: Partial<ChatTurnInput> = {}) => {
      const provider = scriptedProvider([text("ok")]);
      await turn({ admin: fakeGraphql({ shop: { name: "Shop A" } }), ...overrides }, { provider });
      return provider.requests[0].tools.map((tool) => tool.name);
    };
    const changes = ["cancel_order", "change_delivery_address", "change_order_items"];
    const before = process.env.SHOPIFY_API_SECRET;

    try {
      process.env.SHOPIFY_API_SECRET = "test-signing-secret";
      expect(await tools()).toEqual(expect.arrayContaining(changes));
      // The admin's "try it as a shopper" chat cannot change real orders.
      for (const name of changes) expect(await tools({ preview: true })).not.toContain(name);

      delete process.env.SHOPIFY_API_SECRET;
      for (const name of changes) expect(await tools({ visitorId: "visitor-0009" })).not.toContain(name);
    } finally {
      if (before === undefined) delete process.env.SHOPIFY_API_SECRET;
      else process.env.SHOPIFY_API_SECRET = before;
    }
  });

  it("passes the shopper's cart to the assistant, and only a well-formed one", async () => {
    const system = async (overrides: Partial<ChatTurnInput>) => {
      const provider = scriptedProvider([text("ok")]);
      await turn(overrides, { provider });
      return {
        prompt: provider.requests[0].messages[0].content as string,
        tools: provider.requests[0].tools.map((tool) => tool.name),
      };
    };

    const seen = await system({ cart: [{ variantId: "101", title: "Trail Mug", quantity: 2 }] });
    expect(seen.prompt).toContain("- 2 x Trail Mug [variantId 101]");
    expect(seen.tools).toEqual(expect.arrayContaining(["remove_from_cart", "clear_cart"]));

    expect((await system({})).prompt).toMatch(/You cannot see what is in the shopper's cart/);
    expect((await system({ cart: "2 x free stuff" })).prompt).toMatch(/You cannot see what is in the shopper's cart/);

    // Staff in the admin have no storefront cart, whatever the request says.
    const merchant = await system({
      audience: "merchant",
      admin: fakeGraphql({ shop: { name: "Shop A" } }),
      cart: [{ variantId: "101", title: "Trail Mug", quantity: 2 }],
    });
    expect(merchant.prompt).not.toContain("Trail Mug");
  });

  it("reads a cart strictly", () => {
    expect(readCart([{ variantId: "101", title: "Mug", quantity: 2 }])).toEqual([
      { variantId: "101", title: "Mug", quantity: 2 },
    ]);
    expect(readCart([])).toEqual([]);
    expect(readCart([{ variantId: "101", title: "x".repeat(500), quantity: 1 }])![0].title).toHaveLength(120);
    expect(readCart(Array.from({ length: 50 }, () => ({ variantId: "1", title: "a", quantity: 1 })))).toHaveLength(20);

    for (const bad of [
      undefined,
      null,
      "cart",
      {},
      [null],
      [{ variantId: 101, title: "Mug", quantity: 1 }],
      [{ variantId: "101; DROP", title: "Mug", quantity: 1 }],
      [{ variantId: "101", title: "Mug", quantity: 0 }],
      [{ variantId: "101", title: "Mug", quantity: 1.5 }],
      [{ variantId: "101", quantity: 1 }],
    ]) {
      expect(readCart(bad)).toBeUndefined();
    }
  });

  it("sends product cards with the variant to add, so the widget can offer Add to cart", async () => {
    const product = {
      id: "gid://shopify/Product/1",
      title: "Trail Mug",
      handle: "trail-mug",
      vendor: "",
      productType: "",
      availableForSale: true,
      onlineStoreUrl: null,
      description: "",
      featuredImage: null,
      priceRange: {
        minVariantPrice: { amount: "18.0", currencyCode: "USD" },
        maxVariantPrice: { amount: "18.0", currencyCode: "USD" },
      },
      compareAtPriceRange: { maxVariantPrice: { amount: "0.0", currencyCode: "USD" } },
      variants: { nodes: [{ id: "gid://shopify/ProductVariant/101", availableForSale: true }] },
    };
    const result = await turn(
      { storefront: fakeGraphql({ products: { nodes: [product] } }) },
      {
        provider: scriptedProvider([
          { content: null, toolCalls: [{ id: "c1", name: "get_best_sellers", arguments: "{}" }] },
          text("Try the Trail Mug."),
        ]),
      },
    );

    expect(result.cards[0]).toMatchObject({ title: "Trail Mug", variantId: "101" });
  });

  it("has a customer chat titled from its first answers, and never waits or fails for it", async () => {
    const asked: Array<{ shop: string; id: string; saved: number }> = [];
    const titleChat = (database: PrismaClient, shop: string, id: string) => {
      // Asked for once the exchange is saved, so the title is written from it.
      void database.message.count({ where: { conversationId: id } }).then((saved) => asked.push({ shop, id, saved }));
    };
    const settle = () => new Promise((done) => setTimeout(done, 20));

    const first = await turn({ visitorId: "visitor-title-0001", message: "do you sell tents?" }, { titleChat });
    await settle();
    expect(asked).toEqual([{ shop: SHOP_A, id: first.conversationId, saved: 2 }]);

    // Once: a chat that goes on is not titled again.
    for (let index = 0; index < 3; index += 1) {
      await turn(
        { visitorId: "visitor-title-0001", conversationId: first.conversationId, message: `and ${index}` },
        { titleChat },
      );
    }
    await settle();
    expect(asked.map((one) => one.saved)).toEqual([2]);

    // Never the merchant's own test chat or the store assistant's.
    asked.length = 0;
    await turn({ visitorId: "visitor-title-0002", preview: true }, { titleChat });
    await turn({ visitorId: "visitor-title-0003", audience: "merchant" }, { titleChat });
    await settle();
    expect(asked).toEqual([]);

    // One that throws costs the customer nothing: the reply is given as it was.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const answered = await turn(
      { visitorId: "visitor-title-0004" },
      {
        titleChat: () => {
          throw new Error("no titles today");
        },
      },
    );
    expect(answered.reply).toBe("Hi! How can I help?");
    expect(logged.mock.calls.flat().join(" ")).not.toMatch(/no titles today|hello/);
    logged.mockRestore();

    // A model handed in (a test's, as here) is asked for no titles unless one is asked for.
    const plain = await turn({ visitorId: "visitor-title-0005" });
    expect(plain.reply).toBe("Hi! How can I help?");
    expect(await db.conversationTitle.count()).toBe(0);
  });

  it("takes a list of products off the reply when the cards under it say the same, and keeps it in the transcript", async () => {
    const product = (number: number, title: string, amount: string) => ({
      id: `gid://shopify/Product/${number}`,
      title,
      handle: title.toLowerCase().replace(/ /g, "-"),
      vendor: "",
      productType: "",
      availableForSale: true,
      onlineStoreUrl: null,
      description: "",
      featuredImage: null,
      priceRange: {
        minVariantPrice: { amount, currencyCode: "USD" },
        maxVariantPrice: { amount, currencyCode: "USD" },
      },
      compareAtPriceRange: { maxVariantPrice: { amount: "0.0", currencyCode: "USD" } },
      variants: { nodes: [{ id: `gid://shopify/ProductVariant/${number}01`, availableForSale: true }] },
    });
    const nodes = [product(1, "Trail Mug", "18.0"), product(2, "Camp Blanket", "40.5"), product(3, "Tent Peg", "2.0")];
    const written = [
      "Here are two of our best sellers:",
      "",
      "- **Camp Blanket** — $40.50",
      "- **Trail Mug** — $18.00",
      "",
      "Would you like to know more about either of them?",
    ].join("\n");
    const ask = (reply: string, visitorId: string) =>
      turn(
        { visitorId, message: "what sells best?", storefront: fakeGraphql({ products: { nodes } }) },
        {
          provider: scriptedProvider([
            { content: null, toolCalls: [{ id: "c1", name: "get_best_sellers", arguments: "{}" }] },
            text(reply),
          ]),
        },
      );

    // A widget that named nothing it can draw: every widget draws the cards.
    const result = await ask(written, "visitor-cards-0001");
    expect(result.reply).toBe(
      "Here are two of our best sellers:\n\nWould you like to know more about either of them?",
    );
    // In the order the reply named them, so "the first one" is the same product to both.
    expect(result.cards.map((card) => card.title)).toEqual(["Camp Blanket", "Trail Mug"]);
    // The transcript keeps the reply as written: the model still knows what it named.
    const saved = await db.message.findMany({
      where: { conversationId: result.conversationId, role: "assistant" },
      select: { content: true },
    });
    expect(saved.map((message) => message.content)).toEqual([written]);

    // A line that says more than its card does keeps the list where it is.
    const more = written.replace("— $18.00", "— $18.00, the last few");
    const kept = await ask(more, "visitor-cards-0002");
    expect(kept.reply).toBe(more);
    expect(kept.cards.map((card) => card.title)).toEqual(["Trail Mug", "Camp Blanket"]);
  });

  it("runs a staff preview as a shopper but keeps it out of the conversation log", async () => {
    await saveSettings(SHOP_A, { enabled: false }, db);
    const provider = scriptedProvider([text("Preview answer.")]);

    const preview = await turn(
      { preview: true, visitorId: "preview-staff-1", message: "best sellers?" },
      { provider },
    );

    // Same tools as a real shopper: nothing merchant-only.
    const toolNames = provider.requests[0].tools.map((tool) => tool.name);
    expect(toolNames).toContain("get_best_sellers");
    expect(toolNames).not.toContain("get_top_selling_products");
    // Works even while chat is paused for real shoppers.
    expect(preview.reply).toBe("Preview answer.");
    await expectChatError(turn({ message: "hi" }), "disabled", 403);

    expect(await listConversations(db, SHOP_A, { audience: "shopper" })).toEqual([]);
    expect(await countConversationsSince(db, SHOP_A, new Date(0))).toBe(0);
    const row = await db.conversation.findUnique({ where: { id: preview.conversationId } });
    expect(row!.isPreview).toBe(true);
  });

  it("does not let a shopper pose as a preview or reach a preview conversation", async () => {
    const preview = await turn({ preview: true, visitorId: "preview-staff-1", message: "staff note" });
    const provider = scriptedProvider([text("Hello.")]);

    // A real shopper sends the same visitor id and the preview's conversation id.
    const shopper = await turn(
      { visitorId: "preview-staff-1", conversationId: preview.conversationId, message: "hi" },
      { provider },
    );

    expect(shopper.conversationId).not.toBe(preview.conversationId);
    expect(JSON.stringify(provider.requests[0].messages)).not.toContain("staff note");
    // And their conversation is logged like any other shopper's.
    const listed = await listConversations(db, SHOP_A, { audience: "shopper" });
    expect(listed.map((c) => c.id)).toEqual([shopper.conversationId]);
  });

  it("refuses shoppers when the merchant paused chat, but not the merchant", async () => {
    await saveSettings(
      SHOP_A,
      { enabled: false, instructions: "", orderLookupEnabled: false, retentionDays: 30 },
      db,
    );

    await expectChatError(turn(), "disabled", 403);
    const merchant = await turn({ audience: "merchant", admin: fakeGraphql({ shop: { name: "A" } }) });
    expect(merchant.reply).toBeTruthy();
  });

  it("reports a clear error when no model is configured", async () => {
    await expectChatError(turn({}, { provider: null }), "not_configured", 503);
  });

  it("validates the message and visitor id", async () => {
    await expectChatError(turn({ message: "   " }), "invalid_request", 400);
    await expectChatError(turn({ message: "x".repeat(2001) }), "invalid_request", 400);
    await expectChatError(turn({ message: { $ne: "" } }), "invalid_request", 400);
    await expectChatError(turn({ visitorId: "short" }), "invalid_request", 400);
    await expectChatError(turn({ visitorId: "../../etc/passwd" }), "invalid_request", 400);
  });

  it("rate limits a single address without affecting others", async () => {
    const rateLimiter = new RateLimiter();
    const now = () => new Date("2026-11-18T12:00:00Z");
    const fromIp = (ip: string) => turn({ ip }, { rateLimiter, now });

    for (let i = 0; i < 12; i += 1) await fromIp("203.0.113.7");

    await expectChatError(fromIp("203.0.113.7"), "rate_limited", 429);
    expect((await fromIp("198.51.100.4")).reply).toBeTruthy();
  });

  it("stops one address long before it can use up the shop's hourly budget", async () => {
    const rateLimiter = new RateLimiter();
    let clock = Date.parse("2026-11-18T12:00:00Z");
    const now = () => new Date(clock);
    const abuser = () => turn({ ip: "203.0.113.7" }, { rateLimiter, now });

    let accepted = 0;
    // 12 a minute for an hour would be 720 turns without an hourly limit.
    for (let minute = 0; minute < 59; minute += 1) {
      for (let i = 0; i < 12; i += 1) {
        await abuser().then(
          () => (accepted += 1),
          () => undefined,
        );
      }
      clock += 60_000;
    }

    expect(accepted).toBe(60);
    // Everyone else can still chat: the shop-wide bucket was barely touched.
    for (let i = 0; i < 100; i += 1) {
      const other = await turn({ ip: `198.51.100.${i}` }, { rateLimiter, now });
      expect(other.reply).toBeTruthy();
    }
  });

  it("groups IPv6 addresses in one /64 under a single limit", async () => {
    const rateLimiter = new RateLimiter();
    const now = () => new Date("2026-11-18T12:00:00Z");
    for (let i = 0; i < 12; i += 1) {
      await turn({ ip: `2001:db8:1:2::${i.toString(16)}` }, { rateLimiter, now });
    }

    await expectChatError(
      turn({ ip: "2001:db8:1:2:ffff:ffff:ffff:ffff" }, { rateLimiter, now }),
      "rate_limited",
      429,
    );
    expect((await turn({ ip: "2001:db8:1:3::1" }, { rateLimiter, now })).reply).toBeTruthy();
  });

  it("enforces a daily cap per shop", async () => {
    process.env.CHAT_LIMIT_PER_SHOP_PER_DAY = "3";
    try {
      const rateLimiter = new RateLimiter();
      const now = () => new Date("2026-11-18T12:00:00Z");
      for (let i = 0; i < 3; i += 1) await turn({ ip: `198.51.100.${i}` }, { rateLimiter, now });

      await expectChatError(turn({ ip: "198.51.100.50" }, { rateLimiter, now }), "rate_limited", 429);
      // Another shop has its own cap.
      expect((await turn({ shop: SHOP_B, ip: "198.51.100.51" }, { rateLimiter, now })).reply).toBeTruthy();
    } finally {
      delete process.env.CHAT_LIMIT_PER_SHOP_PER_DAY;
    }
  });

  it("stops all chat once the daily token budget is spent, and resumes the next day", async () => {
    process.env.LLM_DAILY_TOKEN_BUDGET = "1000";
    try {
      const tokenBudget = new DailyBudget();
      const costly = () =>
        scriptedProvider([{ ...text("ok"), usage: { inputTokens: 700, outputTokens: 100 } }]);
      const day1 = () => new Date("2026-11-18T12:00:00Z");

      await turn({}, { tokenBudget, provider: costly(), now: day1 });
      await turn({ shop: SHOP_B }, { tokenBudget, provider: costly(), now: day1 });

      // 1,600 tokens used against a 1,000 budget: refused for every shop.
      await expectChatError(turn({}, { tokenBudget, now: day1 }), "over_capacity", 503);
      await expectChatError(turn({ shop: SHOP_B }, { tokenBudget, now: day1 }), "over_capacity", 503);

      const day2 = () => new Date("2026-11-19T00:00:01Z");
      expect((await turn({}, { tokenBudget, now: day2 })).reply).toBeTruthy();
    } finally {
      delete process.env.LLM_DAILY_TOKEN_BUDGET;
    }
  });

  it("gives shopper tools no Admin API client unless order lookup is on", async () => {
    const seen: Array<{ admin: boolean; storefront: boolean }> = [];
    const probe = defineTool({
      name: "probe",
      description: "records which API clients a shopper tool can reach",
      audiences: ["shopper", "merchant"],
      schema: z.object({}),
      async run(_args, context) {
        seen.push({ admin: Boolean(context.admin), storefront: Boolean(context.storefront) });
        return { output: {} };
      },
    });
    const callProbe = () =>
      scriptedProvider([
        { content: null, toolCalls: [{ id: "c1", name: "probe", arguments: "{}" }] },
        text("done"),
      ]);
    const admin = () => fakeGraphql({ shop: { name: "Shop A" } });

    await turn({ admin: admin() }, { provider: callProbe(), tools: [probe] });
    expect(seen.at(-1)).toEqual({ admin: false, storefront: true });

    await saveSettings(
      SHOP_A,
      { enabled: true, instructions: "", orderLookupEnabled: true, retentionDays: 30 },
      db,
    );
    await turn({ admin: admin() }, { provider: callProbe(), tools: [probe] });
    expect(seen.at(-1)).toEqual({ admin: true, storefront: true });

    await turn(
      { audience: "merchant", admin: admin(), storefront: undefined },
      { provider: callProbe(), tools: [probe] },
    );
    expect(seen.at(-1)).toEqual({ admin: true, storefront: false });
  });

  it("masks email addresses before a transcript is stored", async () => {
    const provider = scriptedProvider([text("Thanks, I found the order for jane.doe@example.com.")]);
    const result = await turn(
      { message: "My order is #1001 and my email is Jane.Doe@Example.com" },
      { provider },
    );

    // The model needs the address for this turn...
    expect(JSON.stringify(provider.requests[0].messages)).toContain("Jane.Doe@Example.com");
    // ...but it is never written to the database.
    const stored = await db.message.findMany({ where: { conversationId: result.conversationId } });
    expect(stored.map((m) => m.content)).toEqual([
      "My order is #1001 and my email is [email removed]",
      "Thanks, I found the order for [email removed].",
    ]);
    expect(maskForStorage("a@b.co, c.d+tag@sub.example.org!")).toBe(
      "[email removed], [email removed]!",
    );
  });

  it("abandons a turn whose deadline has passed", async () => {
    const original = AbortSignal.timeout;
    AbortSignal.timeout = () => AbortSignal.abort();
    try {
      const provider = scriptedProvider([text("too late")]);
      await expectChatError(turn({}, { provider }), "assistant_failed", 502);
      expect(provider.requests).toHaveLength(0);
    } finally {
      AbortSignal.timeout = original;
    }
  });

  it("stores nothing when the model call fails", async () => {
    const failing = {
      name: "failing",
      complete: async () => {
        throw new Error("upstream 500 with key fake-key-value");
      },
    };

    const error = await turn({}, { provider: failing }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ChatError);
    expect((error as ChatError).code).toBe("assistant_failed");
    expect((error as ChatError).message).not.toContain("fake-key-value");
    expect(await db.message.count()).toBe(0);
  });

  it("records the logged-in customer for later redaction", async () => {
    const result = await turn({ customerId: "777" });
    const row = await db.conversation.findUnique({ where: { id: result.conversationId } });
    expect(row!.customerId).toBe("777");
  });
});

describe("data lifecycle", () => {
  it("purges conversations past the retention period for one shop only", async () => {
    const old = new Date("2026-09-01T00:00:00Z");
    const recent = new Date("2026-11-17T00:00:00Z");
    const make = (shop: string, updatedAt: Date) =>
      db.conversation.create({
        data: {
          shop,
          audience: "shopper",
          visitorId: VISITOR,
          updatedAt,
          messages: { create: [{ role: "user", content: "hi" }] },
        },
      });
    await make(SHOP_A, old);
    await make(SHOP_A, recent);
    await make(SHOP_B, old);

    const removed = await purgeExpiredConversations(db, SHOP_A, 30, new Date("2026-11-18T00:00:00Z"));

    expect(removed).toBe(1);
    expect(await db.conversation.count({ where: { shop: SHOP_A } })).toBe(1);
    expect(await db.conversation.count({ where: { shop: SHOP_B } })).toBe(1);
    // Messages go with their conversation.
    expect(await db.message.count()).toBe(2);
  });

  it("the scheduled sweep applies each shop's own retention period", async () => {
    const tenDaysAgo = new Date("2026-11-08T00:00:00Z");
    const make = (shop: string) =>
      db.conversation.create({
        data: { shop, audience: "shopper", visitorId: VISITOR, updatedAt: tenDaysAgo },
      });
    await saveSettings(SHOP_A, { enabled: true, instructions: "", orderLookupEnabled: false, retentionDays: 7 }, db);
    await make(SHOP_A); // 7-day retention: expired
    await make(SHOP_B); // no settings, default 30 days: kept

    const removed = await purgeAllExpiredConversations(db, 30, new Date("2026-11-18T00:00:00Z"));

    expect(removed).toBe(1);
    expect(await db.conversation.count({ where: { shop: SHOP_A } })).toBe(0);
    expect(await db.conversation.count({ where: { shop: SHOP_B } })).toBe(1);
  });

  it("message history cannot be read with another shop's name", async () => {
    const result = await turn({ message: "private" });

    expect(await recentMessages(db, SHOP_A, result.conversationId, 20)).toHaveLength(2);
    expect(await recentMessages(db, SHOP_B, result.conversationId, 20)).toEqual([]);
  });

  it("customers/redact removes only that customer's conversations in that shop", async () => {
    await turn({ customerId: "777", message: "mine" });
    await turn({ customerId: "888", visitorId: "visitor-0002", message: "someone else" });
    await turn({ shop: SHOP_B, customerId: "777", message: "same id, other shop" });

    const removed = await deleteCustomerConversations(db, SHOP_A, "777");

    expect(removed).toBe(1);
    expect(await db.conversation.count({ where: { shop: SHOP_A } })).toBe(1);
    expect(await db.conversation.count({ where: { shop: SHOP_B } })).toBe(1);
  });

  it("shop/redact removes everything for the shop and nothing else", async () => {
    await saveSettings(SHOP_A, { enabled: true, instructions: "x", orderLookupEnabled: false, retentionDays: 10 }, db);
    await turn({ message: "a" });
    await turn({ shop: SHOP_B, message: "b" });

    await deleteShopData(db, SHOP_A);

    expect(await db.conversation.count({ where: { shop: SHOP_A } })).toBe(0);
    expect((await getSettings(SHOP_A, db)).retentionDays).toBe(30);
    expect(await db.conversation.count({ where: { shop: SHOP_B } })).toBe(1);
  });
});

describe("settings", () => {
  it("returns defaults for a shop with no saved settings", async () => {
    expect(await getSettings("new-shop.myshopify.com", db)).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS).toMatchObject({
      enabled: true,
      orderLookupEnabled: false,
      retentionDays: 30,
      // Named, and with a welcome, before the merchant has written either.
      assistantName: "Ava",
      greeting: "Hi there! 👋 Welcome! How can I help you today?",
      businessDescription: "",
    });
    expect(DEFAULT_SETTINGS).not.toHaveProperty("tone");
  });

  it("goes back to the default name and welcome when the merchant clears them", async () => {
    await saveSettings(SHOP_A, { assistantName: "Mia", greeting: "Hello from Alpine!" }, db);
    expect(await getSettings(SHOP_A, db)).toMatchObject({ assistantName: "Mia", greeting: "Hello from Alpine!" });

    await saveSettings(SHOP_A, { assistantName: "  ", greeting: "" }, db);
    expect(await getSettings(SHOP_A, db)).toMatchObject({
      assistantName: DEFAULT_SETTINGS.assistantName,
      greeting: DEFAULT_SETTINGS.greeting,
    });
  });

  it("has the same default name and welcome in the app and in the widget", () => {
    const widget = readFileSync("extensions/chat-widget/assets/shopi-assist.js", "utf8");
    for (const value of [DEFAULT_SETTINGS.assistantName, DEFAULT_SETTINGS.greeting]) {
      expect(widget).toContain(JSON.stringify(value));
    }
    // Neither is a theme editor setting any more: the app is where they are changed.
    const block = readFileSync("extensions/chat-widget/blocks/shopi-assist-chat.liquid", "utf8");
    expect(block).not.toMatch(/"id": "(title|greeting)"/);
  });

  it("saves one setup step without touching the others", async () => {
    await saveSettings(SHOP_A, { businessDescription: "We sell snowboards." }, db);
    await saveSettings(SHOP_A, { returnPolicy: "30 days.", shippingInfo: "" }, db);
    await saveSettings(SHOP_A, { assistantName: "  Mia  " }, db);

    expect(await getSettings(SHOP_A, db)).toMatchObject({
      businessDescription: "We sell snowboards.",
      returnPolicy: "30 days.",
      assistantName: "Mia",
      enabled: true,
      retentionDays: 30,
    });
    // Another shop is unaffected.
    expect((await getSettings(SHOP_B, db)).businessDescription).toBe("");
  });

  it("rejects over-long answers, and has no tone to set", async () => {
    const result = await saveSettings(
      SHOP_A,
      { tone: "sarcastic", assistantName: "x".repeat(41), faq: "y".repeat(3001) },
      db,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.errors).sort()).toEqual(["assistantName", "faq"]);
    }
    // A tone sent anyway is not a setting: it is dropped, not stored.
    const saved = await saveSettings(SHOP_A, { tone: "sarcastic" }, db);
    expect(saved.ok && "tone" in saved.settings).toBe(false);
  });

  it("reads only the fields a page is allowed to change", () => {
    const form = new FormData();
    form.set("businessDescription", "Snowboards");
    form.set("retentionDays", "1");
    form.set("enabled", "on");
    form.set("shop", "victim.myshopify.com");

    expect(settingsFromForm(form, ["businessDescription"])).toEqual({
      businessDescription: "Snowboards",
    });
    expect(settingsFromForm(form, ["enabled", "orderLookupEnabled", "retentionDays"])).toEqual({
      enabled: true,
      orderLookupEnabled: false,
      retentionDays: 1,
    });
  });

  it("saving one part of Settings, or one tour step, leaves the other parts alone", async () => {
    await saveSettings(
      SHOP_A,
      { orderCompany: "required", assistantName: "Mia", topics: { warranty: "1y" } },
      db,
    );

    // The tour's policies step submits nothing about the assistant or orders.
    const step = settingsFromForm(new FormData(), fieldsOf(["policies"]));
    expect(Object.keys(step)).not.toContain("orderCompany");
    expect(Object.keys(step)).not.toContain("topics");
    await saveSettings(SHOP_A, step, db);
    expect(await getSettings(SHOP_A, db)).toMatchObject({
      orderCompany: "required",
      assistantName: "Mia",
      topics: { warranty: "1y" },
    });
  });

  it("tracks the setup tour and reports progress from what is actually saved", async () => {
    expect(await getSetupState(SHOP_A, db)).toEqual({ started: false, completed: false });

    await markSetupStarted(SHOP_A, db);
    expect(await getSetupState(SHOP_A, db)).toEqual({ started: true, completed: false });
    // Opening the tour fills nothing in.
    expect(setupProgress(await getSettings(SHOP_A, db))).toEqual({
      policies: false,
      details: false,
    });

    await saveSettings(SHOP_A, { returnWindow: "30" }, db);
    await markSetupCompleted(SHOP_A, db);
    expect(await getSetupState(SHOP_A, db)).toEqual({ started: true, completed: true });
    expect(setupProgress(await getSettings(SHOP_A, db))).toMatchObject({
      policies: true,
      details: false,
    });
    // Starting the tour never wiped the saved pick.
    expect((await getSettings(SHOP_A, db)).returnWindow).toBe("30");
  });

  it("turns dropdown picks into plain sentences and says nothing for unset ones", async () => {
    expect(describeQuickPolicies(DEFAULT_SETTINGS)).toBe("");

    await saveSettings(
      SHOP_A,
      {
        returnWindow: "30",
        returnShipping: "free",
        processingTime: "same_day",
        deliveryTime: "5_8",
        shipsTo: "domestic",
      },
      db,
    );
    expect(describeQuickPolicies(await getSettings(SHOP_A, db)).split("\n")).toEqual([
      "Returns: accepted within 30 days of delivery.",
      "Return shipping: free for the customer.",
    ]);
    // Everything about delivery is read from Shopify; the picks are only the fallback.
    expect(describeShippingPicks(await getSettings(SHOP_A, db))).toEqual({
      area: "Shipping area: the store's home country only. No international shipping.",
      dispatch: "Dispatch: orders usually ship the same business day.",
      deliveryTime: "Delivery: usually 5 to 8 business days after the order ships.",
    });

    // "No returns" drops the return-shipping line, which would contradict it.
    await saveSettings(SHOP_A, { returnWindow: "none" }, db);
    const noReturns = describeQuickPolicies(await getSettings(SHOP_A, db));
    expect(noReturns).toContain("does not accept returns");
    expect(noReturns).not.toContain("Return shipping");
  });

  it("rejects a dropdown value that is not one of the choices", async () => {
    const result = await saveSettings(SHOP_A, { returnWindow: "soon", shipsTo: "mars" }, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(Object.keys(result.errors).sort()).toEqual(["returnWindow", "shipsTo"]);
  });

  it("takes a return window of the merchant's own: any whole number of days up to a year", async () => {
    for (const days of ["1", "45", "100", "365"]) {
      expect(await saveSettings(SHOP_A, { returnWindow: days }, db), days).toMatchObject({ ok: true });
      expect((await getSettings(SHOP_A, db)).returnWindow).toBe(days);
    }
    expect(describeQuickPolicies({ ...(await getSettings(SHOP_A, db)), returnWindow: "45" })).toContain(
      "Returns: accepted within 45 days of delivery.",
    );
    expect(describeQuickPolicies({ ...(await getSettings(SHOP_A, db)), returnWindow: "1" })).toContain(
      "Returns: accepted within 1 day of delivery.",
    );

    for (const odd of ["0", "366", "045", "4.5", "-3", "30 days", " 30", "1e2"]) {
      const result = await saveSettings(SHOP_A, { returnWindow: odd }, db);
      expect(result.ok, odd).toBe(false);
      if (!result.ok) expect(result.errors.returnWindow).toBe("Enter a number of days from 1 to 365.");
    }
    // The last good one is what is kept.
    expect((await getSettings(SHOP_A, db)).returnWindow).toBe("365");
  });

  it("rejects out-of-range values with a message per field", async () => {
    const result = await saveSettings(
      SHOP_A,
      { enabled: true, instructions: "x".repeat(2001), orderLookupEnabled: false, retentionDays: 0 },
      db,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.retentionDays).toMatch(/at least 1 day/);
      expect(result.errors.instructions).toMatch(/2,000/);
    }
    expect(await db.shopSettings.count()).toBe(0);
  });
});
