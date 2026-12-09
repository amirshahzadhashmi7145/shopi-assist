// @vitest-environment jsdom
/**
 * The side panel on the Returns page: the order a return is for and the chat
 * it was sent from, shown beside the request without leaving the page.
 */
import type { PrismaClient } from "@prisma/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { shipmentLabel, type ChatPeek, type ChatReturnRow, type OrderPeek, type PeekKind } from "../app/assistant/chat-returns";
import {
  ORDER_PEEK_LINES,
  peekReturnChat,
  peekReturnOrder,
  rememberChatReturn,
  RETURN_ORDER_CUSTOMER_QUERY,
  RETURN_ORDER_QUERY,
  RETURN_ORDER_TIMELINE_QUERY,
} from "../app/assistant/chat-returns.server";
import { appendExchange, createConversation } from "../app/assistant/store.server";
import { appPageInAdmin } from "../app/components/app-links";
import type { ReturnPeek } from "../app/components/return-peek";
import { ReturnsBoard, type ReturnsBoardProps } from "../app/components/ReturnsBoard";
import { SidePanel } from "../app/components/SidePanel";
import { createTestDb } from "./helpers/db";
import { fakeGraphql } from "./helpers/fakes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";

const made = (number: number, order = 1005) => ({
  returnId: `gid://shopify/Return/${number}`,
  returnName: `#${order}-R1`,
  orderId: `gid://shopify/Order/${order}00`,
  orderName: `#${order}`,
});

const bag = (amount: string) => ({ shopMoney: { amount, currencyCode: "USD" } });

const mug = {
  title: "Trail Mug",
  variantTitle: "Default Title",
  sku: null,
  quantity: 2,
  unfulfilledQuantity: 0,
  image: { url: "http://cdn.example/mug.jpg", altText: "A mug" },
  discountedUnitPriceSet: bag("12.0"),
  discountedTotalSet: bag("24.0"),
};
const blanket = {
  title: "Camp Blanket",
  variantTitle: "Green",
  sku: " BLANKET-GRN ",
  quantity: 3,
  unfulfilledQuantity: 1,
  image: { url: "https://cdn.shopify.com/s/files/blanket_96x96.jpg", altText: "A green blanket" },
  discountedUnitPriceSet: bag("40.5"),
  discountedTotalSet: bag("121.5"),
};

/** An order as Shopify gives it back to the panel's main question. */
const orderNode = (over: Record<string, unknown> = {}) => ({
  name: "#1005",
  createdAt: "2026-11-20T14:09:30Z",
  cancelledAt: null,
  cancelReason: null,
  closedAt: null,
  test: false,
  note: "  Leave it with\nthe neighbour  ",
  tags: ["vip", "", "chat-order"],
  customAttributes: [{ key: "Gift wrap", value: " Yes " }, { key: "", value: "nameless" }, null],
  displayFinancialStatus: "PAID",
  displayFulfillmentStatus: "PARTIALLY_FULFILLED",
  paymentGatewayNames: ["  bogus  ", "", "gift_card"],
  discountCodes: ["WINTER10", ""],
  currentSubtotalLineItemsQuantity: 5,
  channelInformation: { channelDefinition: { channelName: "Online Store" } },
  risk: { assessments: [{ riskLevel: "NONE" }, { riskLevel: "MEDIUM" }, { riskLevel: "LOW" }] },
  currentSubtotalPriceSet: bag("145.5"),
  totalShippingPriceSet: bag("0.0"),
  currentTotalDiscountsSet: bag("0.0"),
  currentTotalTaxSet: bag("5.16"),
  currentTotalPriceSet: bag("150.66"),
  totalReceivedSet: bag("150.66"),
  totalOutstandingSet: bag("0.0"),
  totalRefundedSet: bag("0.00"),
  shippingLine: { title: " Standard " },
  lineItems: { pageInfo: { hasNextPage: false }, nodes: [mug, blanket] },
  fulfillments: [
    {
      name: "#1005-F1",
      displayStatus: "DELIVERED",
      createdAt: "2026-11-21T08:00:00Z",
      deliveredAt: "2026-11-24T09:00:00Z",
      trackingInfo: [
        { company: "UPS", number: "1Z999", url: "https://ups.example/track/1Z999" },
        { company: "Other", number: "ABC", url: "javascript:alert(1)" },
        { company: null, number: null, url: null },
      ],
      fulfillmentLineItems: { nodes: [{ quantity: 2, lineItem: mug }, { quantity: 0, lineItem: blanket }, null] },
    },
    null,
    {
      name: "#1005-F2",
      displayStatus: "IN_TRANSIT",
      createdAt: "2026-11-22T08:00:00Z",
      deliveredAt: null,
      trackingInfo: [],
      fulfillmentLineItems: { nodes: [{ quantity: 2, lineItem: blanket }] },
    },
  ],
  refunds: [],
  returns: { nodes: [{ name: "#1005-R1", status: "REQUESTED" }, { name: "", status: "OPEN" }, null] },
  ...over,
});

/** Who the order is for, and what happened to it, as Shopify answers those two questions. */
const customerNode = (over: Record<string, unknown> = {}) => ({
  order: {
    email: "jane@example.com",
    phone: null,
    billingAddressMatchesShippingAddress: false,
    shippingAddress: {
      name: "Jane Example",
      phone: "+1 555 0100",
      formatted: ["12 Example Street", "Springfield IL 62701", "United States"],
    },
    billingAddress: { formatted: ["Jane Example", "9 Office Road", "Springfield IL 62702"] },
    ...over,
  },
});
const timelineNode = {
  order: {
    events: {
      nodes: [
        { createdAt: "2026-12-04T15:13:48Z", message: "The customer requested return #1005-R1 through <strong>Shopi Assist</strong>." },
        null,
        { createdAt: "not a date", message: "Order was placed<br>&amp; confirmed." },
        { createdAt: "2026-11-20T14:09:30Z", message: "   " },
      ],
    },
  },
};

/** Shopify answering each of the panel's three questions with its own answer. */
const shopify = (answers: { order?: unknown; customer?: unknown; timeline?: unknown }) => {
  const asked: Array<{ query: string; variables?: Record<string, unknown> }> = [];
  const fn = (async (query: string, variables?: Record<string, unknown>) => {
    asked.push({ query, variables });
    const answer = query.includes("ShopiAssistReturnOrderCustomer")
      ? answers.customer
      : query.includes("ShopiAssistReturnOrderTimeline")
        ? answers.timeline
        : answers.order;
    if (answer instanceof Error) throw answer;
    return answer ?? { order: null };
  }) as ReturnType<typeof fakeGraphql>;
  fn.calls = asked;
  return fn;
};

describe("what the side panel reads", () => {
  let db: PrismaClient;
  let cleanup: () => Promise<void>;
  beforeAll(async () => {
    ({ db, cleanup } = await createTestDb());
  });
  afterAll(async () => {
    await cleanup();
  });
  beforeEach(async () => {
    await db.chatReturn.deleteMany();
    await db.conversation.deleteMany();
  });
  const at = (time: string) => new Date(`2026-12-04T${time}:00Z`);
  const rowId = async (shop: string, returnId: string) =>
    (await db.chatReturn.findFirstOrThrow({ where: { shop, returnId } })).id;

  it("asks Shopify for the order the shop's own row names, as Shopify's own page of it shows it", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    const admin = shopify({ order: { order: orderNode() }, customer: customerNode(), timeline: timelineNode });
    const order = await peekReturnOrder(db, SHOP_A, admin, await rowId(SHOP_A, made(1).returnId));

    // Three questions, each of the order on the row: the page named only the row.
    expect(admin.calls.map((call) => call.query).sort()).toEqual(
      [RETURN_ORDER_QUERY, RETURN_ORDER_CUSTOMER_QUERY, RETURN_ORDER_TIMELINE_QUERY].sort(),
    );
    for (const call of admin.calls) expect(call.variables).toEqual({ id: "gid://shopify/Order/100500" });
    // Who it is for is asked apart, so a shop where that is refused still gets the order.
    expect(RETURN_ORDER_QUERY).not.toMatch(/email|phone|address/i);
    // Taken from the order: the app has no access to customers and asks for none.
    expect(RETURN_ORDER_CUSTOMER_QUERY).not.toMatch(/customer\s*\{/);

    const mugLine = {
      title: "Trail Mug",
      variant: "",
      sku: "",
      quantity: 2,
      // Not an https address: not drawn.
      image: null,
      unitPrice: { amount: "12.0", currencyCode: "USD" },
      total: { amount: "24.0", currencyCode: "USD" },
    };
    const blanketLine = {
      title: "Camp Blanket",
      variant: "Green",
      sku: "BLANKET-GRN",
      quantity: 3,
      image: { url: "https://cdn.shopify.com/s/files/blanket_96x96.jpg", alt: "A green blanket" },
      unitPrice: { amount: "40.5", currencyCode: "USD" },
      total: { amount: "121.5", currencyCode: "USD" },
    };
    expect(order).toEqual({
      name: "#1005",
      placedAt: "2026-11-20T14:09:30.000Z",
      cancelledAt: null,
      cancelReason: "",
      closedAt: null,
      channel: "Online Store",
      test: false,
      payment: "PAID",
      fulfillment: "PARTIALLY_FULFILLED",
      items: [mugLine, blanketLine],
      moreItems: false,
      itemCount: 5,
      // A part of a line is given in its quantity and the price of one: no sum is worked out for it.
      unfulfilled: [{ ...blanketLine, quantity: 1, total: null }],
      shipments: [
        {
          name: "#1005-F1",
          status: "DELIVERED",
          sentAt: "2026-11-21T08:00:00.000Z",
          deliveredAt: "2026-11-24T09:00:00.000Z",
          items: [mugLine],
          tracking: [
            { company: "UPS", number: "1Z999", url: "https://ups.example/track/1Z999" },
            // A link is kept only for an https address; the number still shows.
            { company: "Other", number: "ABC", url: "" },
          ],
        },
        {
          name: "#1005-F2",
          status: "IN_TRANSIT",
          sentAt: "2026-11-22T08:00:00.000Z",
          deliveredAt: null,
          items: [{ ...blanketLine, quantity: 2, total: null }],
          tracking: [],
        },
      ],
      subtotal: { amount: "145.5", currencyCode: "USD" },
      // Free delivery is still said; a discount, a tax, a debt or a refund of nought is not.
      shipping: { amount: "0.0", currencyCode: "USD" },
      shippingMethod: "Standard",
      discounts: null,
      discountCodes: ["WINTER10"],
      tax: { amount: "5.16", currencyCode: "USD" },
      total: { amount: "150.66", currencyCode: "USD" },
      paid: { amount: "150.66", currencyCode: "USD" },
      outstanding: null,
      refunded: null,
      paidWith: ["bogus", "gift_card"],
      refunds: [],
      returns: [{ name: "#1005-R1", state: "REQUESTED" }],
      // Of several assessments, the gravest.
      risk: "MEDIUM",
      note: "Leave it with\nthe neighbour",
      details: [{ key: "Gift wrap", value: "Yes" }],
      tags: ["vip", "chat-order"],
      customer: {
        name: "Jane Example",
        email: "jane@example.com",
        phone: "+1 555 0100",
        address: ["12 Example Street", "Springfield IL 62701", "United States"],
        billing: ["Jane Example", "9 Office Road", "Springfield IL 62702"],
        billingIsDelivery: false,
      },
      // Shopify's own words, as plain words: its markup is not kept, and an event that says nothing is left out.
      timeline: [
        { at: "2026-12-04T15:13:48.000Z", text: "The customer requested return #1005-R1 through Shopi Assist." },
        { at: null, text: "Order was placed & confirmed." },
      ],
    } satisfies OrderPeek);
  });

  it("says when the order holds more lines than it lists, and what was cancelled, refunded or taken off", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    const many = Array.from({ length: ORDER_PEEK_LINES + 5 }, (_, index) => ({ title: `Item ${index}`, quantity: 1 }));
    const order = await peekReturnOrder(
      db,
      SHOP_A,
      shopify({
        order: {
          order: orderNode({
            cancelledAt: "2026-11-21T10:00:00Z",
            cancelReason: "CUSTOMER",
            closedAt: "2026-11-21T10:00:05Z",
            test: true,
            note: null,
            currentTotalDiscountsSet: bag("5.00"),
            totalOutstandingSet: bag("3.00"),
            totalRefundedSet: bag("12.00"),
            risk: { assessments: [{ riskLevel: "NONE" }, { riskLevel: "PENDING" }] },
            refunds: [{ createdAt: "2026-11-22T10:00:00Z", note: " Wrong  size ", totalRefundedSet: bag("12.00") }, null],
            lineItems: { pageInfo: { hasNextPage: true }, nodes: [null, ...many] },
            fulfillments: [],
          }),
        },
        customer: customerNode({ billingAddressMatchesShippingAddress: true }),
        timeline: { order: { events: { nodes: [] } } },
      }),
      await rowId(SHOP_A, made(1).returnId),
    );
    expect(order?.items).toHaveLength(ORDER_PEEK_LINES);
    expect(order?.moreItems).toBe(true);
    expect(order).toMatchObject({
      cancelledAt: "2026-11-21T10:00:00.000Z",
      cancelReason: "CUSTOMER",
      closedAt: "2026-11-21T10:00:05.000Z",
      test: true,
      note: "",
      discounts: { amount: "5.00", currencyCode: "USD" },
      outstanding: { amount: "3.00", currencyCode: "USD" },
      refunded: { amount: "12.00", currencyCode: "USD" },
      refunds: [{ at: "2026-11-22T10:00:00.000Z", note: "Wrong size", sum: { amount: "12.00", currencyCode: "USD" } }],
      // No level worth saying.
      risk: "",
      shipments: [],
      unfulfilled: [],
      timeline: [],
    });
    // The bill goes where the parcel goes: said once.
    expect(order?.customer).toMatchObject({ billing: [], billingIsDelivery: true });
    // A line with no price is listed without one, never with a made-up sum.
    expect(order?.items[0]).toMatchObject({ title: "Item 0", unitPrice: null, total: null, image: null });
  });

  it("is still given where Shopify will not say who the order is for or what happened to it, less those cards", async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => void logged.push(parts.join(" ")));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    const id = await rowId(SHOP_A, made(1).returnId);
    const order = await peekReturnOrder(
      db,
      SHOP_A,
      shopify({
        order: { order: orderNode() },
        customer: new Error("Access denied for jane@example.com"),
        timeline: new TypeError("Throttled on order #1005"),
      }),
      id,
    );
    spy.mockRestore();
    expect(order).toMatchObject({ name: "#1005", customer: null, timeline: null });
    expect(order?.items).toHaveLength(2);
    // Which shop and what kind of failure: never the order or anything in it.
    expect(logged).toHaveLength(2);
    for (const line of logged) {
      expect(line).toContain(`shop=${SHOP_A}`);
      expect(line).not.toMatch(/1005|jane|denied|Throttled/);
    }
    // An order that names nobody has no customer card either.
    const nobody = await peekReturnOrder(
      db,
      SHOP_A,
      shopify({ order: { order: orderNode() }, customer: { order: { email: null, shippingAddress: null } }, timeline: timelineNode }),
      id,
    );
    expect(nobody?.customer).toBeNull();
  });

  it("reads nothing for a row that is not this shop's, and asks Shopify nothing", async () => {
    await rememberChatReturn(db, { shop: SHOP_B, ...made(1) }, at("10:00"));
    const theirs = await rowId(SHOP_B, made(1).returnId);
    const admin = shopify({ order: { order: orderNode() }, customer: customerNode(), timeline: timelineNode });
    expect(await peekReturnOrder(db, SHOP_A, admin, theirs)).toBeNull();
    for (const odd of [null, undefined, "", 7, ["x"], "nobody", "x".repeat(65), "gid://shopify/Order/100500"]) {
      expect(await peekReturnOrder(db, SHOP_A, admin, odd), String(odd)).toBeNull();
    }
    expect(admin.calls).toEqual([]);
    // Its own shop is given it.
    expect((await peekReturnOrder(db, SHOP_B, admin, theirs))?.name).toBe("#1005");
  });

  it("gives nothing for an order Shopify no longer has, and leaves a failure to the one who asked", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    const id = await rowId(SHOP_A, made(1).returnId);
    expect(await peekReturnOrder(db, SHOP_A, shopify({}), id)).toBeNull();
    await expect(
      peekReturnOrder(db, SHOP_A, shopify({ order: new Error("Throttled"), customer: customerNode(), timeline: timelineNode }), id),
    ).rejects.toThrow("Throttled");
    // Shopify gave no name: the one noted with the request is used.
    const bare = await peekReturnOrder(db, SHOP_A, shopify({ order: { order: { name: null } } }), id);
    expect(bare).toMatchObject({
      name: "#1005",
      items: [],
      shipments: [],
      unfulfilled: [],
      paidWith: [],
      tags: [],
      returns: [],
      total: null,
      placedAt: null,
      itemCount: null,
      customer: null,
      timeline: null,
    });
  });

  it("gives the chat a request was sent from, while it is still this shop's own customer chat", async () => {
    const chat = await createConversation(db, { shop: SHOP_A, audience: "shopper", visitorId: "visitor-0001" }, "gid://shopify/Customer/9");
    await appendExchange(db, SHOP_A, chat.id, "I want to return an order", "Here is the form.", { now: at("09:58") });
    await db.conversation.update({ where: { id: chat.id }, data: { rating: "up" } });
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1), conversationId: chat.id }, at("10:00"));

    const peek = await peekReturnChat(db, SHOP_A, await rowId(SHOP_A, made(1).returnId));
    expect(peek).toMatchObject({ signedIn: true, rating: "up" });
    expect(peek?.messages.map((message) => [message.role, message.content])).toEqual([
      ["user", "I want to return an order"],
      ["assistant", "Here is the form."],
    ]);
    // Whether the customer was signed in, never who they are.
    expect(JSON.stringify(peek)).not.toMatch(/Customer\/9|visitor-0001/);
    expect(Object.keys(peek as ChatPeek).sort()).toEqual(["messages", "rating", "signedIn", "startedAt", "updatedAt"]);
  });

  it("gives no chat that is another shop's, the merchant's own test, deleted, or not noted at all", async () => {
    const elsewhere = await createConversation(db, { shop: SHOP_B, audience: "shopper", visitorId: "visitor-0002" });
    const preview = await createConversation(db, { shop: SHOP_A, audience: "shopper", visitorId: "visitor-0003", isPreview: true });
    const staff = await createConversation(db, { shop: SHOP_A, audience: "merchant", visitorId: "visitor-0004" });
    const deleted = await createConversation(db, { shop: SHOP_A, audience: "shopper", visitorId: "visitor-0005" });
    const own = await createConversation(db, { shop: SHOP_A, audience: "shopper", visitorId: "visitor-0006" });
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1, 1001), conversationId: elsewhere.id }, at("10:00"));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(2, 1002), conversationId: preview.id }, at("10:01"));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(3, 1003), conversationId: staff.id }, at("10:02"));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(4, 1004), conversationId: deleted.id }, at("10:03"));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(5, 1005) }, at("10:04"));
    await rememberChatReturn(db, { shop: SHOP_B, ...made(6, 1006), conversationId: own.id }, at("10:05"));
    await db.conversation.delete({ where: { id: deleted.id } });

    for (const number of [1, 2, 3, 4, 5]) {
      const id = await rowId(SHOP_A, `gid://shopify/Return/${number}`);
      expect(await peekReturnChat(db, SHOP_A, id), `return ${number}`).toBeNull();
    }
    // Another shop's row is not read by this shop, and its own shop cannot follow it into this shop's chat.
    const theirs = await rowId(SHOP_B, "gid://shopify/Return/6");
    expect(await peekReturnChat(db, SHOP_A, theirs)).toBeNull();
    expect(await peekReturnChat(db, SHOP_B, theirs)).toBeNull();
    expect(await peekReturnChat(db, SHOP_A, "nobody")).toBeNull();
    expect(await peekReturnChat(db, SHOP_A, { id: "x" })).toBeNull();
  });
});

describe("the panel at the side of a page", () => {
  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    document.body.replaceChildren();
  });

  it("is a part of the page beside the rest, takes the keyboard as it opens and gives it back", () => {
    const before = document.createElement("button");
    document.body.appendChild(before);
    before.focus();
    const host = document.createElement("div");
    document.body.appendChild(host);
    let closed = 0;
    root = createRoot(host);
    act(() =>
      root!.render(
        <SidePanel title="Order #1005" onClose={() => (closed += 1)} tools={<a href="/full">Open</a>}>
          <p>What is shown</p>
        </SidePanel>,
      ),
    );
    const panel = host.querySelector<HTMLElement>("[data-panel]")!;
    // One more column of the page, named for what it shows: nothing is laid over the page or dimmed.
    expect(panel.tagName.toLowerCase()).toBe("aside");
    expect(panel.getAttribute("aria-label")).toBe("Order #1005");
    expect(panel.hasAttribute("aria-modal")).toBe(false);
    expect(panel.getAttribute("role")).toBeNull();
    expect(host.querySelector("[data-panel-shade]")).toBeNull();
    const rules = host.querySelector("style")?.textContent ?? "";
    expect(rules).not.toMatch(/position:\s*fixed/);
    expect(panel.querySelector("h2")?.textContent).toBe("Order #1005");
    expect(panel.textContent).toContain("What is shown");
    expect(document.activeElement).toBe(panel);
    // The page beside it stays in reach.
    act(() => before.focus());
    expect(document.activeElement).toBe(before);
    act(() => panel.querySelector("a")!.focus());
    expect(document.activeElement).toBe(panel.querySelector("a"));

    act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    act(() => void panel.querySelector(".shopi-panel-tools s-button")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(closed).toBe(2);
    act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(closed).toBe(2);

    act(() => panel.focus());
    act(() => root!.unmount());
    root = null;
    expect(document.activeElement).toBe(before);
  });
});

describe("the Returns page's side panel", () => {
  const usd = (amount: string) => ({ amount, currencyCode: "USD" });
  const row = (id: string, over: Partial<ChatReturnRow> = {}): ChatReturnRow => ({
    id,
    returnName: "#1005-R1",
    orderName: "#1005",
    orderAdminId: "100500",
    requestedAt: "2026-12-04T10:00:00.000Z",
    state: "REQUESTED",
    items: [
      { title: "Trail Mug", variant: "", sku: "", quantity: 2, image: null, unitPrice: usd("12.00"), total: usd("24.00") },
    ],
    value: usd("24.00"),
    reason: "Too small",
    reasonKind: "Size was too small",
    reasonWords: "Too small",
    approvedAt: null,
    closedAt: null,
    order: {
      placedAt: "2026-11-20T14:09:30.000Z",
      payment: "PAID",
      fulfillment: "FULFILLED",
      total: usd("64.50"),
      deliveredAt: "2026-11-26T14:57:53.000Z",
    },
    customer: null,
    declined: null,
    conversation: { id: "chat-1", startedAt: "2026-12-04T09:50:00.000Z", messages: 2 },
    ...over,
  });
  const mug = { title: "Trail Mug", variant: "", sku: "", quantity: 2, image: null, unitPrice: usd("12.00"), total: usd("24.00") };
  const blanket = { title: "Camp Blanket", variant: "Green", sku: "BLANKET-GRN", quantity: 3, image: null, unitPrice: usd("40.50"), total: usd("121.50") };
  const anOrder = (over: Partial<OrderPeek> = {}): OrderPeek => ({
    name: "#1005",
    placedAt: "2026-11-20T14:09:30.000Z",
    cancelledAt: null,
    cancelReason: "",
    closedAt: null,
    channel: "Online Store",
    test: false,
    payment: "PAID",
    fulfillment: "PARTIALLY_FULFILLED",
    items: [mug, blanket],
    moreItems: false,
    itemCount: 5,
    unfulfilled: [{ ...blanket, quantity: 1, total: null }],
    shipments: [
      {
        name: "#1005-F1",
        status: "DELIVERED",
        sentAt: "2026-11-21T08:00:00.000Z",
        deliveredAt: "2026-11-24T09:00:00.000Z",
        items: [mug],
        tracking: [
          { company: "UPS", number: "1Z999", url: "https://ups.example/track/1Z999" },
          { company: "Other", number: "ABC", url: "" },
        ],
      },
      {
        name: "#1005-F2",
        status: "IN_TRANSIT",
        sentAt: "2026-11-22T08:00:00.000Z",
        deliveredAt: null,
        items: [{ ...blanket, quantity: 2, total: null }],
        tracking: [],
      },
    ],
    subtotal: usd("145.50"),
    shipping: usd("0.00"),
    shippingMethod: "Standard",
    discounts: null,
    discountCodes: [],
    tax: usd("5.16"),
    total: usd("150.66"),
    paid: usd("150.66"),
    outstanding: null,
    refunded: null,
    paidWith: ["bogus"],
    refunds: [],
    returns: [{ name: "#1005-R1", state: "REQUESTED" }],
    risk: "LOW",
    note: 'Leave it with the neighbour <img src=x onerror="alert(1)">',
    details: [{ key: "Gift wrap", value: "Yes" }],
    tags: ["vip", "chat-order"],
    customer: {
      name: "Jane Example",
      email: "jane@example.com",
      phone: "+1 555 0100",
      address: ["12 Example Street", "Springfield IL 62701"],
      billing: [],
      billingIsDelivery: true,
    },
    timeline: [
      { at: "2026-12-04T15:13:48.000Z", text: "The customer requested return #1005-R1 through Shopi Assist." },
      { at: null, text: "Jane Example placed this order <b>online</b>." },
    ],
    ...over,
  });
  const aChat = (over: Partial<ChatPeek> = {}): ChatPeek => ({
    startedAt: "2026-12-04T09:50:00.000Z",
    updatedAt: "2026-12-04T10:00:00.000Z",
    signedIn: false,
    rating: "down",
    messages: [
      { id: "m1", role: "user", content: 'It is too small <img src=x onerror="alert(1)">', at: "2026-12-04T09:50:00.000Z" },
      { id: "m2", role: "assistant", content: "Here is the **form**: [returns](https://evil.example/x)", at: "2026-12-04T09:51:00.000Z" },
    ],
    ...over,
  });

  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    document.body.replaceChildren();
  });

  /** The page, with a side panel that is answered as the test says. */
  const draw = (
    answers: Partial<Record<PeekKind, ReturnPeek | null | Error | Promise<ReturnPeek | null>>> | null = {},
    props: Partial<ReturnsBoardProps> = {},
  ) => {
    const asked: Array<[string, PeekKind]> = [];
    const answer = { ...answers };
    const readPeek = async (id: string, show: PeekKind) => {
      asked.push([id, show]);
      const given = answer[show];
      if (given instanceof Error) throw given;
      return given ?? null;
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const render = (more: Partial<ReturnsBoardProps> = {}) =>
      act(() =>
        root!.render(
          <ReturnsBoard
            shop="alpine.myshopify.com"
            rows={[row("r1")]}
            live
            busyId={null}
            error=""
            onOpen={() => {}}
            onApprove={() => {}}
            onDecline={() => {}}
            {...(answers ? { readPeek } : {})}
            {...props}
            {...more}
          />,
        ),
      );
    render();
    const links = (kind: PeekKind) => [...host.querySelectorAll<HTMLAnchorElement>(`[data-return] a[data-peek="${kind}"]`)];
    const panel = () => host.querySelector<HTMLElement>("[data-panel]");
    const card = (name: string) => panel()?.querySelector<HTMLElement>(`[data-peek-card="${name}"]`) ?? null;
    const state = () => panel()?.querySelector("[data-peek-state]")?.getAttribute("data-peek-state") ?? null;
    /** A press on a link, and whether the browser was left to follow it. */
    const press = async (link: Element, how: MouseEventInit = {}) => {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...how });
      // Seen once the page has had its say; then stopped, since there is no browser here to follow it.
      let followed = false;
      const settle = (seen: Event) => {
        followed = !seen.defaultPrevented;
        seen.preventDefault();
      };
      document.addEventListener("click", settle, { once: true });
      await act(async () => {
        link.dispatchEvent(event);
      });
      document.removeEventListener("click", settle);
      return { followed };
    };
    const hover = (link: Element) =>
      act(async () => {
        link.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
    const escape = () =>
      act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    return { host, asked, answer, render, links, panel, card, state, press, hover, escape };
  };

  it("leaves the links as plain links on a page that has no panel to give", () => {
    const page = draw(null);
    expect(page.host.querySelectorAll("a[data-peek]")).toHaveLength(0);
    const words = [...page.host.querySelectorAll("[data-return] s-link")].map((link) => link.textContent?.trim());
    expect(words).toContain("Open order in Shopify");
    expect(words).toContain("Read the chat (2 messages)");
    expect(page.panel()).toBeNull();
  });

  it("opens the order beside the request, read from Shopify, without leaving the page", async () => {
    const page = draw({ order: { kind: "order", order: anOrder() } });
    const [top, number] = page.links("order");
    expect(top.textContent).toBe("View order");
    expect(number.textContent).toBe("#1005");
    // Still real links: to the order in Shopify's own admin.
    for (const link of [top, number]) {
      expect(link.getAttribute("href")).toBe("https://alpine.myshopify.com/admin/orders/100500");
      expect(link.getAttribute("target")).toBe("_top");
    }
    expect(page.panel()).toBeNull();

    expect(await page.press(number)).toEqual({ followed: false });
    // Asked for by the app's own row id, never Shopify's.
    expect(page.asked).toEqual([["r1", "order"]]);
    const panel = page.panel()!;
    expect(panel.getAttribute("aria-label")).toBe("Order #1005");
    expect(page.state()).toBeNull();

    // The third column of the page, beside the request: inside the page's own grid, which makes room for it.
    const grid = page.host.querySelector<HTMLElement>(".shopi-returns")!;
    expect(panel.parentElement).toBe(grid);
    expect(grid.getAttribute("data-peeking")).toBe("order");
    expect([...grid.children].filter((child) => child.tagName !== "STYLE").map((child) => child.className)).toEqual([
      "shopi-returns-list",
      "shopi-return",
      "shopi-panel",
    ]);
    const cards = [...panel.querySelectorAll("[data-peek-card]")].map((card) => card.getAttribute("data-peek-card"));
    expect(cards).toEqual([
      "state",
      "unfulfilled",
      "parcel",
      "parcel",
      "payment",
      "returns",
      "timeline",
      "notes",
      "customer",
      "details",
      "risk",
      "tags",
    ]);

    expect([...page.card("state")!.querySelectorAll("s-badge")].map((badge) => badge.textContent)).toEqual(["Paid", "Partially fulfilled"]);
    expect(page.card("state")!.textContent).toContain("from Online Store");

    // What is still to go, in the quantity still to go, and no sum worked out for a part of a line.
    const waiting = page.card("unfulfilled")!;
    expect(waiting.querySelector("h3")!.textContent).toBe("Unfulfilled1 item");
    expect([...waiting.querySelectorAll("[data-line]")].map((line) => line.textContent)).toEqual([
      "Camp BlanketGreen · SKU: BLANKET-GRN$40.50 × 1",
    ]);

    // Each parcel with what went in it and how to follow it.
    const parcels = [...panel.querySelectorAll<HTMLElement>('[data-peek-card="parcel"]')];
    expect(parcels[0].querySelector("h3")!.textContent).toBe(`${shipmentLabel("DELIVERED")}#1005-F1`);
    expect(parcels[0].textContent).toContain("Delivered ");
    expect([...parcels[0].querySelectorAll("[data-line]")].map((line) => line.textContent)).toEqual(["Trail Mug$12.00 × 2$24.00"]);
    const tracked = [...parcels[0].querySelectorAll("a")];
    // A link only where Shopify gave an https address; the other number is plain text.
    expect(tracked.map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("target"), link.getAttribute("rel")])).toEqual([
      ["UPS 1Z999", "https://ups.example/track/1Z999", "_blank", "noopener noreferrer"],
    ]);
    expect(parcels[0].textContent).toContain("Other ABC");
    expect(parcels[1].querySelector("h3")!.textContent).toBe("In transit#1005-F2");
    expect(parcels[1].textContent).toContain("Sent ");
    expect(parcels[1].textContent).toContain("No tracking number");
    // The lines are under their parcels: not listed a second time.
    expect(page.card("items")).toBeNull();
    expect(panel.querySelector("[data-peek-more]")).toBeNull();

    const sums = [...page.card("payment")!.querySelectorAll("dt")].map((term, index) => [
      term.textContent,
      page.card("payment")!.querySelectorAll("dd")[index].textContent,
    ]);
    // A discount, a refund and a debt of nothing get no line.
    expect(sums).toEqual([
      ["Subtotal · 5 items", "$145.50"],
      ["Shipping · Standard", "$0.00"],
      ["Tax", "$5.16"],
      ["Total", "$150.66"],
      ["Paid", "$150.66"],
    ]);
    expect(page.card("payment")!.textContent).toContain("Paid with bogus");
    expect(page.card("refunds")).toBeNull();

    expect([...page.card("returns")!.querySelectorAll("li")].map((one) => one.textContent)).toEqual([
      "#1005-R1Waiting for your answer",
    ]);
    const events = [...page.card("timeline")!.querySelectorAll("li")];
    expect(events).toHaveLength(2);
    expect(events[0].querySelector("span")!.textContent).toBe("The customer requested return #1005-R1 through Shopi Assist.");
    expect(events[0].querySelector("time")!.getAttribute("datetime")).toBe("2026-12-04T15:13:48.000Z");
    // An event Shopify did not date is listed without a date.
    expect(events[1].querySelector("time")).toBeNull();

    // What the customer and Shopify wrote is drawn as text, never as markup.
    expect(page.card("notes")!.querySelector("p")!.textContent).toBe('Leave it with the neighbour <img src=x onerror="alert(1)">');
    expect(events[1].textContent).toBe("Jane Example placed this order <b>online</b>.");
    expect(panel.querySelector("img, b")).toBeNull();

    const who = page.card("customer")!;
    expect([...who.querySelectorAll("dt")].map((term) => term.textContent)).toEqual([
      "Contact information",
      "Shipping address",
      "Billing address",
    ]);
    expect([...who.querySelectorAll("dd")].map((line) => line.textContent)).toEqual([
      "Jane Example",
      "jane@example.com",
      "+1 555 0100",
      "12 Example Street",
      "Springfield IL 62701",
      "Same as shipping address",
    ]);
    expect(page.card("details")!.textContent).toBe("Gift wrapYes");
    expect(page.card("risk")!.querySelector("s-badge")!.textContent).toBe("Low");
    expect([...page.card("tags")!.querySelectorAll("s-badge")].map((tag) => tag.textContent)).toEqual(["vip", "chat-order"]);

    // Shopify's own page of the order is one press away, in a new tab: the merchant
    // asked for that, so the request and its panel stay where they are.
    const full = panel.querySelector<HTMLAnchorElement>("[data-peek-full]")!;
    expect(full.textContent).toBe("Open in Shopify");
    expect(full.getAttribute("href")).toBe("https://alpine.myshopify.com/admin/orders/100500");
    expect(full.getAttribute("target")).toBe("_blank");
    expect(full.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("says what the order no longer is, what was taken off or given back, and leaves out what Shopify did not say", async () => {
    const page = draw({
      order: {
        kind: "order",
        order: anOrder({
          cancelledAt: "2026-11-21T10:00:00.000Z",
          cancelReason: "CUSTOMER",
          closedAt: "2026-11-21T10:00:05.000Z",
          test: true,
          channel: "",
          payment: "REFUNDED",
          fulfillment: "",
          discounts: usd("5.00"),
          discountCodes: ["WINTER10", "VIP"],
          refunded: usd("150.66"),
          outstanding: usd("3.00"),
          refunds: [{ at: "2026-11-22T10:00:00.000Z", note: "Wrong size", sum: usd("150.66") }, { at: null, note: "", sum: null }],
          moreItems: true,
          itemCount: null,
          unfulfilled: [],
          shipments: [],
          paidWith: [],
          returns: [],
          risk: "",
          note: "",
          details: [],
          tags: [],
          customer: null,
          timeline: null,
        }),
      },
    });
    await page.press(page.links("order")[0]);
    const panel = page.panel()!;
    expect([...page.card("state")!.querySelectorAll("s-badge")].map((badge) => badge.textContent)).toEqual([
      "Cancelled",
      "Refunded",
      "Archived",
      "Test order",
    ]);
    expect(page.card("state")!.textContent).toContain("The customer changed or cancelled the order");
    expect(page.card("state")!.textContent).not.toContain(" from ");
    // Nothing sent and nothing waiting: the order's lines are listed as they were ordered.
    expect([...page.card("items")!.querySelectorAll("[data-line]")]).toHaveLength(2);
    expect(panel.querySelector("[data-peek-more]")!.textContent).toBe("The order holds more items than are listed here.");
    const payment = page.card("payment")!.textContent ?? "";
    // The items are counted from the lines where Shopify gave no count.
    expect(payment).toContain("Subtotal · 5 items");
    expect(payment).toContain("Discounts · WINTER10, VIP−$5.00");
    expect(payment).toContain("Refunded−$150.66");
    expect(payment).toContain("Still to pay$3.00");
    expect(payment).not.toContain("Paid with");
    expect([...page.card("refunds")!.querySelectorAll("li")].map((one) => one.textContent)).toEqual([
      expect.stringMatching(/\$150\.66Wrong size$/),
      "Refund",
    ]);
    expect(page.card("notes")!.textContent).toContain("No notes from the customer");
    for (const absent of ["unfulfilled", "parcel", "returns", "timeline", "customer", "details", "risk", "tags"]) {
      expect(page.card(absent), absent).toBeNull();
    }
  });

  it("opens the chat beside the request, with what the customer wrote drawn as text", async () => {
    const page = draw({ chat: { kind: "chat", chat: aChat() } });
    const [link] = page.links("chat");
    expect(link.textContent).toBe("Read the chat (2 messages)");
    expect(link.getAttribute("href")).toBe("/app/conversations?id=chat-1");
    expect(link.hasAttribute("target")).toBe(false);

    expect(await page.press(link)).toEqual({ followed: false });
    expect(page.asked).toEqual([["r1", "chat"]]);
    const panel = page.panel()!;
    expect(panel.getAttribute("aria-label")).toBe("Chat for #1005-R1");
    expect(page.card("about")!.textContent).toContain("2 messages");
    expect([...page.card("about")!.querySelectorAll("s-badge")].map((badge) => badge.textContent)).toEqual(["Guest", "Thumbs down"]);

    const turns = [...page.card("chat")!.querySelectorAll(".shopi-turn")];
    expect(turns.map((turn) => turn.getAttribute("data-from"))).toEqual(["user", "assistant"]);
    // Text, never markup: no picture is made of what a customer typed, and the assistant's link is plain.
    expect(turns[0].querySelector(".shopi-bubble")!.textContent).toBe('It is too small <img src=x onerror="alert(1)">');
    expect(page.card("chat")!.querySelector("img")).toBeNull();
    expect(page.card("chat")!.querySelector("a")).toBeNull();
    expect(turns[1].textContent).toContain("form");

    const full = panel.querySelector("[data-peek-full]")!;
    expect(full.tagName.toLowerCase()).toBe("s-link");
    expect(full.textContent).toBe("Open in Conversations");
    expect(full.getAttribute("href")).toBe("/app/conversations?id=chat-1");
  });

  describe("writing to the customer from the chat's panel", () => {
    // Asked for by the merchant: the chat opened beside a return request can be
    // answered there, and keeps itself up to date, as on the Conversations page.
    const said = (id: string, role: "user" | "assistant" | "staff", content: string) => ({
      id,
      role,
      content,
      at: "2026-12-04T10:05:00.000Z",
    });
    const type = (host: HTMLElement, value: string) =>
      act(() => {
        const field = host.querySelector("[data-reply] s-text-area") as HTMLElement & { value: string };
        field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const send = (host: HTMLElement) =>
      act(async () => {
        [...host.querySelectorAll<HTMLElement>("[data-reply] s-button")].find((button) => button.textContent === "Send")!.click();
      });
    const from = (page: ReturnType<typeof draw>) =>
      [...page.card("chat")!.querySelectorAll(".shopi-turn")].map((turn) => turn.getAttribute("data-from"));
    const open = async (props: Partial<ReturnsBoardProps>, chat: ChatPeek = aChat()) => {
      const page = draw({ chat: { kind: "chat", chat } }, props);
      await page.press(page.links("chat")[0]);
      return page;
    };

    it("has no field on a page that gives no way to send", async () => {
      const page = await open({});
      expect(page.card("chat")!.querySelector("[data-reply]")).toBeNull();
    });

    it("sends what was typed into the request's own chat, and shows it there as a person's", async () => {
      const sent: Array<[string, string]> = [];
      const page = await open({
        readThread: async () => null,
        sendReply: async (id, text) => {
          sent.push([id, text]);
          return { ok: true, message: said("m3", "staff", text) };
        },
      });
      const reply = page.card("chat")!.querySelector("[data-reply]")!;
      expect(reply.querySelector("s-text-area")!.getAttribute("label")).toBe("Message to the customer");
      expect(reply.querySelector("[data-reply-note]")!.textContent).toContain("takes over this chat");
      // Nothing to send yet.
      expect(reply.querySelector("s-button")!.hasAttribute("disabled")).toBe(true);

      type(page.host, "Sam here. Your return is approved.");
      await send(page.host);
      // The chat the request's row names: the one the panel shows.
      expect(sent).toEqual([["chat-1", "Sam here. Your return is approved."]]);
      expect(from(page)).toEqual(["user", "assistant", "staff"]);
      expect(page.card("chat")!.querySelectorAll(".shopi-turn")[2].textContent).toContain("Sam here. Your return is approved.");
      expect((page.host.querySelector("[data-reply] s-text-area") as HTMLElement).getAttribute("value")).toBe("");
      expect(page.card("about")!.textContent).toContain("3 messages");
      expect([...page.card("about")!.querySelectorAll("s-badge")].map((badge) => badge.textContent)).toContain("Staff replied");
      expect(page.card("chat")!.querySelector("[data-reply-note]")!.textContent).toContain("has stopped replying");
    });

    it("keeps what was typed, with the reason under it, when it could not be sent", async () => {
      const page = await open({
        readThread: async () => null,
        sendReply: async () => ({ ok: false, error: "That message couldn't be sent. Try again." }),
      });
      type(page.host, "Hello?");
      await send(page.host);
      const field = page.host.querySelector("[data-reply] s-text-area") as HTMLElement;
      expect(field.getAttribute("value")).toBe("Hello?");
      expect(field.getAttribute("error")).toBe("That message couldn't be sent. Try again.");
      expect(from(page)).toEqual(["user", "assistant"]);
      // The page around it is as it was.
      expect(page.host.querySelector("[data-return]")).not.toBeNull();
    });

    it("shows what the customer writes while the panel is open, without a reload", async () => {
      vi.useFakeTimers();
      try {
        const base = aChat().messages;
        let now: ChatPeek["messages"] | null = null;
        const read: string[] = [];
        const page = await open({
          readThread: async (id) => {
            read.push(id);
            return now;
          },
          sendReply: async (_id, text) => ({ ok: true, message: said("m3", "staff", text) }),
        });
        // Read as it opens: the panel may have been filled from a read a little old.
        expect(read).toEqual(["chat-1"]);
        expect(from(page)).toEqual(["user", "assistant"]);

        now = [...base, said("m3", "user", "Is anyone there?")];
        await act(async () => {
          await vi.advanceTimersByTimeAsync(4000);
        });
        expect(from(page)).toEqual(["user", "assistant", "user"]);
        expect(page.card("chat")!.querySelectorAll(".shopi-turn")[2].textContent).toContain("Is anyone there?");

        // A read that lacks a message already shown is dropped, and one that fails changes nothing.
        now = base;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(4000);
        });
        expect(from(page)).toHaveLength(3);
        now = null;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(4000);
        });
        expect(from(page)).toHaveLength(3);

        // Closed, it asks no more.
        const asked = read.length;
        page.escape();
        await vi.advanceTimersByTimeAsync(20000);
        expect(read).toHaveLength(asked);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not carry a message half typed to another request's chat", async () => {
      const sent: Array<[string, string]> = [];
      const page = draw(
        { chat: { kind: "chat", chat: aChat() } },
        {
          rows: [row("r1"), row("r2", { conversation: { id: "chat-2", startedAt: "2026-12-04T09:50:00.000Z", messages: 2 } })],
          openId: "r1",
          readThread: async () => null,
          sendReply: async (id, text) => {
            sent.push([id, text]);
            return { ok: true, message: said("m9", "staff", text) };
          },
        },
      );
      await page.press(page.links("chat")[0]);
      type(page.host, "For the first customer");
      await act(async () => page.render({ openId: "r2" }));
      await act(async () => {});
      expect((page.host.querySelector("[data-reply] s-text-area") as HTMLElement).getAttribute("value")).toBe("");
      type(page.host, "For the second");
      await send(page.host);
      expect(sent).toEqual([["chat-2", "For the second"]]);
    });
  });

  it("opens the chat's own page in a new tab, as the app inside the admin, where the page can say that address", async () => {
    // Asked for by the merchant, as for "Open in Shopify": the request and its panel stay where they are.
    const paths: string[] = [];
    const page = draw(
      { chat: { kind: "chat", chat: aChat() } },
      {
        newTabHref: (path) => {
          paths.push(path);
          return appPageInAdmin("alpine.myshopify.com", "abc123", path);
        },
      },
    );
    await page.press(page.links("chat")[0]);
    const full = page.panel()!.querySelector<HTMLAnchorElement>("[data-peek-full]")!;
    expect(full.tagName.toLowerCase()).toBe("a");
    expect(full.textContent).toBe("Open in Conversations");
    expect(full.getAttribute("href")).toBe("https://alpine.myshopify.com/admin/apps/abc123/app/conversations?id=chat-1");
    expect(full.getAttribute("target")).toBe("_blank");
    expect(full.getAttribute("rel")).toBe("noopener noreferrer");
    expect(new Set(paths)).toEqual(new Set(["/app/conversations?id=chat-1"]));

    // A page that cannot say it keeps the link in this tab: the app's bare address in a new tab has no session.
    act(() => root?.unmount());
    document.body.replaceChildren();
    const plain = draw({ chat: { kind: "chat", chat: aChat() } }, { newTabHref: () => null });
    await plain.press(plain.links("chat")[0]);
    const same = plain.panel()!.querySelector("[data-peek-full]")!;
    expect(same.tagName.toLowerCase()).toBe("s-link");
    expect(same.getAttribute("href")).toBe("/app/conversations?id=chat-1");
    expect(same.hasAttribute("target")).toBe(false);
  });

  it("gives the admin's address only for one of the app's own pages of a real shop", () => {
    expect(appPageInAdmin("alpine.myshopify.com", "abc123", "/app/conversations?id=x")).toBe(
      "https://alpine.myshopify.com/admin/apps/abc123/app/conversations?id=x",
    );
    for (const [shop, key, path] of [
      ["", "abc123", "/app/conversations"],
      ["alpine.myshopify.com", "", "/app/conversations"],
      ["evil.example", "abc123", "/app/conversations"],
      ["alpine.myshopify.com/x", "abc123", "/app/conversations"],
      ["alpine.myshopify.com", "abc/../123", "/app/conversations"],
      ["alpine.myshopify.com", "abc123", "//evil.example/app/"],
      ["alpine.myshopify.com", "abc123", "/app//evil.example"],
      ["alpine.myshopify.com", "abc123", "https://evil.example/app/"],
      ["alpine.myshopify.com", "abc123", "/auth/login"],
    ]) {
      expect(appPageInAdmin(shop, key, path), `${shop} ${key} ${path}`).toBeNull();
    }
  });

  it("leaves a press that asks for a new tab or window to the browser", async () => {
    const page = draw({ order: { kind: "order", order: anOrder() }, chat: { kind: "chat", chat: aChat() } });
    for (const how of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      expect(await page.press(page.links("order")[0], how), JSON.stringify(how)).toEqual({ followed: true });
      expect(await page.press(page.links("chat")[0], how), JSON.stringify(how)).toEqual({ followed: true });
    }
    expect(page.panel()).toBeNull();
    expect(page.asked).toEqual([]);
  });

  it("is asked for as the pointer arrives, so that it is there when the link is pressed, and not asked twice", async () => {
    const page = draw({ order: { kind: "order", order: anOrder() }, chat: { kind: "chat", chat: aChat() } });
    const [top, number] = page.links("order");
    await page.hover(top);
    expect(page.asked).toEqual([["r1", "order"]]);
    expect(page.panel()).toBeNull();

    await page.press(top);
    expect(page.card("payment")).not.toBeNull();
    await page.escape();
    expect(page.panel()).toBeNull();
    // The other link to the same order, and the keyboard arriving at it, use what was read.
    await act(async () => number.focus());
    await page.press(number);
    expect(page.card("payment")).not.toBeNull();
    expect(page.asked).toEqual([["r1", "order"]]);

    await page.escape();
    await page.press(page.links("chat")[0]);
    expect(page.asked).toEqual([
      ["r1", "order"],
      ["r1", "chat"],
    ]);
  });

  it("shows that it is being read, and closes by Escape or its button, giving its column back", async () => {
    let arrive: (value: ReturnPeek | null) => void = () => {};
    const slow = new Promise<ReturnPeek | null>((resolve) => (arrive = resolve));
    const page = draw({ order: slow, chat: { kind: "chat", chat: aChat() } });
    await page.press(page.links("order")[0]);
    expect(page.state()).toBe("loading");
    expect(page.panel()!.textContent).toContain("Reading the order from Shopify");
    // The heading is there at once, from what the page already knows.
    expect(page.panel()!.getAttribute("aria-label")).toBe("Order #1005");

    await page.escape();
    expect(page.panel()).toBeNull();
    // An answer that arrives after the panel was closed opens nothing.
    await act(async () => arrive({ kind: "order", order: anOrder({ name: "#1005-A" }) }));
    expect(page.panel()).toBeNull();

    await page.press(page.links("order")[0]);
    expect(page.panel()!.getAttribute("aria-label")).toBe("Order #1005-A");
    await page.escape();
    expect(page.panel()).toBeNull();
    expect(page.host.querySelector(".shopi-returns")!.hasAttribute("data-peeking")).toBe(false);

    await page.press(page.links("chat")[0]);
    await act(async () => {
      page.panel()!.querySelector(".shopi-panel-tools s-button")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(page.panel()).toBeNull();
    // The request is still laid out behind it, untouched.
    expect(page.host.querySelector("[data-return]")).not.toBeNull();
  });

  it("says so when it could not be read, with the page around it unharmed, and can be asked again", async () => {
    const page = draw({ order: null, chat: new Error("Failed to fetch") });
    await page.press(page.links("order")[0]);
    expect(page.state()).toBe("failed");
    expect(page.card("payment")).toBeNull();
    // The way to Shopify's own page of the order is still there.
    expect(page.panel()!.querySelector("[data-peek-full]")?.getAttribute("href")).toBe(
      "https://alpine.myshopify.com/admin/orders/100500",
    );
    expect(page.host.querySelector("[data-return]")).not.toBeNull();

    page.answer.order = { kind: "order", order: anOrder() };
    const again = [...page.panel()!.querySelectorAll("s-button")].find((button) => button.textContent?.trim() === "Try again")!;
    await act(async () => {
      again.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(page.asked).toEqual([
      ["r1", "order"],
      ["r1", "order"],
    ]);
    expect(page.state()).toBeNull();
    expect(page.card("payment")).not.toBeNull();

    // A read that throws is the same to the page as one that gave nothing.
    await page.escape();
    await page.press(page.links("chat")[0]);
    expect(page.state()).toBe("failed");
    expect(page.host.querySelector("[data-return]")).not.toBeNull();
  });

  it("stays open as another request is picked, and shows the same of that one", async () => {
    const rows = [row("r1"), row("r2", { returnName: "#1006-R1", orderName: "#1006", orderAdminId: "100600", conversation: null })];
    const page = draw({ order: { kind: "order", order: anOrder() }, chat: { kind: "chat", chat: aChat() } }, { rows, openId: "r1" });
    await page.press(page.links("order")[0]);
    expect(page.panel()!.getAttribute("aria-label")).toBe("Order #1005");

    await act(async () => page.render({ rows, openId: "r2" }));
    // The panel is where it was, now for the request beside it, read by that request's own row id.
    expect(page.asked).toEqual([
      ["r1", "order"],
      ["r2", "order"],
    ]);
    expect(page.panel()!.querySelector<HTMLAnchorElement>("[data-peek-full]")!.getAttribute("href")).toBe(
      "https://alpine.myshopify.com/admin/orders/100600",
    );
    expect(page.card("payment")).not.toBeNull();

    // Back at the first: shown at once from what was read, and not asked again so soon.
    await act(async () => page.render({ rows, openId: "r1" }));
    expect(page.card("payment")).not.toBeNull();
    expect(page.asked).toHaveLength(2);

    // The chat of a request that has none on record is not a panel that failed: there is no panel.
    await page.press(page.links("chat")[0]);
    expect(page.panel()!.getAttribute("aria-label")).toBe("Chat for #1005-R1");
    await act(async () => page.render({ rows, openId: "r2" }));
    expect(page.panel()).toBeNull();
    expect(page.links("chat")).toHaveLength(0);
    expect(page.asked).toHaveLength(3);
  });
});
