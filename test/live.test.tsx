// @vitest-environment jsdom
// Being told of a new message over a connection that stays open, in place of
// asking every few seconds: the hub, the connection, the ticket a widget
// listens with, the two routes, and the admin page's listening.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { chatChanged, chatListeners, onChat, onShop } from "../app/assistant/live-hub.server";
import { LIVE_BEAT_MS, LIVE_STREAM_MS, liveStream } from "../app/assistant/live-stream.server";
import {
  LIVE_TICKET_MS,
  liveSetup,
  readLiveTicket,
  signLiveTicket,
} from "../app/assistant/live-ticket.server";
import { signGrant } from "../app/assistant/action-grant.server";
import type { ConversationSummary } from "../app/assistant/conversation-list.server";
import { LIST_REFRESH_MS, useLiveList, type ListedConversations } from "../app/components/conversation-list";
import { LIVE_FIRST_MS, LIVE_QUIET_MS, TOLD_READ_MS, createLive, readEvents, readWhenTold, type Live, type Nudge } from "../app/components/live";

const SHOP = "real-shop.myshopify.com";
const OTHER = "other-shop.myshopify.com";
const SECRET = "test-secret";
const admin = vi.fn();
vi.mock("../app/shopify.server", () => ({ authenticate: { admin: (request: Request) => admin(request) } }));

const args = (request: Request) => ({ request, params: {}, context: {} }) as never;
/** Collects what a connection writes; `take` gives what came since it was last asked. */
function collect(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (done) break;
      text += decoder.decode(value);
    }
  })();
  return {
    take: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const had = text;
      text = "";
      return had;
    },
  };
}

describe("the hub", () => {
  it("tells who listens to a chat, and who listens to its shop, and nobody else", () => {
    const chat = vi.fn();
    const shop = vi.fn();
    const others = vi.fn();
    const stops = [onChat(SHOP, "c1", chat), onShop(SHOP, shop), onChat(SHOP, "c2", others), onShop(OTHER, others), onChat(OTHER, "c1", others)];
    chatChanged(SHOP, "c1", "staff");
    chatChanged(SHOP, "c1");
    expect(chat.mock.calls).toEqual([["staff"], ["chat"]]);
    expect(shop.mock.calls).toEqual([["c1", "staff"], ["c1", "chat"]]);
    expect(others).not.toHaveBeenCalled();
    expect(chatListeners(SHOP, "c1")).toBe(1);
    stops.forEach((stop) => stop());
    chatChanged(SHOP, "c1");
    expect(chat).toHaveBeenCalledTimes(2);
    expect(chatListeners(SHOP, "c1")).toBe(0);
  });

  it("never fails the one who tells because a listener failed", () => {
    const next = vi.fn();
    const stops = [
      onChat(SHOP, "c1", () => {
        throw new Error("gone");
      }),
      onChat(SHOP, "c1", next),
    ];
    expect(() => chatChanged(SHOP, "c1")).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
    stops.forEach((stop) => stop());
  });
});

describe("the open connection", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const read = async (response: Response) => {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let ended = false;
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(decoder.decode(value));
      }
      ended = true;
    })();
    await vi.advanceTimersByTimeAsync(1);
    return { text: () => chunks.join(""), ended: () => ended };
  };

  it("is written to as things happen, is not altered on its way, and says nothing now and then", async () => {
    let send: (event: string, data: string) => void = () => {};
    const stop = vi.fn();
    const response = liveStream(new Request("https://app.example/x"), (given) => {
      send = given;
      return stop;
    });
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    expect(response.headers.get("Cache-Control")).toBe("no-store, no-transform");
    const got = await read(response);
    // A beat at once: the listener knows from it that what is written reaches it.
    expect(got.text()).toBe("retry: 3000\n\nevent: beat\ndata: 1\n\n");
    send("chat", "c1");
    // Nothing that is written can start a line of its own.
    send("chat", "c2\ndata: forged\n\nevent: staff");
    await vi.advanceTimersByTimeAsync(1);
    expect(got.text()).toBe("retry: 3000\n\nevent: beat\ndata: 1\n\nevent: chat\ndata: c1\n\nevent: chat\ndata: c2data: forgedevent: staff\n\n");
    await vi.advanceTimersByTimeAsync(LIVE_BEAT_MS);
    expect(got.text().endsWith("staff\n\nevent: beat\ndata: 1\n\n")).toBe(true);
    expect(stop).not.toHaveBeenCalled();

    // Closed after a few minutes, and the listening is stopped, once.
    await vi.advanceTimersByTimeAsync(LIVE_STREAM_MS);
    expect(got.ended()).toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(() => send("chat", "late")).not.toThrow();
  });

  it("stops listening when the browser goes away", async () => {
    const gone = new AbortController();
    const stop = vi.fn();
    const response = liveStream(new Request("https://app.example/x", { signal: gone.signal }), () => stop);
    const got = await read(response);
    gone.abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(got.ended()).toBe(true);

    const left = vi.fn();
    const other = liveStream(new Request("https://app.example/x"), () => left);
    await other.body!.cancel();
    expect(left).toHaveBeenCalledTimes(1);
  });
});

describe("a widget's ticket to listen", () => {
  const NOW = Date.UTC(2026, 11, 9, 12);
  const ticket = { shop: SHOP, chat: "conv12345678", exp: NOW + LIVE_TICKET_MS };

  it("is read back only as it was signed, by this app, and for a couple of hours", () => {
    const token = signLiveTicket(ticket, SECRET);
    expect(token).toMatch(/^[A-Za-z0-9._-]{20,1000}$/);
    expect(readLiveTicket(token, { secret: SECRET, now: NOW })).toEqual(ticket);
    expect(readLiveTicket(token, { secret: "another-secret", now: NOW })).toBeNull();
    expect(readLiveTicket(token, { secret: SECRET, now: ticket.exp })).toBeNull();
    // Another chat or shop cannot be written into it.
    const [, mac] = token.split(".");
    const forged = `${Buffer.from(JSON.stringify({ ...ticket, chat: "someone-elses" })).toString("base64url")}.${mac}`;
    expect(readLiveTicket(forged, { secret: SECRET, now: NOW })).toBeNull();
    for (const bad of [null, 5, "", "abc", "a.b.c", "x".repeat(2000)]) {
      expect(readLiveTicket(bad, { secret: SECRET, now: NOW })).toBeNull();
    }
  });

  it("is not a grant to change an order, nor a grant a ticket", () => {
    const grant = signGrant(
      { shop: SHOP, orderId: "gid://shopify/Order/1", orderName: "#1", kind: "cancel", exp: NOW + 1000, chat: "conv12345678" } as never,
      SECRET,
    );
    expect(readLiveTicket(grant, { secret: SECRET, now: NOW })).toBeNull();
  });

  it("is given only by a server that knows its own https address and has a secret", () => {
    expect(liveSetup({ SHOPIFY_API_SECRET: SECRET, SHOPIFY_APP_URL: "https://app.example/" } as never)).toEqual({
      url: "https://app.example/live/chat",
      secret: SECRET,
    });
    for (const env of [
      { SHOPIFY_APP_URL: "https://app.example" },
      { SHOPIFY_API_SECRET: SECRET },
      { SHOPIFY_API_SECRET: SECRET, SHOPIFY_APP_URL: "http://app.example" },
      { SHOPIFY_API_SECRET: SECRET, SHOPIFY_APP_URL: "https://app.example/path?x=1" },
      { SHOPIFY_API_SECRET: SECRET, SHOPIFY_APP_URL: "" },
    ]) {
      expect(liveSetup(env as never), JSON.stringify(env)).toBeNull();
    }
  });
});

describe("what a widget is told", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.SHOPIFY_API_SECRET = SECRET;
    process.env.SHOPIFY_APP_URL = "https://app.example";
  });
  afterEach(() => {
    process.env = { ...env };
  });
  const listen = async (token: string | null, signal?: AbortSignal) => {
    const { loader } = await import("../app/routes/live.chat");
    const url = `https://app.example/live/chat${token === null ? "" : `?t=${encodeURIComponent(token)}`}`;
    return loader(args(new Request(url, { signal }))) as Promise<Response>;
  };
  const token = (chat = "conv12345678", shop = SHOP, exp = Date.now() + 60_000) =>
    signLiveTicket({ shop, chat, exp }, SECRET);

  it("is that a person wrote in the chat its ticket names: never what, and nothing of any other chat", async () => {
    const gone = new AbortController();
    const response = await listen(token(), gone.signal);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    // A storefront page is on the shop's own address.
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const got = collect(response);
    expect(await got.take()).toBe("retry: 3000\n\nevent: beat\ndata: 1\n\n");

    chatChanged(SHOP, "conv12345678"); // the customer's own message, or the assistant's reply
    chatChanged(SHOP, "another-chat", "staff");
    chatChanged(OTHER, "conv12345678", "staff");
    expect(await got.take()).toBe("");
    chatChanged(SHOP, "conv12345678", "staff");
    expect(await got.take()).toBe("event: staff\ndata: 1\n\n");

    gone.abort();
    await new Promise((resolve) => setTimeout(resolve, 1));
    expect(chatListeners(SHOP, "conv12345678")).toBe(0);
  });

  it("is nothing without a ticket that holds, and the browser is told not to try again", async () => {
    for (const bad of [null, "", "nonsense", token("conv12345678", SHOP, Date.now() - 1), signLiveTicket({ shop: SHOP, chat: "c", exp: Date.now() + 1000 }, "another-secret")]) {
      const response = await listen(bad);
      expect(response.status, String(bad)).toBe(204);
      expect(response.body).toBeNull();
    }
    expect(chatListeners(SHOP, "conv12345678")).toBe(0);
    // And on a server that could not have given one.
    delete process.env.SHOPIFY_API_SECRET;
    expect((await listen(token())).status).toBe(204);
  });

  it("is not held open past what its ticket allows", async () => {
    vi.useFakeTimers();
    try {
      const response = await listen(token("conv12345678", SHOP, Date.now() + 30_000));
      let ended = false;
      const reader = response.body!.getReader();
      void (async () => {
        for (;;) if ((await reader.read()).done) break;
        ended = true;
      })();
      await vi.advanceTimersByTimeAsync(29_000);
      expect(ended).toBe(false);
      expect(chatListeners(SHOP, "conv12345678")).toBe(1);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(ended).toBe(true);
      expect(chatListeners(SHOP, "conv12345678")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is not listened to without end: a chat has only so many connections", async () => {
    const gone = new AbortController();
    const open: Response[] = [];
    for (let n = 0; n < 6; n += 1) open.push(await listen(token(), gone.signal));
    expect(open.every((response) => response.status === 200)).toBe(true);
    expect((await listen(token(), gone.signal)).status).toBe(204);
    // Another chat is not held up by it.
    expect((await listen(token("another-chat-1"), gone.signal)).status).toBe(200);
    gone.abort();
    await new Promise((resolve) => setTimeout(resolve, 1));
    expect(chatListeners(SHOP, "conv12345678")).toBe(0);
  });
});

describe("what the admin's pages are told", () => {
  beforeEach(() => {
    admin.mockReset().mockResolvedValue({ session: { shop: SHOP } });
  });
  const listen = async (signal?: AbortSignal) => {
    const { loader } = await import("../app/routes/app.live");
    return loader(args(new Request("https://app.example/app/live?shop=other-shop.myshopify.com", { signal }))) as Promise<Response>;
  };

  it("is which of the signed-in shop's chats was written in, whatever shop the address names", async () => {
    const gone = new AbortController();
    const response = await listen(gone.signal);
    const got = collect(response);
    await got.take();
    chatChanged(OTHER, "theirs", "staff");
    chatChanged(SHOP, "c1");
    chatChanged(SHOP, "c2", "staff");
    expect(await got.take()).toBe("event: chat\ndata: c1\n\nevent: chat\ndata: c2\n\n");
    gone.abort();
  });

  it("is not listened to without an admin session", async () => {
    admin.mockImplementation(async () => {
      throw new Response(null, { status: 401 });
    });
    const heard = vi.fn();
    const stop = onShop(SHOP, heard);
    const refused = await listen().then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(401);
    // Nothing was set to listen for it: only the test's own listener is told.
    chatChanged(SHOP, "c1");
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe("the admin page's listening", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const encoder = new TextEncoder();
  const BEAT = "event: beat\ndata: 1\n\n";
  /** A connection the test writes to and ends. */
  const connection = () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (given) => void (controller = given) });
    return {
      response: new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
      write: (text: string) => controller.enqueue(encoder.encode(text)),
      end: () => controller.close(),
    };
  };

  it("reads the events of a connection however they are cut up on their way", async () => {
    const heard: string[] = [];
    const line = connection();
    const done = readEvents(line.response.body!, (event, data) => heard.push(`${event}=${data}`));
    line.write("retry: 3000\n\n: a comment\n\nevent: ch");
    line.write("at\ndata: c1\n\nevent: chat\ndata: c2\n\nevent: beat\ndata: 1\n\ndata: no name\n\n");
    line.end();
    await done;
    expect(heard).toEqual(["chat=c1", "chat=c2", "beat=1"]);
  });

  it("is one connection for all of a page, up while somebody listens, and says so", async () => {
    const lines: Array<ReturnType<typeof connection>> = [];
    const ask = vi.fn(async (_path: string, init?: RequestInit) => {
      const line = connection();
      init?.signal?.addEventListener("abort", () => {
        try {
          line.end();
        } catch {
          // Already ended.
        }
      });
      lines.push(line);
      return line.response;
    });
    const live = createLive(ask, "/app/live");
    expect(live.up()).toBe(false);
    expect(ask).not.toHaveBeenCalled();

    const first: Array<string | null> = [];
    const second: Array<string | null> = [];
    const stopFirst = live.watch((id) => first.push(id));
    const stopSecond = live.watch((id) => second.push(id));
    await vi.advanceTimersByTimeAsync(1);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toBe("/app/live");
    // Connected, but nothing heard yet: not taken for up.
    expect(live.up()).toBe(false);
    expect(first).toEqual([]);
    lines[0].write(BEAT);
    await vi.advanceTimersByTimeAsync(1);
    expect(live.up()).toBe(true);
    // Up: each is told once, with no chat named, to read what may have been written before.
    expect(first).toEqual([null]);
    lines[0].write(BEAT);
    await vi.advanceTimersByTimeAsync(1);
    expect(first).toEqual([null]);

    lines[0].write("event: chat\ndata: c7\n\n");
    await vi.advanceTimersByTimeAsync(1);
    expect(first).toEqual([null, "c7"]);
    expect(second).toEqual([null, "c7"]);

    // The app closes a connection after a few minutes: connected again, and told so.
    lines[0].end();
    await vi.advanceTimersByTimeAsync(1);
    expect(live.up()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ask).toHaveBeenCalledTimes(2);
    lines[1].write(BEAT);
    await vi.advanceTimersByTimeAsync(1);
    expect(live.up()).toBe(true);
    expect(first).toEqual([null, "c7", null]);

    // Nobody listening: put down, and not picked up again.
    stopFirst();
    expect(live.up()).toBe(true);
    stopSecond();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(live.up()).toBe(false);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("is not taken for up while nothing is heard on it, and is put down when the beats stop", async () => {
    // Something on the way can hold a connection like this back until it ends.
    const lines: Array<ReturnType<typeof connection>> = [];
    const ask = vi.fn(async (_path: string, init?: RequestInit) => {
      const line = connection();
      init?.signal?.addEventListener("abort", () => {
        try {
          line.end();
        } catch {
          // Already ended.
        }
      });
      lines.push(line);
      return line.response;
    });
    const live = createLive(ask, "/app/live");
    const told: Array<string | null> = [];
    const stop = live.watch((id) => told.push(id));
    await vi.advanceTimersByTimeAsync(LIVE_FIRST_MS - 100);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(live.up()).toBe(false);
    // Nothing heard in time: put down and tried again later, the page asking on its own meanwhile.
    await vi.advanceTimersByTimeAsync(200 + 2000);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(told).toEqual([]);

    // This one is heard, then goes quiet.
    lines[1].write(BEAT);
    await vi.advanceTimersByTimeAsync(1);
    expect(live.up()).toBe(true);
    await vi.advanceTimersByTimeAsync(LIVE_QUIET_MS - 100);
    expect(live.up()).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(live.up()).toBe(false);
    stop();
  });

  it("says it is not up when the app cannot be listened to, and keeps trying, less and less often", async () => {
    const ask = vi
      .fn<(path: string, init?: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } }))
      .mockResolvedValue(new Response(null, { status: 500 }));
    const live = createLive(ask, "/app/live");
    const told: Array<string | null> = [];
    const stop = live.watch((id) => told.push(id));
    await vi.advanceTimersByTimeAsync(1);
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(ask).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4000);
    expect(ask).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // Less and less often: after the first few, no more than twice a minute.
    expect(ask.mock.calls.length).toBeLessThanOrEqual(3 + 10 * 2);
    expect(live.up()).toBe(false);
    expect(told).toEqual([]);
    stop();
  });

  it("reads one at a time however often it is told, and once more after", async () => {
    // A busy shop is told many times a second: the page does not read that often.
    const answers: Array<() => void> = [];
    const read = vi.fn(() => new Promise<void>((resolve) => answers.push(resolve)));
    const when = readWhenTold(read, 1000);
    for (let n = 0; n < 20; n += 1) when.told();
    expect(read).toHaveBeenCalledTimes(1);
    answers[0]();
    await vi.advanceTimersByTimeAsync(900);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(read).toHaveBeenCalledTimes(2);
    // Nothing told meanwhile: nothing more is read.
    answers[1]();
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(2);
    // A read that fails does not stop the next.
    read.mockRejectedValueOnce(new Error("offline"));
    when.told();
    await vi.advanceTimersByTimeAsync(1100);
    when.told();
    expect(read).toHaveBeenCalledTimes(4);
    when.stop();
    when.told();
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("does not wait without end for a read that never answers", async () => {
    const read = vi.fn(() => new Promise<void>(() => {}));
    const when = readWhenTold(read);
    when.told();
    when.told();
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TOLD_READ_MS + 10);
    // The telling that came meanwhile is not lost to it.
    expect(read).toHaveBeenCalledTimes(2);
    when.stop();
  });

  it("holds no connection from a page nobody is looking at", async () => {
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      const lines: Array<ReturnType<typeof connection>> = [];
      const ask = vi.fn(async (_path: string, init?: RequestInit) => {
        const line = connection();
        init?.signal?.addEventListener("abort", () => line.end());
        lines.push(line);
        return line.response;
      });
      const live = createLive(ask, "/app/live");
      const stop = live.watch(() => {});
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(ask).not.toHaveBeenCalled();

      hidden.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(1);
      expect(ask).toHaveBeenCalledTimes(1);
      lines[0].write(BEAT);
      await vi.advanceTimersByTimeAsync(1);
      expect(live.up()).toBe(true);

      hidden.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(1);
      expect(live.up()).toBe(false);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(ask).toHaveBeenCalledTimes(1);
      stop();
    } finally {
      hidden.mockRestore();
    }
  });
});

describe("a list that is told instead of asking", () => {
  let root: Root | null = null;
  let host: HTMLElement;
  const row = (id: string): ConversationSummary =>
    ({ id, startedAt: "", updatedAt: "", signedIn: false, rating: null, messageCount: 2, firstMessage: id, title: "", titleDue: false, orders: [], returns: [], outcome: null, outcomeReason: "", staff: false }) as ConversationSummary;
  const listed = (...ids: string[]): ListedConversations => ({ rows: ids.map(row), matching: ids.length, total: ids.length });
  function Page({ loaded, read, nudges }: { loaded: ListedConversations; read: (query: string) => Promise<ListedConversations | null>; nudges: Live }) {
    const list = useLiveList(loaded, "", read, nudges);
    return <p>{list.rows.map((one) => one.id).join(",")}</p>;
  }
  beforeEach(() => {
    vi.useFakeTimers();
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

  it("asks nothing on a timer while the app can tell it, reads when told, and asks on its own while it cannot", async () => {
    let up = true;
    let nudge: Nudge = () => {};
    const stopped = vi.fn();
    const nudges: Live = {
      watch: (given) => {
        nudge = given;
        return stopped;
      },
      up: () => up,
    };
    let now = listed("a");
    const read = vi.fn(async () => now);
    act(() => root!.render(<Page loaded={listed("a")} read={read} nudges={nudges} />));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIST_REFRESH_MS * 20);
    });
    expect(read).not.toHaveBeenCalled();

    now = listed("b", "a");
    await act(async () => {
      nudge("b");
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(host.textContent).toBe("b,a");

    // The connection is down: asked every few seconds, as before.
    up = false;
    now = listed("c", "b", "a");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIST_REFRESH_MS);
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(host.textContent).toBe("c,b,a");

    act(() => root?.unmount());
    root = null;
    expect(stopped).toHaveBeenCalledTimes(1);
  });
});
