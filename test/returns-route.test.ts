/**
 * The Returns page's action, as the server runs it: the shop comes from the
 * session, and only the two answers a merchant can give are carried out.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const SHOP = "real-shop.myshopify.com";
const calls: unknown[][] = [];
let answer: unknown = { ok: true };

vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: async () => ({
      session: { shop: SHOP },
      admin: { graphql: async () => Response.json({ data: {} }) },
    }),
  },
}));
vi.mock("../app/db.server", () => ({ default: { marker: "db" } }));
vi.mock("../app/assistant/chat-returns.server", () => ({
  listChatReturns: async () => ({ rows: [], live: true }),
  approveChatReturn: async (...args: unknown[]) => {
    calls.push(["approve", ...args.filter((arg) => typeof arg === "string" || arg === null)]);
    if (answer instanceof Error) throw answer;
    return answer;
  },
  declineChatReturn: async (...args: unknown[]) => {
    calls.push(["decline", args[1], args[3], args[4]]);
    return answer;
  },
}));

const { action, returnHref, shouldRevalidate } = await import("../app/routes/app.returns");

const post = (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return action({
    request: new Request("https://app.example/app/returns", { method: "POST", body: form }),
    params: {},
    context: {},
  } as Parameters<typeof action>[0]);
};

beforeEach(() => {
  calls.length = 0;
  answer = { ok: true };
});

describe("the Returns page's action", () => {
  it("approves for the signed-in shop, whatever shop the form names", async () => {
    expect(await post({ intent: "approve", id: "row-1", shop: "someone-else.myshopify.com" })).toEqual({
      ok: true,
      done: "approved",
    });
    expect(calls).toEqual([["approve", SHOP, "row-1"]]);
  });

  it("declines with the reason and the message from the form", async () => {
    expect(await post({ intent: "decline", id: "row-1", reason: "FINAL_SALE", note: "No returns on sale items." })).toEqual({
      ok: true,
      done: "declined",
    });
    expect(calls).toEqual([["decline", SHOP, "row-1", { reason: "FINAL_SALE", note: "No returns on sale items." }]]);
  });

  it("does nothing for anything else it is asked", async () => {
    expect(await post({ intent: "refund", id: "row-1" })).toEqual({ ok: false, error: "Nothing was changed." });
    expect(await post({ id: "row-1" })).toEqual({ ok: false, error: "Nothing was changed." });
    expect(calls).toEqual([]);
  });

  it("says why an answer was not taken", async () => {
    answer = { ok: false, why: "not_found" };
    expect(await post({ intent: "approve", id: "nope" })).toEqual({
      ok: false,
      error: "That request is no longer on this list. Reload the page.",
    });
    answer = { ok: false, why: "refused", detail: "Return is not in a requested state." };
    expect(await post({ intent: "approve", id: "row-1" })).toEqual({
      ok: false,
      error: "Shopify did not accept it: Return is not in a requested state.",
    });
    answer = { ok: false, why: "refused" };
    expect((await post({ intent: "approve", id: "row-1" })).error).toMatch(/Open the order in Shopify/);
    // Shopify not answering at all is reported, not thrown at the merchant.
    answer = new Error("timeout");
    expect(await post({ intent: "approve", id: "row-1" })).toEqual({
      ok: false,
      error: "Shopify couldn't be reached. Nothing was changed. Try again.",
    });
  });
});

describe("picking a request on the Returns page", () => {
  const moving = (from: string, to: string, formMethod?: string) =>
    shouldRevalidate({
      currentUrl: new URL(`https://app.example${from}`),
      nextUrl: new URL(`https://app.example${to}`),
      formMethod,
      defaultShouldRevalidate: true,
    } as Parameters<typeof shouldRevalidate>[0]);

  it("does not ask Shopify again: everything shown was read already", () => {
    expect(moving("/app/returns", "/app/returns?id=a")).toBe(false);
    expect(moving("/app/returns?id=a", "/app/returns?id=b")).toBe(false);
    expect(moving("/app/returns?id=a&host=x", "/app/returns?id=b&host=x")).toBe(false);
  });

  it("still reads afresh after an answer, and on any other move", () => {
    expect(moving("/app/returns?id=a", "/app/returns?id=a", "POST")).toBe(true);
    expect(moving("/app/returns?id=a", "/app/returns?id=a")).toBe(true);
    expect(moving("/app/conversations", "/app/returns?id=a")).toBe(true);
    expect(moving("/app/returns?id=a", "/app/returns?id=a&host=y")).toBe(true);
  });

  it("keeps whatever else the address holds", () => {
    expect(returnHref("", "a")).toBe("?id=a");
    expect(returnHref("host=x&id=old", "b c")).toBe("?host=x&id=b+c");
  });
});
