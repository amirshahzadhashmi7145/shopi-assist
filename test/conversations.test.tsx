// @vitest-environment jsdom
import type { PrismaClient } from "@prisma/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
  countMatches,
  excerpt,
  matchRanges,
  searchPattern,
  splitByMatches,
  visibleLines,
} from "../app/assistant/text-search";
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
    expect(read("rating=five&customer=vip&when=never&order=maybe&returns=all%20of%20them&staff=sam&show=abc")).toEqual(NO_FILTERS);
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
      outcome: "all",
      returns: "all",
      staff: "all",
      // Rounded up to a whole step, and never past the most that is listed.
      show: 150,
    });
    expect(isFiltered(filters)).toBe(true);
    expect(read(`q=${"x".repeat(300)}`).q).toHaveLength(80);
    expect(read("show=100000").show).toBe(200);
    expect(read("show=-5").show).toBe(50);
  });

  it("have a pick for every tag a chat's row can carry", () => {
    // Asked for by the merchant: the tags are how it came out, a return request,
    // a person's reply, the rating, signed in, and an order.
    const filters = read("outcome=none&returns=requested&staff=replied&rating=up&customer=signed_in&order=with_order");
    expect(filters).toMatchObject({
      outcome: "none",
      returns: "requested",
      staff: "replied",
      rating: "up",
      customer: "signed_in",
      order: "with_order",
    });
    expect(read("returns=none&staff=assistant")).toMatchObject({ returns: "none", staff: "assistant" });
    for (const one of ["returns=requested", "staff=assistant", "outcome=none"]) {
      expect(isFiltered(read(one)), one).toBe(true);
      // There and back again.
      expect(filterQuery(read(one))).toBe(`?${one}`);
    }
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

describe("looking for a phrase in what was said", () => {
  it("takes the words in order, with any space between them, in any case", () => {
    expect(searchPattern("")).toBeNull();
    expect(searchPattern("   ")).toBeNull();
    const pattern = searchPattern("  cannot   be returned ")!;
    expect(matchRanges("It CANNOT be\n returned. It cannot be returned.", pattern)).toEqual([
      [3, 22],
      [27, 45],
    ]);
    // Signs that mean something in a pattern are just signs here.
    expect(matchRanges("is it $5.00 (each)?", searchPattern("$5.00 (each)?")!)).toEqual([[6, 19]]);
    expect(matchRanges("is it $5x00", searchPattern("$5.00")!)).toEqual([]);
  });

  it("cuts a text into what is the phrase and what is not", () => {
    expect(splitByMatches("Order #1012 cannot be returned", searchPattern("#1012 cannot"))).toEqual([
      { text: "Order ", hit: false },
      { text: "#1012 cannot", hit: true },
      { text: " be returned", hit: false },
    ]);
    expect(splitByMatches("plain", null)).toEqual([{ text: "plain", hit: false }]);
    expect(splitByMatches("", null)).toEqual([]);
  });

  it("reads a message as its lines are drawn", () => {
    expect(visibleLines("user", "one\n**two**")).toEqual(["one\n**two**"]);
    expect(
      visibleLines("assistant", "Order **#1012** is late.\nSee [tracking](https://t.example/1).\n\n- First\n- **Second** one"),
    ).toEqual(["Order #1012 is late.", "See tracking (https://t.example/1).", "First", "Second one"]);
    expect(countMatches("assistant", "**Late**, late, LATE.\n\n- late", searchPattern("late")!)).toBe(4);
    expect(excerpt("assistant", "Nothing here.", searchPattern("late")!)).toBeNull();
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
      // No title of its own: one question and its answer is said by the question.
      title: "",
      // Titled from its first answer where the app has a model to ask: not this test's to say.
      titleDue: expect.any(Boolean),
      orders: ["#1005"],
      returns: [],
      // Not judged yet.
      outcome: null,
      outcomeReason: "",
      // Nobody at the store has written in it.
      staff: false,
    });
    // The customer's id itself never leaves the server.
    expect(JSON.stringify(list)).not.toContain("gid://shopify/Customer");
  });

  it("says on a chat's row that a return request was sent from it, for its own shop only", async () => {
    const asked = await chat("I want to return order 1005", { hoursAgo: 2, order: "#1005" });
    const other = await chat("What is your return window?", { hoursAgo: 1 });
    const sent = (shop: string, conversationId: string | null, number: number) =>
      db.chatReturn.create({
        data: {
          shop,
          returnId: `gid://shopify/Return/${number}`,
          returnName: `#1005-R${number}`,
          orderId: "gid://shopify/Order/100500",
          orderName: "#1005",
          conversationId,
        },
        select: { id: true },
      });
    const first = await sent(SHOP_A, asked, 1);
    const second = await sent(SHOP_A, asked, 2);
    // Another shop's request, even one that names this chat, and one whose chat is gone.
    await sent(SHOP_B, other, 3);
    await sent(SHOP_A, null, 4);

    const rows = new Map((await findConversations(db, SHOP_A, NO_FILTERS, NOW)).rows.map((row) => [row.id, row.returns]));
    expect(rows.get(asked)).toEqual(["#1005-R1", "#1005-R2"]);
    expect(rows.get(other)).toEqual([]);
    // The open chat gets the app's own row id for each, which the Returns page opens it by: never Shopify's id.
    const open = (await readConversation(db, SHOP_A, asked))!;
    expect(open.returns).toEqual([
      { id: first.id, name: "#1005-R1" },
      { id: second.id, name: "#1005-R2" },
    ]);
    expect(JSON.stringify(open)).not.toContain("gid://shopify/Return");
    expect((await readConversation(db, SHOP_A, other))!.returns).toEqual([]);
    await db.chatReturn.deleteMany();

    // A table that cannot be read costs the list its tags, not the list.
    const broken = new Proxy(db, {
      get: (target, key) =>
        key === "chatReturn" ? { findMany: async () => Promise.reject(new Error("no such table")) } : Reflect.get(target, key),
    });
    const list = await findConversations(broken, SHOP_A, NO_FILTERS, NOW);
    expect(list.rows.map((row) => row.returns)).toEqual([[], []]);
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

  it("narrows to the chats a return request was sent from, or to the rest, for its own shop only", async () => {
    const asked = await chat("I want to return order 1005", { hoursAgo: 3 });
    const other = await chat("What is your return window?", { hoursAgo: 2 });
    await chat("Do you sell tents?", { hoursAgo: 1 });
    const sent = (shop: string, conversationId: string | null, number: number) =>
      db.chatReturn.create({
        data: {
          shop,
          returnId: `gid://shopify/Return/${number}`,
          returnName: `#1005-R${number}`,
          orderId: "gid://shopify/Order/100500",
          orderName: "#1005",
          conversationId,
        },
      });
    await sent(SHOP_A, asked, 1);
    await sent(SHOP_A, asked, 2);
    // Another shop's request that names a chat of this shop, and one whose chat is gone.
    await sent(SHOP_B, other, 3);
    await sent(SHOP_A, null, 4);

    expect(await said({ returns: "requested" })).toEqual(["I want to return order 1005"]);
    expect(await said({ returns: "none" })).toEqual(["Do you sell tents?", "What is your return window?"]);
    expect((await findConversations(db, SHOP_A, { ...NO_FILTERS, returns: "requested" }, NOW)).matching).toBe(1);
    // With a search, a chat has to pass both.
    expect(await said({ returns: "requested", q: "return" })).toEqual(["I want to return order 1005"]);
    expect(await said({ returns: "none", q: "return" })).toEqual(["What is your return window?"]);
    expect(await said({ returns: "requested", q: "tents" })).toEqual([]);
    await db.chatReturn.deleteMany();
    expect(await said({ returns: "requested" })).toEqual([]);

    // A table that cannot be read counts as no request sent, and the list is still given.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = new Proxy(db, {
      get: (target, key) =>
        key === "chatReturn" ? { findMany: async () => Promise.reject(new Error("no such table")) } : Reflect.get(target, key),
    });
    expect((await findConversations(broken, SHOP_A, { ...NO_FILTERS, returns: "none" }, NOW)).rows).toHaveLength(3);
    expect((await findConversations(broken, SHOP_A, { ...NO_FILTERS, returns: "requested" }, NOW)).rows).toHaveLength(0);
    error.mockRestore();
  });

  it("narrows to the chats a person at the store wrote in, or to the ones only the assistant answered", async () => {
    const joined = await chat("Is the blue one in stock?", { hoursAgo: 3 });
    await chat("Do you sell tents?", { hoursAgo: 2 });
    const theirs = await chat("Another shop's chat", { shop: SHOP_B, hoursAgo: 1 });
    await db.message.create({ data: { conversationId: joined, role: "staff", content: "Sam here. Yes, two left." } });
    await db.message.create({ data: { conversationId: theirs, role: "staff", content: "Hello from the other shop." } });

    expect(await said({ staff: "replied" })).toEqual(["Is the blue one in stock?"]);
    expect(await said({ staff: "assistant" })).toEqual(["Do you sell tents?"]);
    expect(await said({ staff: "replied", q: "two left" })).toEqual(["Is the blue one in stock?"]);
    expect(await said({ staff: "assistant", q: "two left" })).toEqual([]);
    // Every row it lists carries the tag it was narrowed by.
    const rows = (await findConversations(db, SHOP_A, { ...NO_FILTERS, staff: "replied" }, NOW)).rows;
    expect(rows.map((row) => row.staff)).toEqual([true]);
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

  it("finds a phrase as it is read on the page, through the assistant's formatting marks", async () => {
    // Stored with its bold marks, which nobody types into a search.
    await chat("can I return order 1012?", {
      answer: "Order **#1012** cannot be returned right now because it has not been delivered yet.\n\n- You can ask again **once it arrives**.",
    });
    await chat("returned my board last week", { answer: "Thanks for letting us know." });

    const found = await findConversations(db, SHOP_A, { ...NO_FILTERS, q: "#1012 cannot be returned right now" }, NOW);
    expect(found.rows.map((row) => row.firstMessage)).toEqual(["can I return order 1012?"]);
    expect([found.matching, found.total]).toEqual([1, 2]);
    // Where it was said, and by whom, with a little of what stands around it.
    expect(found.rows[0].match).toEqual({
      from: "assistant",
      text: "Order #1012 cannot be returned right now because it has not been delivered yet.",
    });

    // In any letter case, and in a list item as well as a paragraph.
    expect(await said({ q: "ONCE IT ARRIVES" })).toEqual(["can I return order 1012?"]);
    // The words have to stand together, in that order: these are both said, apart.
    expect(await said({ q: "returned 1012" })).toEqual([]);
    // What the customer said is found as they wrote it.
    const mine = await findConversations(db, SHOP_A, { ...NO_FILTERS, q: "my board" }, NOW);
    expect(mine.rows[0].match).toEqual({ from: "user", text: "returned my board last week" });
    // Nothing is found by the marks themselves.
    expect(await said({ q: "**" })).toEqual([]);
  });

  it("cuts a long message down to the part around the words", async () => {
    await chat("tell me everything", {
      answer: `${"Intro sentence. ".repeat(8)}The Glacier board ships in two days. ${"More detail follows. ".repeat(12)}`,
    });
    const [row] = (await findConversations(db, SHOP_A, { ...NO_FILTERS, q: "glacier board" }, NOW)).rows;
    expect(row.match!.text).toMatch(/^….*The Glacier board ships in two days\..*…$/);
    expect(row.match!.text.length).toBeLessThan(160);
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
    title: "",
    titleDue: false,
    orders: [],
    returns: [],
    outcome: null,
    outcomeReason: "",
    staff: false,
    ...over,
  });
  const detail: ConversationDetail = {
    id: "b",
    startedAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:05:00.000Z",
    signedIn: true,
    rating: "up",
    orders: [{ name: "#1005", adminId: "100500" }],
    verdicts: [],
    returns: [],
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

  it("heads a row with the chat's title where it has one, and with the first message where it has none", () => {
    const page = draw({
      rows: [
        row("a"),
        row("b", { firstMessage: "What are your best sellers?", title: "Best sellers, then a return for #1076" }),
      ],
    });
    const heading = (id: string) => page.rowFor(id).querySelector(".shopi-chat-row-text")!;
    // Several chats start with the same suggested question: the title says them apart.
    expect(heading("b").textContent).toBe("Best sellers, then a return for #1076");
    expect(heading("b").hasAttribute("data-title")).toBe(true);
    expect(page.rowFor("b").textContent).not.toContain("What are your best sellers?");
    // No title (a short chat, or the model out of reach): as it always was.
    expect(heading("a").textContent).toBe("Do you have white boards?");
    expect(heading("a").hasAttribute("data-title")).toBe(false);
    // A title is the model's words: drawn as text, never as markup.
    act(() => root?.unmount());
    document.body.replaceChildren();
    const odd = draw({ rows: [row("a", { title: "<img src=x onerror=alert(1)> Refund" })] });
    expect(odd.rowFor("a").querySelector("img")).toBeNull();
    expect(odd.rowFor("a").querySelector(".shopi-chat-row-text")!.textContent).toBe("<img src=x onerror=alert(1)> Refund");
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

  it("marks what was searched for, in the list and in the open conversation", () => {
    const filters = { ...NO_FILTERS, q: "#1012 cannot be RETURNED" };
    const open: ConversationDetail = {
      ...detail,
      messages: [
        { id: "m1", role: "user", content: "can order #1012\ncannot be returned?? <i>why</i>", at: "2026-12-04T10:00:00.000Z" },
        {
          id: "m2",
          role: "assistant",
          content: "Order **#1012** cannot be returned right now.\n\n- Order #1012 cannot be returned until it arrives.",
          at: "2026-12-04T10:00:20.000Z",
        },
        { id: "m3", role: "user", content: "ok thanks", at: "2026-12-04T10:01:00.000Z" },
      ],
    };
    const page = draw({
      filters,
      open,
      rows: [
        row("b", {
          firstMessage: "can I return an order?",
          match: { from: "assistant", text: "Order #1012 cannot be returned right now." },
        }),
      ],
      matching: 1,
      total: 9,
    });

    // The row says where the words were, with them marked.
    const where = page.rowFor("b").querySelector("[data-match]")!;
    expect(where.textContent).toBe("Assistant: Order #1012 cannot be returned right now.");
    expect([...where.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(["#1012 cannot be returned"]);

    const turns = [...page.host.querySelectorAll(".shopi-turn")];
    const marked = (turn: Element) => [...turn.querySelectorAll("mark")].map((mark) => mark.textContent);
    // In the customer's own words, across a line break, and still only as text.
    expect(marked(turns[0])).toEqual(["#1012\ncannot be returned"]);
    expect(turns[0].querySelector("i")).toBeNull();
    expect(turns[0].querySelector(".shopi-bubble")!.textContent).toBe("can order #1012\ncannot be returned?? <i>why</i>");
    // In the assistant's answer the phrase runs out of bold text into plain: both parts are marked.
    expect(marked(turns[1])).toEqual(["#1012", " cannot be returned", "#1012 cannot be returned"]);
    expect(turns[1].querySelector(".shopi-bubble")!.textContent).toContain("Order #1012 cannot be returned right now.");
    expect(marked(turns[2])).toEqual([]);
    // Counted as it is read: once by the customer, twice by the assistant.
    expect(page.host.querySelector("[data-hits]")!.textContent).toBe("3 matches");
  });

  it("marks nothing, and counts nothing, while nothing is searched for", () => {
    const page = draw({ open: detail });
    expect(page.host.querySelectorAll("mark")).toHaveLength(0);
    expect(page.host.querySelector("[data-hits]")).toBeNull();
    expect(page.host.querySelector("[data-match]")).toBeNull();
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

  it("says how a chat came out, as the model judged it, on its row and where it is open", () => {
    const page = draw({
      rows: [
        row("a", { outcome: "resolved", outcomeReason: "Explained the return window" }),
        row("b", { outcome: "unresolved" }),
        row("c", { outcome: "none" }),
        row("d"),
      ],
      open: {
        ...detail,
        verdicts: [
          { outcome: "resolved", reason: "Gave the <b>order</b> status", judgedAt: "2026-12-04T11:00:00.000Z", messageCount: 4, superseded: false },
          { outcome: "unresolved", reason: "Order not found", judgedAt: "2026-12-04T10:40:00.000Z", messageCount: 2, superseded: true },
        ],
      },
    });
    const badge = (id: string) => page.host.querySelector(`[data-conversation="${id}"] [data-outcome]`);
    expect(badge("a")!.textContent).toBe("Resolved");
    expect(badge("a")!.getAttribute("tone")).toBe("success");
    expect(badge("b")!.textContent).toBe("Not resolved");
    expect(badge("b")!.getAttribute("tone")).toBe("critical");
    expect(badge("c")!.textContent).toBe("Nothing asked");
    // A chat not judged yet says nothing.
    expect(badge("d")).toBeNull();

    // Where the chat is open: the verdict that stands, why, whose it is, and how it was judged before.
    const verdict = page.host.querySelector("[data-verdict]")!;
    expect(verdict.getAttribute("data-verdict")).toBe("resolved");
    expect(verdict.querySelector("s-badge")!.textContent).toBe("Resolved");
    expect(verdict.textContent).toContain("Gave the <b>order</b> status. Judged by AI, ");
    expect(verdict.textContent).toContain("Before the chat went on: not resolved");
    // The model's words are text, never markup.
    expect(verdict.querySelector("b")).toBeNull();

    // A chat with no verdict has no such line.
    act(() => root!.unmount());
    expect(draw({ open: detail }).host.querySelector("[data-verdict]")).toBeNull();
  });

  it("tags a chat a return request was sent from, and links the open chat to the request", () => {
    const page = draw({
      rows: [row("a", { returns: ["#1005-R1", "#1005-R2"] }), row("b")],
      open: { ...detail, returns: [{ id: "ret 1", name: "#1005-R1" }] },
    });
    const tags = page.host.querySelectorAll('[data-conversation="a"] [data-return]');
    // One tag, however many were sent.
    expect(tags).toHaveLength(1);
    expect(tags[0].textContent).toBe("Return requested");
    expect(page.host.querySelector('[data-conversation="b"] [data-return]')).toBeNull();
    // From the open chat to where the request is answered, by the app's own id for it.
    const link = page.host.querySelector("s-link[data-return]")!;
    expect(link.textContent).toBe("Return #1005-R1");
    expect(link.getAttribute("href")).toBe("/app/returns?id=ret%201");
  });

  it("keeps the list to a narrow column, with a row's tags on a line of their own", () => {
    const page = draw({ rows: [row("a", { outcome: "resolved", rating: "up", signedIn: true, orders: ["#1005"], returns: ["#1005-R1"] })] });
    const css = [...page.host.querySelectorAll("style")].map((style) => style.textContent).join("\n");
    // The list is never wider than 360px: the room goes to the chat that is open.
    expect(css).toContain("grid-template-columns: minmax(300px, 360px) minmax(0, 1fr);");
    expect(css).toMatch(/\.shopi-chat-row-when \{\s*flex: 0 0 100%;/);
    const meta = page.host.querySelector('[data-conversation="a"] .shopi-chat-row-meta')!;
    expect([...meta.querySelectorAll("s-badge")].map((badge) => badge.textContent)).toEqual([
      "Resolved",
      "Return requested",
      "Thumbs up",
      "Signed in",
      "Order #1005",
    ]);
  });

  it("offers a search and seven lists to narrow by, one for every tag, none with an empty option", () => {
    const page = draw();
    const bar = page.host.querySelector("[data-filters]")!;
    expect(bar.querySelector("s-search-field")!.getAttribute("name")).toBe("q");
    const picks = [...bar.querySelectorAll("s-select")];
    expect(picks.map((pick) => pick.getAttribute("name"))).toEqual([
      "when",
      "rating",
      "customer",
      "order",
      "outcome",
      "returns",
      "staff",
    ]);
    const options = (pick: Element) =>
      [...pick.querySelectorAll("s-option")].map((option) => [option.getAttribute("value"), option.textContent]);
    expect(options(picks[5])).toEqual([
      ["all", "Any return"],
      ["requested", "Return requested"],
      ["none", "No return"],
    ]);
    expect(options(picks[6])).toEqual([
      ["all", "Any reply"],
      ["replied", "Staff replied"],
      ["assistant", "Assistant only"],
    ]);
    expect([...picks[4].querySelectorAll("s-option")].map((option) => [option.getAttribute("value"), option.textContent])).toEqual([
      ["all", "Any outcome"],
      ["resolved", "Resolved"],
      ["unresolved", "Not resolved"],
      ["none", "Nothing asked"],
      ["unjudged", "Not judged yet"],
    ]);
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

  it("keeps the search and every pick on one row", () => {
    // Asked for by the merchant once there was a pick for every tag: the bar is a
    // row that does not wrap, in which the search and then the picks give way.
    const page = draw();
    const bar = page.host.querySelector("[data-filters]")!;
    expect(bar.className).toBe("shopi-filters");
    expect([...bar.children].map((cell) => cell.className)).toEqual([
      "shopi-filters-search",
      ...Array.from({ length: 7 }, () => "shopi-filters-pick"),
    ]);
    const css = [...page.host.querySelectorAll("style")].map((style) => style.textContent).join("\n");
    const rule = /\.shopi-filters \{([^}]*)\}/.exec(css)![1];
    expect(rule).toContain("display: flex");
    expect(rule).toContain("flex-wrap: nowrap");
    expect(page.host.querySelector("[data-filters] s-grid")).toBeNull();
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

  describe("writing to the customer", () => {
    const staffLine = { id: "m3", role: "staff" as const, content: "Sam here. See [our page](https://alpine.example/help).", at: "2026-12-04T10:06:00.000Z" };
    const type = (host: HTMLElement, value: string) =>
      act(() => {
        const field = host.querySelector("[data-reply] s-text-area") as HTMLElement & { value: string };
        field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const sendButton = (host: HTMLElement) => host.querySelector("[data-reply] s-button")!;
    const turns = (host: HTMLElement) =>
      [...host.querySelectorAll(".shopi-turn")].map((turn) => `${turn.getAttribute("data-from")}: ${turn.querySelector(".shopi-bubble")!.textContent}`);

    it("offers a field under the open chat only, and says what sending does", () => {
      const closed = draw({ sendReply: async () => ({ ok: false, error: "" }) });
      expect(closed.host.querySelector("[data-reply]")).toBeNull();

      act(() => root?.unmount());
      document.body.replaceChildren();
      const page = draw({ open: detail, sendReply: async () => ({ ok: false, error: "" }) });
      const reply = page.host.querySelector("[data-reply]")!;
      expect(reply.querySelector("s-text-area")!.getAttribute("label")).toBe("Message to the customer");
      expect(reply.querySelector("s-text-area")!.getAttribute("maxlength")).toBe("2000");
      expect(reply.querySelector("[data-reply-note]")!.textContent).toBe(
        "Sending a message takes over this chat: the assistant stops replying in it.",
      );
      // Nothing to send yet.
      expect(sendButton(page.host).hasAttribute("disabled")).toBe(true);
      expect(page.host.querySelector("[data-staff]")).toBeNull();

      // A page that cannot send (the Returns panel draws the same transcript) has no field.
      act(() => root?.unmount());
      document.body.replaceChildren();
      expect(draw({ open: detail }).host.querySelector("[data-reply]")).toBeNull();
    });

    it("sends what was typed into the open chat, and shows it there as a person's", async () => {
      const sent: string[][] = [];
      const page = draw({
        open: detail,
        sendReply: async (id, text) => {
          sent.push([id, text]);
          return { ok: true, message: { ...staffLine, content: text } };
        },
      });
      type(page.host, "Sam here. It left this morning.");
      expect(sendButton(page.host).hasAttribute("disabled")).toBe(false);
      await act(async () => {
        sendButton(page.host).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      expect(sent).toEqual([["b", "Sam here. It left this morning."]]);
      expect(turns(page.host).at(-1)).toBe("staff: Sam here. It left this morning.");
      expect(page.host.querySelectorAll(".shopi-turn")[2].querySelector(".shopi-turn-who")!.textContent).toMatch(/^Staff · /);
      // The field is empty again, and the chat is the person's from here on.
      expect((page.host.querySelector("[data-reply] s-text-area") as HTMLElement).getAttribute("value")).toBe("");
      expect(page.host.querySelector('[data-open="b"] [data-staff]')!.textContent).toBe("Staff replied");
      expect(page.host.querySelector('[data-open="b"]')!.textContent).toContain("3 messages");
      expect(page.host.querySelector("[data-reply-note]")!.textContent).toBe(
        "The assistant has stopped replying in this chat. What the customer writes waits for you.",
      );
    });

    it("sends with Enter, starts a line with Shift+Enter, and sends nothing that says nothing", async () => {
      const sent: string[] = [];
      const page = draw({
        open: detail,
        sendReply: async (_id, text) => {
          sent.push(text);
          return { ok: true, message: { ...staffLine, id: `sent-${sent.length}`, content: text } };
        },
      });
      const key = (init: KeyboardEventInit) =>
        act(async () => {
          page.host
            .querySelector("[data-reply] s-text-area")!
            .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
        });
      await key({});
      type(page.host, "   ");
      await key({});
      expect(sent).toEqual([]);

      type(page.host, "First line");
      await key({ shiftKey: true });
      expect(sent).toEqual([]);
      await key({});
      expect(sent).toEqual(["First line"]);
    });

    it("keeps what was typed when it could not be sent, and says why", async () => {
      const page = draw({ open: detail, sendReply: async () => ({ ok: false, error: "The message couldn't be sent. Try again." }) });
      type(page.host, "Hello there");
      await act(async () => {
        sendButton(page.host).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      const field = page.host.querySelector("[data-reply] s-text-area")!;
      expect(field.getAttribute("value")).toBe("Hello there");
      expect(field.getAttribute("error")).toBe("The message couldn't be sent. Try again.");
      expect(turns(page.host)).toHaveLength(2);
      expect(page.host.querySelector("[data-staff]")).toBeNull();
    });

    it("draws a person's message as theirs: text only, links plain, tagged on its row and found by a search", () => {
      const page = draw({
        filters: { ...NO_FILTERS, q: "sam" },
        rows: [row("a"), row("b", { staff: true, match: { from: "staff", text: "Sam here." } })],
        open: { ...detail, messages: [...detail.messages, staffLine] },
      });
      const turn = page.host.querySelectorAll(".shopi-turn")[2];
      expect(turn.getAttribute("data-from")).toBe("staff");
      expect(turn.querySelector(".shopi-bubble")!.textContent).toContain("our page (https://alpine.example/help)");
      expect(turn.querySelector("a, s-link")).toBeNull();
      expect(turn.querySelector("mark")!.textContent).toBe("Sam");

      const badges = (id: string) => [...page.rowFor(id).querySelectorAll("s-badge")].map((badge) => badge.textContent);
      expect(badges("b")).toContain("Staff replied");
      expect(badges("a")).not.toContain("Staff replied");
      expect(page.rowFor("b").textContent).toContain("Staff: ");
    });

    it("shows what the customer writes while the chat is open, and never puts an older read over a newer one", async () => {
      vi.useFakeTimers();
      try {
        const customer = { id: "m4", role: "user" as const, content: "Thanks <i>Sam</i>!", at: "2026-12-04T10:07:00.000Z" };
        let now = [...detail.messages];
        const asked: string[] = [];
        const page = draw({
          open: detail,
          readThread: async (id) => {
            asked.push(id);
            return now;
          },
          sendReply: async () => ({ ok: true, message: staffLine }),
        });
        const tick = () =>
          act(async () => {
            await vi.advanceTimersByTimeAsync(4000);
          });
        // Nothing is asked the moment the chat is drawn: the page has just read it.
        expect(asked).toEqual([]);
        await tick();
        expect(asked).toEqual(["b"]);
        expect(turns(page.host)).toHaveLength(2);

        now = [...detail.messages, staffLine, customer];
        await tick();
        expect(turns(page.host).slice(2)).toEqual([
          "staff: Sam here. See our page (https://alpine.example/help).",
          "user: Thanks <i>Sam</i>!",
        ]);
        expect(page.host.querySelector(".shopi-turn i")).toBeNull();
        expect(page.host.querySelector("[data-staff]")).not.toBeNull();

        // A read from before those were said, or one that failed, changes nothing.
        now = [...detail.messages];
        await tick();
        expect(turns(page.host)).toHaveLength(4);
        now = null as unknown as typeof now;
        await tick();
        expect(turns(page.host)).toHaveLength(4);

        // Put away: nothing more is asked.
        const before = asked.length;
        act(() => root?.unmount());
        root = null;
        await vi.advanceTimersByTimeAsync(12000);
        expect(asked).toHaveLength(before);
      } finally {
        vi.useRealTimers();
      }
    });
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
