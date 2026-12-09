// The two addresses of staff replies: the admin's (the open chat, and sending
// into it) and the storefront's (what a person wrote, for the widget). Each
// passes on the shop of the authenticated request and nothing a caller names.
import { beforeEach, describe, expect, it, vi } from "vitest";

const SHOP = "real-shop.myshopify.com";
const appProxy = vi.fn();
const admin = vi.fn();
const readThread = vi.fn();
const sendStaffMessage = vi.fn();
const handleStaffPoll = vi.fn();

vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: (request: Request) => admin(request),
    public: { appProxy: (request: Request) => appProxy(request) },
  },
}));
vi.mock("../app/db.server", () => ({ default: { marker: "db" } }));
vi.mock("../app/assistant/staff-replies.server", () => ({
  readThread: (...args: unknown[]) => readThread(...args),
  sendStaffMessage: (...args: unknown[]) => sendStaffMessage(...args),
}));
vi.mock("../app/assistant/staff-poll.server", () => ({
  handleStaffPoll: (...args: unknown[]) => handleStaffPoll(...args),
}));

const thread = await import("../app/routes/app.conversation-thread");
const messages = await import("../app/routes/proxy.messages");
const { ChatError } = await import("../app/assistant/chat.server");
const { STAFF_REPLY_ERRORS } = await import("../app/assistant/staff-replies");

type Args = Parameters<typeof thread.action>[0];
const args = (request: Request) => ({ request, params: {}, context: {} }) as unknown as Args;
const json = (url: string, body: unknown) =>
  new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

beforeEach(() => {
  admin.mockReset().mockResolvedValue({ session: { shop: SHOP } });
  appProxy.mockReset().mockResolvedValue({ session: { shop: SHOP } });
  readThread.mockReset().mockResolvedValue({ id: "chat-1", updatedAt: "now", messages: [] });
  sendStaffMessage.mockReset().mockResolvedValue({ ok: true, message: { id: "m1" } });
  handleStaffPoll.mockReset().mockResolvedValue({ ok: true, human: true, messages: [{ id: "m1", text: "Hi", at: "now" }] });
});

describe("the open chat, for the Conversations page", () => {
  it("is read for the signed-in shop, whatever shop the address names", async () => {
    const response = await thread.loader(
      args(new Request("https://app.example/app/conversation-thread?id=chat-1&shop=someone-else.myshopify.com")),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ thread: { id: "chat-1", updatedAt: "now", messages: [] } });
    expect(readThread).toHaveBeenCalledWith({ marker: "db" }, SHOP, "chat-1");
  });

  it("answers with nothing, never an error, when it cannot be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    readThread.mockRejectedValue(new Error("the customer said: my address is 1 Main St"));
    const response = await thread.loader(args(new Request("https://app.example/app/conversation-thread?id=chat-1")));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ thread: null });
    // The log says that it failed, not what was said.
    expect(error.mock.calls.flat().join(" ")).not.toContain("Main St");
    error.mockRestore();
  });

  it("is not read at all without an admin session", async () => {
    admin.mockRejectedValue(new Response(null, { status: 401 }));
    await expect(thread.loader(args(new Request("https://app.example/app/conversation-thread?id=chat-1")))).rejects.toBeInstanceOf(
      Response,
    );
    await expect(
      thread.action(args(json("https://app.example/app/conversation-thread", { id: "chat-1", text: "Hello" }))),
    ).rejects.toBeInstanceOf(Response);
    expect(readThread).not.toHaveBeenCalled();
    expect(sendStaffMessage).not.toHaveBeenCalled();
  });
});

describe("sending a message, from the Conversations page", () => {
  it("sends into the named chat of the signed-in shop only", async () => {
    const response = await thread.action(
      args(json("https://app.example/app/conversation-thread", { id: "chat-1", text: "Hello", shop: "someone-else.myshopify.com" })),
    );
    expect(await response.json()).toEqual({ ok: true, message: { id: "m1" } });
    expect(sendStaffMessage).toHaveBeenCalledWith({ marker: "db" }, SHOP, "chat-1", "Hello");
  });

  it("hands on a body it cannot read as nothing to send, and says in words when sending failed", async () => {
    await thread.action(args(json("https://app.example/app/conversation-thread", "not json")));
    expect(sendStaffMessage).toHaveBeenCalledWith({ marker: "db" }, SHOP, undefined, undefined);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    sendStaffMessage.mockRejectedValue(new Error("no database"));
    const response = await thread.action(
      args(json("https://app.example/app/conversation-thread", { id: "chat-1", text: "a secret word" })),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: false, error: STAFF_REPLY_ERRORS.failed });
    expect(error.mock.calls.flat().join(" ")).not.toContain("secret");
    error.mockRestore();
  });
});

describe("POST /proxy/messages", () => {
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    new Request(`https://app.example/proxy/messages?shop=${SHOP}&signature=abc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const run = (request: Request) => messages.action(args(request)) as Promise<Response>;

  it("answers for the shop Shopify signed for, never one the widget names", async () => {
    const response = await run(
      post({ visitorId: "visitor-0001", conversationId: "chat12345678", shop: "someone-else.myshopify.com" }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true, human: true, messages: [{ id: "m1", text: "Hi", at: "now" }] });
    expect(handleStaffPoll).toHaveBeenCalledTimes(1);
    expect(handleStaffPoll.mock.calls[0][0]).toMatchObject({
      shop: SHOP,
      body: { visitorId: "visitor-0001", conversationId: "chat12345678" },
    });
  });

  it("answers nobody Shopify did not sign for", async () => {
    appProxy.mockRejectedValue(new Response(undefined, { status: 400 }));
    await expect(run(post({ visitorId: "visitor-0001", conversationId: "chat12345678" }))).rejects.toBeInstanceOf(Response);
    expect(handleStaffPoll).not.toHaveBeenCalled();

    appProxy.mockResolvedValue({ session: undefined });
    const response = await run(post({ visitorId: "visitor-0001", conversationId: "chat12345678" }));
    expect(response.status).toBe(404);
    expect(handleStaffPoll).not.toHaveBeenCalled();
  });

  it("takes a POST of JSON and nothing else", async () => {
    expect((await run(new Request("https://app.example/proxy/messages", { method: "PUT" }))).status).toBe(405);
    expect((await messages.loader()).status).toBe(405);
    expect((await run(post("not json"))).status).toBe(400);
    expect(handleStaffPoll).not.toHaveBeenCalled();
  });

  it("passes a refusal on in a way the widget can read", async () => {
    handleStaffPoll.mockRejectedValue(new ChatError("rate_limited", 429, "Please wait a moment.", 12));
    const response = await run(post({ visitorId: "visitor-0001", conversationId: "chat12345678" }));
    const body = await response.json();
    expect(body.error).toMatchObject({ code: "rate_limited", message: "Please wait a moment." });
  });
});
