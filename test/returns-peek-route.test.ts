/** What the Returns page's side panel is given: the signed-in shop's own, by the app's own row id. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readReturnPeek } from "../app/components/return-peek";

const SHOP = "real-shop.myshopify.com";
const asked: Array<{ what: "order" | "chat"; shop: string; id: unknown }> = [];
let order: unknown = { name: "#1005", items: [], shipments: [] };
let chat: unknown = { messages: [] };

vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: async () => ({ session: { shop: SHOP }, admin: { graphql: async () => Response.json({ data: {} }) } }),
  },
}));
vi.mock("../app/db.server", () => ({ default: { marker: "db" } }));
vi.mock("../app/assistant/chat-returns.server", () => ({
  peekReturnOrder: async (_db: unknown, shop: string, _admin: unknown, id: unknown) => {
    asked.push({ what: "order", shop, id });
    if (order instanceof Error) throw order;
    return order;
  },
  peekReturnChat: async (_db: unknown, shop: string, id: unknown) => {
    asked.push({ what: "chat", shop, id });
    if (chat instanceof Error) throw chat;
    return chat;
  },
}));

beforeEach(() => {
  order = { name: "#1005", items: [], shipments: [] };
  chat = { messages: [] };
  asked.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

const { loader } = await import("../app/routes/app.returns-peek");
const load = async (url: string) => {
  const response = await loader({ request: new Request(url), params: {}, context: {} } as Parameters<typeof loader>[0]);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response.json();
};

describe("what the side panel is given", () => {
  it("is the signed-in shop's, whatever the address names", async () => {
    const body = await load("https://app.example/app/returns-peek?id=row-1&show=order&shop=someone-else.myshopify.com");
    expect(body).toEqual({ order: { name: "#1005", items: [], shipments: [] }, chat: null });
    expect(asked).toEqual([{ what: "order", shop: SHOP, id: "row-1" }]);
  });

  it("is the chat when the chat is asked for, and never both", async () => {
    expect(await load("https://app.example/app/returns-peek?id=row-1&show=chat")).toEqual({
      order: null,
      chat: { messages: [] },
    });
    expect(asked).toEqual([{ what: "chat", shop: SHOP, id: "row-1" }]);
  });

  it("reads nothing for anything else an address asks to be shown", async () => {
    for (const show of ["", "customer", "ORDER", "order,chat"]) {
      expect(await load(`https://app.example/app/returns-peek?id=row-1&show=${show}`), show).toEqual({
        order: null,
        chat: null,
      });
    }
    expect(await load("https://app.example/app/returns-peek?id=row-1")).toEqual({ order: null, chat: null });
    expect(asked).toEqual([]);
  });

  it("never answers with an error of its own, and logs neither the request nor anything in it", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => void logged.push(parts.join(" ")));
    order = new Error("Shopify is away: order #1005 of jane@example.com");
    expect(await load("https://app.example/app/returns-peek?id=row-secret-1&show=order")).toEqual({
      order: null,
      chat: null,
    });
    chat = new TypeError("the database is away");
    expect(await load("https://app.example/app/returns-peek?id=row-secret-1&show=chat")).toEqual({
      order: null,
      chat: null,
    });
    expect(logged).toHaveLength(2);
    expect(logged[0]).toContain(`shop=${SHOP}`);
    expect(logged[1]).toContain("error=TypeError");
    for (const line of logged) {
      expect(line).not.toMatch(/row-secret-1|1005|jane@example\.com|away/);
    }
  });
});

describe("asking for the side panel from the page", () => {
  const anOrder = { name: "#1005", items: [], shipments: [] };
  const aChat = { startedAt: "2026-12-04T10:00:00.000Z", messages: [] };
  const answer = (body: unknown, status = 200) => async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

  it("asks by the app's own row id and gives what the app answered with", async () => {
    const paths: string[] = [];
    const got = await readReturnPeek("row 1&x", "order", async (path) => {
      paths.push(path);
      return Response.json({ order: anOrder, chat: null });
    });
    expect(got).toEqual({ kind: "order", order: anOrder });
    expect(paths).toEqual(["/app/returns-peek?id=row+1%26x&show=order"]);
    expect(await readReturnPeek("row-1", "chat", answer({ order: null, chat: aChat }))).toEqual({
      kind: "chat",
      chat: aChat,
    });
  });

  it("gives nothing, and never throws, when it cannot be had", async () => {
    const down = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await readReturnPeek("row-1", "order", down)).toBeNull();
    expect(await readReturnPeek("row-1", "order", answer("Bad Gateway", 502))).toBeNull();
    // A sign-in page or anything else that is not what was asked for.
    expect(await readReturnPeek("row-1", "chat", answer("<!doctype html><title>Sign in</title>"))).toBeNull();
    expect(await readReturnPeek("row-1", "order", answer({ order: null, chat: null }))).toBeNull();
    // The other kind is no answer to this one.
    expect(await readReturnPeek("row-1", "order", answer({ order: null, chat: aChat }))).toBeNull();
    expect(await readReturnPeek("row-1", "chat", answer({ order: anOrder, chat: null }))).toBeNull();
    for (const odd of [null, [], {}, { order: "x" }, { order: { items: [] } }, { order: { items: [], shipments: 3 } }]) {
      expect(await readReturnPeek("row-1", "order", answer(odd)), JSON.stringify(odd)).toBeNull();
    }
    for (const odd of [{ chat: "x" }, { chat: {} }, { chat: { messages: "none" } }]) {
      expect(await readReturnPeek("row-1", "chat", answer(odd)), JSON.stringify(odd)).toBeNull();
    }
  });

  it("is not asked through the router, whose failed requests replace the whole page with its error screen", () => {
    const page = readFileSync(join(process.cwd(), "app/routes/app.returns.tsx"), "utf8");
    expect(page).toContain("readPeek={readReturnPeek}");
    const helper = readFileSync(join(process.cwd(), "app/components/return-peek.ts"), "utf8");
    expect(helper).not.toMatch(/useFetcher/);
    const board = readFileSync(join(process.cwd(), "app/components/ReturnsBoard.tsx"), "utf8");
    expect(board).not.toMatch(/useFetcher/);
  });
});
