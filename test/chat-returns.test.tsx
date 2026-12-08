// @vitest-environment jsdom
import type { PrismaClient } from "@prisma/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  formatMoney,
  fulfillmentLabel,
  paymentLabel,
  sumMoney,
  type ChatReturnRow,
} from "../app/assistant/chat-returns";
import {
  approveChatReturn,
  countWaitingReturns,
  declineChatReturn,
  listChatReturns,
  rememberChatReturn,
} from "../app/assistant/chat-returns.server";
import { appendExchange, createConversation, deleteShopData } from "../app/assistant/store.server";
import { CountDot, countText } from "../app/components/CountDot";
import { ReturnsBoard, type ReturnsBoardProps } from "../app/components/ReturnsBoard";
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

const usd = (amount: string) => ({ shopMoney: { amount, currencyCode: "USD" } });

/** A return as Shopify gives it back. */
const node = (number: number, status: string, over: Record<string, unknown> = {}) => ({
  id: `gid://shopify/Return/${number}`,
  status,
  requestApprovedAt: null,
  closedAt: null,
  decline: null,
  order: {
    createdAt: "2026-11-20T14:09:30Z",
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "FULFILLED",
    currentTotalPriceSet: usd("64.5"),
    fulfillments: [{ deliveredAt: "2026-11-24T09:00:00Z" }, { deliveredAt: null }, { deliveredAt: "2026-11-26T14:57:53Z" }],
  },
  returnLineItems: {
    nodes: [
      {
        quantity: 2,
        customerNote: "Too small",
        returnReasonDefinition: { name: "Size was too small" },
        withCodeDiscountedTotalPriceSet: usd("24.0"),
        fulfillmentLineItem: {
          lineItem: {
            title: "Trail Mug",
            variantTitle: "Default Title",
            sku: null,
            image: null,
            discountedUnitPriceSet: usd("12.0"),
          },
        },
      },
      {
        quantity: 1,
        customerNote: "Too small",
        returnReasonDefinition: { name: "Size was too small" },
        withCodeDiscountedTotalPriceSet: usd("40.5"),
        fulfillmentLineItem: {
          lineItem: {
            title: "Camp Blanket",
            variantTitle: "Green",
            sku: " BLANKET-GRN ",
            image: { url: "https://cdn.shopify.com/s/files/blanket_96x96.jpg", altText: "A green blanket" },
            discountedUnitPriceSet: usd("40.5"),
          },
        },
      },
    ],
  },
  ...over,
});

/** Who a return's order is going to, as Shopify gives it back. */
const person = (number: number, over: Record<string, unknown> = {}) => ({
  id: `gid://shopify/Return/${number}`,
  order: {
    email: "jane@example.com",
    phone: null,
    shippingAddress: {
      name: "Jane Example",
      phone: "+1 555 0100",
      formatted: ["12 Example Street", "Springfield IL 62701", "United States"],
    },
    ...over,
  },
});

/** Shopify answering each of the page's two questions with its own answer. */
const shopify = (returns: unknown, customers: unknown) => {
  const asked: Array<{ query: string; variables?: Record<string, unknown> }> = [];
  const fn = (async (query: string, variables?: Record<string, unknown>) => {
    asked.push({ query, variables });
    const answer = query.includes("ShopiAssistChatReturnCustomers") ? customers : returns;
    if (answer instanceof Error) throw answer;
    return answer;
  }) as ReturnType<typeof fakeGraphql>;
  fn.calls = asked;
  return fn;
};

describe("the return requests sent from the chat", () => {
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
  });
  const at = (time: string) => new Date(`2026-12-04T${time}:00Z`);

  it("are noted once each, for their own shop", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("11:00"));
    await rememberChatReturn(db, { shop: SHOP_B, ...made(1) }, at("10:30"));
    expect(await db.chatReturn.count({ where: { shop: SHOP_A } })).toBe(1);
    // The first note stands: when the shopper sent it.
    expect((await db.chatReturn.findFirst({ where: { shop: SHOP_A } }))!.createdAt).toEqual(at("10:00"));
    expect(await db.chatReturn.count({ where: { shop: SHOP_B } })).toBe(1);
  });

  it("are listed newest first, each as Shopify has it now", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1, 1005) }, at("10:00"));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(2, 1006) }, at("11:00"));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(3, 1007) }, at("12:00"));
    await rememberChatReturn(db, { shop: SHOP_B, ...made(4, 2001) }, at("12:30"));
    // Shopify answers in the order asked, with nothing for a return it no longer has.
    const admin = shopify(
      {
        nodes: [
          null,
          node(2, "DECLINED", { decline: { reason: "FINAL_SALE", note: " Sale items cannot come back. " } }),
          node(1, "REQUESTED"),
        ],
      },
      // Shopify still knows who return 3's order was for, though it no longer has the return;
      // and it names a return that is not this shop's.
      { nodes: [person(3), null, person(1), person(4, { email: "other@example.com" })] },
    );

    const { rows, live } = await listChatReturns(db, SHOP_A, admin);
    expect(live).toBe(true);
    // Only this shop's returns are asked about, in both questions.
    expect(admin.calls).toHaveLength(2);
    for (const call of admin.calls) {
      expect(call.variables).toEqual({
        ids: ["gid://shopify/Return/3", "gid://shopify/Return/2", "gid://shopify/Return/1"],
      });
    }
    expect(rows.map((row) => [row.orderName, row.state])).toEqual([
      ["#1007", null],
      ["#1006", "DECLINED"],
      ["#1005", "REQUESTED"],
    ]);
    expect(rows[2]).toEqual({
      id: expect.any(String),
      returnName: "#1005-R1",
      orderName: "#1005",
      orderAdminId: "100500",
      requestedAt: "2026-12-04T10:00:00.000Z",
      state: "REQUESTED",
      // A product with one version is not given a version's name.
      items: [
        {
          title: "Trail Mug",
          variant: "",
          sku: "",
          quantity: 2,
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
      value: { amount: "64.50", currencyCode: "USD" },
      reason: "Too small",
      reasonKind: "Size was too small",
      reasonWords: "Too small",
      approvedAt: null,
      closedAt: null,
      order: {
        placedAt: "2026-11-20T14:09:30.000Z",
        payment: "PAID",
        fulfillment: "FULFILLED",
        total: { amount: "64.5", currencyCode: "USD" },
        // The last parcel to arrive.
        deliveredAt: "2026-11-26T14:57:53.000Z",
      },
      customer: {
        name: "Jane Example",
        email: "jane@example.com",
        // The order has no phone number of its own: the address's is given.
        phone: "+1 555 0100",
        address: ["12 Example Street", "Springfield IL 62701", "United States"],
      },
      declined: null,
      // Noted before chats were: there is none to point at.
      conversation: null,
    });
    expect(rows[1].declined).toEqual({
      reason: "The item was a final sale",
      note: "Sale items cannot come back.",
    });
    // The page is given the app's own id for a row, never Shopify's.
    expect(JSON.stringify(rows)).not.toContain("gid://");
    // A return Shopify no longer has is given nobody's details, and no row another shop's.
    expect(rows[0]).toMatchObject({ state: null, order: null, customer: null, items: [], value: null });
    expect(rows[1].customer).toBeNull();
    expect(JSON.stringify(rows)).not.toContain("other@example.com");
  });

  it("are listed all the same when Shopify will not say who the orders are going to", async () => {
    await db.chatReturn.deleteMany();
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1, 1005) }, at("10:00"));
    const refused = shopify({ nodes: [node(1, "REQUESTED")] }, new Error("ACCESS_DENIED"));
    const { rows, live } = await listChatReturns(db, SHOP_A, refused);
    expect(live).toBe(true);
    expect(rows[0]).toMatchObject({ state: "REQUESTED", customer: null, order: { payment: "PAID" } });
    expect(rows[0].items).toHaveLength(2);

    // An order with nobody's details on it has no customer to show.
    const nobody = shopify(
      { nodes: [node(1, "REQUESTED")] },
      { nodes: [person(1, { email: null, shippingAddress: null })] },
    );
    expect((await listChatReturns(db, SHOP_A, nobody)).rows[0].customer).toBeNull();
  });

  it("show a picture only from an https address, and a total only when every price is known", async () => {
    await db.chatReturn.deleteMany();
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1, 1005) }, at("10:00"));
    const lines = node(1, "OPEN", { requestApprovedAt: "2026-12-04T12:00:00Z" }).returnLineItems.nodes;
    lines[0].withCodeDiscountedTotalPriceSet = null as never;
    lines[1].fulfillmentLineItem.lineItem.image = { url: "javascript:alert(1)", altText: "x" };
    const { rows } = await listChatReturns(
      db,
      SHOP_A,
      shopify(
        { nodes: [node(1, "OPEN", { requestApprovedAt: "2026-12-04T12:00:00Z", returnLineItems: { nodes: lines } })] },
        { nodes: [] },
      ),
    );
    expect(rows[0].items.map((item) => item.image)).toEqual([null, null]);
    expect(rows[0].items[0].total).toBeNull();
    expect(rows[0].value).toBeNull();
    expect(rows[0].approvedAt).toBe("2026-12-04T12:00:00.000Z");
  });

  it("point at the chat they were sent from, while that chat is still on record", async () => {
    const chat = await createConversation(db, { shop: SHOP_A, audience: "shopper", visitorId: "visitor-0001" });
    await appendExchange(db, SHOP_A, chat.id, "I want to return an order", "Here is the form.", { now: at("09:58") });
    const deleted = await createConversation(db, { shop: SHOP_A, audience: "shopper", visitorId: "visitor-0002" });
    const elsewhere = await createConversation(db, { shop: SHOP_B, audience: "shopper", visitorId: "visitor-0003" });
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1, 1005), conversationId: chat.id }, at("10:00"));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(2, 1006), conversationId: deleted.id }, at("10:01"));
    // An id that is another shop's chat is never followed.
    await rememberChatReturn(db, { shop: SHOP_A, ...made(3, 1007), conversationId: elsewhere.id }, at("10:02"));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(4, 1008) }, at("10:03"));
    await db.conversation.delete({ where: { id: deleted.id } });

    const { rows } = await listChatReturns(
      db,
      SHOP_A,
      fakeGraphql({ nodes: [node(4, "REQUESTED"), node(3, "REQUESTED"), node(2, "REQUESTED"), node(1, "REQUESTED")] }),
    );
    expect(rows.map((row) => [row.orderName, row.conversation])).toEqual([
      ["#1008", null],
      ["#1007", "gone"],
      ["#1006", "gone"],
      ["#1005", { id: chat.id, startedAt: expect.any(String), messages: 2 }],
    ]);
    await db.conversation.deleteMany();
  });

  it("are still listed, without their state, when Shopify cannot be asked", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    const { rows, live } = await listChatReturns(db, SHOP_A, fakeGraphql(new Error("timeout")));
    expect(live).toBe(false);
    expect(rows).toMatchObject([{ orderName: "#1005", state: null, items: [], reason: "" }]);
    // A shop with none does not ask Shopify at all.
    const idle = fakeGraphql({ nodes: [] });
    expect(await listChatReturns(db, SHOP_B, idle)).toEqual({ rows: [], live: true });
    expect(idle.calls).toEqual([]);
  });

  it("are approved for the shop that holds them, and the customer is told", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    const row = (await db.chatReturn.findFirst({ where: { shop: SHOP_A } }))!;
    const admin = fakeGraphql({
      returnApproveRequest: { return: { id: "gid://shopify/Return/1", status: "OPEN" }, userErrors: [] },
    });

    expect(await approveChatReturn(db, SHOP_A, admin, row.id)).toEqual({ ok: true });
    expect(admin.calls[0].variables).toEqual({
      input: { id: "gid://shopify/Return/1", notifyCustomer: true },
    });

    // Another shop cannot answer it, and neither can a made-up id or Shopify's own.
    for (const [shop, id] of [
      [SHOP_B, row.id],
      [SHOP_A, "gid://shopify/Return/1"],
      [SHOP_A, ""],
      [SHOP_A, undefined],
    ] as const) {
      const untouched = fakeGraphql({});
      expect(await approveChatReturn(db, shop, untouched, id)).toEqual({ ok: false, why: "not_found" });
      expect(untouched.calls).toEqual([]);
    }
  });

  it("are declined with one of Shopify's reasons and the merchant's message", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    const row = (await db.chatReturn.findFirst({ where: { shop: SHOP_A } }))!;
    const declined = { returnDeclineRequest: { return: { id: "gid://shopify/Return/1", status: "DECLINED" }, userErrors: [] } };

    const admin = fakeGraphql(declined);
    expect(
      await declineChatReturn(db, SHOP_A, admin, row.id, { reason: "RETURN_PERIOD_ENDED", note: "  It has been\n 45 days. " }),
    ).toEqual({ ok: true });
    expect(admin.calls[0].variables).toEqual({
      input: {
        id: "gid://shopify/Return/1",
        declineReason: "RETURN_PERIOD_ENDED",
        notifyCustomer: true,
        declineNote: "It has been 45 days.",
      },
    });

    // A reason that is not one of Shopify's is sent as "other", and no message as none.
    const plain = fakeGraphql(declined);
    await declineChatReturn(db, SHOP_A, plain, row.id, { reason: "because", note: null });
    expect(plain.calls[0].variables).toEqual({
      input: { id: "gid://shopify/Return/1", declineReason: "OTHER", notifyCustomer: true },
    });

    const untouched = fakeGraphql({});
    expect(await declineChatReturn(db, SHOP_B, untouched, row.id, { reason: "OTHER", note: "" })).toEqual({
      ok: false,
      why: "not_found",
    });
    expect(untouched.calls).toEqual([]);
  });

  it("are counted while they wait for an answer, as Shopify has them now", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1, 1005) }, at("10:00"));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(2, 1006) }, at("11:00"));
    await rememberChatReturn(db, { shop: SHOP_A, ...made(3, 1007) }, at("12:00"));
    await rememberChatReturn(db, { shop: SHOP_B, ...made(4, 2001) }, at("12:30"));

    const admin = fakeGraphql({
      nodes: [
        { id: "gid://shopify/Return/3", status: "REQUESTED" },
        { id: "gid://shopify/Return/2", status: "OPEN" },
        { id: "gid://shopify/Return/1", status: "REQUESTED" },
      ],
    });
    expect(await countWaitingReturns(db, SHOP_A, admin)).toBe(2);
    // Only this shop's returns are asked about.
    expect(admin.calls[0].variables).toEqual({
      ids: ["gid://shopify/Return/3", "gid://shopify/Return/2", "gid://shopify/Return/1"],
    });

    // A shop with none is not asked about, and has none waiting.
    const idle = fakeGraphql({ nodes: [] });
    expect(await countWaitingReturns(db, "new-shop.myshopify.com", idle)).toBe(0);
    expect(idle.calls).toEqual([]);
    // Shopify not answering is "not known", never "none".
    expect(await countWaitingReturns(db, SHOP_A, fakeGraphql(new Error("timeout")))).toBeNull();
  });

  it("say so when Shopify does not take the answer", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    const row = (await db.chatReturn.findFirst({ where: { shop: SHOP_A } }))!;
    const refusing = fakeGraphql({
      returnApproveRequest: { return: null, userErrors: [{ message: "Return is not in a requested state." }] },
    });
    expect(await approveChatReturn(db, SHOP_A, refusing, row.id)).toEqual({
      ok: false,
      why: "refused",
      detail: "Return is not in a requested state.",
    });
  });

  it("go with the rest of the shop's data when the shop's data is deleted", async () => {
    await rememberChatReturn(db, { shop: SHOP_A, ...made(1) }, at("10:00"));
    await rememberChatReturn(db, { shop: SHOP_B, ...made(2) }, at("10:00"));
    await deleteShopData(db, SHOP_A);
    expect(await db.chatReturn.count({ where: { shop: SHOP_A } })).toBe(0);
    expect(await db.chatReturn.count({ where: { shop: SHOP_B } })).toBe(1);
  });
});

describe("the red counter", () => {
  const draw = (count: number | null | undefined) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => root.render(<CountDot count={count} label="return requests waiting" />));
    const dot = host.querySelector(".shopi-count");
    const result = dot ? { text: dot.textContent, label: dot.getAttribute("aria-label") } : null;
    act(() => root.unmount());
    host.remove();
    return result;
  };

  it("shows the number, and nothing at all while there is nothing to count", () => {
    expect(draw(2)).toEqual({ text: "2", label: "2 return requests waiting" });
    expect(draw(0)).toBeNull();
    expect(draw(null)).toBeNull();
    expect(draw(undefined)).toBeNull();
  });

  it("stays a circle past ninety-nine", () => {
    expect(countText(99)).toBe("99");
    expect(countText(100)).toBe("99+");
    // The circle's own text is the number and nothing else: no styles inside it.
    expect(draw(140)).toEqual({ text: "99+", label: "140 return requests waiting" });
  });
});

describe("money on the Returns page", () => {
  it("is added up without losing a cent, and not at all when a sum is missing or in another currency", () => {
    const usd = (amount: string) => ({ amount, currencyCode: "USD" });
    expect(sumMoney([usd("0.1"), usd("0.2")])).toEqual({ amount: "0.30", currencyCode: "USD" });
    expect(sumMoney([usd("749.95"), usd("1399.90")])).toEqual({ amount: "2149.85", currencyCode: "USD" });
    expect(sumMoney([usd("10"), null])).toBeNull();
    expect(sumMoney([usd("10"), { amount: "10", currencyCode: "EUR" }])).toBeNull();
    expect(sumMoney([])).toBeNull();
    expect(formatMoney(usd("2149.85"), "en-US")).toBe("$2,149.85");
    expect(formatMoney(null)).toBe("");
    expect(formatMoney({ amount: "x", currencyCode: "USD" })).toBe("");
    expect(formatMoney({ amount: "5", currencyCode: "not a currency" })).toBe("");
  });

  it("says Shopify's states in Shopify's words, and a state it adds later in plain ones", () => {
    expect(paymentLabel("PARTIALLY_REFUNDED")).toBe("Partially refunded");
    expect(paymentLabel("PENDING")).toBe("Payment pending");
    expect(fulfillmentLabel("FULFILLED")).toBe("Fulfilled");
    expect(fulfillmentLabel("SOME_NEW_STATE")).toBe("Some new state");
  });
});

describe("the Returns page", () => {
  const usd = (amount: string) => ({ amount, currencyCode: "USD" });
  const row = (id: string, state: ChatReturnRow["state"], over: Partial<ChatReturnRow> = {}): ChatReturnRow => ({
    id,
    returnName: "#1005-R1",
    orderName: "#1005",
    orderAdminId: "100500",
    requestedAt: "2026-12-04T10:00:00.000Z",
    state,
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
    customer: {
      name: "Jane Example",
      email: "jane@example.com",
      phone: "+1 555 0100",
      address: ["12 Example Street", "Springfield IL 62701"],
    },
    declined: null,
    conversation: null,
    ...over,
  });

  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    document.body.replaceChildren();
  });
  const draw = (props: Partial<ReturnsBoardProps> = {}) => {
    const calls = {
      approved: [] as string[],
      declined: [] as Array<[string, string, string]>,
      opened: [] as string[],
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const render = (more: Partial<ReturnsBoardProps> = {}) =>
      act(() =>
        root!.render(
          <ReturnsBoard
            shop="alpine.myshopify.com"
            rows={[]}
            live
            busyId={null}
            error=""
            onOpen={(id) => calls.opened.push(id)}
            onApprove={(id) => calls.approved.push(id)}
            onDecline={(id, reason, note) => calls.declined.push([id, reason, note])}
            {...props}
            {...more}
          />,
        ),
      );
    render();
    /** The request laid out beside the list. */
    const open = () => host.querySelector<HTMLElement>("[data-return]")!;
    const listed = (id: string) => host.querySelector<HTMLAnchorElement>(`[data-return-row="${id}"]`)!;
    const card = (name: string) => open().querySelector<HTMLElement>(`[data-card="${name}"]`);
    const button = (label: string) =>
      [...open().querySelectorAll("s-button")].find((candidate) => candidate.textContent?.trim() === label);
    const press = (label: string) =>
      act(() => {
        const found = button(label);
        if (!found) throw new Error(`no button "${label}"`);
        found.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    const pick = (id: string, how: MouseEventInit = {}) =>
      act(() => {
        listed(id).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...how }));
      });
    return { host, calls, open, listed, card, button, press, pick, render };
  };

  it("lists the requests waiting for an answer above those already answered, and opens the first that waits", () => {
    const page = draw({
      rows: [
        row("c", "DECLINED", { returnName: "#1007-R1", orderName: "#1007" }),
        row("a", "REQUESTED"),
        row("b", "OPEN", { returnName: "#1006-R1", orderName: "#1006" }),
        row("d", "REQUESTED", { returnName: "#1008-R1", orderName: "#1008", customer: null }),
      ],
    });
    const groups = [...page.host.querySelectorAll(".shopi-returns-group")];
    // The heading's own words: the counter beside the first is looked at below.
    expect(groups[0].firstChild?.textContent).toBe("Waiting for your answer");
    expect(groups[1].textContent).toBe("Answered (2)");
    // How many are waiting stands beside the heading as a red counter.
    const dot = groups[0].querySelector(".shopi-count")!;
    expect(dot.textContent).toBe("2");
    expect(dot.getAttribute("aria-label")).toBe("2 return requests waiting for your answer");
    expect(groups[1].querySelector(".shopi-count")).toBeNull();
    expect([...page.host.querySelectorAll("[data-return-row]")].map((one) => one.getAttribute("data-return-row"))).toEqual([
      "a",
      "d",
      "c",
      "b",
    ]);

    // A row says which return, what it comes to, how much of what, and for whom.
    const first = page.listed("a");
    expect(first.querySelector(".shopi-return-row-name")!.textContent).toBe("#1005-R1");
    expect(first.querySelector(".shopi-return-row-value")!.textContent).toBe(formatMoney(usd("24.00")));
    expect(first.querySelector(".shopi-return-row-what")!.textContent).toBe("2 items · Jane Example");
    expect(page.listed("d").querySelector(".shopi-return-row-what")!.textContent).toBe("2 items");
    // Under "Waiting for your answer" a row needs no badge to say so; an answered one says how.
    expect(first.querySelector("s-badge")).toBeNull();
    expect(page.listed("c").querySelector("s-badge")!.textContent).toBe("Declined");
    expect(page.listed("b").querySelector("s-badge")!.textContent).toBe("Approved");

    // The first that waits is open, and marked as the one in the list.
    expect(page.open().getAttribute("data-return")).toBe("a");
    expect(first.getAttribute("aria-current")).toBe("true");
    expect(page.listed("d").getAttribute("aria-current")).toBeNull();
    // A merchant reads "customers", never "shoppers".
    expect(page.host.textContent).not.toMatch(/shopper/i);
  });

  it("opens the request that is picked, and tells the page which", () => {
    const rows = [row("a", "REQUESTED"), row("b", "OPEN", { returnName: "#1006-R1", orderName: "#1006" })];
    const page = draw({ rows, hrefFor: (id) => `?id=${id}` });
    // A row is a real link to the page with that request picked.
    expect(page.listed("b").getAttribute("href")).toBe("?id=b");
    page.pick("b");
    expect(page.calls.opened).toEqual(["b"]);
    expect(page.open().getAttribute("data-return")).toBe("b");
    expect(page.listed("b").getAttribute("aria-current")).toBe("true");
    // A press that asks for a new tab is left to the browser.
    page.pick("a", { ctrlKey: true });
    expect(page.calls.opened).toEqual(["b"]);
    expect(page.open().getAttribute("data-return")).toBe("b");

    // What the page's address names is what is open; a name that fits nothing opens the first that waits.
    page.render({ openId: "a" });
    expect(page.open().getAttribute("data-return")).toBe("a");
    page.render({ openId: "gone" });
    expect(page.open().getAttribute("data-return")).toBe("a");
    // With nothing waiting, the newest answered one.
    page.render({ rows: [rows[1]], openId: null });
    expect(page.open().getAttribute("data-return")).toBe("b");
  });

  it("lays the picked request out the way Shopify lays out an order", () => {
    const page = draw({
      rows: [
        row("a", "REQUESTED", {
          items: [
            { title: "Trail Mug", variant: "", sku: "", quantity: 2, image: null, unitPrice: usd("12.00"), total: usd("24.00") },
            {
              title: "Camp Blanket",
              variant: "Green",
              sku: "BLANKET-GRN",
              quantity: 1,
              image: { url: "https://cdn.shopify.com/s/files/blanket_96x96.jpg", alt: "A green blanket" },
              unitPrice: usd("40.50"),
              total: usd("40.50"),
            },
          ],
          value: usd("64.50"),
          reasonWords: "Too small <b>for me</b>",
        }),
      ],
    });
    const open = page.open();
    // The heading: which return, how it stands, and how the order is paid and sent.
    expect(open.querySelector(".shopi-return-name")!.textContent).toBe("#1005-R1");
    expect([...open.querySelectorAll(".shopi-return-title s-badge")].map((badge) => badge.textContent)).toEqual([
      "Waiting for your answer",
      "Paid",
      "Fulfilled",
    ]);
    expect(open.querySelector(".shopi-return-sub")!.textContent).toContain("in the chat, for order #1005");
    expect(open.querySelector(".shopi-return-actions s-link")!.getAttribute("href")).toBe(
      "https://alpine.myshopify.com/admin/orders/100500",
    );

    // What is coming back: a picture, the name, the version and SKU, the price and what it comes to.
    const lines = [...page.card("items")!.querySelectorAll("[data-line]")];
    expect(lines).toHaveLength(2);
    expect(page.card("items")!.querySelector(".shopi-card-title")!.textContent).toBe("Items to return3");
    expect(lines[0].querySelector(".shopi-line-name")!.textContent).toBe("Trail Mug");
    expect(lines[0].querySelector(".shopi-line-more")).toBeNull();
    expect(lines[0].querySelector(".shopi-line-each")!.textContent).toBe(`${formatMoney(usd("12.00"))} × 2`);
    expect(lines[0].querySelector(".shopi-line-sum")!.textContent).toBe(formatMoney(usd("24.00")));
    expect(lines[0].querySelector("s-thumbnail")!.hasAttribute("src")).toBe(false);
    expect(lines[1].querySelector(".shopi-line-more")!.textContent).toBe("Green · SKU: BLANKET-GRN");
    expect(lines[1].querySelector("s-thumbnail")!.getAttribute("src")).toBe(
      "https://cdn.shopify.com/s/files/blanket_96x96.jpg",
    );
    expect(page.card("items")!.querySelector("[data-return-value]")!.textContent).toBe(
      `Value of what is coming back (3 items)${formatMoney(usd("64.50"))}`,
    );

    // Why: Shopify's category, and the customer's own words as text, never as markup.
    expect(page.card("reason")!.querySelector(".shopi-reason-kind")!.textContent).toBe("Size was too small");
    const words = page.card("reason")!.querySelector("[data-customer-words]")!;
    expect(words.textContent).toBe("Too small <b>for me</b>");
    expect(words.querySelector("b")).toBeNull();

    // The order, and who it is going to.
    const order = page.card("order")!;
    expect(order.querySelector("s-link")!.textContent).toBe("#1005");
    expect(order.querySelector("s-link")!.getAttribute("href")).toBe("https://alpine.myshopify.com/admin/orders/100500");
    expect(order.textContent).toContain(formatMoney(usd("64.50")));
    expect(order.textContent).toContain("Placed");
    expect(order.textContent).toContain("Delivered");
    const customer = page.card("customer")!;
    expect([...customer.querySelectorAll("dd")].map((line) => line.textContent)).toEqual([
      "Jane Example",
      "jane@example.com",
      "+1 555 0100",
      "12 Example Street",
      "Springfield IL 62701",
    ]);

    // What happened when, newest first.
    expect([...page.card("timeline")!.querySelectorAll("li span")].map((event) => event.textContent)).toEqual([
      "Return requested in the chat",
      "Order delivered",
      "Order placed",
    ]);
  });

  it("leaves out what Shopify did not say, and never shows an empty card", () => {
    const page = draw({
      rows: [
        row("a", "OPEN", {
          approvedAt: "2026-12-04T12:00:00.000Z",
          items: [{ title: "Trail Mug", variant: "", sku: "", quantity: 1, image: null, unitPrice: null, total: null }],
          value: null,
          reason: "",
          reasonKind: "",
          reasonWords: "",
          customer: null,
          order: { placedAt: "2026-11-20T14:09:30.000Z", payment: "", fulfillment: "", total: null, deliveredAt: null },
        }),
      ],
    });
    expect(page.card("customer")).toBeNull();
    expect(page.card("reason")).toBeNull();
    expect(page.card("answer")).toBeNull();
    expect(page.card("conversation")).toBeNull();
    expect(page.card("items")!.querySelector("[data-return-value]")).toBeNull();
    expect(page.card("items")!.querySelector(".shopi-line-each")!.textContent).toBe("× 1");
    expect([...page.open().querySelectorAll(".shopi-return-title s-badge")].map((badge) => badge.textContent)).toEqual([
      "Approved",
    ]);
    expect(page.card("order")!.textContent).not.toContain("Delivered");
    expect([...page.card("timeline")!.querySelectorAll("li span")].map((event) => event.textContent)).toEqual([
      "You approved the request",
      "Return requested in the chat",
      "Order placed",
    ]);
    // An answered request offers no answer again.
    expect(page.button("Approve")).toBeUndefined();
    expect(page.button("Decline")).toBeUndefined();
  });

  it("says how a declined request was answered", () => {
    const page = draw({
      rows: [
        row("c", "DECLINED", {
          declined: { reason: "The item was a final sale", note: "Sale items cannot come back." },
        }),
      ],
    });
    const answer = page.card("answer")!;
    expect(answer.getAttribute("heading")).toBe("Your answer");
    expect(answer.querySelector(".shopi-reason-kind")!.textContent).toBe("The item was a final sale");
    expect(answer.querySelector("[data-your-words]")!.textContent).toBe("Sale items cannot come back.");
    expect(page.button("Approve")).toBeUndefined();
  });

  it("links the request to the chat it came from, and says so when that chat is gone", () => {
    const page = draw({
      rows: [
        row("a", "REQUESTED", { conversation: { id: "chat-1", startedAt: "2026-12-04T09:58:00.000Z", messages: 6 } }),
        row("b", "REQUESTED", { orderName: "#1006", conversation: "gone" }),
        row("c", "REQUESTED", { orderName: "#1007" }),
      ],
    });
    const field = (id: string) => {
      page.render({ openId: id });
      return page.host.querySelector(`[data-conversation-of="${id}"]`);
    };
    expect(field("a")!.textContent).toBe("Read the chat (6 messages)");
    expect(field("a")!.querySelector("s-link")!.getAttribute("href")).toBe("/app/conversations?id=chat-1");
    expect(field("b")!.textContent).toBe("No longer on record");
    expect(field("b")!.querySelector("s-link")).toBeNull();
    // A request noted before chats were has no such card.
    expect(field("c")).toBeNull();
    expect(page.card("conversation")).toBeNull();
  });

  it("asks before it approves: a press on Approve sends nothing until it is confirmed", () => {
    const page = draw({ rows: [row("a", "REQUESTED"), row("b", "REQUESTED", { orderName: "#1006" })] });
    const confirm = () => page.open().querySelector('[data-confirm="approve"]');
    expect(confirm()).toBeNull();
    page.press("Approve");
    // A slip of the hand approves nothing.
    expect(page.calls.approved).toEqual([]);
    expect(confirm()!.getAttribute("heading")).toBe("Approve this return?");
    // Says which return, and what approving does.
    expect(confirm()!.querySelector("s-paragraph")!.textContent).toContain(page.open().querySelector(".shopi-return-name")!.textContent);
    expect(confirm()!.querySelector("s-paragraph")!.textContent).toContain("Shopify emails the customer that their return is approved.");
    // The two answers are not offered again beside the question.
    expect(page.button("Approve")).toBeUndefined();
    expect(page.button("Decline")).toBeUndefined();

    // Stepping back sends nothing and puts the question away.
    page.press("Back");
    expect(confirm()).toBeNull();
    expect(page.calls.approved).toEqual([]);
    expect(page.button("Approve")).toBeDefined();

    // A question left open does not follow to another request.
    page.press("Approve");
    page.pick("b");
    expect(page.open().getAttribute("data-return")).toBe("b");
    expect(confirm()).toBeNull();
    expect(page.calls.approved).toEqual([]);

    page.press("Approve");
    page.press("Yes, approve");
    expect(page.calls.approved).toEqual(["b"]);
    expect(page.calls.declined).toEqual([]);
  });

  it("declines with a reason picked from Shopify's own, and a message if one is written", () => {
    const page = draw({ rows: [row("a", "REQUESTED")] });
    // Nothing to fill in until Decline is pressed, and pressing it sends nothing.
    expect(page.open().querySelector("s-select")).toBeNull();
    page.press("Decline");
    expect(page.calls.declined).toEqual([]);

    const options = [...page.open().querySelectorAll("s-option")];
    expect(options.map((option) => [option.getAttribute("value"), option.textContent])).toEqual([
      ["RETURN_PERIOD_ENDED", "The return window has ended"],
      ["FINAL_SALE", "The item was a final sale"],
      ["OTHER", "Another reason"],
    ]);
    // No option is empty: Shopify's select sends such an option's text in its place.
    for (const option of options) expect(option.getAttribute("value")).toBeTruthy();

    Object.assign(page.open().querySelector("s-select")!, { value: "FINAL_SALE" });
    Object.assign(page.open().querySelector("s-text-field")!, { value: "  Sale items cannot come back. " });
    page.press("Decline request");
    expect(page.calls.declined).toEqual([["a", "FINAL_SALE", "Sale items cannot come back."]]);
    expect(page.calls.approved).toEqual([]);
  });

  it("can step back from declining without sending anything, and a half-made decline does not follow to another request", () => {
    const page = draw({ rows: [row("a", "REQUESTED"), row("b", "REQUESTED", { orderName: "#1006" })] });
    page.press("Decline");
    page.press("Back");
    expect(page.open().querySelector("s-select")).toBeNull();
    expect(page.button("Approve")).toBeDefined();

    page.press("Decline");
    expect(page.open().querySelector("s-select")).not.toBeNull();
    page.pick("b");
    expect(page.open().getAttribute("data-return")).toBe("b");
    expect(page.open().querySelector("s-select")).toBeNull();
    expect(page.button("Approve")).toBeDefined();
    expect(page.calls.approved).toEqual([]);
    expect(page.calls.declined).toEqual([]);
  });

  it("shows which request is being answered and holds the others meanwhile", () => {
    const page = draw({ rows: [row("a", "REQUESTED"), row("b", "REQUESTED", { orderName: "#1006" })], busyId: "a" });
    const given = (element: Element) => {
      const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"))!;
      return (element as unknown as Record<string, Record<string, unknown>>)[key];
    };
    // The request being answered: neither answer can be pressed again meanwhile.
    expect(given(page.button("Approve")!).disabled).toBe(true);
    expect(given(page.button("Decline")!).disabled).toBe(true);
    page.pick("b");
    expect(given(page.button("Approve")!).disabled).toBe(true);
    expect(given(page.button("Decline")!).disabled).toBe(true);
  });

  it("says why an answer was not sent", () => {
    const page = draw({ rows: [row("a", "REQUESTED")], error: "Shopify did not accept it: Return is not in a requested state." });
    const banner = page.host.querySelector('s-banner[tone="critical"]')!;
    expect(banner.getAttribute("heading")).toBe("That answer wasn't sent");
    expect(banner.textContent).toBe("Shopify did not accept it: Return is not in a requested state.");
  });

  it("lists the requests without a state, and without answers to give, when Shopify cannot be asked", () => {
    const page = draw({
      rows: [row("a", null, { items: [], value: null, reason: "", reasonKind: "", reasonWords: "", order: null, customer: null })],
      live: false,
    });
    expect(page.host.querySelector('s-banner[tone="warning"]')!.getAttribute("heading")).toBe(
      "Shopify couldn't be reached",
    );
    expect(page.open().querySelector(".shopi-return-title s-badge")!.textContent).toBe("Not known");
    expect(page.listed("a").querySelector("s-badge")!.textContent).toBe("Not known");
    expect(page.card("items")).toBeNull();
    expect(page.button("Approve")).toBeUndefined();
    // The order can still be opened in Shopify.
    expect(page.card("order")!.querySelector("s-link")!.getAttribute("href")).toBe(
      "https://alpine.myshopify.com/admin/orders/100500",
    );
  });

  it("says what the page is for while there is nothing on it", () => {
    const page = draw();
    expect(page.host.querySelector("s-section")!.getAttribute("heading")).toBe("No return requests yet");
    expect(page.host.textContent).toContain("When a customer asks for a return in the chat");
    expect(page.host.querySelector(".shopi-returns")).toBeNull();
  });
});
