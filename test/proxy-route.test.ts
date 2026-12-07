import { beforeEach, describe, expect, it, vi } from "vitest";

// The route's two collaborators are replaced so the test can see exactly what
// the route passes along. Shopify's signature check itself is exercised in the
// live smoke test (see README), not here.
const appProxy = vi.fn();
const handleChatTurn = vi.fn();

vi.mock("../app/shopify.server", () => ({
  authenticate: { public: { appProxy: (request: Request) => appProxy(request) } },
}));

vi.mock("../app/assistant/chat.server", async (importOriginal) => {
  const original = await importOriginal<typeof import("../app/assistant/chat.server")>();
  return { ...original, handleChatTurn: (...args: unknown[]) => handleChatTurn(...args) };
});

const settings = {
  enabled: true,
  assistantName: "Ava",
  greeting: "Hi there!",
  accentColor: "#2563EB",
  allowAddressChange: false,
};
vi.mock("../app/assistant/settings.server", () => ({
  getSettings: async () => settings,
}));
// What is kept of the store, as last read from Shopify: here, its language.
const storedFacts = vi.fn(async (): Promise<{ syncedAt: string | null; language?: string }> => ({
  syncedAt: null,
}));
vi.mock("../app/assistant/store-facts.server", () => ({
  getStoredFacts: () => storedFacts(),
}));

const { action, loader } = await import("../app/routes/proxy.chat");
const { ChatError } = await import("../app/assistant/chat.server");

const SHOP = "real-shop.myshopify.com";
const graphqlClient = { graphql: async () => Response.json({ data: {} }) };
const installed = { session: { shop: SHOP }, admin: graphqlClient, storefront: graphqlClient };

const post = (body: unknown, query = "", headers: Record<string, string> = {}) =>
  new Request(`https://app.example/proxy/chat?shop=${SHOP}&signature=abc${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const run = (request: Request) =>
  action({ request, params: {}, context: {} } as unknown as Parameters<typeof action>[0]) as Promise<Response>;

beforeEach(() => {
  appProxy.mockReset().mockResolvedValue(installed);
  handleChatTurn.mockReset().mockResolvedValue({
    conversationId: "c123456789",
    reply: "Hello",
    cards: [],
    actions: [],
  });
});

describe("POST /proxy/chat", () => {
  it("authenticates before doing anything else and returns the reply", async () => {
    const response = await run(post({ message: "hi", visitorId: "visitor-0001" }));

    expect(appProxy).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ reply: "Hello", conversationId: "c123456789" });
  });

  it("propagates Shopify's rejection of an unsigned request", async () => {
    appProxy.mockRejectedValue(new Response(undefined, { status: 400 }));

    const thrown = await run(post({ message: "hi" })).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(400);
    expect(handleChatTurn).not.toHaveBeenCalled();
  });

  it("passes the shopper's cart along as untrusted information", async () => {
    const cart = [{ variantId: "101", title: "Trail Mug", quantity: 2 }];
    await run(post({ message: "hi", visitorId: "visitor-0001", cart }));
    expect(handleChatTurn.mock.calls[0][0].cart).toEqual(cart);
  });

  it("takes the shop and audience from the signed request, never from the body", async () => {
    await run(
      post({
        message: "hi",
        visitorId: "visitor-0001",
        shop: "victim-shop.myshopify.com",
        audience: "merchant",
        customerId: "42",
      }),
    );

    const input = handleChatTurn.mock.calls[0][0];
    expect(input.shop).toBe(SHOP);
    expect(input.audience).toBe("shopper");
    expect(input.customerId).toBeNull();
  });

  it("uses the customer id Shopify signed into the query string", async () => {
    await run(post({ message: "hi", visitorId: "visitor-0001" }, "&logged_in_customer_id=987"));
    expect(handleChatTurn.mock.calls[0][0].customerId).toBe("987");
  });

  it("ignores a customer id that is duplicated or not numeric", async () => {
    await run(
      post(
        { message: "hi", visitorId: "visitor-0001" },
        "&logged_in_customer_id=111&logged_in_customer_id=987",
      ),
    );
    expect(handleChatTurn.mock.calls[0][0].customerId).toBeNull();

    await run(post({ message: "hi", visitorId: "visitor-0001" }, "&logged_in_customer_id=1%20OR%201"));
    expect(handleChatTurn.mock.calls[1][0].customerId).toBeNull();

    await run(post({ message: "hi", visitorId: "visitor-0001" }, "&logged_in_customer_id="));
    expect(handleChatTurn.mock.calls[2][0].customerId).toBeNull();
  });

  it("refuses the 'simple' cross-site POST another website could trigger", async () => {
    // What <form> or fetch(..., {mode: "no-cors"}) on a third-party page can send.
    const textPlain = await run(
      post(JSON.stringify({ message: "spam", visitorId: "visitor-0001" }), "", {
        "Content-Type": "text/plain;charset=UTF-8",
      }),
    );
    expect(textPlain.status).toBe(415);

    const formPost = await run(
      post("message=spam", "", { "Content-Type": "application/x-www-form-urlencoded" }),
    );
    expect(formPost.status).toBe(415);

    expect(handleChatTurn).not.toHaveBeenCalled();
  });

  it("refuses requests the browser labels as cross-site", async () => {
    const body = { message: "hi", visitorId: "visitor-0001" };

    expect((await run(post(body, "", { "Sec-Fetch-Site": "cross-site" }))).status).toBe(403);
    expect(handleChatTurn).not.toHaveBeenCalled();

    // The widget's own requests, and clients that send no such header.
    expect((await run(post(body, "", { "Sec-Fetch-Site": "same-origin" }))).status).toBe(200);
    expect((await run(post(body))).status).toBe(200);
  });

  it("stops reading a body that is larger than it claims", async () => {
    // A streamed body carries no Content-Length for the route to check up front.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new TextEncoder().encode("x".repeat(8 * 1024));
        for (let i = 0; i < 64; i += 1) controller.enqueue(chunk);
        controller.close();
      },
    });
    const request = new Request(`https://app.example/proxy/chat?shop=${SHOP}&signature=abc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);

    const response = await run(request);

    expect(response.status).toBe(413);
    expect(handleChatTurn).not.toHaveBeenCalled();
  });

  it("uses the first forwarded address for rate limiting", async () => {
    await run(
      post({ message: "hi", visitorId: "visitor-0001" }, "", {
        "X-Forwarded-For": "203.0.113.7, 10.0.0.1",
      }),
    );
    expect(handleChatTurn.mock.calls[0][0].ip).toBe("203.0.113.7");
  });

  it("returns 404 when the app is not installed on the shop", async () => {
    appProxy.mockResolvedValue({ session: undefined, admin: undefined, storefront: undefined });

    const response = await run(post({ message: "hi" }));

    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe("not_installed");
    expect(handleChatTurn).not.toHaveBeenCalled();
  });

  it("rejects malformed and oversized bodies", async () => {
    expect((await run(post("{not json"))).status).toBe(400);
    expect((await run(post("[1,2,3]"))).status).toBe(400);
    expect((await run(post({ message: "x".repeat(20_000) }))).status).toBe(413);
    expect(handleChatTurn).not.toHaveBeenCalled();
  });

  it("turns chat errors into JSON the widget can show", async () => {
    handleChatTurn.mockRejectedValue(new ChatError("rate_limited", 429, "Slow down.", 30));

    const response = await run(post({ message: "hi", visitorId: "visitor-0001" }));

    // Shopify's proxy swallows the body of an error response, so the message
    // travels as a 200 with the real status inside.
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: "rate_limited", message: "Slow down.", status: 429 },
    });
  });

  it("does not leak internal error details", async () => {
    handleChatTurn.mockRejectedValue(new Error("SQLITE_ERROR at /srv/app/db.ts:10"));

    const response = await run(post({ message: "hi", visitorId: "visitor-0001" }));

    const body = await response.json();
    expect(body.error.status).toBe(500);
    expect(JSON.stringify(body)).not.toContain("SQLITE");
  });
});

describe("GET /proxy/chat", () => {
  it("reports status for an installed shop", async () => {
    const response = (await loader({
      request: new Request(`https://app.example/proxy/chat?shop=${SHOP}`),
      params: {},
      context: {},
    } as unknown as Parameters<typeof loader>[0])) as Response;

    expect(response.status).toBe(200);
    // The widget reads its name and welcome message from here.
    expect(await response.json()).toMatchObject({
      ok: true,
      enabled: true,
      title: "Ava",
      greeting: "Hi there!",
      // The color picked in the app's Settings: the widget is told it here,
      // and nowhere else.
      accent: "#2563EB",
      // No store can switch "Buy now" off. A page still running a widget from
      // when one could shows the button only when told to, so it is told.
      buyNow: true,
    });
  });

  it("tells an older widget a corner by the store's own language, and never fails for want of it", async () => {
    const position = async () => {
      const response = (await loader({
        request: new Request(`https://app.example/proxy/chat?shop=${SHOP}`),
        params: {},
        context: {},
      } as unknown as Parameters<typeof loader>[0])) as Response;
      expect(response.status).toBe(200);
      return ((await response.json()) as { position: string }).position;
    };
    // The current widget goes by the language of the shopper's page and does
    // not read this. A page still running one from before is told here.
    expect(await position()).toBe("right");
    storedFacts.mockResolvedValue({ syncedAt: "2026-12-07T10:00:00.000Z", language: "AR" });
    expect(await position()).toBe("left");
    storedFacts.mockResolvedValue({ syncedAt: "2026-12-07T10:00:00.000Z", language: "EN" });
    expect(await position()).toBe("right");
    // What is kept of the store could not be read: the widget still gets its settings.
    storedFacts.mockRejectedValue(new Error("database is locked"));
    expect(await position()).toBe("right");
    storedFacts.mockResolvedValue({ syncedAt: null });
  });

  it("offers test conveniences only on a development store with an address form to fill in", async () => {
    const config = async (shop: string, partnerDevelopment: boolean, addressChanges: boolean) => {
      settings.allowAddressChange = addressChanges;
      appProxy.mockResolvedValue({
        session: { shop },
        admin: {
          graphql: async () => Response.json({ data: { shop: { plan: { partnerDevelopment } } } }),
        },
        storefront: graphqlClient,
      });
      const response = (await loader({
        request: new Request(`https://app.example/proxy/chat?shop=${shop}`),
        params: {},
        context: {},
      } as unknown as Parameters<typeof loader>[0])) as Response;
      return response.json();
    };

    const dev = await config("dev-store.myshopify.com", true, true);
    expect(dev).toMatchObject({ testMode: true });
    // The chat takes no orders, so the widget is told nothing about taking them.
    expect(dev).not.toHaveProperty("chatOrders");
    expect(await config("live-store.myshopify.com", false, true)).toMatchObject({ testMode: false });
    expect(await config("dev-store-2.myshopify.com", true, false)).toMatchObject({ testMode: false });
  });
});
