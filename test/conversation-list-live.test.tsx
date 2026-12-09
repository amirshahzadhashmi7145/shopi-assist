// @vitest-environment jsdom
// The Conversations list keeping itself up to date: what the app answers and
// for whose shop, what the page takes of it, and when it asks.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConversationSummary } from "../app/assistant/conversation-list.server";
import {
  CONVERSATION_LIST_PATH,
  LIST_REFRESH_MS,
  readConversationList,
  useLiveList,
  type ListedConversations,
} from "../app/components/conversation-list";

const SHOP = "real-shop.myshopify.com";
const admin = vi.fn();
const findConversations = vi.fn();

vi.mock("../app/shopify.server", () => ({ authenticate: { admin: (request: Request) => admin(request) } }));
vi.mock("../app/db.server", () => ({ default: { marker: "db" } }));
vi.mock("../app/assistant/conversation-list.server", () => ({
  findConversations: (...args: unknown[]) => findConversations(...args),
}));

const { loader } = await import("../app/routes/app.conversation-list");
const load = (url: string) =>
  loader({ request: new Request(url), params: {}, context: {} } as unknown as Parameters<typeof loader>[0]);

const row = (id: string, over: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id,
  startedAt: "2026-12-09T10:00:00.000Z",
  updatedAt: "2026-12-09T10:05:00.000Z",
  signedIn: false,
  rating: null,
  messageCount: 2,
  firstMessage: `Question ${id}`,
  title: "",
  titleDue: false,
  orders: [],
  returns: [],
  outcome: null,
  outcomeReason: "",
  staff: false,
  ...over,
});
const listed = (...ids: string[]): ListedConversations => ({ rows: ids.map((id) => row(id)), matching: ids.length, total: ids.length });

beforeEach(() => {
  admin.mockReset().mockResolvedValue({ session: { shop: SHOP } });
  findConversations.mockReset().mockResolvedValue({ ...listed("a", "b"), extra: "not passed on" });
});

describe("the list, as the app gives it to the page", () => {
  it("is the signed-in shop's, narrowed as the address says, whatever shop the address names", async () => {
    const response = await load(
      "https://app.example/app/conversation-list?rating=up&q=white%20boards&shop=someone-else.myshopify.com",
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ list: listed("a", "b") });
    expect(findConversations).toHaveBeenCalledTimes(1);
    const [database, shop, filters] = findConversations.mock.calls[0];
    expect(database).toEqual({ marker: "db" });
    expect(shop).toBe(SHOP);
    expect(filters).toMatchObject({ rating: "up", q: "white boards", customer: "all" });
  });

  it("reads what is picked against the fixed lists, like the page", async () => {
    await load("https://app.example/app/conversation-list?rating=everything&when=%27%20OR%201=1&show=99999");
    const filters = findConversations.mock.calls[0][2];
    expect(filters).toMatchObject({ rating: "all", when: "all" });
    expect(filters.show).toBeLessThanOrEqual(200);
  });

  it("answers with nothing, never an error, when the list cannot be read, and logs no search", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    findConversations.mockRejectedValue(new Error("no database"));
    const response = await load("https://app.example/app/conversation-list?q=my%20secret%20words");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ list: null });
    expect(error.mock.calls.flat().join(" ")).not.toContain("secret");
    error.mockRestore();
  });

  it("is not read at all without an admin session", async () => {
    admin.mockRejectedValue(new Response(null, { status: 401 }));
    await expect(load("https://app.example/app/conversation-list")).rejects.toBeInstanceOf(Response);
    expect(findConversations).not.toHaveBeenCalled();
  });
});

describe("what the page takes of it", () => {
  const answer = (body: unknown, status = 200) => vi.fn(async () => Response.json(body, { status }));

  it("asks with a plain request, for the filters in the page's address", async () => {
    const ask = answer({ list: listed("a") });
    expect(await readConversationList("?rating=up", ask)).toEqual(listed("a"));
    expect(ask).toHaveBeenCalledWith(`${CONVERSATION_LIST_PATH}?rating=up`, { headers: { Accept: "application/json" } });
    await readConversationList("", ask);
    expect(ask).toHaveBeenLastCalledWith(CONVERSATION_LIST_PATH, { headers: { Accept: "application/json" } });
  });

  it("takes nothing that is no list, and never throws", async () => {
    for (const body of [
      {},
      { list: null },
      { list: { rows: "none", matching: 0, total: 0 } },
      { list: { rows: [], matching: "2", total: 2 } },
      { list: { rows: [{ title: "no id" }], matching: 1, total: 1 } },
      { list: { rows: [null], matching: 1, total: 1 } },
    ]) {
      expect(await readConversationList("", answer(body)), JSON.stringify(body)).toBeNull();
    }
    expect(await readConversationList("", answer({ list: listed("a") }, 500))).toBeNull();
    expect(await readConversationList("", vi.fn(async () => new Response("<html>")))).toBeNull();
    expect(await readConversationList("", vi.fn(async () => Promise.reject(new Error("offline"))))).toBeNull();
  });
});

describe("the list on the page", () => {
  let root: Root | null = null;
  let host: HTMLElement;
  let renders = 0;
  const hidden = vi.spyOn(document, "visibilityState", "get");

  function Page({ loaded, query, read }: { loaded: ListedConversations; query: string; read: (query: string) => Promise<ListedConversations | null> }) {
    const list = useLiveList(loaded, query, read);
    renders += 1;
    return (
      <p>
        {list.rows.map((one) => one.id).join(",")} | {list.matching} of {list.total}
      </p>
    );
  }
  const draw = (loaded: ListedConversations, query: string, read: (query: string) => Promise<ListedConversations | null>) =>
    act(() => root!.render(<Page loaded={loaded} query={query} read={read} />));
  const tick = (ms = LIST_REFRESH_MS) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  beforeEach(() => {
    vi.useFakeTimers();
    hidden.mockReturnValue("visible");
    renders = 0;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  it("shows a chat a customer has just started, without the page being loaded again", async () => {
    let now = listed("a", "b");
    const asked: string[] = [];
    const read = async (query: string) => {
      asked.push(query);
      return now;
    };
    const loaded = listed("a", "b");
    draw(loaded, "?rating=up", read);
    // The page has just read it: nothing is asked as it is drawn.
    expect(asked).toEqual([]);
    expect(host.textContent).toBe("a,b | 2 of 2");

    await tick();
    expect(asked).toEqual(["?rating=up"]);
    const quiet = renders;

    now = listed("c", "a", "b");
    await tick();
    expect(host.textContent).toBe("c,a,b | 3 of 3");
    // A chat that went on moves up, and says so.
    now = { ...now, rows: [row("b", { messageCount: 4 }), row("c"), row("a")] };
    await tick();
    expect(host.textContent).toBe("b,c,a | 3 of 3");

    // Nothing new: the page is not drawn again for it.
    const before = renders;
    await tick();
    await tick();
    expect(renders).toBe(before);
    expect(quiet).toBe(1);
  });

  it("keeps the list it has when the app cannot be asked", async () => {
    let now: ListedConversations | null = listed("c", "a");
    const read = async () => now;
    draw(listed("a"), "", read);
    await tick();
    expect(host.textContent).toBe("c,a | 2 of 2");
    now = null;
    await tick();
    expect(host.textContent).toBe("c,a | 2 of 2");
  });

  it("never puts a list read for other filters, or before a newer load, over the one the page loaded", async () => {
    let answer: (list: ListedConversations) => void = () => {};
    const slow = vi.fn(() => new Promise<ListedConversations | null>((resolve) => (answer = resolve)));
    draw(listed("a", "b"), "", slow);
    await tick();
    expect(slow).toHaveBeenCalledTimes(1);
    // The merchant narrows the list while that read is on its way.
    draw(listed("b"), "?rating=up", slow);
    await act(async () => answer(listed("a", "b", "c")));
    expect(host.textContent).toBe("b | 1 of 1");

    // And what was read on top of one load goes when the page loads again.
    const read = async () => listed("x", "b");
    const first = listed("b");
    draw(first, "?rating=up", read);
    await tick();
    expect(host.textContent).toBe("x,b | 2 of 2");
    draw(listed("y", "x", "b"), "?rating=up", read);
    expect(host.textContent).toBe("y,x,b | 3 of 3");
  });

  it("asks nothing from a page nobody is looking at, asks at once when it is looked at again, and stops when it is left", async () => {
    const read = vi.fn(async () => listed("c", "a"));
    draw(listed("a"), "", read);
    hidden.mockReturnValue("hidden");
    await tick(LIST_REFRESH_MS * 4);
    expect(read).not.toHaveBeenCalled();

    hidden.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(host.textContent).toBe("c,a | 2 of 2");

    act(() => root?.unmount());
    root = null;
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_MS * 4);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
