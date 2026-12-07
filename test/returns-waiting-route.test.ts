/** The count behind the app's red counters: the signed-in shop's own, and nothing else. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { readWaitingReturns, returnsMenuLabel } from "../app/components/waiting-returns";

const SHOP = "real-shop.myshopify.com";
const asked: string[] = [];
let count: number | null | Error = 3;

vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: async () => ({ session: { shop: SHOP }, admin: { graphql: async () => Response.json({ data: {} }) } }),
  },
}));
vi.mock("../app/db.server", () => ({ default: { marker: "db" } }));
vi.mock("../app/assistant/chat-returns.server", () => ({
  countWaitingReturns: async (_db: unknown, shop: string) => {
    asked.push(shop);
    if (count instanceof Error) throw count;
    return count;
  },
}));

// Each test starts from the same answer, whatever ran before it.
beforeEach(() => {
  count = 3;
  asked.length = 0;
});

const { loader } = await import("../app/routes/app.returns-waiting");
const load = async (url: string) => {
  const response = await loader({ request: new Request(url), params: {}, context: {} } as Parameters<typeof loader>[0]);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response.json();
};

describe("the count of waiting return requests", () => {
  it("is the signed-in shop's, whatever the address names", async () => {
    expect(await load("https://app.example/app/returns-waiting?shop=someone-else.myshopify.com")).toEqual({ waiting: 3 });
    expect(asked).toEqual([SHOP]);
  });

  it("is passed on as not known when Shopify could not be asked", async () => {
    count = null;
    expect(await load("https://app.example/app/returns-waiting")).toEqual({ waiting: null });
  });

  it("never answers with an error of its own: a count that fails is not known", async () => {
    count = new Error("the database is away");
    expect(await load("https://app.example/app/returns-waiting")).toEqual({ waiting: null });
  });
});

describe("asking for the count from the page", () => {
  const answer = (body: unknown, status = 200) => async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

  it("gives the count the app answered with", async () => {
    const paths: string[] = [];
    const waiting = await readWaitingReturns(async (path) => {
      paths.push(path);
      return Response.json({ waiting: 4 });
    });
    expect(waiting).toBe(4);
    expect(paths).toEqual(["/app/returns-waiting"]);
    expect(await readWaitingReturns(answer({ waiting: 0 }))).toBe(0);
    expect(await readWaitingReturns(answer({ waiting: null }))).toBeNull();
  });

  it("gives nothing, and never throws, when the app cannot be asked", async () => {
    const down = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await readWaitingReturns(down)).toBeUndefined();
    expect(await readWaitingReturns(answer("Bad Gateway", 502))).toBeUndefined();
    // A sign-in page or anything else that is not the count.
    expect(await readWaitingReturns(answer("<!doctype html><title>Sign in</title>"))).toBeUndefined();
    for (const odd of [{}, { waiting: "3" }, { waiting: -1 }, { waiting: 2.5 }, null, []]) {
      expect(await readWaitingReturns(answer(odd)), JSON.stringify(odd)).toBeUndefined();
    }
  });

  it("goes into the words of Shopify's menu, red circle and all, since the menu takes words only", () => {
    expect(returnsMenuLabel(2)).toBe("Returns \u{1F534} 2");
    expect(returnsMenuLabel(120)).toBe("Returns \u{1F534} 99+");
    // Nothing waiting, or not known yet: the plain word.
    expect(returnsMenuLabel(0)).toBe("Returns");
    expect(returnsMenuLabel(null)).toBe("Returns");
    // The menu item is drawn from that label, and replaced when it changes.
    const frame = readFileSync(join(process.cwd(), "app/routes/app.tsx"), "utf8");
    expect(frame).toMatch(/<s-link key=\{returnsMenuLabel\(waitingReturns\)\} href="\/app\/returns">\s*\{returnsMenuLabel\(waitingReturns\)\}/);
  });

  it("is not asked through the router, whose failed requests replace the whole app with its error screen", () => {
    const frame = readFileSync(join(process.cwd(), "app/routes/app.tsx"), "utf8");
    expect(frame).toContain("readWaitingReturns()");
    expect(frame).not.toMatch(/useFetcher/);
    // And every page is handed the way to have it asked again at once.
    expect(frame).toContain("<Outlet context={{ waitingReturns, refreshWaitingReturns } satisfies AppFrameContext} />");
  });
});
