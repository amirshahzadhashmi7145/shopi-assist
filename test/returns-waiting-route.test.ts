/** The count behind the app's red counters: the signed-in shop's own, and nothing else. */
import { describe, expect, it, vi } from "vitest";

const SHOP = "real-shop.myshopify.com";
const asked: string[] = [];
let count: number | null = 3;

vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: async () => ({ session: { shop: SHOP }, admin: { graphql: async () => Response.json({ data: {} }) } }),
  },
}));
vi.mock("../app/db.server", () => ({ default: { marker: "db" } }));
vi.mock("../app/assistant/chat-returns.server", () => ({
  countWaitingReturns: async (_db: unknown, shop: string) => {
    asked.push(shop);
    return count;
  },
}));

const { loader } = await import("../app/routes/app.returns-waiting");
const load = (url: string) =>
  loader({ request: new Request(url), params: {}, context: {} } as Parameters<typeof loader>[0]);

describe("the count of waiting return requests", () => {
  it("is the signed-in shop's, whatever the address names", async () => {
    expect(await load("https://app.example/app/returns-waiting?shop=someone-else.myshopify.com")).toEqual({ waiting: 3 });
    expect(asked).toEqual([SHOP]);
  });

  it("is passed on as not known when Shopify could not be asked", async () => {
    count = null;
    expect(await load("https://app.example/app/returns-waiting")).toEqual({ waiting: null });
  });
});
