// @vitest-environment jsdom
import type { PrismaClient } from "@prisma/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ChatReturnRow } from "../app/assistant/chat-returns";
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

/** A return as Shopify gives it back. */
const node = (number: number, status: string, over: Record<string, unknown> = {}) => ({
  id: `gid://shopify/Return/${number}`,
  status,
  decline: null,
  returnLineItems: {
    nodes: [
      {
        quantity: 2,
        customerNote: "Too small",
        returnReasonDefinition: { name: "Size was too small" },
        fulfillmentLineItem: { lineItem: { title: "Trail Mug", variantTitle: "Default Title" } },
      },
      {
        quantity: 1,
        customerNote: "Too small",
        returnReasonDefinition: { name: "Size was too small" },
        fulfillmentLineItem: { lineItem: { title: "Camp Blanket", variantTitle: "Green" } },
      },
    ],
  },
  ...over,
});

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
    const admin = fakeGraphql({
      nodes: [
        null,
        node(2, "DECLINED", { decline: { reason: "FINAL_SALE", note: " Sale items cannot come back. " } }),
        node(1, "REQUESTED"),
      ],
    });

    const { rows, live } = await listChatReturns(db, SHOP_A, admin);
    expect(live).toBe(true);
    // Only this shop's returns are asked about.
    expect(admin.calls[0].variables).toEqual({
      ids: ["gid://shopify/Return/3", "gid://shopify/Return/2", "gid://shopify/Return/1"],
    });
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
        { title: "Trail Mug", quantity: 2 },
        { title: "Camp Blanket (Green)", quantity: 1 },
      ],
      reason: "Too small",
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

describe("the Returns page", () => {
  const row = (id: string, state: ChatReturnRow["state"], over: Partial<ChatReturnRow> = {}): ChatReturnRow => ({
    id,
    returnName: "#1005-R1",
    orderName: "#1005",
    orderAdminId: "100500",
    requestedAt: "2026-12-04T10:00:00.000Z",
    state,
    items: [{ title: "Trail Mug", quantity: 2 }],
    reason: "Too small",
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
    const calls = { approved: [] as string[], declined: [] as Array<[string, string, string]> };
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
            onApprove={(id) => calls.approved.push(id)}
            onDecline={(id, reason, note) => calls.declined.push([id, reason, note])}
            {...props}
            {...more}
          />,
        ),
      );
    render();
    const card = (id: string) => host.querySelector<HTMLElement>(`[data-return="${id}"]`)!;
    const button = (within: Element, label: string) =>
      [...within.querySelectorAll("s-button")].find((candidate) => candidate.textContent?.trim() === label);
    const press = (within: Element, label: string) =>
      act(() => {
        const found = button(within, label);
        if (!found) throw new Error(`no button "${label}"`);
        found.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    return { host, calls, card, button, press, render };
  };

  it("puts the requests waiting for an answer beside those already answered", () => {
    const page = draw({
      rows: [
        row("a", "REQUESTED"),
        row("b", "OPEN", { orderName: "#1006" }),
        row("c", "DECLINED", {
          orderName: "#1007",
          declined: { reason: "The item was a final sale", note: "Sale items cannot come back." },
        }),
        row("d", "REQUESTED", { orderName: "#1008" }),
      ],
    });
    const sections = [...page.host.querySelectorAll("s-section")];
    expect(sections.map((section) => section.getAttribute("heading") ?? section.getAttribute("accessibilityLabel") ?? section.getAttribute("accessibilitylabel"))).toEqual([
      "Waiting for your answer (2)",
      "Answered (2)",
    ]);
    // How many are waiting stands beside the heading as a red counter.
    const dot = sections[0].querySelector(".shopi-count")!;
    expect(dot.textContent).toBe("2");
    expect(dot.getAttribute("aria-label")).toBe("2 return requests waiting for your answer");
    expect(sections[1].querySelector(".shopi-count")).toBeNull();
    expect([...sections[0].querySelectorAll("[data-return]")].map((card) => card.getAttribute("data-return"))).toEqual(["a", "d"]);

    const waiting = page.card("a");
    expect(waiting.textContent).toContain("Order #1005");
    expect(waiting.textContent).toContain("Waiting for your answer");
    expect(waiting.textContent).toContain("2 × Trail Mug");
    expect(waiting.textContent).toContain("Reason: Too small");
    expect(waiting.querySelector("s-link")!.getAttribute("href")).toBe(
      "https://alpine.myshopify.com/admin/orders/100500",
    );
    // An answered request says how it was answered and offers no answer again.
    expect(page.card("b").textContent).toContain("Approved");
    expect(page.button(page.card("b"), "Approve")).toBeUndefined();
    expect(page.card("c").textContent).toContain(
      "You declined: The item was a final sale. Sale items cannot come back.",
    );
    // A merchant reads "customers", never "shoppers".
    expect(page.host.textContent).not.toMatch(/shopper/i);
  });

  it("links each request to the chat it came from, and says so when that chat is gone", () => {
    const page = draw({
      rows: [
        row("a", "REQUESTED", { conversation: { id: "chat-1", startedAt: "2026-12-04T09:58:00.000Z", messages: 6 } }),
        row("b", "REQUESTED", { orderName: "#1006", conversation: "gone" }),
        row("c", "REQUESTED", { orderName: "#1007" }),
      ],
    });
    const field = (id: string) => page.host.querySelector(`[data-conversation-of="${id}"]`);
    expect(field("a")!.textContent).toBe("Conversation: Read the chat (6 messages)");
    expect(field("a")!.querySelector("s-link")!.getAttribute("href")).toBe("/app/conversations?id=chat-1");
    expect(field("b")!.textContent).toBe("Conversation: no longer on record");
    expect(field("b")!.querySelector("s-link")).toBeNull();
    // A request noted before chats were has no such line.
    expect(field("c")).toBeNull();
  });

  it("approves with one press", () => {
    const page = draw({ rows: [row("a", "REQUESTED")] });
    page.press(page.card("a"), "Approve");
    expect(page.calls.approved).toEqual(["a"]);
    expect(page.calls.declined).toEqual([]);
  });

  it("declines with a reason picked from Shopify's own, and a message if one is written", () => {
    const page = draw({ rows: [row("a", "REQUESTED")] });
    const card = page.card("a");
    // Nothing to fill in until Decline is pressed, and pressing it sends nothing.
    expect(card.querySelector("s-select")).toBeNull();
    page.press(card, "Decline");
    expect(page.calls.declined).toEqual([]);

    const options = [...card.querySelectorAll("s-option")];
    expect(options.map((option) => [option.getAttribute("value"), option.textContent])).toEqual([
      ["RETURN_PERIOD_ENDED", "The return window has ended"],
      ["FINAL_SALE", "The item was a final sale"],
      ["OTHER", "Another reason"],
    ]);
    // No option is empty: Shopify's select sends such an option's text in its place.
    for (const option of options) expect(option.getAttribute("value")).toBeTruthy();

    Object.assign(card.querySelector("s-select")!, { value: "FINAL_SALE" });
    Object.assign(card.querySelector("s-text-field")!, { value: "  Sale items cannot come back. " });
    page.press(card, "Decline request");
    expect(page.calls.declined).toEqual([["a", "FINAL_SALE", "Sale items cannot come back."]]);
    expect(page.calls.approved).toEqual([]);
  });

  it("can step back from declining without sending anything", () => {
    const page = draw({ rows: [row("a", "REQUESTED")] });
    page.press(page.card("a"), "Decline");
    page.press(page.card("a"), "Back");
    expect(page.card("a").querySelector("s-select")).toBeNull();
    expect(page.button(page.card("a"), "Approve")).toBeDefined();
    expect(page.calls).toEqual({ approved: [], declined: [] });
  });

  it("shows which request is being answered and holds the others meanwhile", () => {
    const page = draw({ rows: [row("a", "REQUESTED"), row("b", "REQUESTED", { orderName: "#1006" })], busyId: "a" });
    const given = (element: Element) => {
      const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"))!;
      return (element as unknown as Record<string, Record<string, unknown>>)[key];
    };
    expect(given(page.button(page.card("a"), "Approve")!).loading).toBe(true);
    expect(given(page.button(page.card("b"), "Approve")!).disabled).toBe(true);
    expect(given(page.button(page.card("b"), "Decline")!).disabled).toBe(true);
  });

  it("says why an answer was not sent", () => {
    const page = draw({ rows: [row("a", "REQUESTED")], error: "Shopify did not accept it: Return is not in a requested state." });
    const banner = page.host.querySelector('s-banner[tone="critical"]')!;
    expect(banner.getAttribute("heading")).toBe("That answer wasn't sent");
    expect(banner.textContent).toBe("Shopify did not accept it: Return is not in a requested state.");
  });

  it("lists the requests without a state, and without answers to give, when Shopify cannot be asked", () => {
    const page = draw({ rows: [row("a", null, { items: [], reason: "" })], live: false });
    expect(page.host.querySelector('s-banner[tone="warning"]')!.getAttribute("heading")).toBe(
      "Shopify couldn't be reached",
    );
    expect(page.card("a").textContent).toContain("Not known");
    expect(page.button(page.card("a"), "Approve")).toBeUndefined();
  });

  it("says what the page is for while there is nothing on it", () => {
    const page = draw();
    expect(page.host.querySelector("s-section")!.getAttribute("heading")).toBe("No return requests yet");
    expect(page.host.textContent).toContain("When a customer asks for a return in the chat");
  });
});
