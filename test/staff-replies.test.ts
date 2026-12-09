// A person at the store writing in a customer's chat: whose chats can be
// written in and read, that the assistant says nothing once they have, and
// what the customer's widget is given.
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatError, handleChatTurn, type ChatTurnInput } from "../app/assistant/chat.server";
import { NO_FILTERS } from "../app/assistant/conversation-filters";
import { findConversations, readConversation } from "../app/assistant/conversation-list.server";
import { DailyBudget, RateLimiter } from "../app/assistant/rate-limit";
import { judgeTranscript } from "../app/assistant/resolution-ledger";
import { handleStaffPoll } from "../app/assistant/staff-poll.server";
import {
  HUMAN_JOINED_REPLY,
  STAFF_MESSAGE_MAX,
  STAFF_MESSAGES_AT_ONCE,
  STAFF_REPLY_ERRORS,
  readStaffMessage,
  speakerOf,
} from "../app/assistant/staff-replies";
import {
  readThread,
  sendStaffMessage,
  staffJoined,
  staffJoinedAmong,
  staffMessagesFor,
} from "../app/assistant/staff-replies.server";
import { appendExchange, createConversation } from "../app/assistant/store.server";
import { CONVERSATION_THREAD_PATH, readOpenThread, sendStaffReply } from "../app/components/conversation-thread";
import { createTestDb } from "./helpers/db";
import { fakeGraphql, scriptedProvider, text } from "./helpers/fakes";

const SHOP_A = "alpine.myshopify.com";
const SHOP_B = "birch.myshopify.com";
const VISITOR = "visitor-0001";
const OTHER_VISITOR = "visitor-0002";
const NOW = new Date("2026-12-08T12:00:00Z");
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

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
  await db.shopSettings.deleteMany();
});

/** A customer chat with its first question answered by the assistant. */
const chat = async (
  shop = SHOP_A,
  visitorId = VISITOR,
  extra: { audience?: "shopper" | "merchant"; isPreview?: boolean } = {},
) => {
  const made = await createConversation(db, { shop, audience: extra.audience ?? "shopper", visitorId, ...extra });
  await appendExchange(db, shop, made.id, "Do you sell tents?", "Yes, three kinds.", { now: NOW });
  return made.id;
};
const said = async (id: string) =>
  (
    await db.message.findMany({
      where: { conversationId: id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { role: true, content: true },
    })
  ).map((message) => `${message.role}: ${message.content}`);

const turn = (overrides: Partial<ChatTurnInput> = {}, deps: Parameters<typeof handleChatTurn>[1] = {}) =>
  handleChatTurn(
    { shop: SHOP_A, audience: "shopper", visitorId: VISITOR, message: "hello", storefront: fakeGraphql({}), ...overrides },
    {
      db,
      provider: scriptedProvider([text("The assistant's answer.")]),
      rateLimiter: new RateLimiter(),
      tokenBudget: new DailyBudget(),
      ...deps,
    },
  );

describe("a message as a person typed it", () => {
  it("is kept as typed, less the space around it and what cannot be shown", () => {
    expect(readStaffMessage("  Hi, Sam here.\r\nI'll check that for you.  ")).toEqual({
      text: "Hi, Sam here.\nI'll check that for you.",
    });
    expect(readStaffMessage("One\u0000 two\u0007")).toEqual({ text: "One two" });
    expect(readStaffMessage("x".repeat(STAFF_MESSAGE_MAX))).toEqual({ text: "x".repeat(STAFF_MESSAGE_MAX) });
  });

  it("is refused when it says nothing, is no text or is too long", () => {
    for (const nothing of ["", "   \n ", null, undefined, 42, { text: "hi" }, ["hi"]]) {
      expect(readStaffMessage(nothing), String(nothing)).toEqual({ error: STAFF_REPLY_ERRORS.empty });
    }
    expect(readStaffMessage("x".repeat(STAFF_MESSAGE_MAX + 1))).toEqual({ error: STAFF_REPLY_ERRORS.tooLong });
    expect(STAFF_REPLY_ERRORS.tooLong).toContain("2000");
  });

  it("knows three speakers, and takes anything else for the assistant", () => {
    expect(["user", "assistant", "staff", "system", ""].map(speakerOf)).toEqual([
      "user",
      "assistant",
      "staff",
      "assistant",
      "assistant",
    ]);
  });
});

describe("sending a message from the Conversations page", () => {
  it("keeps it in the shop's own customer chat, as typed, and counts as activity there", async () => {
    const id = await chat();
    expect(await staffJoined(db, SHOP_A, id)).toBe(false);

    const sent = await sendStaffMessage(db, SHOP_A, id, " Write to help@alpine.example if it is urgent. ", later(60));
    expect(sent).toEqual({
      ok: true,
      message: {
        id: expect.any(String),
        role: "staff",
        // The store's own words, address included: the customer is shown them.
        content: "Write to help@alpine.example if it is urgent.",
        at: later(60).toISOString(),
      },
    });
    expect(await said(id)).toEqual([
      "user: Do you sell tents?",
      "assistant: Yes, three kinds.",
      "staff: Write to help@alpine.example if it is urgent.",
    ]);
    expect(await staffJoined(db, SHOP_A, id)).toBe(true);
    expect((await db.conversation.findFirst({ where: { id } }))!.updatedAt).toEqual(later(60));
  });

  it("writes in no chat of another shop, and in none that is not a customer's", async () => {
    const theirs = await chat(SHOP_B);
    const preview = await chat(SHOP_A, "visitor-preview", { isPreview: true });
    const own = await chat(SHOP_A, "visitor-merchant", { audience: "merchant" });

    for (const id of [theirs, preview, own, "no-such-chat", "", null, 12, { id: theirs }, "x".repeat(65)]) {
      expect(await sendStaffMessage(db, SHOP_A, id, "Hello")).toEqual({ ok: false, error: STAFF_REPLY_ERRORS.missing });
    }
    expect(await db.message.count({ where: { role: "staff" } })).toBe(0);
    expect(await staffJoined(db, SHOP_A, theirs)).toBe(false);
    // A chat another shop's staff wrote in is not this shop's to know of.
    await sendStaffMessage(db, SHOP_B, theirs, "Hello from Birch");
    expect(await staffJoined(db, SHOP_A, theirs)).toBe(false);
    expect(await staffJoined(db, SHOP_B, theirs)).toBe(true);
  });

  it("sends nothing that says nothing or is too long", async () => {
    const id = await chat();
    expect(await sendStaffMessage(db, SHOP_A, id, "   ")).toEqual({ ok: false, error: STAFF_REPLY_ERRORS.empty });
    expect(await sendStaffMessage(db, SHOP_A, id, "x".repeat(STAFF_MESSAGE_MAX + 1))).toEqual({
      ok: false,
      error: STAFF_REPLY_ERRORS.tooLong,
    });
    expect(await staffJoined(db, SHOP_A, id)).toBe(false);
  });

  it("says which chats of the shop a person wrote in, and never fails a list for it", async () => {
    const joined = await chat();
    const untouched = await chat(SHOP_A, OTHER_VISITOR);
    const theirs = await chat(SHOP_B);
    await sendStaffMessage(db, SHOP_A, joined, "Hello");
    await sendStaffMessage(db, SHOP_A, joined, "Still there?");
    await sendStaffMessage(db, SHOP_B, theirs, "Hello");

    expect([...(await staffJoinedAmong(db, SHOP_A, [joined, untouched, theirs]))]).toEqual([joined]);
    expect((await staffJoinedAmong(db, SHOP_A, [])).size).toBe(0);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { message: { findMany: async () => Promise.reject(new Error("no database")) } };
    expect((await staffJoinedAmong(broken as unknown as PrismaClient, SHOP_A, [joined])).size).toBe(0);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it("shows in the list and in the open chat as a person's, and is found by a search", async () => {
    const id = await chat();
    await chat(SHOP_A, OTHER_VISITOR);
    await sendStaffMessage(db, SHOP_A, id, "The green one is back on Friday.", later(60));

    const list = await findConversations(db, SHOP_A, NO_FILTERS);
    expect(list.rows.map((row) => [row.id === id, row.staff])).toEqual([
      [true, true],
      [false, false],
    ]);
    const found = await findConversations(db, SHOP_A, { ...NO_FILTERS, q: "friday" });
    expect(found.rows.map((row) => row.match)).toEqual([{ from: "staff", text: expect.stringContaining("Friday") }]);

    const open = await readConversation(db, SHOP_A, id);
    expect(open!.messages.map((message) => message.role)).toEqual(["user", "assistant", "staff"]);
    expect(await readConversation(db, SHOP_B, id)).toBeNull();
  });
});

describe("the open chat as it stands now", () => {
  it("is read only among the signed-in shop's own customer chats", async () => {
    const id = await chat();
    await sendStaffMessage(db, SHOP_A, id, "Hello", later(60));
    expect(await readThread(db, SHOP_A, id)).toEqual({
      id,
      updatedAt: later(60).toISOString(),
      messages: [
        { id: expect.any(String), role: "user", content: "Do you sell tents?", at: NOW.toISOString() },
        { id: expect.any(String), role: "assistant", content: "Yes, three kinds.", at: expect.any(String) },
        { id: expect.any(String), role: "staff", content: "Hello", at: later(60).toISOString() },
      ],
    });

    const preview = await chat(SHOP_A, "visitor-preview", { isPreview: true });
    const own = await chat(SHOP_A, "visitor-merchant", { audience: "merchant" });
    for (const other of [preview, own, "nothing", "", null, 7, "x".repeat(65)]) {
      expect(await readThread(db, SHOP_A, other)).toBeNull();
    }
    expect(await readThread(db, SHOP_B, id)).toBeNull();
  });
});

describe("a chat a person has joined", () => {
  it("is answered by nobody but them: the customer's message is kept and no model is asked", async () => {
    const first = await turn({ message: "do you sell tents?" });
    expect(first.reply).toBe("The assistant's answer.");
    await sendStaffMessage(db, SHOP_A, first.conversationId, "Hi, Sam from the store here.");

    const provider = scriptedProvider([text("Never said.")]);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const next = await turn(
      { conversationId: first.conversationId, message: "great, my email is pat@example.com", supports: ["choices", "human"] },
      { provider },
    );
    expect(next).toEqual({ conversationId: first.conversationId, reply: "", cards: [], actions: [], human: true });
    expect(provider.requests).toHaveLength(0);
    // Kept for the person to read, with what is masked in every stored message masked.
    const kept = await said(first.conversationId);
    expect(kept).toHaveLength(4);
    expect(kept[2]).toBe("staff: Hi, Sam from the store here.");
    expect(kept[3]).toMatch(/^user: great, my email is /);
    expect(kept[3]).not.toContain("pat@example.com");
    // Nothing of what was said is logged.
    expect(info.mock.calls.flat().join(" ")).not.toMatch(/email|pat@|great/);
    info.mockRestore();
  });

  it("tells a widget that cannot show a person's messages to reload, each time, without saying who is answering", async () => {
    expect(HUMAN_JOINED_REPLY).not.toMatch(/team|member|joined|staff|human|person|someone/i);

    const first = await turn();
    await sendStaffMessage(db, SHOP_A, first.conversationId, "Hello");

    for (const supports of [undefined, ["choices", "return_form"], "human", [{ human: true }]]) {
      const old = await turn({ conversationId: first.conversationId, message: "anyone there?", supports });
      expect(old.reply).toBe(HUMAN_JOINED_REPLY);
      expect(old).not.toHaveProperty("human");
    }
    // The sentence is the app's, not the assistant's: it is not kept as a message.
    expect((await said(first.conversationId)).filter((line) => line.startsWith("assistant:"))).toHaveLength(1);
  });

  it("keeps the customer's message even when the day's tokens are used up", async () => {
    const first = await turn();
    await sendStaffMessage(db, SHOP_A, first.conversationId, "Hello");
    const tokenBudget = new DailyBudget();
    tokenBudget.add(10_000_000);

    // Another chat is refused: the assistant would have to answer it.
    const refused = await turn({ visitorId: OTHER_VISITOR }, { tokenBudget }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ChatError);
    expect((refused as ChatError).code).toBe("over_capacity");

    const kept = await turn(
      { conversationId: first.conversationId, message: "still here", supports: ["human"] },
      { tokenBudget },
    );
    expect(kept.human).toBe(true);
    expect((await said(first.conversationId)).at(-1)).toBe("user: still here");
  });

  it("is theirs alone: another visitor naming it, or another shop, is answered by the assistant in a chat of their own", async () => {
    const first = await turn();
    await sendStaffMessage(db, SHOP_A, first.conversationId, "Hello");

    for (const who of [{ visitorId: OTHER_VISITOR }, { shop: SHOP_B }]) {
      const other = await turn({ ...who, conversationId: first.conversationId, message: "hi", supports: ["human"] });
      expect(other.reply).toBe("The assistant's answer.");
      expect(other.conversationId).not.toBe(first.conversationId);
      expect(other).not.toHaveProperty("human");
    }
    expect(await said(first.conversationId)).toHaveLength(3);
  });

  it("leaves every other chat to the assistant, the same customer's next one included", async () => {
    const first = await turn();
    await sendStaffMessage(db, SHOP_A, first.conversationId, "Hello");

    // Started again with no chat named: a new one, answered by the assistant.
    const fresh = await turn({ message: "one more question", supports: ["human"] });
    expect(fresh.reply).toBe("The assistant's answer.");
    expect(fresh.conversationId).not.toBe(first.conversationId);
    // And a chat nobody wrote in goes on as before.
    const again = await turn({ conversationId: fresh.conversationId, message: "and another", supports: ["human"] });
    expect(again.reply).toBe("The assistant's answer.");
    expect(again.conversationId).toBe(fresh.conversationId);
  });
});

describe("what the customer's widget is given", () => {
  const poll = (body: Record<string, unknown>, shop = SHOP_A, rateLimiter = new RateLimiter()) =>
    handleStaffPoll({ shop, body, ip: "203.0.113.7" }, { db, rateLimiter, now: () => NOW });

  it("is what a person wrote in the visitor's own chat, oldest first, and only what is new", async () => {
    const id = await chat();
    expect(await poll({ visitorId: VISITOR, conversationId: id })).toEqual({ ok: true, human: false, messages: [] });

    const one = await sendStaffMessage(db, SHOP_A, id, "Hi, Sam here.", later(10));
    const two = await sendStaffMessage(db, SHOP_A, id, "Which tent was it?", later(20));
    if (!one.ok || !two.ok) throw new Error("not sent");

    const all = await poll({ visitorId: VISITOR, conversationId: id, after: null });
    expect(all).toEqual({
      ok: true,
      human: true,
      messages: [
        { id: one.message.id, text: "Hi, Sam here.", at: later(10).toISOString() },
        { id: two.message.id, text: "Which tent was it?", at: later(20).toISOString() },
      ],
    });
    // Nothing of the customer's or the assistant's is among them.
    expect(JSON.stringify(all)).not.toContain("tents?");

    const since = await poll({ visitorId: VISITOR, conversationId: id, after: later(10).toISOString() });
    expect(since.messages.map((message) => message.text)).toEqual(["Which tent was it?"]);
    // Up to date: still told that a person has joined.
    expect(await poll({ visitorId: VISITOR, conversationId: id, after: later(20).toISOString() })).toEqual({
      ok: true,
      human: true,
      messages: [],
    });
    // A moment the widget made up counts as none.
    expect((await poll({ visitorId: VISITOR, conversationId: id, after: "yesterday" })).messages).toHaveLength(2);
  });

  it("is nothing for anybody else's chat", async () => {
    const id = await chat();
    await sendStaffMessage(db, SHOP_A, id, "Hi, Sam here.");
    const preview = await chat(SHOP_A, VISITOR, { isPreview: true });
    await db.message.create({ data: { conversationId: preview, role: "staff", content: "not for a storefront" } });

    const nothing = { ok: true, human: false, messages: [] };
    expect(await poll({ visitorId: OTHER_VISITOR, conversationId: id })).toEqual(nothing);
    expect(await poll({ visitorId: VISITOR, conversationId: id }, SHOP_B)).toEqual(nothing);
    expect(await poll({ visitorId: VISITOR, conversationId: preview })).toEqual(nothing);
    expect(await poll({ visitorId: VISITOR, conversationId: "nosuchchat1234" })).toEqual(nothing);
    expect(await staffMessagesFor(db, { shop: SHOP_B, visitorId: VISITOR }, id, null)).toEqual({
      human: false,
      messages: [],
    });
  });

  it("gives a long run of messages a part at a time, and the rest when asked again", async () => {
    const id = await chat();
    for (let index = 0; index < STAFF_MESSAGES_AT_ONCE + 3; index += 1) {
      await sendStaffMessage(db, SHOP_A, id, `Message ${index + 1}`, later(index + 1));
    }
    const first = await poll({ visitorId: VISITOR, conversationId: id });
    expect(first.messages).toHaveLength(STAFF_MESSAGES_AT_ONCE);
    const rest = await poll({ visitorId: VISITOR, conversationId: id, after: first.messages.at(-1)!.at });
    expect(rest.messages.map((message) => message.text)).toEqual(["Message 31", "Message 32", "Message 33"]);
  });

  it("refuses what is not a question about a chat, and a flood of questions", async () => {
    const refused = async (promise: Promise<unknown>) => {
      const error = await promise.then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(ChatError);
      return error as ChatError;
    };
    const id = await chat();
    for (const body of [
      {},
      { visitorId: VISITOR },
      { visitorId: "x", conversationId: id },
      { visitorId: VISITOR, conversationId: "../../etc" },
      { visitorId: VISITOR, conversationId: id, after: "x".repeat(41) },
      { visitorId: VISITOR, conversationId: { id } },
    ]) {
      expect((await refused(poll(body))).status).toBe(400);
    }

    const rateLimiter = new RateLimiter();
    for (let asked = 0; asked < 90; asked += 1) await poll({ visitorId: VISITOR, conversationId: id }, SHOP_A, rateLimiter);
    const flood = await refused(poll({ visitorId: VISITOR, conversationId: id }, SHOP_A, rateLimiter));
    expect(flood.status).toBe(429);
    // Another shop's visitors are not held up by it.
    expect((await poll({ visitorId: VISITOR, conversationId: id }, SHOP_B, rateLimiter)).ok).toBe(true);
  });
});

describe("what the page asks the app", () => {
  const answer = (body: unknown, status = 200) => vi.fn(async () => Response.json(body, { status }));
  const message = { id: "m3", role: "staff", content: "Hello", at: NOW.toISOString() };

  it("reads the open chat by its id, with a plain request", async () => {
    const ask = answer({ thread: { id: "chat-1", messages: [message, { ...message, id: "m4", role: "robot" }] } });
    expect(await readOpenThread("chat-1", ask)).toEqual([message, { ...message, id: "m4", role: "assistant" }]);
    expect(ask).toHaveBeenCalledWith(`${CONVERSATION_THREAD_PATH}?id=chat-1`, { headers: { Accept: "application/json" } });
  });

  it("takes nothing for the chat that is not it: another chat's, a broken answer, a failed request", async () => {
    expect(await readOpenThread("chat-1", answer({ thread: { id: "chat-2", messages: [message] } }))).toBeNull();
    expect(await readOpenThread("chat-1", answer({ thread: null }))).toBeNull();
    expect(await readOpenThread("chat-1", answer({ thread: { id: "chat-1", messages: [{ id: 3 }] } }))).toBeNull();
    expect(await readOpenThread("chat-1", answer({ thread: { id: "chat-1", messages: "none" } }))).toBeNull();
    expect(await readOpenThread("chat-1", answer({}, 500))).toBeNull();
    expect(await readOpenThread("chat-1", vi.fn(async () => Promise.reject(new Error("offline"))))).toBeNull();
    expect(await readOpenThread("chat-1", vi.fn(async () => new Response("<html>")))).toBeNull();
  });

  it("sends a message and says in words what went wrong, without ever throwing", async () => {
    const ask = answer({ ok: true, message });
    expect(await sendStaffReply("chat-1", "Hello", ask)).toEqual({ ok: true, message });
    expect(ask).toHaveBeenCalledWith(CONVERSATION_THREAD_PATH, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ id: "chat-1", text: "Hello" }),
    });

    expect(await sendStaffReply("chat-1", "", answer({ ok: false, error: STAFF_REPLY_ERRORS.empty }))).toEqual({
      ok: false,
      error: STAFF_REPLY_ERRORS.empty,
    });
    const failed = { ok: false, error: STAFF_REPLY_ERRORS.failed };
    expect(await sendStaffReply("chat-1", "Hello", answer({ ok: true }))).toEqual(failed);
    expect(await sendStaffReply("chat-1", "Hello", answer({}, 502))).toEqual(failed);
    expect(await sendStaffReply("chat-1", "Hello", vi.fn(async () => Promise.reject(new Error("offline"))))).toEqual(
      failed,
    );
  });
});

describe("what the judge is shown", () => {
  it("names a person at the store as one", () => {
    const shown = judgeTranscript(
      [
        { role: "user", content: "Where is my order?" },
        { role: "assistant", content: "Which order is it?" },
        { role: "staff", content: "Sam here. It left this morning." },
      ],
      { rating: null, returnSent: false },
    );
    expect(shown).toContain("Customer: Where is my order?");
    expect(shown).toContain("Assistant: Which order is it?");
    expect(shown).toContain("Staff: Sam here. It left this morning.");
  });
});
