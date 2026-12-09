// A message that reaches the app twice is answered once: never two chats of
// one, never paid for twice.
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { handleChatTurn, type ChatTurnResult } from "../app/assistant/chat.server";
import type { LlmProvider } from "../app/assistant/llm/provider";
import { DailyBudget, RateLimiter } from "../app/assistant/rate-limit";
import { SEND_KEPT_MS, SameSends, readSendId, sendKey } from "../app/assistant/same-send";
import { createTestDb } from "./helpers/db";
import { fakeGraphql } from "./helpers/fakes";

const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";

describe("telling one send from another", () => {
  const send = {
    shop: SHOP_A,
    audience: "shopper",
    preview: false,
    visitorId: "visitor-0001",
    customerId: null,
    conversationId: null,
    sendId: "0123456789abcdef",
    message: "hello",
  };

  it("takes a send for the same only when all of it is the same", () => {
    expect(sendKey(send)).toBe(sendKey({ ...send }));
    for (const other of [
      { shop: SHOP_B },
      { audience: "merchant" },
      { preview: true },
      { visitorId: "visitor-0002" },
      // Signed in, by Shopify's word: never given what a guest's request was answered with, or the other way.
      { customerId: "7001" },
      { conversationId: "cmabc123def456ghi789" },
      { sendId: "fedcba9876543210" },
      { sendId: null },
      { message: "hello again" },
    ]) {
      expect(sendKey({ ...send, ...other }), JSON.stringify(other)).not.toBe(sendKey(send));
    }
    // What was said is not held in it.
    expect(sendKey(send)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("takes for an id only what a widget makes", () => {
    expect(readSendId("0123456789abcdef0123456789abcdef")).toBe("0123456789abcdef0123456789abcdef");
    for (const not of ["", "short", "has spaces in it", "x".repeat(65), "../../etc/passwd", 12345678, null, undefined, {}]) {
      expect(readSendId(not), String(not)).toBeNull();
    }
  });
});

describe("answering a send once", () => {
  /** Work that is finished by hand, and counts how often it was started. */
  function slow<T>() {
    let started = 0;
    const waiting: Array<{ done: (value: T) => void; fail: (error: Error) => void }> = [];
    const work = () => {
      started += 1;
      return new Promise<T>((done, fail) => waiting.push({ done, fail }));
    };
    return { work, waiting, started: () => started };
  }

  it("gives a second request for a send the answer being made for the first", async () => {
    const sends = new SameSends<string>();
    const { work, waiting, started } = slow<string>();
    const first = sends.answer("a", false, work);
    const second = sends.answer("a", false, work);
    const other = sends.answer("b", false, work);
    expect(started()).toBe(2);
    waiting[0].done("Hello!");
    waiting[1].done("Other.");
    expect(await first).toEqual({ value: "Hello!", repeated: false });
    expect(await second).toEqual({ value: "Hello!", repeated: true });
    expect(await other).toEqual({ value: "Other.", repeated: false });
    // Answered and not named: the same words again are a new message.
    expect(sends.size).toBe(0);
    const again = sends.answer("a", false, work);
    expect(started()).toBe(3);
    waiting[2].done("Hello again!");
    expect(await again).toEqual({ value: "Hello again!", repeated: false });
  });

  it("gives a send that named itself its answer again for a couple of minutes, and then no longer", async () => {
    let now = 1_000_000;
    const sends = new SameSends<string>(() => now);
    let made = 0;
    const work = async () => `answer ${(made += 1)}`;
    expect(await sends.answer("a", true, work)).toEqual({ value: "answer 1", repeated: false });
    now += SEND_KEPT_MS - 1;
    expect(await sends.answer("a", true, work)).toEqual({ value: "answer 1", repeated: true });
    now += 1;
    expect(await sends.answer("a", true, work)).toEqual({ value: "answer 2", repeated: false });
    expect(SEND_KEPT_MS).toBeLessThanOrEqual(5 * 60_000);
  });

  it("remembers no failure: trying again asks again", async () => {
    const sends = new SameSends<string>();
    const { work, waiting, started } = slow<string>();
    const first = sends.answer("a", true, work);
    const second = sends.answer("a", true, work);
    waiting[0].fail(new Error("the model is away"));
    // Both requests for it are told so.
    await expect(first).rejects.toThrow("the model is away");
    await expect(second).rejects.toThrow("the model is away");
    expect(sends.size).toBe(0);
    const third = sends.answer("a", true, work);
    expect(started()).toBe(2);
    waiting[1].done("Hello!");
    expect(await third).toEqual({ value: "Hello!", repeated: false });
  });

  it("holds only so many, and drops what is no longer given again", async () => {
    let now = 0;
    const sends = new SameSends<number>(() => now);
    for (let index = 0; index < 2500; index += 1) await sends.answer(`send-${index}`, true, async () => index);
    expect(sends.size).toBeLessThanOrEqual(2000);
    now += SEND_KEPT_MS + 1;
    await sends.answer("later", true, async () => 1);
    expect(sends.size).toBe(1);
  });
});

describe("a chat message that arrives twice", () => {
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
    await db.usageDay.deleteMany();
  });

  /** A model that takes a moment, counts how often it is asked, and never says the same thing twice. */
  function model() {
    let asked = 0;
    const provider: LlmProvider = {
      name: "test",
      complete: async () => {
        asked += 1;
        const mine = asked;
        await new Promise((done) => setTimeout(done, 15));
        return { content: `Hello! (${mine})`, toolCalls: [], usage: { inputTokens: 100, outputTokens: 10 } };
      },
    };
    return { provider, asked: () => asked };
  }

  const turn = (
    over: Record<string, unknown>,
    deps: { provider: LlmProvider; sends?: SameSends<ChatTurnResult> },
  ) =>
    handleChatTurn(
      {
        shop: SHOP_A,
        audience: "shopper",
        visitorId: "visitor-0001",
        message: "hello how are you doing today",
        storefront: fakeGraphql({}),
        ...over,
      },
      { db, rateLimiter: new RateLimiter(), tokenBudget: new DailyBudget(), tokenRates: null, ...deps },
    );

  it("is one chat and one answer when the first message is sent again while it is being answered", async () => {
    const { provider, asked } = model();
    const sends = new SameSends<ChatTurnResult>();
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    const [first, second] = await Promise.all([
      turn({ sendId: "0123456789abcdef" }, { provider, sends }),
      turn({ sendId: "0123456789abcdef" }, { provider, sends }),
    ]);
    expect(second).toEqual(first);
    expect(asked()).toBe(1);
    expect(await db.conversation.count()).toBe(1);
    expect(await db.message.count()).toBe(2);
    // Said in the log, without a word of the message.
    const lines = logged.mock.calls.flat().join("\n");
    expect(lines).toContain("chat turn repeated");
    expect(lines).not.toMatch(/hello how are you/);
    logged.mockRestore();
  });

  it("is still one chat when the answer was lost and the same send is tried again", async () => {
    const { provider, asked } = model();
    const sends = new SameSends<ChatTurnResult>();
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    const first = await turn({ sendId: "0123456789abcdef" }, { provider, sends });
    // The widget never heard: it sends the message again, with no chat to name.
    const again = await turn({ sendId: "0123456789abcdef" }, { provider, sends });
    expect(again).toEqual(first);
    expect(asked()).toBe(1);
    expect(await db.conversation.count()).toBe(1);

    // The same words as a new message (a new chat, say) are answered anew.
    const fresh = await turn({ sendId: "fedcba9876543210" }, { provider, sends });
    expect(fresh.conversationId).not.toBe(first.conversationId);
    expect(fresh.reply).not.toBe(first.reply);
    expect(asked()).toBe(2);
    // And so is the next message of the chat, whatever it says.
    const next = await turn(
      { sendId: "aaaaaaaa11111111", conversationId: first.conversationId },
      { provider, sends },
    );
    expect(next.conversationId).toBe(first.conversationId);
    expect(asked()).toBe(3);
    expect(await db.message.count({ where: { conversationId: first.conversationId } })).toBe(4);
    logged.mockRestore();
  });

  it("spares a widget that names no send the two requests at once, and nothing more", async () => {
    const { provider, asked } = model();
    const sends = new SameSends<ChatTurnResult>();
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    const [first, second] = await Promise.all([turn({}, { provider, sends }), turn({}, { provider, sends })]);
    expect(second).toEqual(first);
    expect(await db.conversation.count()).toBe(1);
    // Once answered, the same words are a new message: it cannot be told from one.
    const later = await turn({ conversationId: first.conversationId }, { provider, sends });
    const repeat = await turn({ conversationId: first.conversationId }, { provider, sends });
    expect(repeat.reply).not.toBe(later.reply);
    expect(asked()).toBe(3);
    // Something that is no id counts as none.
    const odd = await turn({ sendId: "not an id", visitorId: "visitor-0002" }, { provider, sends });
    const oddAgain = await turn({ sendId: "not an id", visitorId: "visitor-0002" }, { provider, sends });
    expect(oddAgain.conversationId).not.toBe(odd.conversationId);
    logged.mockRestore();
  });

  it("never gives one visitor, or one shop, what another was answered", async () => {
    const { provider, asked } = model();
    const sends = new SameSends<ChatTurnResult>();
    const mine = await turn({ sendId: "0123456789abcdef" }, { provider, sends });
    const theirs = await turn({ sendId: "0123456789abcdef", visitorId: "visitor-0002" }, { provider, sends });
    const elsewhere = await turn({ sendId: "0123456789abcdef", shop: SHOP_B }, { provider, sends });
    const signedIn = await turn({ sendId: "0123456789abcdef", customerId: "7001" }, { provider, sends });
    expect(new Set([mine, theirs, elsewhere, signedIn].map((one) => one.conversationId)).size).toBe(4);
    expect(asked()).toBe(4);
  });

  it("does not remember a turn that failed, and still refuses what is no message each time", async () => {
    const sends = new SameSends<ChatTurnResult>();
    let calls = 0;
    const flaky: LlmProvider = {
      name: "test",
      complete: async () => {
        calls += 1;
        if (calls === 1) throw new Error("503");
        return { content: "Hello!", toolCalls: [], usage: { inputTokens: 100, outputTokens: 10 } };
      },
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(turn({ sendId: "0123456789abcdef" }, { provider: flaky, sends })).rejects.toThrow();
    const again = await turn({ sendId: "0123456789abcdef" }, { provider: flaky, sends });
    expect(again.reply).toBe("Hello!");
    logged.mockRestore();
    await expect(turn({ message: 42 }, { provider: flaky, sends })).rejects.toThrow("Type a message first.");
    await expect(turn({ visitorId: null }, { provider: flaky, sends })).rejects.toThrow();
    expect(sends.size).toBe(1);
  });
});
