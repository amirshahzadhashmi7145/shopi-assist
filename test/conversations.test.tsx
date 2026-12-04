// @vitest-environment jsdom
import type { PrismaClient } from "@prisma/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  filterQuery,
  isFiltered,
  NO_FILTERS,
  readFilters,
  type ConversationFilters,
} from "../app/assistant/conversation-filters";
import {
  findConversations,
  readConversation,
  type ConversationDetail,
  type ConversationSummary,
} from "../app/assistant/conversation-list.server";
import { appendExchange, createConversation, rememberOrder } from "../app/assistant/store.server";
import {
  ConversationFiltersBar,
  ConversationsInbox,
  type ConversationsInboxProps,
} from "../app/components/ConversationsInbox";
import { createTestDb } from "./helpers/db";

const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";

describe("the filters in the page's address", () => {
  const read = (query: string) => readFilters(new URLSearchParams(query));

  it("are all off for a plain address, and for anything not on a list", () => {
    expect(read("")).toEqual(NO_FILTERS);
    expect(read("rating=five&customer=vip&when=never&order=maybe&show=abc")).toEqual(NO_FILTERS);
    expect(isFiltered(NO_FILTERS)).toBe(false);
  });

  it("are read from the address, tidied", () => {
    const filters = read("q=++where+is%0Amy+order++&rating=down&customer=guest&when=week&order=with_order&show=120");
    expect(filters).toEqual({
      q: "where is my order",
      rating: "down",
      customer: "guest",
      when: "week",
      order: "with_order",
      // Rounded up to a whole step, and never past the most that is listed.
      show: 150,
    });
    expect(isFiltered(filters)).toBe(true);
    expect(read(`q=${"x".repeat(300)}`).q).toHaveLength(80);
    expect(read("show=100000").show).toBe(200);
    expect(read("show=-5").show).toBe(50);
  });

  it("are written back to the address without what is off", () => {
    expect(filterQuery(NO_FILTERS)).toBe("");
    expect(filterQuery(NO_FILTERS, "abc")).toBe("?id=abc");
    const filters: ConversationFilters = { ...NO_FILTERS, q: "white board", rating: "up", show: 100 };
    expect(filterQuery(filters, "abc")).toBe("?q=white+board&rating=up&show=100&id=abc");
    // There and back again gives the same filters.
    expect(readFilters(new URLSearchParams(filterQuery(filters).slice(1)))).toEqual(filters);
  });
});

describe("finding conversations", () => {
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
  });

  const NOW = new Date("2026-12-04T12:00:00Z");
  const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
  /** One chat: what the customer first said, and what else is true of it. */
  async function chat(
    said: string,
    over: {
      shop?: string;
      hoursAgo?: number;
      customerId?: string;
      rating?: "up" | "down";
      order?: string;
      audience?: "shopper" | "merchant";
      isPreview?: boolean;
      answer?: string;
    } = {},
  ) {
    const shop = over.shop ?? SHOP_A;
    const { id } = await createConversation(
      db,
      { shop, audience: over.audience ?? "shopper", visitorId: "visitor-0001", isPreview: over.isPreview },
      over.customerId,
    );
    await appendExchange(db, shop, id, said, over.answer ?? "Happy to help.", { now: hoursAgo(over.hoursAgo ?? 1) });
    if (over.order) {
      await rememberOrder(db, shop, id, {
        id: `gid://shopify/Order/${over.order.replace("#", "")}00`,
        name: over.order,
        source: "verified",
      });
    }
    await db.conversation.update({
      where: { id },
      data: { updatedAt: hoursAgo(over.hoursAgo ?? 1), ...(over.rating ? { rating: over.rating } : {}) },
    });
    return id;
  }
  const said = async (filters: Partial<ConversationFilters>) =>
    (await findConversations(db, SHOP_A, { ...NO_FILTERS, ...filters }, NOW)).rows.map((row) => row.firstMessage);

  it("lists a shop's customer chats, latest first, with what a row shows", async () => {
    const order = await chat("Where is order 1005?", { hoursAgo: 2, customerId: "gid://shopify/Customer/1", rating: "up", order: "#1005" });
    await chat("Do you have white boards?", { hoursAgo: 1 });
    // Not customer conversations: the merchant's test chat, the store assistant, another shop's.
    await chat("testing", { isPreview: true });
    await chat("top sellers?", { audience: "merchant" });
    await chat("hello from elsewhere", { shop: SHOP_B });

    const list = await findConversations(db, SHOP_A, NO_FILTERS, NOW);
    expect(list.total).toBe(2);
    expect(list.matching).toBe(2);
    expect(list.rows.map((row) => row.firstMessage)).toEqual(["Do you have white boards?", "Where is order 1005?"]);
    expect(list.rows[1]).toEqual({
      id: order,
      startedAt: expect.any(String),
      updatedAt: hoursAgo(2).toISOString(),
      signedIn: true,
      rating: "up",
      messageCount: 2,
      firstMessage: "Where is order 1005?",
      orders: ["#1005"],
    });
    // The customer's id itself never leaves the server.
    expect(JSON.stringify(list)).not.toContain("gid://shopify/Customer");
  });

  it("narrows by rating, by who was asking, by when and by an order having come up", async () => {
    await chat("liked it", { rating: "up", hoursAgo: 2 });
    await chat("did not like it", { rating: "down", hoursAgo: 30 });
    await chat("signed in", { customerId: "gid://shopify/Customer/1", hoursAgo: 24 * 10 });
    await chat("about an order", { order: "#1005", hoursAgo: 24 * 40 });

    expect(await said({ rating: "up" })).toEqual(["liked it"]);
    expect(await said({ rating: "down" })).toEqual(["did not like it"]);
    expect(await said({ rating: "none" })).toEqual(["signed in", "about an order"]);
    expect(await said({ customer: "signed_in" })).toEqual(["signed in"]);
    expect(await said({ customer: "guest" })).toEqual(["liked it", "did not like it", "about an order"]);
    expect(await said({ when: "day" })).toEqual(["liked it"]);
    expect(await said({ when: "week" })).toEqual(["liked it", "did not like it"]);
    expect(await said({ when: "month" })).toEqual(["liked it", "did not like it", "signed in"]);
    expect(await said({ order: "with_order" })).toEqual(["about an order"]);
    // Together they all have to hold.
    expect(await said({ rating: "up", when: "week", customer: "guest" })).toEqual(["liked it"]);
    expect(await said({ rating: "up", customer: "signed_in" })).toEqual([]);
  });

  it("searches what the customer and the assistant said, in this shop's chats only", async () => {
    await chat("Do you have white boards?", { answer: "We have the Glacier board in white." });
    await chat("What is your return policy?", { answer: "Returns within 30 days." });
    await chat("Glacier in another shop", { shop: SHOP_B });

    expect(await said({ q: "white" })).toEqual(["Do you have white boards?"]);
    expect(await said({ q: "Glacier" })).toEqual(["Do you have white boards?"]);
    expect(await said({ q: "30 days" })).toEqual(["What is your return policy?"]);
    expect(await said({ q: "snowshoes" })).toEqual([]);

    const list = await findConversations(db, SHOP_A, { ...NO_FILTERS, q: "white" }, NOW);
    expect([list.matching, list.total]).toEqual([1, 2]);
  });

  it("lists as many as asked for and says how many more fit", async () => {
    for (let index = 0; index < 5; index += 1) await chat(`question ${index}`, { hoursAgo: index + 1 });
    const list = await findConversations(db, SHOP_A, { ...NO_FILTERS, show: 3 }, NOW);
    expect(list.rows.map((row) => row.firstMessage)).toEqual(["question 0", "question 1", "question 2"]);
    expect(list.matching).toBe(5);
  });

  it("reads one conversation in full, for its own shop only", async () => {
    const id = await chat("Where is order 1005?", { customerId: "gid://shopify/Customer/1", rating: "down", order: "#1005", answer: "It is on its way." });
    const open = (await readConversation(db, SHOP_A, id))!;
    expect(open).toMatchObject({
      id,
      signedIn: true,
      rating: "down",
      orders: [{ name: "#1005", adminId: "100500" }],
    });
    expect(open.messages.map((message) => [message.role, message.content])).toEqual([
      ["user", "Where is order 1005?"],
      ["assistant", "It is on its way."],
    ]);

    expect(await readConversation(db, SHOP_B, id)).toBeNull();
    expect(await readConversation(db, SHOP_A, "no-such-id")).toBeNull();
    expect(await readConversation(db, SHOP_A, "")).toBeNull();
    // The merchant's own chats are not customer conversations.
    expect(await readConversation(db, SHOP_A, await chat("testing", { isPreview: true }))).toBeNull();
    expect(await readConversation(db, SHOP_A, await chat("top sellers?", { audience: "merchant" }))).toBeNull();
  });
});

describe("the Conversations page", () => {
  const row = (id: string, over: Partial<ConversationSummary> = {}): ConversationSummary => ({
    id,
    startedAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:05:00.000Z",
    signedIn: false,
    rating: null,
    messageCount: 4,
    firstMessage: "Do you have white boards?",
    orders: [],
    ...over,
  });
  const detail: ConversationDetail = {
    id: "b",
    startedAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:05:00.000Z",
    signedIn: true,
    rating: "up",
    orders: [{ name: "#1005", adminId: "100500" }],
    messages: [
      { id: "m1", role: "user", content: "Where is <b>order</b> 1005?", at: "2026-12-04T10:00:00.000Z" },
      { id: "m2", role: "assistant", content: "It is **on its way**. See [tracking](https://track.example/1).", at: "2026-12-04T10:00:20.000Z" },
    ],
  };

  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    document.body.replaceChildren();
  });
  const draw = (props: Partial<ConversationsInboxProps> = {}) => {
    const calls = { filtered: [] as string[][], opened: [] as string[], closed: 0, cleared: 0, more: 0 };
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const all: ConversationsInboxProps = {
      shop: "alpine.myshopify.com",
      filters: NO_FILTERS,
      rows: [row("a"), row("b", { firstMessage: "Where is order 1005?", signedIn: true, rating: "up", orders: ["#1005"] })],
      matching: 2,
      total: 2,
      open: null,
      missing: false,
      ratings: { up: 3, down: 1 },
      ratingsOn: true,
      retentionDays: 30,
      busy: false,
      resetKey: 0,
      hrefFor: (id) => `/app/conversations?id=${id}`,
      onFilter: (name, value) => calls.filtered.push([name, value]),
      onOpen: (id) => calls.opened.push(id),
      onClose: () => (calls.closed += 1),
      onClear: () => (calls.cleared += 1),
      onMore: () => (calls.more += 1),
      ...props,
    };
    act(() =>
      root!.render(
        <>
          <ConversationFiltersBar filters={all.filters} resetKey={all.resetKey} onFilter={all.onFilter} onClear={all.onClear} />
          <ConversationsInbox {...all} />
        </>,
      ),
    );
    const press = (label: string) =>
      act(() => {
        const button = [...host.querySelectorAll("s-button")].find((candidate) => candidate.textContent?.trim() === label);
        if (!button) throw new Error(`no button "${label}"`);
        button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    return { host, calls, press, rowFor: (id: string) => host.querySelector<HTMLAnchorElement>(`[data-conversation="${id}"]`)! };
  };

  it("lists each conversation as one link, with what it was about", () => {
    const page = draw();
    expect(page.host.querySelector(".shopi-inbox-head")!.textContent).toContain("2 conversations");
    const second = page.rowFor("b");
    expect(second.getAttribute("href")).toBe("/app/conversations?id=b");
    expect(second.textContent).toContain("Where is order 1005?");
    expect(second.textContent).toContain("4 messages");
    expect([...second.querySelectorAll("s-badge")].map((badge) => badge.textContent)).toEqual([
      "Thumbs up",
      "Signed in",
      "Order #1005",
    ]);
    // A guest's unrated chat about no order carries no badges at all.
    expect(page.rowFor("a").querySelectorAll("s-badge")).toHaveLength(0);
    expect(page.host.textContent).not.toMatch(/shopper/i);
  });

  it("opens a conversation in place, and leaves a press with a modifier key to the browser", () => {
    const page = draw();
    const click = (init: MouseEventInit) => {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
      act(() => void page.rowFor("b").dispatchEvent(event));
      return event.defaultPrevented;
    };
    expect(click({})).toBe(true);
    expect(page.calls.opened).toEqual(["b"]);
    expect(click({ ctrlKey: true })).toBe(false);
    expect(click({ metaKey: true })).toBe(false);
    expect(page.calls.opened).toEqual(["b"]);
  });

  it("shows the open conversation beside the list: who, when, how it was rated, and what was said", () => {
    const page = draw({ open: detail });
    expect(page.rowFor("b").getAttribute("aria-current")).toBe("true");
    expect(page.rowFor("a").hasAttribute("aria-current")).toBe(false);

    const head = page.host.querySelector('[data-open="b"]')!;
    expect(head.textContent).toContain("2 messages");
    expect([...head.querySelectorAll("s-badge")].map((badge) => badge.textContent)).toEqual(["Signed in", "Thumbs up"]);
    expect(head.querySelector("s-link")!.getAttribute("href")).toBe("https://alpine.myshopify.com/admin/orders/100500");

    const turns = [...page.host.querySelectorAll(".shopi-turn")];
    expect(turns.map((turn) => turn.getAttribute("data-from"))).toEqual(["user", "assistant"]);
    expect(turns[0].querySelector(".shopi-turn-who")!.textContent).toMatch(/^Customer · /);
    // What a customer typed is text, never markup.
    expect(turns[0].querySelector(".shopi-bubble")!.textContent).toBe("Where is <b>order</b> 1005?");
    expect(turns[0].querySelector("b")).toBeNull();
    // A link the assistant gave is shown as where it points, not as something to press.
    expect(turns[1].querySelector(".shopi-bubble")!.textContent).toContain("tracking (https://track.example/1)");
    expect(turns[1].querySelector("a, s-link")).toBeNull();
  });

  it("puts the open conversation away with its close button, or by pressing its row again", () => {
    const page = draw({ open: detail });
    const close = page.host.querySelector('[data-open="b"] s-button')!;
    expect(close.getAttribute("accessibilityLabel") ?? close.getAttribute("accessibilitylabel")).toBe("Close conversation");
    act(() => void close.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(page.calls.closed).toBe(1);

    // The row of the open chat closes it; another row opens that one instead.
    act(() => void page.rowFor("b").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    expect(page.calls.closed).toBe(2);
    expect(page.calls.opened).toEqual([]);
    act(() => void page.rowFor("a").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    expect(page.calls.opened).toEqual(["a"]);
    expect(page.calls.closed).toBe(2);
  });

  it("says what the right-hand side is for while nothing is open, with the ratings and how long chats are kept", () => {
    const words = draw().host.querySelector('[aria-label="The open conversation"]')!.textContent!;
    expect(words).toContain("Pick a conversation to read it");
    expect(words).toContain("75% thumbs up: 3 up and 1 down, from the 4 chats customers rated.");
    expect(words).toContain("Conversations are deleted after 30 days without activity.");

    act(() => root?.unmount());
    document.body.replaceChildren();
    const gone = draw({ missing: true, ratings: { up: 0, down: 0 }, ratingsOn: false, retentionDays: 1 });
    const said = gone.host.querySelector('[aria-label="The open conversation"]')!.textContent!;
    expect(said).toContain("That conversation is no longer on record");
    expect(said).toContain("deleted after 1 day without activity");
    expect(said).toContain("Ratings are switched off, so customers are not asked.");
  });

  it("offers a search and four lists to narrow by, none with an empty option", () => {
    const page = draw();
    const bar = page.host.querySelector("[data-filters]")!;
    expect(bar.querySelector("s-search-field")!.getAttribute("name")).toBe("q");
    const picks = [...bar.querySelectorAll("s-select")];
    expect(picks.map((pick) => pick.getAttribute("name"))).toEqual(["when", "rating", "customer", "order"]);
    expect([...picks[1].querySelectorAll("s-option")].map((option) => [option.getAttribute("value"), option.textContent])).toEqual([
      ["all", "Any rating"],
      ["up", "Thumbs up"],
      ["down", "Thumbs down"],
      ["none", "Not rated"],
    ]);
    for (const option of bar.querySelectorAll("s-option")) expect(option.getAttribute("value")).toBeTruthy();
    // Nothing to clear while nothing is picked.
    expect([...bar.querySelectorAll("s-button")]).toHaveLength(0);
  });

  it("reports what is picked or typed, and nothing for a control it does not know", () => {
    const page = draw();
    const bar = page.host.querySelector("[data-filters]")!;
    const report = (element: Element, value: string) =>
      act(() => {
        Object.assign(element, { value });
        element.dispatchEvent(new Event("input", { bubbles: true }));
      });
    report(bar.querySelector('s-select[name="rating"]')!, "down");
    report(bar.querySelector("s-search-field")!, "white board");
    const stray = document.createElement("input");
    stray.name = "shop";
    bar.appendChild(stray);
    report(stray, "someone-else.myshopify.com");
    expect(page.calls.filtered).toEqual([
      ["rating", "down"],
      ["q", "white board"],
    ]);
  });

  it("says how many fit while narrowed, and offers the way back", () => {
    const filters = { ...NO_FILTERS, rating: "up" as const };
    const page = draw({ filters, rows: [row("b", { rating: "up" })], matching: 1, total: 12 });
    expect(page.host.querySelector(".shopi-inbox-head")!.textContent).toContain("1 of 12 conversations");
    page.press("Clear filters");
    expect(page.calls.cleared).toBe(1);

    act(() => root?.unmount());
    document.body.replaceChildren();
    const none = draw({ filters, rows: [], matching: 0, total: 12 });
    expect(none.host.textContent).toContain("No conversation fits");
    expect(none.host.querySelector(".shopi-inbox-head")!.textContent).toContain("0 of 12 conversations");
  });

  it("offers more when more fit than are listed, and not otherwise", () => {
    const page = draw({ matching: 80 });
    page.press("Show more");
    expect(page.calls.more).toBe(1);

    act(() => root?.unmount());
    document.body.replaceChildren();
    const all = draw({ matching: 2 });
    expect([...all.host.querySelectorAll("s-button")].map((button) => button.textContent?.trim())).not.toContain("Show more");
  });
});
