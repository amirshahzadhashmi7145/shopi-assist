import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  GRANT_LIFETIME_MS,
  readGrant,
  signGrant,
  type OrderActionGrant,
} from "../app/assistant/action-grant.server";
import {
  blocker,
  handleOrderAction,
  type ActionOrder,
  type OrderActionDeps,
} from "../app/assistant/order-actions.server";
import { OrderError } from "../app/assistant/orders.server";
import { RateLimiter } from "../app/assistant/rate-limit";
import { saveSettings } from "../app/assistant/settings.server";
import { createConversation, recentMessages } from "../app/assistant/store.server";
import { allTools } from "../app/assistant/tools";
import { executeToolCall, toolsFor } from "../app/assistant/tools/registry";
import type { ClientAction, GraphqlFn } from "../app/assistant/types";
import { createTestDb } from "./helpers/db";
import { toolContext } from "./helpers/fakes";

const SHOP = "shop-a.myshopify.com";
const SECRET = "test-signing-secret";
const NOW = new Date("2026-11-20T12:00:00Z");
const ORDER_ID = "gid://shopify/Order/1005";

type Variables = Record<string, unknown> | undefined;
type Handler = (variables: Variables) => unknown;

/** A GraphQL function that answers by operation name and records every call. */
function routedGraphql(handlers: Record<string, Handler>) {
  const calls: Array<{ operation: string; variables: Variables }> = [];
  const fn = (async (query: string, variables?: Record<string, unknown>) => {
    const operation = /(?:query|mutation)\s+(\w+)/.exec(query)![1];
    calls.push({ operation, variables });
    const handler = handlers[operation];
    if (!handler) throw new Error(`unexpected operation ${operation}`);
    return handler(variables);
  }) as GraphqlFn & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

const usd = (amount: string) => ({ amount, currencyCode: "USD" });
const set = (amount: string) => ({ presentmentMoney: usd(amount) });

/** An unpaid, unshipped pay-on-delivery order of two mugs and a blanket. */
const shopifyOrder = (overrides: Record<string, unknown> = {}) => ({
  id: ORDER_ID,
  name: "#1005",
  note: null,
  cancelledAt: null,
  closed: false,
  displayFulfillmentStatus: "UNFULFILLED",
  displayFinancialStatus: "PENDING",
  fulfillments: [],
  totalReceivedSet: set("0.0"),
  currentTotalPriceSet: set("125.0"),
  shippingAddress: { countryCodeV2: "US" },
  lineItems: {
    nodes: [
      {
        title: "Trail Mug",
        variantTitle: "Default Title",
        currentQuantity: 2,
        variant: { id: "gid://shopify/ProductVariant/101" },
        discountedUnitPriceSet: set("18.0"),
      },
      {
        title: "Camp Blanket",
        variantTitle: "Large",
        currentQuantity: 1,
        variant: { id: "gid://shopify/ProductVariant/103" },
        discountedUnitPriceSet: set("89.0"),
      },
    ],
  },
  ...overrides,
});

const adminApi = (order: Record<string, unknown> = shopifyOrder(), overrides: Record<string, Handler> = {}) =>
  routedGraphql({
    ShopiAssistOrderForAction: () => ({ order }),
    ShopiAssistOrderCancel: () => ({
      orderCancel: { job: { id: "gid://shopify/Job/1" }, orderCancelUserErrors: [], userErrors: [] },
    }),
    ShopiAssistOrderUpdate: () => ({ orderUpdate: { order: { id: ORDER_ID }, userErrors: [] } }),
    ShopiAssistOrderTagsAdd: () => ({ tagsAdd: { userErrors: [] } }),
    ShopiAssistOrderEditBegin: () => ({
      orderEditBegin: {
        calculatedOrder: {
          id: "gid://shopify/CalculatedOrder/1",
          lineItems: {
            nodes: [
              { id: "gid://shopify/CalculatedLineItem/1", quantity: 2, variant: { id: "gid://shopify/ProductVariant/101" } },
              { id: "gid://shopify/CalculatedLineItem/2", quantity: 1, variant: { id: "gid://shopify/ProductVariant/103" } },
            ],
          },
        },
        userErrors: [],
      },
    }),
    ShopiAssistOrderEditSetQuantity: () => ({ orderEditSetQuantity: { calculatedOrder: { id: "x" }, userErrors: [] } }),
    ShopiAssistOrderEditAddVariant: () => ({ orderEditAddVariant: { calculatedOrder: { id: "x" }, userErrors: [] } }),
    ShopiAssistOrderEditCommit: () => ({
      orderEditCommit: { order: { name: "#1005", currentTotalPriceSet: set("161.0") }, userErrors: [] },
    }),
    ...overrides,
  });

const grant = (overrides: Partial<OrderActionGrant> = {}): OrderActionGrant => ({
  shop: SHOP,
  orderId: ORDER_ID,
  orderName: "#1005",
  kind: "cancel",
  exp: NOW.getTime() + GRANT_LIFETIME_MS,
  ...overrides,
});

let db: PrismaClient;
let cleanup: () => Promise<void>;
let deps: Partial<OrderActionDeps>;

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
});
afterAll(async () => {
  await cleanup();
});
beforeEach(async () => {
  await db.conversation.deleteMany();
  await db.chatReturn.deleteMany();
  await db.shopSettings.deleteMany();
  await saveSettings(
    SHOP,
    { allowOrderCancel: true, allowAddressChange: true, allowOrderEdit: true },
    db,
  );
  deps = { db, rateLimiter: new RateLimiter(), secret: SECRET, now: () => NOW };
});

const act = (
  body: Record<string, unknown>,
  admin = adminApi(),
  given: OrderActionGrant | string = grant({ kind: body.step as OrderActionGrant["kind"] }),
) => ({
  admin,
  result: handleOrderAction(
    {
      shop: SHOP,
      body: { ...body, token: typeof given === "string" ? given : signGrant(given, SECRET) },
      ip: "203.0.113.7",
      admin,
    },
    deps,
  ),
});

const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(OrderError);
  return error as OrderError;
};

const operations = (admin: ReturnType<typeof adminApi>) => admin.calls.map((call) => call.operation);

describe("grants", () => {
  const expected = { shop: SHOP, secret: SECRET, now: NOW.getTime() };

  it("round-trips a grant signed by this app", () => {
    const token = signGrant(grant({ reason: "Changed my mind" }), SECRET);
    expect(readGrant(token, expected)).toMatchObject({
      orderId: ORDER_ID,
      kind: "cancel",
      reason: "Changed my mind",
    });
  });

  it("refuses anything altered, forged, for another shop, or out of date", () => {
    const token = signGrant(grant(), SECRET);
    const [body, mac] = token.split(".");

    // The browser swaps in another order and keeps the old signature.
    const otherOrder = Buffer.from(
      JSON.stringify({ ...grant(), orderId: "gid://shopify/Order/1" }),
    ).toString("base64url");
    expect(readGrant(`${otherOrder}.${mac}`, expected)).toBeNull();

    expect(readGrant(signGrant(grant(), "another-secret"), expected)).toBeNull();
    expect(readGrant(token, { ...expected, shop: "shop-b.myshopify.com" })).toBeNull();
    expect(readGrant(token, { ...expected, now: NOW.getTime() + GRANT_LIFETIME_MS + 1 })).toBeNull();

    for (const bad of [undefined, 42, "", "nonsense", `${body}.`, `${body}.${mac}.extra`, "a".repeat(9000)]) {
      expect(readGrant(bad, expected)).toBeNull();
    }
  });
});

describe("whether an order can still be changed", () => {
  const order = (overrides: Partial<ActionOrder> = {}): ActionOrder => ({
    id: ORDER_ID,
    name: "#1005",
    note: "",
    cancelled: false,
    closed: false,
    fulfillmentStatus: "UNFULFILLED",
    hasFulfillments: false,
    nothingPaid: true,
    countryCode: "US",
    total: usd("125.0"),
    lines: [],
    ...overrides,
  });

  it("allows an order nothing has shipped from", () => {
    expect(blocker(order())).toBeNull();
    // Whether it has been paid is a separate matter.
    expect(blocker(order({ nothingPaid: false }))).toBeNull();
  });

  it("refuses once shipping has started in any way", () => {
    for (const fulfillmentStatus of [
      "FULFILLED",
      "PARTIALLY_FULFILLED",
      "IN_PROGRESS",
      "ON_HOLD",
      "SCHEDULED",
      "PENDING_FULFILLMENT",
      "OPEN",
      "RESTOCKED",
    ]) {
      expect(blocker(order({ fulfillmentStatus }))).toBe("shipping_started");
    }
    // A fulfilment exists even though the summary status has not caught up.
    expect(blocker(order({ hasFulfillments: true }))).toBe("shipping_started");
  });

  it("refuses a cancelled or closed order", () => {
    expect(blocker(order({ cancelled: true }))).toBe("cancelled");
    expect(blocker(order({ closed: true }))).toBe("closed");
  });
});

describe("cancelling", () => {
  it("cancels an unpaid, unshipped order when the shopper confirms", async () => {
    const conversation = await createConversation(db, {
      shop: SHOP,
      audience: "shopper",
      visitorId: "visitor-0001",
    });
    const { result, admin } = act(
      { step: "cancel" },
      adminApi(),
      grant({ reason: "Ordered the wrong size", conversationId: conversation.id }),
    );

    expect(await result).toEqual({
      ok: true,
      step: "cancel",
      order: { name: "#1005" },
      message: "Order #1005 is cancelled. Nothing had been charged for it.",
    });
    expect(operations(admin)).toEqual([
      "ShopiAssistOrderForAction",
      "ShopiAssistOrderCancel",
      "ShopiAssistOrderTagsAdd",
    ]);
    expect(admin.calls[1].variables).toEqual({
      orderId: ORDER_ID,
      staffNote: "Cancelled by the customer in the Shopi Assist chat. Reason: Ordered the wrong size",
    });
    expect(admin.calls[2].variables).toEqual({ id: ORDER_ID, tags: ["cancelled-in-chat"] });

    // The chat is told, so the assistant knows the order is gone.
    expect(await recentMessages(db, SHOP, conversation.id, 10)).toEqual([
      { role: "user", content: "(I confirmed cancelling the order with the button.)" },
      { role: "assistant", content: "Order #1005 is cancelled. Nothing had been charged for it." },
    ]);
  });

  it("refuses when the order started shipping after the card was shown", async () => {
    for (const order of [
      shopifyOrder({ displayFulfillmentStatus: "FULFILLED", fulfillments: [{ status: "SUCCESS" }] }),
      shopifyOrder({ displayFulfillmentStatus: "IN_PROGRESS" }),
      shopifyOrder({ displayFulfillmentStatus: "PARTIALLY_FULFILLED", fulfillments: [{ status: "SUCCESS" }] }),
    ]) {
      const { result, admin } = act({ step: "cancel" }, adminApi(order));
      const error = await failure(result);
      expect(error.code).toBe("unavailable");
      expect(error.message).toMatch(/already being prepared or has shipped/);
      expect(operations(admin)).toEqual(["ShopiAssistOrderForAction"]);
    }
  });

  it("never cancels an order that has been paid", async () => {
    const paid = shopifyOrder({ displayFinancialStatus: "PAID", totalReceivedSet: set("125.0") });
    const { result, admin } = act({ step: "cancel" }, adminApi(paid));
    const error = await failure(result);

    expect(error.code).toBe("unavailable");
    expect(error.message).toMatch(/store needs to cancel and refund/);
    expect(operations(admin)).not.toContain("ShopiAssistOrderCancel");

    // Authorised but not captured is money held, so it counts as paid too.
    const authorised = shopifyOrder({ displayFinancialStatus: "AUTHORIZED" });
    await failure(act({ step: "cancel" }, adminApi(authorised)).result);
  });

  it("passes a paid order's cancellation to the store as a tagged request", async () => {
    const paid = shopifyOrder({
      displayFinancialStatus: "PAID",
      totalReceivedSet: set("125.0"),
      note: "Leave at the door",
    });
    const { result, admin } = act(
      { step: "cancel_request" },
      adminApi(paid),
      grant({ kind: "cancel_request", reason: "Found it cheaper" }),
    );

    expect((await result).message).toMatch(/request to cancel order #1005 has been sent to the store/);
    expect(operations(admin)).toEqual([
      "ShopiAssistOrderForAction",
      "ShopiAssistOrderUpdate",
      "ShopiAssistOrderTagsAdd",
    ]);
    // The store's own note is kept; the request is added under it.
    expect(admin.calls[1].variables).toEqual({
      input: {
        id: ORDER_ID,
        note: "Leave at the door\nCancellation requested by the customer in the Shopi Assist chat on 2026-11-20. Reason: Found it cheaper",
      },
    });
    expect(admin.calls[2].variables).toEqual({ id: ORDER_ID, tags: ["cancellation-requested"] });
    expect(operations(admin)).not.toContain("ShopiAssistOrderCancel");
  });

  it("says so when the order was already cancelled", async () => {
    const error = await failure(
      act({ step: "cancel" }, adminApi(shopifyOrder({ cancelledAt: "2026-11-20T10:00:00Z" }))).result,
    );
    expect(error.message).toBe("Order #1005 has already been cancelled.");
  });
});

describe("a new delivery address", () => {
  const address = {
    contact: { firstName: "Ada", lastName: "Lovelace", phone: "+1 202 555 0143", email: "" },
    address: {
      address1: "350 Fifth Avenue",
      address2: "",
      city: "New York",
      province: "New York",
      zip: "10118",
      countryCode: "US",
    },
  };
  const addressGrant = grant({ kind: "address", countryCode: "US" });

  it("updates an unshipped order's address and tags it for the merchant", async () => {
    const { result, admin } = act({ step: "address", ...address }, adminApi(), addressGrant);

    expect((await result).message).toBe("The delivery address for order #1005 is updated.");
    expect(admin.calls[1]).toEqual({
      operation: "ShopiAssistOrderUpdate",
      variables: {
        input: {
          id: ORDER_ID,
          shippingAddress: {
            firstName: "Ada",
            lastName: "Lovelace",
            company: null,
            address1: "350 Fifth Avenue",
            address2: null,
            city: "New York",
            zip: "10118",
            countryCode: "US",
            phone: "+12025550143",
            province: "New York",
          },
        },
      },
    });
    expect(admin.calls[2].variables).toEqual({ id: ORDER_ID, tags: ["address-changed-in-chat"] });
  });

  it("works for a paid order too, since no money moves", async () => {
    const paid = shopifyOrder({ displayFinancialStatus: "PAID", totalReceivedSet: set("125.0") });
    const { result } = act({ step: "address", ...address }, adminApi(paid), addressGrant);
    expect((await result).ok).toBe(true);
  });

  it("keeps the order in the same country", async () => {
    const abroad = { ...address, address: { ...address.address, countryCode: "CA" } };
    const { result, admin } = act({ step: "address", ...abroad }, adminApi(), addressGrant);
    const error = await failure(result);

    expect(error.code).toBe("invalid_order");
    expect(error.extra.fields!.countryCode).toMatch(/country can't be changed here/);
    expect(operations(admin)).not.toContain("ShopiAssistOrderUpdate");
  });

  it("names the fields that need fixing, ours and Shopify's", async () => {
    const blank = { ...address, contact: { ...address.contact, lastName: "" } };
    const ours = await failure(act({ step: "address", ...blank }, adminApi(), addressGrant).result);
    expect(ours.extra.fields).toEqual({ lastName: "Enter your last name." });

    const admin = adminApi(shopifyOrder(), {
      ShopiAssistOrderUpdate: () => ({
        orderUpdate: {
          order: null,
          userErrors: [{ field: ["input", "shippingAddress", "zip"], message: "Zip is not valid for New York" }],
        },
      }),
    });
    const theirs = await failure(act({ step: "address", ...address }, admin, addressGrant).result);
    expect(theirs.extra.fields).toEqual({ zip: "Zip is not valid for New York" });
    expect(operations(admin)).not.toContain("ShopiAssistOrderTagsAdd");
  });

  it("refuses once the order has shipped", async () => {
    const shipped = shopifyOrder({ displayFulfillmentStatus: "FULFILLED", fulfillments: [{ status: "SUCCESS" }] });
    const error = await failure(act({ step: "address", ...address }, adminApi(shipped), addressGrant).result);
    expect(error.code).toBe("unavailable");
  });
});

describe("changing the items", () => {
  const editGrant = (changes: OrderActionGrant["changes"]) => grant({ kind: "edit", changes });

  it("sets quantities, adds new items and saves the edit", async () => {
    const { result, admin } = act(
      { step: "edit" },
      adminApi(),
      editGrant([
        { variantId: "101", quantity: 3 },
        { variantId: "103", quantity: 0 },
        { variantId: "202", quantity: 1 },
      ]),
    );

    expect((await result).message).toBe(
      "Order #1005 is updated. The new total is $161.00, to be paid on delivery.",
    );
    expect(operations(admin)).toEqual([
      "ShopiAssistOrderForAction",
      "ShopiAssistOrderEditBegin",
      "ShopiAssistOrderEditSetQuantity",
      "ShopiAssistOrderEditSetQuantity",
      "ShopiAssistOrderEditAddVariant",
      "ShopiAssistOrderEditCommit",
      "ShopiAssistOrderTagsAdd",
    ]);
    expect(admin.calls[2].variables).toEqual({
      id: "gid://shopify/CalculatedOrder/1",
      lineItemId: "gid://shopify/CalculatedLineItem/1",
      quantity: 3,
    });
    expect(admin.calls[3].variables).toMatchObject({ lineItemId: "gid://shopify/CalculatedLineItem/2", quantity: 0 });
    expect(admin.calls[4].variables).toEqual({
      id: "gid://shopify/CalculatedOrder/1",
      variantId: "gid://shopify/ProductVariant/202",
      quantity: 1,
    });
    expect(admin.calls[6].variables).toEqual({ id: ORDER_ID, tags: ["changed-in-chat"] });
  });

  it("changes nothing twice: quantities are what the order should end up with", async () => {
    // The order already holds two mugs; asking for two again touches no line.
    const { result, admin } = act({ step: "edit" }, adminApi(), editGrant([{ variantId: "101", quantity: 2 }]));
    await result;
    expect(operations(admin)).not.toContain("ShopiAssistOrderEditSetQuantity");
    expect(operations(admin)).not.toContain("ShopiAssistOrderEditAddVariant");
  });

  it("never re-prices an order that has been paid", async () => {
    const paid = shopifyOrder({ displayFinancialStatus: "PAID", totalReceivedSet: set("125.0") });
    const { result, admin } = act({ step: "edit" }, adminApi(paid), editGrant([{ variantId: "101", quantity: 1 }]));
    const error = await failure(result);

    expect(error.message).toMatch(/has been paid, so its items can't be changed here/);
    expect(operations(admin)).toEqual(["ShopiAssistOrderForAction"]);
  });

  it("saves nothing when Shopify refuses a line", async () => {
    const admin = adminApi(shopifyOrder(), {
      ShopiAssistOrderEditAddVariant: () => ({
        orderEditAddVariant: { calculatedOrder: null, userErrors: [{ field: null, message: "Out of stock" }] },
      }),
    });
    const error = await failure(act({ step: "edit" }, admin, editGrant([{ variantId: "202", quantity: 1 }])).result);

    expect(error.code).toBe("order_failed");
    expect(error.message).toMatch(/Nothing was changed/);
    expect(operations(admin)).not.toContain("ShopiAssistOrderEditCommit");
  });
});

describe("a cancellation made to change the address", () => {
  beforeEach(async () => {
    // The store has cancellations off and the address change set to "order again".
    await saveSettings(SHOP, { allowOrderCancel: false, allowAddressChange: true, addressChangeMode: "reorder" }, db);
  });
  const reorderGrant = (overrides: Partial<OrderActionGrant> = {}) =>
    grant({ kind: "cancel", reorder: true, reason: "Wants it delivered to a different address", ...overrides });

  it("cancels an unpaid order and hands back what it held, to be ordered again", async () => {
    const { result, admin } = act({ step: "cancel" }, adminApi(), reorderGrant());

    expect(await result).toEqual({
      ok: true,
      step: "cancel",
      order: { name: "#1005" },
      message: "Order #1005 is cancelled. Nothing had been charged for it.",
      reorder: {
        // Read from the order, by variant: what the widget puts in the cart.
        items: [
          { variantId: "101", quantity: 2, title: "Trail Mug" },
          { variantId: "103", quantity: 1, title: "Camp Blanket (Large)" },
        ],
        note: "Here are the same items to order again. You give the new address at the checkout, where delivery is priced for it.",
      },
    });
    expect(operations(admin)).toEqual([
      "ShopiAssistOrderForAction",
      "ShopiAssistOrderCancel",
      "ShopiAssistOrderTagsAdd",
      // Marked for the merchant as an address change, not just a cancellation.
      "ShopiAssistOrderTagsAdd",
    ]);
    expect(admin.calls.at(-1)!.variables).toMatchObject({ tags: ["address-change-reorder"] });
    expect((admin.calls[1].variables as { staffNote: string }).staffNote).toMatch(/Wants it delivered to a different address/);
  });

  it("asks the store to cancel a paid order, and still hands back its items", async () => {
    const paid = shopifyOrder({ displayFinancialStatus: "PAID", totalReceivedSet: set("125.0") });
    const { result, admin } = act({ step: "cancel_request" }, adminApi(paid), reorderGrant({ kind: "cancel_request" }));

    const done = await result;
    expect(done.message).toBe(
      "Your request to cancel order #1005 has been sent to the store. They will confirm the cancellation and the refund.",
    );
    expect(done.reorder!.items).toHaveLength(2);
    // Nothing is cancelled and no money moves: the order is noted and tagged.
    expect(operations(admin)).not.toContain("ShopiAssistOrderCancel");
  });

  it("leaves out what cannot be put in a cart, and says so", async () => {
    const custom = shopifyOrder({
      lineItems: {
        nodes: [
          { title: "Trail Mug", variantTitle: "Default Title", currentQuantity: 1, variant: { id: "gid://shopify/ProductVariant/101" }, discountedUnitPriceSet: set("18.0") },
          { title: "Engraving", variantTitle: null, currentQuantity: 1, variant: null, discountedUnitPriceSet: set("5.0") },
        ],
      },
    });
    const done = await act({ step: "cancel" }, adminApi(custom), reorderGrant()).result;
    expect(done.reorder!.items).toEqual([{ variantId: "101", quantity: 1, title: "Trail Mug" }]);
    expect(done.reorder!.note).toMatch(/^Here is the same item to order again\./);
    expect(done.reorder!.note).toMatch(/Something on the old order can't be added here/);
  });

  it("is the address setting's to allow: not when that is off, or set to change the order instead", async () => {
    await saveSettings(SHOP, { addressChangeMode: "direct" }, db);
    const direct = act({ step: "cancel" }, adminApi(), reorderGrant());
    expect((await failure(direct.result)).code).toBe("disabled");
    expect(direct.admin.calls).toHaveLength(0);

    await saveSettings(SHOP, { addressChangeMode: "reorder", allowAddressChange: false }, db);
    const off = act({ step: "cancel" }, adminApi(), reorderGrant());
    expect((await failure(off.result)).code).toBe("disabled");

    // And a plain cancellation is still the cancellation setting's: off here.
    await saveSettings(SHOP, { allowAddressChange: true }, db);
    const plain = act({ step: "cancel" }, adminApi(), grant({ kind: "cancel" }));
    expect((await failure(plain.result)).code).toBe("disabled");
    // Nor can the flag carry any other change.
    const other = act({ step: "edit" }, adminApi(), reorderGrant({ kind: "edit" }));
    expect((await failure(other.result)).code).toBe("disabled");
  });

  it("hands back nothing to order again for an ordinary cancellation", async () => {
    await saveSettings(SHOP, { allowOrderCancel: true }, db);
    const done = await act({ step: "cancel" }, adminApi(), grant({ kind: "cancel" })).result;
    expect(done.reorder).toBeUndefined();
  });

  it("still will not cancel an order that started shipping after the card was shown", async () => {
    const shipped = shopifyOrder({ displayFulfillmentStatus: "FULFILLED", fulfillments: [{ status: "SUCCESS" }] });
    const error = await failure(act({ step: "cancel" }, adminApi(shipped), reorderGrant()).result);
    expect(error.code).toBe("unavailable");
  });
});

describe("a return request from the form", () => {
  const item = (id: number, title: string, quantity: number) => ({
    quantity,
    fulfillmentLineItem: { id: `gid://shopify/FulfillmentLineItem/${id}`, lineItem: { title } },
  });
  /** What the store's system holds for the order: two mugs and a blanket can go back. */
  const returnsApi = (
    items = [item(501, "Trail Mug", 2), item(502, "Camp Blanket", 1)],
    overrides: Record<string, Handler> = {},
  ) =>
    routedGraphql({
      ShopiAssistReturnableItems: () => ({
        returnableFulfillments: { nodes: [{ returnableFulfillmentLineItems: { nodes: items } }] },
      }),
      ShopiAssistReturnReasons: () => ({
        returnReasonDefinitions: {
          nodes: [
            { id: "gid://shopify/ReturnReasonDefinition/7", handle: "too-small" },
            { id: "gid://shopify/ReturnReasonDefinition/5", handle: "other-reason" },
          ],
        },
      }),
      ShopiAssistReturnRequest: () => ({
        returnRequest: {
          return: { id: "gid://shopify/Return/9001", name: "#1005-R1", status: "REQUESTED" },
          userErrors: [],
        },
      }),
      ...overrides,
    });
  const form = (body: Record<string, unknown>, admin = returnsApi(), given = grant({ kind: "return" })) =>
    act({ step: "return", ...body }, admin, given);

  beforeEach(async () => {
    await saveSettings(SHOP, { allowReturns: true }, db);
  });

  it("sends the store exactly what the shopper ticked, how many, and why", async () => {
    const conversation = await createConversation(db, {
      shop: SHOP,
      audience: "shopper",
      visitorId: "visitor-0001",
    });
    const { result, admin } = form(
      { items: [{ id: "501", quantity: 2 }, { id: "502", quantity: 1 }], reason: "too_small" },
      returnsApi(),
      grant({ kind: "return", conversationId: conversation.id }),
    );

    expect(await result).toEqual({
      ok: true,
      step: "return",
      order: { name: "#1005" },
      message:
        "Your return request for order #1005 has been sent: 2 × Trail Mug, 1 × Camp Blanket. It is a request, not an approval: the store will reply by email with its decision and the return instructions.",
    });
    // What can be returned is read again, then the request is sent. Nothing
    // asks whether the order can still be changed: a return is for one that shipped.
    expect(operations(admin)).toEqual([
      "ShopiAssistReturnableItems",
      "ShopiAssistReturnReasons",
      "ShopiAssistReturnRequest",
      "ShopiAssistOrderTagsAdd",
    ]);
    // The order is tagged, by a name that says the request came from this chat,
    // so the merchant finds it in Shopify's own orders list.
    expect(admin.calls[3].variables).toEqual({ id: ORDER_ID, tags: ["shopi-assist-return-requested"] });
    // Noted for the merchant's Returns page: which return, on which order, and no more.
    expect(await db.chatReturn.findMany({ where: { shop: SHOP } })).toMatchObject([
      {
        shop: SHOP,
        returnId: "gid://shopify/Return/9001",
        returnName: "#1005-R1",
        orderId: ORDER_ID,
        orderName: "#1005",
        // And the chat it was asked in, so the merchant can read what was said.
        conversationId: conversation.id,
      },
    ]);
    expect(admin.calls[2].variables).toEqual({
      input: {
        orderId: ORDER_ID,
        returnLineItems: [
          {
            fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/501",
            quantity: 2,
            customerNote: "Too small",
            returnReasonDefinitionId: "gid://shopify/ReturnReasonDefinition/7",
          },
          {
            fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/502",
            quantity: 1,
            customerNote: "Too small",
            returnReasonDefinitionId: "gid://shopify/ReturnReasonDefinition/7",
          },
        ],
      },
    });
    // The chat is told, so the assistant knows what was sent.
    const said = await recentMessages(db, SHOP, conversation.id, 10);
    expect(said.map((message) => message.content)).toEqual([
      "(I sent a return request with the form.)",
      expect.stringContaining("2 × Trail Mug, 1 × Camp Blanket"),
    ]);
  });

  it("sends only part of an order when only part is ticked", async () => {
    const { result, admin } = form({ items: [{ id: "501", quantity: 1 }], reason: "changed_my_mind" });
    expect((await result).message).toContain("has been sent: 1 × Trail Mug.");
    const lines = (admin.calls[2].variables!.input as { returnLineItems: unknown[] }).returnLineItems;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ quantity: 1, customerNote: "Changed my mind" });
  });

  it("takes the shopper's own words for a reason that is not on the list", async () => {
    const { result, admin } = form({
      items: [{ id: "502", quantity: 1 }],
      reason: "other",
      note: "  It arrived   after the trip was over ",
    });
    await result;
    const [line] = (admin.calls[2].variables!.input as { returnLineItems: Array<Record<string, unknown>> }).returnLineItems;
    expect(line.customerNote).toBe("Other: It arrived after the trip was over");
    expect(line.returnReasonDefinitionId).toBe("gid://shopify/ReturnReasonDefinition/5");

    // "Other" with nothing said is asked for, and can be put right on the same form.
    const silent = await failure(form({ items: [{ id: "502", quantity: 1 }], reason: "other" }).result);
    expect(silent).toMatchObject({ code: "invalid_order", status: 400, message: "Tell us the reason in a few words." });
  });

  it("refuses a form that picks nothing, or gives no reason, and sends nothing", async () => {
    for (const body of [
      { items: [], reason: "too_small" },
      { reason: "too_small" },
      { items: [{ id: "501", quantity: 1 }] },
      { items: [{ id: "501", quantity: 1 }], reason: "because" },
      { items: [{ id: "501", quantity: 0 }], reason: "too_small" },
      { items: [{ id: "501", quantity: 1.5 }], reason: "too_small" },
      { items: [{ id: "gid://shopify/FulfillmentLineItem/501", quantity: 1 }], reason: "too_small" },
      { items: "501", reason: "too_small" },
    ]) {
      const { result, admin } = form(body);
      const error = await failure(result);
      expect(error.code, JSON.stringify(body)).toBe("invalid_order");
      expect(error.status).toBe(400);
      expect(admin.calls).toHaveLength(0);
    }
  });

  it("goes by what can be returned now, not by what the browser sends back", async () => {
    for (const items of [
      // Not on this order's list at all.
      [{ id: "999", quantity: 1 }],
      // More than can go back.
      [{ id: "501", quantity: 3 }],
      // The same item twice, to get round that.
      [{ id: "501", quantity: 1 }, { id: "501", quantity: 1 }],
      // One good line does not carry a bad one through.
      [{ id: "502", quantity: 1 }, { id: "999", quantity: 1 }],
    ]) {
      const { result, admin } = form({ items, reason: "too_small" });
      const error = await failure(result);
      expect(error.code, JSON.stringify(items)).toBe("unavailable");
      expect(error.message).toBe("What can be returned from order #1005 has changed. Please ask the assistant again.");
      // Read, and nothing sent.
      expect(operations(admin)).toEqual(["ShopiAssistReturnableItems"]);
    }

    // Returned meanwhile from somewhere else: the form's own list is out of date.
    const gone = form({ items: [{ id: "501", quantity: 1 }], reason: "too_small" }, returnsApi([]));
    expect((await failure(gone.result)).code).toBe("unavailable");
  });

  it("needs a grant for a return: one for another change will not do, nor will switching returns off", async () => {
    const borrowed = form({ items: [{ id: "501", quantity: 1 }], reason: "too_small" }, returnsApi(), grant({ kind: "cancel" }));
    expect((await failure(borrowed.result)).status).toBe(410);
    expect(borrowed.admin.calls).toHaveLength(0);

    await saveSettings(SHOP, { allowReturns: false }, db);
    const off = form({ items: [{ id: "501", quantity: 1 }], reason: "too_small" });
    expect((await failure(off.result)).code).toBe("disabled");
    expect(off.admin.calls).toHaveLength(0);
  });

  it("says so when the store's system turns the request down, and counts no request against the order", async () => {
    const refusing = () =>
      returnsApi(undefined, {
        ShopiAssistReturnRequest: () => ({
          returnRequest: { return: null, userErrors: [{ message: "Something about 12 Analytical Way" }] },
        }),
      });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const admin = refusing();
      const error = await failure(form({ items: [{ id: "501", quantity: 1 }], reason: "too_small" }, admin).result);
      // An order whose request was not taken is not tagged as having one.
      expect(operations(admin)).not.toContain("ShopiAssistOrderTagsAdd");
      expect(error.code).toBe("order_failed");
      expect(error.message).toBe(
        "The store's system did not accept the return request. Nothing was sent. Please contact the store.",
      );
    }
  });

  it("keeps the request when the tag cannot be added", async () => {
    const { result } = form(
      { items: [{ id: "501", quantity: 1 }], reason: "too_small" },
      returnsApi(undefined, {
        ShopiAssistOrderTagsAdd: () => {
          throw new Error("tags unavailable");
        },
      }),
    );
    expect(await result).toMatchObject({ ok: true, step: "return" });
  });

  it("stops one order being used to pile up requests", async () => {
    const send = () => form({ items: [{ id: "501", quantity: 1 }], reason: "too_small" });
    for (let sent = 0; sent < 3; sent += 1) await send().result;
    const fourth = send();
    const error = await failure(fourth.result);
    expect(error.code).toBe("unavailable");
    expect(error.message).toMatch(/Several return requests were already sent for this order today/);
    expect(operations(fourth.admin)).not.toContain("ShopiAssistReturnRequest");
  });
});

describe("what a confirmation must carry", () => {
  it("gives one answer for every kind of bad grant, and touches nothing", async () => {
    const admin = adminApi();
    const attempts = [
      act({ step: "cancel" }, admin, "not-a-token-at-all-000000"),
      act({ step: "cancel" }, admin, signGrant(grant(), "another-secret")),
      act({ step: "cancel" }, admin, grant({ exp: NOW.getTime() - 1 })),
      act({ step: "cancel" }, admin, grant({ shop: "shop-b.myshopify.com" })),
      // A grant to change the address cannot be spent on cancelling.
      act({ step: "cancel" }, admin, grant({ kind: "address" })),
    ];
    for (const attempt of attempts) {
      const error = await failure(attempt.result);
      expect(error.status).toBe(410);
      expect(error.message).toBe("This has expired. Please ask the assistant again.");
    }
    expect(admin.calls).toHaveLength(0);
  });

  it("stops working when the merchant switches the feature off", async () => {
    await saveSettings(SHOP, { allowOrderCancel: false }, db);
    const { result, admin } = act({ step: "cancel" });
    expect((await failure(result)).code).toBe("disabled");
    expect(admin.calls).toHaveLength(0);
  });

  it("cannot confirm anything on a server with no signing secret", async () => {
    deps.secret = undefined;
    expect((await failure(act({ step: "cancel" }).result)).status).toBe(410);
  });

  it("limits how often one order can be acted on", async () => {
    let last: OrderError | null = null;
    for (let index = 0; index < 9; index += 1) {
      last = await act({ step: "cancel" }).result.then(
        () => null,
        (error: OrderError) => error,
      );
    }
    expect(last!.code).toBe("rate_limited");
  });

  it("hides Shopify failures behind a generic message", async () => {
    const admin = adminApi(shopifyOrder(), {
      ShopiAssistOrderCancel: () => {
        throw new Error("Admin GraphQL error: something about 12 Analytical Way");
      },
    });
    const error = await failure(act({ step: "cancel" }, admin).result);
    expect(error.code).toBe("order_failed");
    expect(error.message).not.toContain("Analytical");
  });
});

describe("the tools that start a change", () => {
  const known = [{ id: ORDER_ID, name: "#1005", source: "placed" as const }];
  const statusLookup = {
    ShopiAssistOrderStatus: () => ({
      orders: {
        nodes: [
          {
            id: ORDER_ID,
            name: "#1005",
            email: "buyer@example.com",
            processedAt: "2026-11-19T09:00:00Z",
            cancelledAt: null,
            displayFinancialStatus: "PENDING",
            displayFulfillmentStatus: "UNFULFILLED",
            fulfillments: [],
          },
        ],
      },
    }),
  };
  const granted: Array<Record<string, unknown>> = [];
  const context = (
    order: Record<string, unknown> = shopifyOrder(),
    overrides: Partial<ReturnType<typeof toolContext>> = {},
  ) => {
    granted.length = 0;
    return toolContext({
      admin: adminApi(order, statusLookup),
      settings: {
        orderLookupEnabled: true,
        allowReturns: true,
        allowOrderCancel: true,
        allowAddressChange: true,
        allowOrderEdit: true,
      },
      knownOrders: known,
      grantOrderAction: (given) => {
        granted.push(given);
        return `signed-grant-${granted.length}`;
      },
      buyer: { ip: "203.0.113.7" },
      ...overrides,
    });
  };
  const run = async (name: string, args: Record<string, unknown>, given: ReturnType<typeof toolContext>) => {
    const execution = await executeToolCall(
      toolsFor(allTools, given),
      { id: "c1", name, arguments: JSON.stringify(args) },
      given,
    );
    return { ...execution, json: JSON.parse(execution.content) };
  };
  const card = (actions: ClientAction[]) => actions[0] as Extract<ClientAction, { type: "order_action" }>;

  it("offers none of them unless the merchant ticked the box, and none to staff", () => {
    const names = (given: ReturnType<typeof toolContext>) =>
      toolsFor(allTools, given).map((tool) => tool.name);
    const all = ["cancel_order", "change_delivery_address", "change_order_items"];

    expect(names(context())).toEqual(expect.arrayContaining(all));
    for (const name of all) {
      expect(names(toolContext({ admin: adminApi() }))).not.toContain(name);
      // No way to sign a grant: nothing can be offered.
      expect(names(context(shopifyOrder(), { grantOrderAction: undefined }))).not.toContain(name);
      expect(names(toolContext({ audience: "merchant", admin: adminApi() }))).not.toContain(name);
    }
  });

  it("cancel_order hands out a grant and a card, and cancels nothing itself", async () => {
    const given = context();
    const result = await run("cancel_order", { orderNumber: "1005", reason: "Changed my mind" }, given);

    expect(granted).toEqual([
      { orderId: ORDER_ID, orderName: "#1005", kind: "cancel", reason: "Changed my mind" },
    ]);
    expect(card(result.actions)).toMatchObject({
      type: "order_action",
      kind: "cancel",
      order: "#1005",
      token: "signed-grant-1",
      title: "Cancel order #1005?",
      lines: ["2 × Trail Mug", "1 × Camp Blanket (Large)"],
      confirmLabel: "Cancel order",
    });
    expect(result.json.note).toMatch(/Nothing has been changed yet/);
    const admin = given.admin as ReturnType<typeof adminApi>;
    expect(operations(admin)).not.toContain("ShopiAssistOrderCancel");
  });

  it("never starts a change from an order number alone", async () => {
    // Number-only lookups are on in this store, but they are for status only.
    for (const [name, args] of [
      ["cancel_order", { orderNumber: "1005", reason: "Changed my mind" }],
      ["change_delivery_address", { orderNumber: "1005" }],
      ["change_order_items", { orderNumber: "1005" }],
    ] as const) {
      const stranger = context(shopifyOrder(), { knownOrders: [] });
      const result = await run(name, args, stranger);
      expect(result.json.error).toMatch(/email address or the phone number used on the order is needed/);
      expect(result.actions).toEqual([]);
      expect(granted).toEqual([]);
      // Nothing about the order was even read.
      expect((stranger.admin as ReturnType<typeof adminApi>).calls).toHaveLength(0);
    }

    // With proof, the same shopper gets the card.
    const proved = await run(
      "cancel_order",
      { orderNumber: "1005", email: "buyer@example.com", reason: "Changed my mind" },
      context(shopifyOrder(), { knownOrders: [] }),
    );
    expect(card(proved.actions).kind).toBe("cancel");
  });

  it("tells the assistant when it is too late, and points to a return", async () => {
    const shipped = shopifyOrder({ displayFulfillmentStatus: "FULFILLED", fulfillments: [{ status: "SUCCESS" }] });
    for (const [name, args] of [
      ["cancel_order", { orderNumber: "1005", reason: "Changed my mind" }],
      ["change_delivery_address", { orderNumber: "1005" }],
      ["change_order_items", { orderNumber: "1005", items: [{ variantId: "101", quantity: 1 }] }],
    ] as const) {
      const result = await run(name, args, context(shipped));
      expect(result.json.error).toMatch(/already being prepared or has shipped/);
      expect(result.json.error).toMatch(/ask for a return/);
      expect(result.actions).toEqual([]);
    }
    expect(granted).toEqual([]);
  });

  it("turns a paid order's cancellation into a request to the store", async () => {
    const paid = shopifyOrder({ displayFinancialStatus: "PAID", totalReceivedSet: set("125.0") });
    const result = await run("cancel_order", { orderNumber: "1005", reason: "Too late" }, context(paid));

    expect(granted[0].kind).toBe("cancel_request");
    expect(card(result.actions)).toMatchObject({
      kind: "cancel_request",
      title: "Ask the store to cancel order #1005?",
      confirmLabel: "Send request",
    });
    expect(result.json.note).toMatch(/never promise a refund/);
  });

  describe("on a store whose delivery charge depends on the address", () => {
    const reorderSettings = {
      orderLookupEnabled: true,
      allowReturns: true,
      // Cancellations themselves are off: this is the address setting's doing.
      allowOrderCancel: false,
      allowAddressChange: true,
      allowOrderEdit: true,
      addressChangeMode: "reorder" as const,
    };

    it("change_delivery_address offers to cancel an unpaid order and order it again, and changes nothing", async () => {
      const given = context(shopifyOrder(), { settings: reorderSettings });
      const result = await run("change_delivery_address", { orderNumber: "1005" }, given);

      expect(granted).toEqual([
        {
          orderId: ORDER_ID,
          orderName: "#1005",
          kind: "cancel",
          reorder: true,
          reason: "Wants it delivered to a different address",
        },
      ]);
      expect(card(result.actions)).toMatchObject({
        type: "order_action",
        // A kind every widget can draw, old ones included.
        kind: "cancel",
        order: "#1005",
        token: "signed-grant-1",
        title: "Order again with a new address?",
        lines: ["2 × Trail Mug", "1 × Camp Blanket (Large)"],
        confirmLabel: "Cancel and order again",
      });
      expect(card(result.actions).note).toMatch(/Delivery is priced by the address, so order #1005 is cancelled and its items go into your cart/);
      // No address form: nothing about a country to lock it to.
      expect(card(result.actions).countryCode).toBeUndefined();
      expect(result.json.status).toBe("awaiting_confirmation");
      expect(result.json.note).toMatch(/the address of an order is not changed: the order is placed again/);
      expect(result.json.note).toMatch(/Never take the new address in the chat, never say the address has been changed/);
      // Only read: the order is as it was.
      expect(operations(given.admin as ReturnType<typeof adminApi>)).not.toContain("ShopiAssistOrderCancel");
      expect(operations(given.admin as ReturnType<typeof adminApi>)).not.toContain("ShopiAssistOrderUpdate");
    });

    it("asks the store to cancel a paid one, and promises no refund", async () => {
      const paid = shopifyOrder({ displayFinancialStatus: "PAID", totalReceivedSet: set("125.0") });
      const result = await run("change_delivery_address", { orderNumber: "1005" }, context(paid, { settings: reorderSettings }));

      expect(granted[0]).toMatchObject({ kind: "cancel_request", reorder: true });
      expect(card(result.actions)).toMatchObject({ kind: "cancel_request", confirmLabel: "Request and order again" });
      expect(card(result.actions).note).toMatch(/It has been paid: the store will confirm the cancellation and the refund/);
      expect(result.json.note).toMatch(/never promise a refund/);
    });

    it("still refuses an order that has shipped, and one that is not proved", async () => {
      const shipped = shopifyOrder({ displayFulfillmentStatus: "FULFILLED", fulfillments: [{ status: "SUCCESS" }] });
      const late = await run("change_delivery_address", { orderNumber: "1005" }, context(shipped, { settings: reorderSettings }));
      expect(late.json.error).toMatch(/already being prepared or has shipped/);
      expect(late.actions ?? []).toEqual([]);

      const stranger = await run(
        "change_delivery_address",
        { orderNumber: "1005" },
        context(shopifyOrder(), { settings: reorderSettings, knownOrders: [] }),
      );
      expect(stranger.json.error).toMatch(/email address or the phone number/);
      expect(granted).toEqual([]);
    });
  });

  it("change_delivery_address opens a form locked to the order's country", async () => {
    const result = await run("change_delivery_address", { orderNumber: "#1005" }, context());

    expect(granted).toEqual([
      { orderId: ORDER_ID, orderName: "#1005", kind: "address", countryCode: "US" },
    ]);
    expect(card(result.actions)).toMatchObject({
      kind: "address",
      countryCode: "US",
      confirmLabel: "Enter new address",
    });
    expect(result.json.note).toMatch(/Do not ask for the address in the chat/);
  });

  it("change_order_items lists the order, then proposes exactly the change asked for", async () => {
    const listed = await run("change_order_items", { orderNumber: "1005" }, context());
    expect(listed.json.items).toEqual([
      { item: "Trail Mug", quantity: 2, variantId: "101", unitPrice: "18.0 USD" },
      { item: "Camp Blanket (Large)", quantity: 1, variantId: "103", unitPrice: "89.0 USD" },
    ]);
    expect(listed.actions).toEqual([]);

    const storefront = routedGraphql({
      ShopiAssistVariantsForOrder: () => ({
        nodes: [
          {
            id: "gid://shopify/ProductVariant/202",
            title: "Default Title",
            availableForSale: true,
            price: usd("42.0"),
            product: { title: "Camp Kettle" },
          },
        ],
      }),
    });
    const changed = await run(
      "change_order_items",
      {
        orderNumber: "1005",
        items: [
          { variantId: "101", quantity: 3 },
          { variantId: "103", quantity: 0 },
          { variantId: "202", quantity: 1 },
        ],
      },
      context(shopifyOrder(), { storefront }),
    );

    expect(granted[0]).toEqual({
      orderId: ORDER_ID,
      orderName: "#1005",
      kind: "edit",
      changes: [
        { variantId: "101", quantity: 3 },
        { variantId: "103", quantity: 0 },
        { variantId: "202", quantity: 1 },
      ],
    });
    expect(card(changed.actions)).toMatchObject({
      kind: "edit",
      lines: ["3 × Trail Mug (was 2)", "1 × Camp Kettle (added)", "Removed: Camp Blanket (Large)"],
      confirmLabel: "Confirm change",
    });
    // 3 x 18 + 1 x 42
    expect(changed.json.estimatedItemsTotal).toBe("96.0 USD");
    // Only the new item is looked up, and it must be a published, in-stock one.
    expect(storefront.calls[0].variables).toEqual({
      ids: ["gid://shopify/ProductVariant/202"],
      country: "US",
    });
  });

  it("refuses item changes that make no sense", async () => {
    const same = await run(
      "change_order_items",
      { orderNumber: "1005", items: [{ variantId: "101", quantity: 2 }] },
      context(),
    );
    expect(same.json.error).toMatch(/already like that/);

    const empty = await run(
      "change_order_items",
      { orderNumber: "1005", items: [{ variantId: "101", quantity: 0 }, { variantId: "103", quantity: 0 }] },
      context(),
    );
    expect(empty.json.error).toMatch(/offer to cancel the order instead/);

    const madeUp = await run(
      "change_order_items",
      { orderNumber: "1005", items: [{ variantId: "999", quantity: 1 }] },
      context(shopifyOrder(), {
        storefront: routedGraphql({ ShopiAssistVariantsForOrder: () => ({ nodes: [null] }) }),
      }),
    );
    expect(madeUp.json.error).toMatch(/Variant 999 is not in this order and is not a product of this store/);

    const paid = shopifyOrder({ displayFinancialStatus: "PAID", totalReceivedSet: set("125.0") });
    const paidChange = await run(
      "change_order_items",
      { orderNumber: "1005", items: [{ variantId: "101", quantity: 1 }] },
      context(paid),
    );
    expect(paidChange.json.error).toMatch(/has already been paid for, and in the chat only an order that has not been paid for yet can have its items changed\. That is the whole reason: it has nothing to do with shipping/);
    expect(granted).toEqual([]);
  });
});
