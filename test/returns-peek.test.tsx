// @vitest-environment jsdom
/**
 * The side panel on the Returns page: the order a return is for and the chat
 * it was sent from, shown beside the request without leaving the page.
 */
import type { PrismaClient } from "@prisma/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { shipmentLabel, type ChatPeek, type ChatReturnRow, type OrderPeek, type PeekKind } from "../app/assistant/chat-returns";
import {
  ORDER_PEEK_LINES,
  peekReturnChat,
  peekReturnOrder,
  rememberChatReturn,
  RETURN_ORDER_QUERY,
} from "../app/assistant/chat-returns.server";
import { appendExchange, createConversation } from "../app/assistant/store.server";
import type { ReturnPeek } from "../app/components/return-peek";
import { ReturnsBoard, type ReturnsBoardProps } from "../app/components/ReturnsBoard";
import { SidePanel } from "../app/components/SidePanel";
import { createTestDb } from "./helpers/db";
import { fakeGraphql } from "./helpers/fakes";

const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";

const made = (number: number, order = 1005) => ({
  returnId: `gid://shopify/Return/${number}`,
  returnName: `#${order}-R1`,
  orderId: `gid://shopify/Order/${order}00`,
  orderName: `#${order}`,
});

const bag = (amount: string) => ({ shopMoney: { amount, currencyCode: "USD" } });

/** An order as Shopify gives it back to the panel's question. */
const orderNode = (over: Record<string, unknown> = {}) => ({
  name: "#1005",
  createdAt: "2026-11-20T14:09:30Z",
  cancelledAt: null,
  displayFinancialStatus: "PAID",
  displayFulfillmentStatus: "FULFILLED",
  paymentGatewayNames: ["  bogus  ", "", "gift_card"],
  currentSubtotalPriceSet: bag("64.5"),
  totalShippingPriceSet: bag("0.0"),
  currentTotalDiscountsSet: bag("0.0"),
  currentTotalTaxSet: bag("5.16"),
  currentTotalPriceSet: bag("69.66"),
  totalRefundedSet: bag("0.00"),
  shippingLine: { title: " Standard " },
  lineItems: {
    pageInfo: { hasNextPage: false },
    nodes: [
      {
        title: "Trail Mug",
        variantTitle: "Default Title",
        sku: null,
        quantity: 2,
        image: { url: "http://cdn.example/mug.jpg", altText: "A mug" },
        discountedUnitPriceSet: bag("12.0"),
        discountedTotalSet: bag("24.0"),
      },
      {
        title: "Camp Blanket",
        variantTitle: "Green",
        sku: " BLANKET-GRN ",
        quantity: 1,
        image: { url: "https://cdn.shopify.com/s/files/blanket_96x96.jpg", altText: "A green blanket" },
        discountedUnitPriceSet: bag("40.5"),
        discountedTotalSet: bag("40.5"),
      },
    ],
  },
  fulfillments: [
    {
      displayStatus: "DELIVERED",
      createdAt: "2026-11-21T08:00:00Z",
      deliveredAt: "2026-11-24T09:00:00Z",
      trackingInfo: [
        { company: "UPS", number: "1Z999", url: "https://ups.example/track/1Z999" },
        { company: "Other", number: "ABC", url: "javascript:alert(1)" },
        { company: null, number: null, url: null },
      ],
    },
    null,
    { displayStatus: "IN_TRANSIT", createdAt: "2026-11-22T08:00:00Z", deliveredAt: null, trackingInfo: [] },
  ],
  ...over,
});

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

  it("asks Shopify for the order the shop's own row names, and for nothing of who it is going to", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    const admin = fakeGraphql({ order: orderNode() });
    const order = await peekReturnOrder(db, SHOP_A, admin, await rowId(SHOP_A, made(1).returnId));

    expect(admin.calls).toHaveLength(1);
    expect(admin.calls[0].query).toBe(RETURN_ORDER_QUERY);
    // The order is the one on the row: the page named only the row.
    expect(admin.calls[0].variables).toEqual({ id: "gid://shopify/Order/100500" });
    expect(RETURN_ORDER_QUERY).not.toMatch(/email|phone|address|customer|note/i);

    expect(order).toEqual({
      name: "#1005",
      placedAt: "2026-11-20T14:09:30.000Z",
      cancelledAt: null,
      payment: "PAID",
      fulfillment: "FULFILLED",
      items: [
        {
          title: "Trail Mug",
          variant: "",
          sku: "",
          quantity: 2,
          // Not an https address: not drawn.
          image: null,
          unitPrice: { amount: "12.0", currencyCode: "USD" },
          total: { amount: "24.0", currencyCode: "USD" },
        },
        {
          title: "Camp Blanket",
          variant: "Green",
          sku: "BLANKET-GRN",
          quantity: 1,
          image: { url: "https://cdn.shopify.com/s/files/blanket_96x96.jpg", alt: "A green blanket" },
          unitPrice: { amount: "40.5", currencyCode: "USD" },
          total: { amount: "40.5", currencyCode: "USD" },
        },
      ],
      moreItems: false,
      subtotal: { amount: "64.5", currencyCode: "USD" },
      // Free delivery is still said; a discount, a tax or a refund of nought is not.
      shipping: { amount: "0.0", currencyCode: "USD" },
      shippingMethod: "Standard",
      discounts: null,
      tax: { amount: "5.16", currencyCode: "USD" },
      total: { amount: "69.66", currencyCode: "USD" },
      refunded: null,
      shipments: [
        {
          status: "DELIVERED",
          sentAt: "2026-11-21T08:00:00.000Z",
          deliveredAt: "2026-11-24T09:00:00.000Z",
          tracking: [
            { company: "UPS", number: "1Z999", url: "https://ups.example/track/1Z999" },
            // A link is kept only for an https address; the number still shows.
            { company: "Other", number: "ABC", url: "" },
          ],
        },
        { status: "IN_TRANSIT", sentAt: "2026-11-22T08:00:00.000Z", deliveredAt: null, tracking: [] },
      ],
      paidWith: ["bogus", "gift_card"],
    } satisfies OrderPeek);
  });

  it("says when the order holds more lines than it lists, and what was refunded or taken off", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    const many = Array.from({ length: ORDER_PEEK_LINES + 5 }, (_, index) => ({ title: `Item ${index}`, quantity: 1 }));
    const order = await peekReturnOrder(
      db,
      SHOP_A,
      fakeGraphql({
        order: orderNode({
          cancelledAt: "2026-11-21T10:00:00Z",
          currentTotalDiscountsSet: bag("5.00"),
          totalRefundedSet: bag("12.00"),
          lineItems: { pageInfo: { hasNextPage: true }, nodes: [null, ...many] },
        }),
      }),
      await rowId(SHOP_A, made(1).returnId),
    );
    expect(order?.items).toHaveLength(ORDER_PEEK_LINES);
    expect(order?.moreItems).toBe(true);
    expect(order?.cancelledAt).toBe("2026-11-21T10:00:00.000Z");
    expect(order?.discounts).toEqual({ amount: "5.00", currencyCode: "USD" });
    expect(order?.refunded).toEqual({ amount: "12.00", currencyCode: "USD" });
    // A line with no price is listed without one, never with a made-up sum.
    expect(order?.items[0]).toMatchObject({ title: "Item 0", unitPrice: null, total: null, image: null });
  });

  it("reads nothing for a row that is not this shop's, and asks Shopify nothing", async () => {
    await rememberChatReturn(db, { shop: SHOP_B, ...made(1) }, at("10:00"));
    const theirs = await rowId(SHOP_B, made(1).returnId);
    const admin = fakeGraphql({ order: orderNode() });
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
    expect(await peekReturnOrder(db, SHOP_A, fakeGraphql({ order: null }), id)).toBeNull();
    await expect(peekReturnOrder(db, SHOP_A, fakeGraphql(new Error("Throttled")), id)).rejects.toThrow("Throttled");
    // Shopify gave no name: the one noted with the request is used.
    const bare = await peekReturnOrder(db, SHOP_A, fakeGraphql({ order: { name: null } }), id);
    expect(bare).toMatchObject({ name: "#1005", items: [], shipments: [], paidWith: [], total: null, placedAt: null });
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

  it("takes the keyboard while it is open, keeps it, and gives it back", () => {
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
    expect(panel.getAttribute("role")).toBe("dialog");
    expect(panel.getAttribute("aria-modal")).toBe("true");
    expect(panel.getAttribute("aria-label")).toBe("Order #1005");
    expect(panel.querySelector("h2")?.textContent).toBe("Order #1005");
    expect(panel.textContent).toContain("What is shown");
    expect(document.activeElement).toBe(panel);
    // The page behind is out of reach.
    act(() => before.focus());
    expect(document.activeElement).toBe(panel);
    // What is inside it is not.
    act(() => panel.querySelector("a")!.focus());
    expect(document.activeElement).toBe(panel.querySelector("a"));

    act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    act(() => host.querySelector<HTMLElement>("[data-panel-shade]")!.click());
    act(() => void panel.querySelector(".shopi-panel-tools s-button")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(closed).toBe(3);
    act(() => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(closed).toBe(3);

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
  const anOrder = (over: Partial<OrderPeek> = {}): OrderPeek => ({
    name: "#1005",
    placedAt: "2026-11-20T14:09:30.000Z",
    cancelledAt: null,
    payment: "PAID",
    fulfillment: "FULFILLED",
    items: [
      { title: "Trail Mug", variant: "", sku: "", quantity: 2, image: null, unitPrice: usd("12.00"), total: usd("24.00") },
      { title: "Camp Blanket", variant: "Green", sku: "BLANKET-GRN", quantity: 1, image: null, unitPrice: usd("40.50"), total: usd("40.50") },
    ],
    moreItems: false,
    subtotal: usd("64.50"),
    shipping: usd("0.00"),
    shippingMethod: "Standard",
    discounts: null,
    tax: usd("5.16"),
    total: usd("69.66"),
    refunded: null,
    shipments: [
      {
        status: "DELIVERED",
        sentAt: "2026-11-21T08:00:00.000Z",
        deliveredAt: "2026-11-24T09:00:00.000Z",
        tracking: [
          { company: "UPS", number: "1Z999", url: "https://ups.example/track/1Z999" },
          { company: "Other", number: "ABC", url: "" },
        ],
      },
      { status: "IN_TRANSIT", sentAt: "2026-11-22T08:00:00.000Z", deliveredAt: null, tracking: [] },
    ],
    paidWith: ["bogus"],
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

    expect([...page.card("state")!.querySelectorAll("s-badge")].map((badge) => badge.textContent)).toEqual(["Paid", "Fulfilled"]);
    expect(page.card("state")!.textContent).toContain("Placed");
    const lines = [...page.card("items")!.querySelectorAll("[data-line]")].map((line) => line.textContent);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Trail Mug");
    expect(lines[0]).toContain("$12.00 × 2");
    expect(lines[1]).toContain("Green · SKU: BLANKET-GRN");
    expect(page.card("items")!.textContent).not.toContain("more items");

    const sums = [...page.card("payment")!.querySelectorAll("dt")].map((term, index) => [
      term.textContent,
      page.card("payment")!.querySelectorAll("dd")[index].textContent,
    ]);
    // A discount and a refund of nothing get no line.
    expect(sums).toEqual([
      ["Subtotal", "$64.50"],
      ["Shipping · Standard", "$0.00"],
      ["Tax", "$5.16"],
      ["Total", "$69.66"],
    ]);
    expect(page.card("payment")!.textContent).toContain("Paid with bogus");

    const parcels = [...page.card("delivery")!.querySelectorAll(".shopi-parcel")];
    expect(parcels).toHaveLength(2);
    expect(parcels[0].textContent).toContain(shipmentLabel("DELIVERED"));
    const tracked = [...parcels[0].querySelectorAll("a")];
    // A link only where Shopify gave an https address; the other number is plain text.
    expect(tracked.map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("target"), link.getAttribute("rel")])).toEqual([
      ["UPS 1Z999", "https://ups.example/track/1Z999", "_blank", "noopener noreferrer"],
    ]);
    expect(parcels[0].textContent).toContain("Other ABC");
    expect(parcels[1].textContent).toContain("In transit");
    expect(parcels[1].textContent).toContain("No tracking number");

    // Shopify's own page of the order is one press away, out of the app's frame.
    const full = panel.querySelector<HTMLAnchorElement>("[data-peek-full]")!;
    expect(full.textContent).toBe("Open in Shopify");
    expect(full.getAttribute("href")).toBe("https://alpine.myshopify.com/admin/orders/100500");
    expect(full.getAttribute("target")).toBe("_top");
    // Nothing of who the order is going to.
    expect(panel.textContent).not.toMatch(/@|Customer|Address/);
  });

  it("says what the order no longer is, and what was taken off or given back", async () => {
    const page = draw({
      order: {
        kind: "order",
        order: anOrder({
          cancelledAt: "2026-11-21T10:00:00.000Z",
          payment: "REFUNDED",
          fulfillment: "",
          discounts: usd("5.00"),
          refunded: usd("69.66"),
          moreItems: true,
          shipments: [],
          paidWith: [],
        }),
      },
    });
    await page.press(page.links("order")[0]);
    expect([...page.card("state")!.querySelectorAll("s-badge")].map((badge) => badge.textContent)).toEqual(["Cancelled", "Refunded"]);
    expect(page.card("items")!.textContent).toContain("The order holds more items than are listed here.");
    const payment = page.card("payment")!.textContent ?? "";
    expect(payment).toContain("Discounts−$5.00");
    expect(payment).toContain("Refunded$69.66");
    expect(payment).not.toContain("Paid with");
    expect(page.card("delivery")).toBeNull();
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
    expect(page.card("items")).not.toBeNull();
    await page.escape();
    expect(page.panel()).toBeNull();
    // The other link to the same order, and the keyboard arriving at it, use what was read.
    await act(async () => number.focus());
    await page.press(number);
    expect(page.card("items")).not.toBeNull();
    expect(page.asked).toEqual([["r1", "order"]]);

    await page.escape();
    await page.press(page.links("chat")[0]);
    expect(page.asked).toEqual([
      ["r1", "order"],
      ["r1", "chat"],
    ]);
  });

  it("shows that it is being read, and closes by Escape, the dimmed page or its button", async () => {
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
    await act(async () => page.host.querySelector<HTMLElement>("[data-panel-shade]")!.click());
    expect(page.panel()).toBeNull();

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
    expect(page.card("items")).toBeNull();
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
    expect(page.card("items")).not.toBeNull();

    // A read that throws is the same to the page as one that gave nothing.
    await page.escape();
    await page.press(page.links("chat")[0]);
    expect(page.state()).toBe("failed");
    expect(page.host.querySelector("[data-return]")).not.toBeNull();
  });

  it("belongs to the request beside it, and is not drawn over another", async () => {
    const rows = [row("r1"), row("r2", { returnName: "#1006-R1", orderName: "#1006", orderAdminId: "100600", conversation: null })];
    const page = draw({ order: { kind: "order", order: anOrder() } }, { rows, openId: "r1" });
    await page.press(page.links("order")[0]);
    expect(page.panel()).not.toBeNull();
    page.render({ rows, openId: "r2" });
    expect(page.panel()).toBeNull();
    // A request with no chat on record has no chat to open.
    expect(page.links("chat")).toHaveLength(0);
    await page.press(page.links("order")[0]);
    expect(page.asked).toEqual([
      ["r1", "order"],
      ["r2", "order"],
    ]);
  });
});
