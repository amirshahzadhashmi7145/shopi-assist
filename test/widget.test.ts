// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_ACCENT, positionFor, readableOn } from "../app/assistant/widget-look";

/** Colours a merchant might pick, dark and light: the app offers every colour, so these stand for them. */
const ACCENT_PRESETS = [
  { value: DEFAULT_ACCENT, label: "Forest green" },
  { value: "#111111", label: "Black" },
  { value: "#2563EB", label: "Blue" },
  { value: "#BE123C", label: "Raspberry" },
  { value: "#FDE047", label: "Yellow" },
  { value: "#FFFFFF", label: "White" },
] as const;

// The widget is a classic script: importing it once registers
// `window.ShopiAssist.mount`, which each test then calls on a fresh mount point.
// @ts-expect-error -- a classic browser script with no exports, not a module
await import("../extensions/chat-widget/assets/shopi-assist.js");

const WIDGET_SOURCE = readFileSync(
  join(process.cwd(), "extensions/chat-widget/assets/shopi-assist.js"),
  "utf8",
);

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response>;
type FetchMock = ReturnType<typeof vi.fn<FetchHandler>>;

const jsonResponse = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );

const reply = (text: string, extra: Record<string, unknown> = {}) =>
  jsonResponse({ conversationId: "conv12345678", reply: text, cards: [], actions: [], ...extra });

const card = (overrides: Record<string, unknown> = {}) => ({
  id: "gid://shopify/Product/1",
  title: "Trail Mug",
  handle: "trail-mug",
  url: "https://shop.example/products/trail-mug",
  imageUrl: "https://cdn.example/mug.jpg",
  imageAlt: "A mug",
  price: { amount: "18.0", currencyCode: "USD" },
  compareAtPrice: null,
  available: true,
  variantId: "101",
  ...overrides,
});

/** Builds the mount point the Liquid block renders, then mounts the widget on it. */
function mountWidget(dataset: Record<string, string> = {}) {
  document.body.replaceChildren();
  const host = document.createElement("div");
  host.id = "shopi-assist-root";
  Object.assign(host.dataset, {
    endpoint: "/apps/shopi-assist/chat",
    title: "Shop helper",
    greeting: "Welcome! Ask me anything.",
    suggestion1: "What are your best sellers?",
    suggestion2: "",
    country: "US",
    locale: "en",
    cartUrl: "/cart",
    cartAddUrl: "/cart/add",
    ...dataset,
  });
  document.body.appendChild(host);
  (
    window as unknown as { ShopiAssist: { mount: (host: Element) => unknown } }
  ).ShopiAssist.mount(host);

  const root = host.shadowRoot!;
  const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const all = (selector: string) => Array.from(root.querySelectorAll<HTMLElement>(selector));
  return {
    host,
    root,
    $,
    all,
    launcher: $<HTMLButtonElement>(".sa-launcher"),
    panel: $<HTMLElement>(".sa-panel"),
    input: $<HTMLTextAreaElement>(".sa-input"),
    form: $<HTMLFormElement>(".sa-form"),
    bubbles: () => all(".sa-bubble").map((bubble) => bubble.textContent),
    send(text: string) {
      this.input.value = text;
      this.form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const lastBody = (fetchMock: FetchMock, index = -1) => {
  const call = fetchMock.mock.calls.at(index)!;
  return JSON.parse((call[1] as RequestInit).body as string);
};

/** POST requests: chat messages and cart adds. */
let fetchMock: FetchMock;
/** GET requests for the widget's settings. */
let configMock: FetchMock;
/** GET /cart.js: the storefront cart. Unreadable unless a test sets one up. */
let cartMock: FetchMock;
/** The app's order endpoint: GET for the address form, POST for a checkout or a change to an order. */
let orderMock: FetchMock;
/** The app asked whether a person at the store has written in the chat. Nobody has, unless a test says so. */
let staffMock: FetchMock;

/** A storefront cart as /cart.js returns it; prices are in cents. */
const cartLine = (variantId: number, quantity: number, title: string, price: number) => ({
  variant_id: variantId,
  quantity,
  title,
  final_line_price: price * quantity,
});
const cartJson = (...items: Array<ReturnType<typeof cartLine>>) => ({
  currency: "USD",
  items,
  total_price: items.reduce((sum, item) => sum + item.final_line_price, 0),
});

/**
 * A cart that behaves like the storefront's: /cart/add.js adds to it and
 * /cart.js reads it back. `catalog` maps variant id to [title, price in cents].
 */
function liveCart(
  catalog: Record<number, [string, number]>,
  chat: () => Promise<Response>,
  initial: Record<number, number> = {},
) {
  const quantities = new Map<number, number>(
    Object.entries(initial).map(([id, quantity]) => [Number(id), quantity]),
  );
  const adds: Array<Array<{ id: number; quantity: number }>> = [];
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url !== "/cart/add.js") return chat();
    const items = JSON.parse(init!.body as string).items as Array<{ id: number; quantity: number }>;
    adds.push(items);
    for (const item of items) {
      quantities.set(item.id, (quantities.get(item.id) ?? 0) + item.quantity);
    }
    return jsonResponse({ items: [] });
  });
  cartMock.mockImplementation(() =>
    jsonResponse(
      cartJson(
        ...[...quantities].map(([id, quantity]) =>
          cartLine(id, quantity, catalog[id][0], catalog[id][1]),
        ),
      ),
    ),
  );
  return { adds };
}

const appConfig = (overrides: Record<string, unknown> = {}) =>
  jsonResponse({ ok: true, enabled: true, ready: true, title: "", greeting: "", ...overrides });

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  fetchMock = vi.fn<FetchHandler>(() => reply("Hello!"));
  configMock = vi.fn<FetchHandler>(() => appConfig());
  cartMock = vi.fn<FetchHandler>(() => jsonResponse({ error: "not found" }, 404));
  orderMock = vi.fn<FetchHandler>(() => jsonResponse({ ok: true, countries: [] }));
  staffMock = vi.fn<FetchHandler>(() => jsonResponse({ ok: true, human: false, messages: [] }));
  window.fetch = ((url: string, init?: RequestInit) => {
    if (url.startsWith("/apps/shopi-assist/order")) return orderMock(url, init);
    if (url === "/apps/shopi-assist/messages") return staffMock(url, init);
    if ((init?.method ?? "GET") !== "GET") return fetchMock(url, init);
    return url.endsWith("/cart.js") ? cartMock(url, init) : configMock(url, init);
  }) as unknown as typeof window.fetch;
});

describe("chat widget", () => {
  it("starts closed and opens from the launcher with the merchant's greeting", () => {
    const widget = mountWidget();

    expect(widget.panel.hidden).toBe(true);
    expect(widget.launcher.getAttribute("aria-expanded")).toBe("false");

    widget.launcher.click();

    expect(widget.panel.hidden).toBe(false);
    expect(widget.launcher.getAttribute("aria-expanded")).toBe("true");
    expect(widget.panel.getAttribute("role")).toBe("dialog");
    expect(widget.$(".sa-title").textContent).toBe("Shop helper");
    expect(widget.bubbles()).toEqual(["Welcome! Ask me anything."]);
    expect(widget.all(".sa-chip").map((chip) => chip.textContent)).toEqual([
      "What are your best sellers?",
    ]);
  });

  const look = (widget: ReturnType<typeof mountWidget>) => {
    const wrapper = widget.$(".sa");
    return {
      accent: wrapper.style.getPropertyValue("--sa-accent"),
      text: wrapper.style.getPropertyValue("--sa-on-accent"),
      position: wrapper.getAttribute("data-position"),
      hidden: wrapper.hidden,
    };
  };

  it("draws itself in the color picked in the app, and waits to be told it", async () => {
    configMock.mockImplementation(() => appConfig({ accent: "#FFE680" }));
    const widget = mountWidget();
    // Until the app has answered it is the app's own default, and out of
    // sight: shown now, the bubble would change colour.
    expect(look(widget)).toEqual({ accent: DEFAULT_ACCENT, text: "#ffffff", position: "right", hidden: true });

    await flush();
    // Dark text on a light colour, so it can be read.
    expect(look(widget)).toEqual({ accent: "#FFE680", text: "#111111", position: "right", hidden: false });
  });

  it("takes no color and no corner from the theme editor: neither is set there", async () => {
    const widget = mountWidget({ accent: "#FF0000", position: "left" });
    await flush();
    expect(look(widget)).toMatchObject({ accent: DEFAULT_ACCENT, position: "right" });
  });

  it("sits where the language of the shopper's page puts it, and moves when they switch language", async () => {
    // Shopify names the page's language on the block. Known at once: nothing to wait for.
    for (const locale of ["ar", "ur", "he", "fa", "ar-EG", "ur-PK"]) {
      expect(look(mountWidget({ locale })).position, locale).toBe("left");
    }
    for (const locale of ["en", "fr", "de", "hi", "pt-BR", "zh-CN", "ja"]) {
      expect(look(mountWidget({ locale })).position, locale).toBe("right");
    }
    // The same store, the shopper switching language: each page by its own.
    expect(look(mountWidget({ locale: "en" })).position).toBe("right");
    expect(look(mountWidget({ locale: "ar" })).position).toBe("left");
    expect(look(mountWidget({ locale: "en" })).position).toBe("right");

    // A theme that does not say: the page's own language, and the usual corner without one.
    document.documentElement.lang = "he";
    expect(look(mountWidget({ locale: "" })).position).toBe("left");
    document.documentElement.lang = "";
    expect(look(mountWidget({ locale: "" })).position).toBe("right");
    // Not a language: the usual corner, and nothing of it on the page.
    const odd = mountWidget({ locale: "left; top: 0" });
    expect(look(odd).position).toBe("right");
  });

  it("is not told its corner by the app: what the app says for older widgets is left unread", async () => {
    configMock.mockImplementation(() => appConfig({ accent: "#2563EB", position: "left" }));
    const english = mountWidget({ locale: "en" });
    await flush();
    expect(look(english)).toEqual({ accent: "#2563EB", text: "#ffffff", position: "right", hidden: false });

    configMock.mockImplementation(() => appConfig({ accent: "#2563EB", position: "right" }));
    const arabic = mountWidget({ locale: "ar" });
    await flush();
    expect(look(arabic)).toMatchObject({ position: "left", hidden: false });
  });

  it("puts the chat in the same corner as the app's own rule, language by language", () => {
    for (const locale of ["ar", "ckb", "dv", "fa", "he", "ks", "ps", "sd", "ug", "ur", "yi", "en", "fr", "tr", "id", "ru", "el", "th", "ko", "AR", "PT_BR", "x", ""]) {
      expect(look(mountWidget({ locale })).position, locale).toBe(positionFor(locale));
    }
  });

  it("keeps the color it has when the app sends something that is not one", async () => {
    configMock.mockImplementation(() =>
      appConfig({ accent: "red; background:url(x)", position: "top: 0; left" }),
    );
    const widget = mountWidget();
    await flush();
    expect(look(widget)).toEqual({ accent: DEFAULT_ACCENT, text: "#ffffff", position: "right", hidden: false });
    // Nothing of what was sent reached the page.
    expect(widget.$(".sa").getAttribute("style")).not.toMatch(/url|red|top/);
  });

  it("shows straight away on the next page, in the color it had on the last and the corner of this page's language", async () => {
    configMock.mockImplementation(() => appConfig({ accent: "#2563EB", position: "left" }));
    mountWidget({ locale: "ar" });
    await flush();

    // A new page in the same visit. The app is slow to answer this time.
    configMock.mockImplementation(() => new Promise<Response>(() => {}));
    const next = mountWidget({ locale: "ar" });
    expect(look(next)).toEqual({ accent: "#2563EB", text: "#ffffff", position: "left", hidden: false });
    // The shopper switches to English: the colour is remembered, the corner is this page's.
    const switched = mountWidget({ locale: "en" });
    expect(look(switched)).toEqual({ accent: "#2563EB", text: "#ffffff", position: "right", hidden: false });
  });

  it("does not wait for ever: with no answer from the app it shows as it is", async () => {
    vi.useFakeTimers();
    try {
      configMock.mockImplementation(() => new Promise<Response>(() => {}));
      const widget = mountWidget();
      vi.advanceTimersByTime(2400);
      expect(look(widget).hidden).toBe(true);
      vi.advanceTimersByTime(200);
      expect(look(widget)).toEqual({ accent: DEFAULT_ACCENT, text: "#ffffff", position: "right", hidden: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("picks the text on each of the app's colors exactly as the app's preview does", async () => {
    for (const preset of ACCENT_PRESETS) {
      window.sessionStorage.clear();
      configMock.mockImplementation(() => appConfig({ accent: preset.value }));
      const widget = mountWidget();
      await flush();
      expect(look(widget), preset.label).toMatchObject({
        accent: preset.value,
        text: readableOn(preset.value),
      });
    }
    // A light colour of the merchant's own gets dark text in both, too.
    expect(readableOn("#FFE680")).toBe("#111111");
    expect(readableOn("not a colour")).toBe("#ffffff");
  });

  it("stays hidden until its stylesheet has loaded as well", async () => {
    const widget = mountWidget({ stylesheet: "https://cdn.example/shopi-assist.css" });
    const wrapper = widget.$(".sa");
    expect(wrapper.hidden).toBe(true);
    // The app has answered, but the widget has no styles yet.
    await flush();
    expect(wrapper.hidden).toBe(true);

    widget.root.querySelector("link")!.dispatchEvent(new Event("load"));
    expect(wrapper.hidden).toBe(false);

    // The other way round: styled, and still waiting to hear how it should look.
    window.sessionStorage.clear();
    const early = mountWidget({ stylesheet: "https://cdn.example/shopi-assist.css" });
    early.root.querySelector("link")!.dispatchEvent(new Event("load"));
    expect(early.$(".sa").hidden).toBe(true);
    await flush();
    expect(early.$(".sa").hidden).toBe(false);
  });

  it("posts the message to the app proxy and shows the reply", async () => {
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("Do you have mugs?");
    await flush();

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/apps/shopi-assist/chat");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(lastBody(fetchMock)).toMatchObject({
      message: "Do you have mugs?",
      conversationId: null,
      country: "US",
      language: "en",
    });
    expect(lastBody(fetchMock).visitorId).toMatch(/^[a-f0-9]{32}$/);
    // Each message goes under a name of its own, even the same words said again.
    const first = lastBody(fetchMock).sendId;
    expect(first).toMatch(/^[a-f0-9]{32}$/);
    widget.send("Do you have mugs?");
    await flush();
    expect(lastBody(fetchMock).sendId).toMatch(/^[a-f0-9]{32}$/);
    expect(lastBody(fetchMock).sendId).not.toBe(first);
    expect(lastBody(fetchMock).conversationId).toBe("conv12345678");

    expect(widget.bubbles().slice(0, 3)).toEqual(["Welcome! Ask me anything.", "Do you have mugs?", "Hello!"]);
    expect(widget.input.value).toBe("");
    expect(widget.all(".sa-chip")).toHaveLength(0);
  });

  it("sends on Enter but not on Shift+Enter", async () => {
    const widget = mountWidget();
    widget.launcher.click();
    widget.input.value = "line one";

    widget.input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(fetchMock).not.toHaveBeenCalled();

    widget.input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("renders assistant text safely: no injected markup, no unsafe links", async () => {
    fetchMock.mockImplementation(() =>
      reply(
        '<img src=x onerror="window.hacked=1"> **Bold pick** [bad](javascript:alert(1)) [Trail Mug](/products/trail-mug)\n- one\n- two',
      ),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("hi");
    await flush();

    const bubble = widget.all(".sa-row-assistant .sa-bubble").at(-1)!;
    expect(bubble.querySelector("img")).toBeNull();
    expect(bubble.querySelector("script")).toBeNull();
    expect(bubble.textContent).toContain('<img src=x onerror="window.hacked=1">');
    expect(bubble.querySelector("strong")!.textContent).toBe("Bold pick");
    expect(bubble.querySelectorAll("li")).toHaveLength(2);

    const links = Array.from(bubble.querySelectorAll("a"));
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/products/trail-mug"]);
    expect((window as unknown as { hacked?: number }).hacked).toBeUndefined();
  });

  it("lets the shopper set a quantity for each version on the card, then buy them", async () => {
    const variants = [
      { id: "201", title: "Regular", price: { amount: "24.95", currencyCode: "USD" }, available: true },
      { id: "202", title: "Special", price: { amount: "49.95", currencyCode: "USD" }, available: false },
      { id: "203", title: "Sample", price: { amount: "9.95", currencyCode: "USD" }, available: true },
    ];
    const { adds } = liveCart(
      { 201: ["Ski Wax - Regular", 2495], 203: ["Ski Wax - Sample", 995] },
      () =>
        reply("Ski Wax comes in three versions.", {
          cards: [
            card({
              title: "Ski Wax",
              price: { amount: "9.95", currencyCode: "USD" },
              variantId: null,
              variants,
            }),
          ],
        }),
    );
    const widget = mountWidget();
    await flush();
    widget.launcher.click();
    widget.send("ski wax?");
    await flush();

    const item = widget.$(".sa-card");
    const rows = Array.from(item.querySelectorAll<HTMLElement>(".sa-variant"));
    expect(rows.map((row) => row.querySelector(".sa-variant-name")!.textContent)).toEqual([
      "1.Regular",
      "2.Special",
      "3.Sample",
    ]);
    expect(rows.map((row) => row.querySelector(".sa-variant-note")!.textContent)).toEqual([
      "$24.95",
      "Sold out",
      "$9.95",
    ]);
    // A sold-out version has no quantity to set.
    expect(rows.map((row) => row.querySelectorAll(".sa-stepper-button").length)).toEqual([2, 0, 2]);
    expect(item.querySelector(".sa-card-price")!.textContent).toBe("From $9.95");
    expect(item.textContent).not.toContain("Choose options");

    // Nothing can be added until something has a quantity.
    const [add, buy] = Array.from(item.querySelectorAll<HTMLButtonElement>(".sa-card-actions button"));
    expect([add.textContent, buy.textContent]).toEqual(["Add to cart", "Buy now"]);
    expect([add.disabled, buy.disabled]).toEqual([true, true]);
    expect(item.querySelector(".sa-card-total")!.textContent).toBe("Set how many you want of each.");

    const step = (row: HTMLElement, label: "+" | "−") =>
      Array.from(row.querySelectorAll<HTMLButtonElement>(".sa-stepper-button"))
        .find((button) => button.textContent === label)!
        .click();
    step(rows[0], "+");
    step(rows[2], "+");
    step(rows[2], "+");
    step(rows[2], "+");
    step(rows[2], "−");
    expect(rows.map((row) => row.querySelector(".sa-stepper-count")?.textContent)).toEqual(["1", undefined, "2"]);
    expect(item.querySelector(".sa-card-total")!.textContent).toBe("3 items · $44.85");
    expect([add.disabled, buy.disabled]).toEqual([false, false]);

    buy.click();
    await flush();
    expect(adds).toEqual([
      [
        { id: 201, quantity: 1 },
        { id: 203, quantity: 2 },
      ],
    ]);
    const summary = widget.$(".sa-order").textContent;
    expect(summary).toContain("Ski Wax - Regular");
    expect(summary).toContain("Ski Wax - Sample");

    // Back to none: the buttons switch off again.
    step(rows[0], "−");
    step(rows[2], "−");
    step(rows[2], "−");
    expect([add.disabled, buy.disabled]).toEqual([true, true]);
  });

  it("adds the picked versions to the cart, and starts the only one in stock at one", async () => {
    fetchMock.mockImplementation((url: string) =>
      url === "/cart/add.js"
        ? jsonResponse({ items: [] })
        : reply("Ski Wax.", {
            cards: [
              card({
                title: "Ski Wax",
                variantId: null,
                variants: [
                  { id: "201", title: "Regular", price: { amount: "18.0", currencyCode: "USD" }, available: false },
                  { id: "202", title: "Sample", price: { amount: "18.0", currencyCode: "USD" }, available: true },
                  { id: "javascript:alert(1)", title: "Bad", price: null, available: true },
                ],
              }),
            ],
          }),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("ski wax?");
    await flush();

    const item = widget.$(".sa-card");
    const rows = Array.from(item.querySelectorAll<HTMLElement>(".sa-variant"));
    // The malformed version is dropped. Same price for both: no "From".
    expect(rows.map((row) => row.querySelector(".sa-variant-name")!.textContent)).toEqual(["1.Regular", "2.Sample"]);
    expect(item.querySelector(".sa-card-price")!.textContent).toBe("$18.00");
    expect(rows[1].querySelector(".sa-stepper-count")!.textContent).toBe("1");
    expect(item.querySelector(".sa-card-total")!.textContent).toBe("1 item · $18.00");

    const buttons = Array.from(item.querySelectorAll<HTMLButtonElement>(".sa-card-actions button"));
    expect(buttons.map((button) => button.textContent)).toEqual(["Add to cart", "Buy now"]);
    expect(buttons[0].disabled).toBe(false);
    buttons[0].click();
    await flush();

    const cartCall = fetchMock.mock.calls.find((call) => call[0] === "/cart/add.js")!;
    expect(JSON.parse((cartCall[1] as RequestInit).body as string)).toEqual({
      items: [{ id: 202, quantity: 1 }],
    });
    expect(buttons[0].textContent).toBe("Added");
  });

  it("folds the picker away in a list of products, with one pair of buttons for the whole list", async () => {
    const variants = ["Ice", "Dawn", "Powder"].map((title, index) => ({
      id: String(301 + index),
      title,
      price: { amount: "699.95", currencyCode: "USD" },
      available: true,
    }));
    const { adds } = liveCart(
      { 101: ["Trail Mug", 1800], 303: ["The Complete Snowboard - Powder", 69995] },
      () =>
        reply("Trail Mug and The Complete Snowboard.", {
          cards: [
            card(),
            card({ title: "The Complete Snowboard", handle: "complete", variantId: null, variants }),
          ],
        }),
    );
    const widget = mountWidget();
    await flush();
    widget.launcher.click();
    widget.send("cheapest?");
    await flush();

    const board = widget.all(".sa-card")[1];
    const picker = board.querySelector<HTMLElement>(".sa-card-pick")!;
    expect(picker.hidden).toBe(true);
    const unfold = board.querySelector<HTMLButtonElement>(".sa-card-body button")!;
    expect(unfold.textContent).toBe("Choose from 3 options");
    expect(board.querySelector(".sa-card-body")!.textContent).toContain("View");

    unfold.click();
    expect(picker.hidden).toBe(false);
    expect(board.querySelector(".sa-card-body button")).toBeNull();
    // Every version costs the same, so the price stays on the card only.
    expect(picker.querySelector(".sa-variant-note")).toBeNull();
    expect(Array.from(picker.querySelectorAll(".sa-variant-name")).map((name) => name.textContent)).toEqual([
      "1.Ice",
      "2.Dawn",
      "3.Powder",
    ]);

    // No card has buttons of its own: the list shares one pair, under it.
    expect(widget.all(".sa-card").map((item) => item.textContent)).not.toContain("Add to cart");
    expect(widget.all(".sa-card .sa-card-total")).toHaveLength(0);
    const bar = widget.$(".sa-cards-bar");
    const [add, buy] = Array.from(bar.querySelectorAll<HTMLButtonElement>("button"));
    expect([add.textContent, buy.textContent]).toEqual(["Add to cart", "Buy now"]);
    expect([add.disabled, buy.disabled]).toEqual([true, true]);
    expect(bar.querySelector(".sa-card-total")!.textContent).toBe("Set how many you want of each product above.");

    // A product with one version has its quantity on the card.
    const mug = widget.all(".sa-card")[0];
    const press = (scope: Element, label: "+" | "−") =>
      Array.from(scope.querySelectorAll<HTMLButtonElement>(".sa-stepper-button"))
        .find((button) => button.textContent === label)!
        .click();
    expect(mug.querySelector(".sa-stepper-count")!.textContent).toBe("0");
    press(mug, "+");
    press(mug, "+");
    press(picker.querySelectorAll(".sa-variant")[2], "+");
    expect(bar.querySelector(".sa-card-total")!.textContent).toBe("3 items · $735.95");
    expect([add.disabled, buy.disabled]).toEqual([false, false]);
    expect([mug.classList.contains("sa-card-on"), board.classList.contains("sa-card-on")]).toEqual([true, true]);

    buy.click();
    await flush();
    expect(adds).toEqual([
      [
        { id: 101, quantity: 2 },
        { id: 303, quantity: 1 },
      ],
    ]);
    expect(widget.all(".sa-order")).toHaveLength(1);

    press(mug, "−");
    press(mug, "−");
    press(picker.querySelectorAll(".sa-variant")[2], "−");
    expect([add.disabled, buy.disabled]).toEqual([true, true]);
  });

  it("asks for the app's settings again after a reply when the page loaded without them", async () => {
    // The app could not be reached when the page loaded.
    configMock.mockImplementationOnce(() => Promise.reject(new Error("offline")));
    configMock.mockImplementation(() => appConfig({ title: "Ava" }));
    const widget = mountWidget();
    await flush();
    expect(configMock).toHaveBeenCalledTimes(1);
    expect(widget.$(".sa-title").textContent).toBe("Shop helper");

    // A reply shows the app is back, so the widget asks again and takes what it says.
    fetchMock.mockImplementation(() => reply("Try the Trail Mug.", { cards: [card()] }));
    widget.launcher.click();
    widget.send("mugs?");
    await flush();

    expect(configMock).toHaveBeenCalledTimes(2);
    expect(widget.$(".sa-title").textContent).toBe("Ava");
    // The card's buttons never waited on the settings: every store has both.
    expect(widget.$(".sa-card .sa-card-actions").textContent).toBe("Add to cartBuy nowView");
  });

  it("shows the shopper's own message as plain text", async () => {
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("<b>hi</b> **not bold**");
    await flush();

    const userBubble = widget.$(".sa-row-user .sa-bubble");
    expect(userBubble.children).toHaveLength(0);
    expect(userBubble.textContent).toBe("<b>hi</b> **not bold**");
  });

  it("renders product cards and adds a single-variant product to the cart", async () => {
    fetchMock.mockImplementation((url: string) =>
      url === "/cart/add.js"
        ? jsonResponse({ items: [] })
        : reply("Try the Trail Mug.", {
            cards: [
              card({ compareAtPrice: { amount: "24.0", currencyCode: "USD" } }),
              card({ title: "Camp Kettle", handle: "camp-kettle", variantId: null, url: "https://shop.example/products/camp-kettle" }),
              card({ title: "Sold Out Lamp", handle: "lamp", available: false }),
              card({ title: "Bad Link", handle: "bad", url: "javascript:alert(1)", imageUrl: "javascript:alert(1)" }),
            ],
          }),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("mugs?");
    await flush();

    const cards = widget.all(".sa-card");
    expect(cards).toHaveLength(4);
    expect(cards[0].querySelector(".sa-card-title")!.getAttribute("href")).toBe(
      "https://shop.example/products/trail-mug",
    );
    expect(cards[0].querySelector(".sa-card-price")!.textContent).toContain("$18.00");
    expect(cards[0].querySelector("s")!.textContent).toBe("$24.00");
    expect(cards[0].querySelector("img")!.getAttribute("alt")).toBe("A mug");

    // Several variants: the shopper has to choose on the product page.
    expect(cards[1].querySelector("button")).toBeNull();
    expect(cards[1].textContent).toContain("Choose options");
    // Sold out: no way to add.
    expect(cards[2].querySelector("button")).toBeNull();
    expect(cards[2].textContent).toContain("Sold out");
    // Unsafe URLs are never turned into links or images.
    expect(cards[3].querySelector("a")).toBeNull();
    expect(cards[3].querySelector("img")).toBeNull();

    // In a list the quantity is set on the card and added from under the list.
    const more = Array.from(cards[0].querySelectorAll("button")).find((button) => button.textContent === "+")!;
    more.click();
    const addButton = widget.$(".sa-cards-bar button");
    expect(addButton.textContent).toBe("Add to cart");
    addButton.click();
    await flush();

    const cartCall = fetchMock.mock.calls.find((call) => call[0] === "/cart/add.js")!;
    expect(JSON.parse((cartCall[1] as RequestInit).body as string)).toEqual({
      items: [{ id: 101, quantity: 1 }],
    });
    expect(addButton.textContent).toBe("Added");
  });

  it("lets the shopper give the chat a thumbs-up or thumbs-down", async () => {
    configMock.mockImplementation(() => appConfig({ ratings: true }));
    let saves = true;
    const ratings: unknown[] = [];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url !== "/apps/shopi-assist/rating") return reply("Standard delivery takes 3 to 5 days.");
      ratings.push(JSON.parse(init!.body as string));
      return saves ? jsonResponse({ ok: true }) : jsonResponse({ ok: false, error: { code: "rate_limited" } });
    });
    const widget = mountWidget();
    await flush();
    widget.launcher.click();

    const bar = () => widget.$(".sa-rating");
    const thumb = (which: "up" | "down") => widget.$<HTMLButtonElement>(`.sa-rating-${which}`);
    const pressed = () => [thumb("up"), thumb("down")].map((button) => button.getAttribute("aria-pressed"));
    // Nothing to rate before the assistant has answered.
    expect(bar().hidden).toBe(true);

    widget.send("how long is delivery?");
    await flush();
    expect(bar().hidden).toBe(false);
    expect(widget.$(".sa-rating-text").textContent).toBe("How is this chat going?");
    expect([thumb("up").getAttribute("aria-label"), thumb("down").getAttribute("aria-label")]).toEqual([
      "Good",
      "Not good",
    ]);
    expect(pressed()).toEqual(["false", "false"]);

    // Shown at once, and sent for this chat and this visitor.
    thumb("up").click();
    expect(pressed()).toEqual(["true", "false"]);
    expect(widget.$(".sa-rating-text").textContent).toBe("Thanks for your feedback.");
    await flush();
    expect(ratings).toEqual([
      { visitorId: expect.stringMatching(/^[a-f0-9]{32}$/), conversationId: "conv12345678", rating: "up" },
    ]);

    // The other thumb changes it; the same thumb again takes it back.
    thumb("down").click();
    await flush();
    expect(pressed()).toEqual(["false", "true"]);
    thumb("down").click();
    await flush();
    expect(pressed()).toEqual(["false", "false"]);
    expect(ratings.map((sent) => (sent as { rating: unknown }).rating)).toEqual(["up", "down", null]);
    expect(widget.$(".sa-rating-text").textContent).toBe("How is this chat going?");

    // Not saved: the thumb goes back to how it was, and says why.
    thumb("up").click();
    await flush();
    saves = false;
    thumb("down").click();
    expect(pressed()).toEqual(["false", "true"]);
    await flush();
    expect(pressed()).toEqual(["true", "false"]);
    expect(widget.$(".sa-rating-text").textContent).toBe("That rating couldn't be saved. Try again?");

    // The rating is kept with the chat for the next page, and a new chat starts unrated.
    expect(JSON.parse(Object.values({ ...window.localStorage }).join("")).rating).toBe("up");
    widget.$<HTMLButtonElement>('[aria-label="Start a new chat"]').click();
    expect(bar().hidden).toBe(true);
    expect(JSON.parse(Object.values({ ...window.localStorage }).join("")).rating).toBeNull();
  });

  it("asks for no rating where the merchant has ratings off", async () => {
    fetchMock.mockImplementation(() => reply("Hello!"));
    const widget = mountWidget();
    await flush();
    widget.launcher.click();
    widget.send("hi");
    await flush();
    expect(widget.$(".sa-rating").hidden).toBe(true);
  });

  it("shows the answers to the assistant's question as buttons, with Other for typing", async () => {
    const choices = {
      type: "choices",
      options: ["Changed my mind", "Damaged or defective", " damaged or defective ", "<b>Too big</b>", ""],
      other: true,
    };
    fetchMock.mockImplementation(() => reply("What is the reason for the return?", { actions: [choices] }));
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("i want to return order 1012");
    await flush();

    const buttons = () => widget.all(".sa-choices button");
    // Each answer once, as text; then the way out for anything else.
    expect(buttons().map((button) => button.textContent)).toEqual([
      "Changed my mind",
      "Damaged or defective",
      "<b>Too big</b>",
      "Other…",
    ]);
    expect(widget.root.querySelector(".sa-choices b")).toBeNull();

    // Pressing an answer sends it as the shopper's message and clears the buttons.
    fetchMock.mockImplementation(() => reply("Thanks.", { actions: [choices] }));
    buttons()[1].click();
    expect(buttons()).toHaveLength(0);
    await flush();
    expect(lastBody(fetchMock).message).toBe("Damaged or defective");
    expect(widget.bubbles().slice(-2)).toEqual(["Damaged or defective", "Thanks."]);
    // Every message says this widget can draw answer buttons.
    expect(lastBody(fetchMock).supports).toEqual(["choices", "return_form", "human"]);

    // Other hands over the text box instead of sending anything.
    const sent = fetchMock.mock.calls.length;
    buttons().at(-1)!.click();
    expect(buttons()).toHaveLength(0);
    expect(fetchMock.mock.calls).toHaveLength(sent);
    expect(widget.root.activeElement).toBe(widget.input);
    expect(widget.input.placeholder).toBe("Type your answer…");
    fetchMock.mockImplementation(() => reply("Noted.", { actions: [choices] }));
    widget.send("the strap snapped");
    expect(widget.input.placeholder).toBe("Ask a question…");
    await flush();

    // Typing an answer instead of pressing one clears the buttons too, and
    // fewer than two answers are not worth buttons.
    expect(buttons()).toHaveLength(4);
    expect(widget.root.querySelector(".sa-choice-select")).toBeNull();
    fetchMock.mockImplementation(() =>
      reply("Okay.", { actions: [{ type: "choices", options: ["Only one"] }] }),
    );
    widget.send("something else");
    expect(buttons()).toHaveLength(0);
    await flush();
    expect(widget.root.querySelector(".sa-choices")).toBeNull();
  });

  it("shows a longer set of answers as a list to choose from and send", async () => {
    const reasons = ["Changed my mind", "Not as described", "Wrong item", "Damaged or defective", "Too small", "Too big"];
    fetchMock.mockImplementation(() =>
      reply("What is the reason for the return?", { actions: [{ type: "choices", options: reasons, other: true }] }),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("1012");
    await flush();

    const select = () => widget.$<HTMLSelectElement>(".sa-choice-select");
    const send = () => widget.$<HTMLButtonElement>(".sa-choice-send");
    expect(widget.all(".sa-choices .sa-chip")).toHaveLength(0);
    expect(Array.from(select().options).map((option) => option.textContent)).toEqual([
      "Choose an answer…",
      ...reasons,
      "Other (type your own)",
    ]);
    // Nothing is sent until an answer is chosen.
    expect(send().disabled).toBe(true);
    const sent = fetchMock.mock.calls.length;
    send().click();
    expect(fetchMock.mock.calls).toHaveLength(sent);

    const choose = (value: string) => {
      select().value = value;
      select().dispatchEvent(new Event("change", { bubbles: true }));
    };
    choose("3");
    expect(send().disabled).toBe(false);
    send().click();
    expect(widget.root.querySelector(".sa-choices")).toBeNull();
    await flush();
    expect(lastBody(fetchMock, -1).message).toBe("Damaged or defective");

    // Their own answer: the list makes way for the text box.
    choose("other");
    expect(widget.root.querySelector(".sa-choices")).toBeNull();
    expect(widget.root.activeElement).toBe(widget.input);
    expect(widget.input.placeholder).toBe("Type your answer…");
  });

  it("runs an add_to_cart action from the assistant and confirms it", async () => {
    fetchMock.mockImplementation((url: string) =>
      url === "/cart/add.js"
        ? jsonResponse({ items: [] })
        : reply("Added it for you.", {
            actions: [
              { type: "add_to_cart", variantId: "101", quantity: 2 },
              { type: "add_to_cart", variantId: "1 OR 1=1", quantity: 1 },
              { type: "navigate", url: "https://evil.example" },
            ],
          }),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("add the mug");
    await flush();

    const cartCalls = fetchMock.mock.calls.filter((call) => call[0] === "/cart/add.js");
    expect(cartCalls).toHaveLength(1);
    expect(JSON.parse((cartCalls[0][1] as RequestInit).body as string)).toEqual({
      items: [{ id: 101, quantity: 2 }],
    });

    const notice = widget.$(".sa-notice");
    expect(notice.textContent).toContain("Added to your cart.");
    expect(notice.querySelector("a")!.getAttribute("href")).toBe("/cart");
  });

  it("puts an order in the cart and shows a summary with a checkout button", async () => {
    const cart = liveCart({ 101: ["Trail Mug", 1800], 103: ["Camp Blanket - Large", 8950] }, () =>
      reply("Here's your order.", {
        actions: [
          {
            type: "order",
            items: [
              { variantId: "101", quantity: 2, title: "Trail Mug" },
              { variantId: "103", quantity: 1, title: "Camp Blanket (Large)" },
              { variantId: "1 OR 1=1", quantity: 1, title: "Bad" },
            ],
          },
        ],
      }),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("I want two mugs and a blanket");
    await flush();

    // One request adds every item; the malformed line is dropped.
    expect(cart.adds).toEqual([
      [
        { id: 101, quantity: 2 },
        { id: 103, quantity: 1 },
      ],
    ]);

    const order = widget.$(".sa-order");
    expect(order.getAttribute("aria-label")).toBe("Order summary");
    expect(widget.all(".sa-order-line").map((line) => line.textContent)).toEqual([
      "2 \u00d7Trail Mug$36.00",
      "1 \u00d7Camp Blanket - Large$89.50",
    ]);
    expect(widget.$(".sa-order-total").textContent).toBe("Subtotal$125.50");
    expect(order.textContent).toContain("Address, delivery and payment are all at checkout.");

    const links = Array.from(order.querySelectorAll("a"));
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Go to checkout", "/checkout"],
    ]);
  });

  it("tops an order up instead of doubling what is already in the cart", async () => {
    const cart = liveCart(
      { 101: ["Trail Mug", 1800], 103: ["Camp Blanket", 8950] },
      () =>
        reply("Here's your order.", {
          actions: [
            {
              type: "order",
              items: [
                { variantId: "101", quantity: 3 },
                { variantId: "103", quantity: 1 },
              ],
            },
          ],
        }),
      // The shopper already has one mug and the blanket.
      { 101: 1, 103: 1 },
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("order three mugs and the blanket");
    await flush();

    expect(cart.adds).toEqual([[{ id: 101, quantity: 2 }]]);
    expect(widget.all(".sa-order-line").map((line) => line.textContent)).toEqual([
      "3 \u00d7Trail Mug$54.00",
      "1 \u00d7Camp Blanket$89.50",
    ]);

    // Asking again changes nothing in the cart and leaves a single summary.
    widget.send("order three mugs and the blanket");
    await flush();
    expect(cart.adds).toHaveLength(1);
    expect(widget.all(".sa-order")).toHaveLength(1);
  });

  it("adds the item first when one reply both adds to the cart and orders", async () => {
    const cart = liveCart({ 101: ["Trail Mug", 1800] }, () =>
      reply("Done.", {
        actions: [
          { type: "add_to_cart", variantId: "101", quantity: 1 },
          { type: "order", items: [{ variantId: "101", quantity: 1 }] },
        ],
      }),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("add the mug and order it");
    await flush();

    expect(cart.adds).toEqual([[{ id: 101, quantity: 1 }]]);
    expect(widget.all(".sa-order-line").map((line) => line.textContent)).toEqual([
      "1 \u00d7Trail Mug$18.00",
    ]);
  });

  it("shows no summary when the cart rejects part of an order", async () => {
    fetchMock.mockImplementation((url: string) =>
      url === "/cart/add.js"
        ? jsonResponse({ status: 422, description: "The product 'Trail Mug' is already sold out." }, 422)
        : reply("Here's your order.", {
            actions: [{ type: "order", items: [{ variantId: "101", quantity: 1 }] }],
          }),
    );
    cartMock.mockImplementation(() => jsonResponse(cartJson()));
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("order the mug");
    await flush();

    expect(widget.$(".sa-notice-error").textContent).toBe(
      "The product 'Trail Mug' is already sold out.",
    );
    expect(widget.root.querySelector(".sa-order")).toBeNull();
    // The assistant's reply is still shown as a reply, not as a failed message.
    expect(widget.root.querySelector(".sa-retry")).toBeNull();
  });

  it("shows the cart as an order summary when the assistant offers checkout", async () => {
    fetchMock.mockImplementation(() =>
      reply("Great, you're all set.", { actions: [{ type: "checkout" }] }),
    );
    cartMock.mockImplementation(() =>
      jsonResponse(cartJson(cartLine(101, 2, '<img src=x onerror="window.hacked=1">', 1800))),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("I want to buy it");
    await flush();

    const order = widget.$(".sa-order");
    // Cart text is shown as text, never as markup.
    expect(order.querySelector("img")).toBeNull();
    expect(widget.$(".sa-order-item").textContent).toBe('<img src=x onerror="window.hacked=1">');
    expect(widget.$(".sa-order-total").textContent).toBe("Subtotal$36.00");
    expect(widget.$(".sa-order-checkout").getAttribute("href")).toBe("/checkout");
    // Only the chat message was posted: checking out adds nothing and places no order.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The summary is still there on the next page.
    const nextPage = mountWidget();
    expect(nextPage.$(".sa-order-total").textContent).toBe("Subtotal$36.00");
  });

  it("tells the assistant what is in the cart with each message", async () => {
    cartMock.mockImplementation(() =>
      jsonResponse(
        cartJson(
          cartLine(101, 2, "Trail Mug", 1800),
          cartLine(103, 1, "Camp Blanket - Large", 8950),
          // The same variant on a second line (say, with a gift note) counts once.
          cartLine(101, 1, "Trail Mug", 1800),
        ),
      ),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("what's in my cart?");
    await flush();

    expect(lastBody(fetchMock).cart).toEqual([
      { variantId: "101", title: "Trail Mug", quantity: 3 },
      { variantId: "103", title: "Camp Blanket - Large", quantity: 1 },
    ]);

    // An empty cart is said to be empty; an unreadable one is left out.
    cartMock.mockImplementation(() => jsonResponse(cartJson()));
    widget.send("and now?");
    await flush();
    expect(lastBody(fetchMock).cart).toEqual([]);

    cartMock.mockImplementation(() => jsonResponse({ error: "nope" }, 500));
    widget.send("and now?");
    await flush();
    expect(lastBody(fetchMock)).not.toHaveProperty("cart");
    expect(widget.bubbles().at(-1)).toBe("Hello!");
  });

  it("orders only the named items when asked to, emptying the cart first", async () => {
    const calls: string[] = [];
    const quantities = new Map<number, number>([[101, 2], [103, 1]]);
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/cart/clear.js") {
        calls.push("clear");
        quantities.clear();
        return jsonResponse(cartJson());
      }
      if (url === "/cart/add.js") {
        const items = JSON.parse(init!.body as string).items as Array<{ id: number; quantity: number }>;
        calls.push(`add ${items.map((item) => `${item.id}x${item.quantity}`).join(",")}`);
        for (const item of items) quantities.set(item.id, item.quantity);
        return jsonResponse({ items: [] });
      }
      return reply("Only the blanket, then.", {
        actions: [{ type: "order", replace: true, items: [{ variantId: "103", quantity: 1 }] }],
      });
    });
    cartMock.mockImplementation(() =>
      jsonResponse(
        cartJson(
          ...[...quantities].map(([id, quantity]) =>
            cartLine(id, quantity, id === 101 ? "Trail Mug" : "Camp Blanket", id === 101 ? 1800 : 8950),
          ),
        ),
      ),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("only the blanket");
    await flush();
    await flush();

    expect(calls).toEqual(["clear", "add 103x1"]);
    expect(widget.all(".sa-order-line").map((line) => line.textContent)).toEqual([
      "1 \u00d7Camp Blanket$89.50",
    ]);
  });

  it("empties the cart or takes one item out when the assistant asks", async () => {
    const lines = [
      { ...cartLine(101, 1, "Trail Mug", 1800), key: "101:abc" },
      { ...cartLine(103, 1, "Camp Blanket", 8950), key: "103:def" },
    ];
    let actions: unknown[] = [{ type: "checkout" }];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/cart/change.js") {
        const change = JSON.parse(init!.body as string);
        const index = lines.findIndex((line) => line.key === change.id);
        if (index >= 0) lines.splice(index, 1);
        return jsonResponse(cartJson(...lines));
      }
      if (url === "/cart/clear.js") {
        lines.length = 0;
        return jsonResponse(cartJson());
      }
      return reply("Done.", { actions });
    });
    cartMock.mockImplementation(() => jsonResponse(cartJson(...lines)));
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("checkout");
    await flush();
    expect(widget.all(".sa-order-item")).toHaveLength(2);

    // Removing an item updates the summary that is on screen.
    actions = [
      { type: "remove_from_cart", variantId: "103" },
      { type: "remove_from_cart", variantId: "1 OR 1=1" },
    ];
    widget.send("remove the blanket");
    await flush();
    await flush();
    expect(widget.all(".sa-notice").at(-1)!.textContent).toBe("Removed from your cart.");
    expect(widget.all(".sa-order-item").map((item) => item.textContent)).toEqual(["Trail Mug"]);

    actions = [{ type: "remove_from_cart", variantId: "999" }];
    widget.send("remove the kettle");
    await flush();
    expect(widget.all(".sa-notice").at(-1)!.textContent).toBe("That item isn't in your cart.");

    // Emptying the cart takes the summary away with it.
    actions = [{ type: "clear_cart" }];
    widget.send("clear the cart");
    await flush();
    expect(widget.all(".sa-notice").at(-1)!.textContent).toBe("Your cart is empty now.");
    expect(widget.root.querySelector(".sa-order")).toBeNull();
    expect(lines).toHaveLength(0);
  });

  it("removes a line from the summary at once and tells the cart in the background", async () => {
    const lines = [
      { ...cartLine(101, 1, "Trail Mug", 1800), key: "101:abc" },
      { ...cartLine(103, 1, "Camp Blanket", 8950), key: "103:def" },
      { ...cartLine(105, 2, "Camp Kettle", 4500), key: "105:ghi" },
    ];
    let broken = false;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url !== "/cart/change.js") return reply("Here.", { actions: [{ type: "checkout" }] });
      if (broken) return jsonResponse({ message: "Server error" }, 500);
      const change = JSON.parse(init!.body as string);
      const index = lines.findIndex((line) => line.key === change.id);
      if (index >= 0 && change.quantity === 0) lines.splice(index, 1);
      return jsonResponse(cartJson(...lines));
    });
    cartMock.mockImplementation(() => jsonResponse(cartJson(...lines)));
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("checkout");
    await flush();

    const items = () => widget.all(".sa-order-item").map((item) => item.textContent);
    const changes = () =>
      fetchMock.mock.calls
        .filter((call) => call[0] === "/cart/change.js")
        .map((call) => JSON.parse((call[1] as RequestInit).body as string));
    const remove = () => widget.all(".sa-order-remove") as HTMLButtonElement[];
    expect(remove().map((button) => button.getAttribute("aria-label"))).toEqual([
      "Remove Trail Mug",
      "Remove Camp Blanket",
      "Remove Camp Kettle",
    ]);

    // Gone at once, with the total, before the cart has answered...
    remove()[1].click();
    expect(items()).toEqual(["Trail Mug", "Camp Kettle"]);
    expect(widget.$(".sa-order-total").textContent).toBe("Subtotal$108.00");
    expect(widget.all(".sa-order")).toHaveLength(1);
    // ...and the focus moves to the line that took its place.
    expect(widget.root.activeElement).toBe(remove()[1]);

    // A second one straight after: neither comes back while the cart is being told.
    remove()[1].click();
    expect(items()).toEqual(["Trail Mug"]);
    await flush();
    expect(changes()).toEqual([
      { id: "103:def", quantity: 0 },
      { id: "105:ghi", quantity: 0 },
    ]);
    expect(items()).toEqual(["Trail Mug"]);
    expect(widget.$(".sa-order-total").textContent).toBe("Subtotal$18.00");
    expect(widget.all(".sa-order")).toHaveLength(1);

    // The cart will not let go of the last one: it comes back, with a note,
    // and "your cart is empty" is taken back.
    broken = true;
    remove()[0].click();
    expect(widget.root.querySelector(".sa-order")).toBeNull();
    expect(widget.all(".sa-notice").at(-1)!.textContent).toBe(
      "Your cart is empty. Tell me what you'd like to order.",
    );
    await flush();
    expect(items()).toEqual(["Trail Mug"]);
    expect(widget.all(".sa-notice").map((notice) => notice.textContent)).toEqual([
      "That item couldn't be removed. Your order is as shown above.",
    ]);

    // Removing the last line leaves no summary, only the one note.
    broken = false;
    remove()[0].click();
    expect(widget.root.querySelector(".sa-order")).toBeNull();
    await flush();
    expect(widget.root.querySelector(".sa-order")).toBeNull();
    expect(
      widget.all(".sa-notice").filter((notice) => notice.textContent === "Your cart is empty. Tell me what you'd like to order."),
    ).toHaveLength(1);
  });

  it("changes how many of a line the order holds at once, and tells the cart once", async () => {
    const lines = [{ ...cartLine(101, 2, "Trail Mug", 1800), key: "101:abc" }];
    // How many the store has. Asking for more is refused, as Shopify does.
    let stock = 99;
    let broken = false;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url !== "/cart/change.js") return reply("Here.", { actions: [{ type: "checkout" }] });
      if (broken) return jsonResponse({ message: "Server error" }, 500);
      const change = JSON.parse(init!.body as string);
      if (change.quantity > stock) return jsonResponse({ status: 422, description: "Sold out" }, 422);
      lines[0] = { ...cartLine(101, change.quantity, "Trail Mug", 1800), key: "101:abc" };
      return jsonResponse(cartJson(...lines));
    });
    cartMock.mockImplementation(() => jsonResponse(cartJson(...lines)));
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("checkout");
    await flush();

    const step = (label: string) =>
      widget.all(".sa-order .sa-stepper-button").find((button) => button.textContent === label) as HTMLButtonElement;
    const count = () => widget.$(".sa-order .sa-stepper-count").textContent;
    const changes = () =>
      fetchMock.mock.calls
        .filter((call) => call[0] === "/cart/change.js")
        .map((call) => JSON.parse((call[1] as RequestInit).body as string));
    /** Long enough for the widget to tell the cart, and for the answer to be drawn. */
    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve, 420));
      await flush();
    };
    expect(count()).toBe("2");
    expect(step("+").getAttribute("aria-label")).toBe("One more: Trail Mug");
    // No link out to the cart page.
    expect(widget.$(".sa-order").textContent).not.toContain("Edit cart");

    // Three quick presses: the number and the price move at once, on each press...
    step("+").click();
    expect(count()).toBe("3");
    expect(widget.$(".sa-order-total").textContent).toBe("Subtotal$54.00");
    step("+").click();
    step("+").click();
    expect(count()).toBe("5");
    expect(widget.$(".sa-order-total").textContent).toBe("Subtotal$90.00");
    // ...the focus stays on the button, and the cart has not been asked yet.
    expect(widget.root.activeElement).toBe(step("+"));
    expect(changes()).toHaveLength(0);

    // Then the cart is told once, with where the presses ended up, and is not read again.
    const reads = cartMock.mock.calls.length;
    await settle();
    expect(changes()).toEqual([{ id: "101:abc", quantity: 5 }]);
    expect(cartMock.mock.calls).toHaveLength(reads);
    expect(widget.all(".sa-order")).toHaveLength(1);
    expect(count()).toBe("5");

    step("\u2212").click();
    await settle();
    expect(changes().at(-1)).toEqual({ id: "101:abc", quantity: 4 });
    expect(count()).toBe("4");

    // The store has six. Asking for eight finds that out, settles on six and stops there.
    stock = 6;
    for (let press = 0; press < 4; press += 1) step("+").click();
    expect(count()).toBe("8");
    await settle();
    expect(changes().slice(2)).toEqual([
      { id: "101:abc", quantity: 8 },
      { id: "101:abc", quantity: 7 },
      { id: "101:abc", quantity: 6 },
    ]);
    expect(count()).toBe("6");
    expect(step("+").disabled).toBe(true);
    expect(widget.$(".sa-order-limit").textContent).toBe("Only 6 available");
    // Said beside the quantity, not as an error in the chat.
    expect(widget.all(".sa-notice")).toHaveLength(0);
    // Fewer is still theirs to choose, and the note goes when it no longer applies.
    step("\u2212").click();
    await settle();
    expect(count()).toBe("5");
    expect(widget.root.querySelector(".sa-order-limit")).toBeNull();
    expect(step("+").disabled).toBe(false);

    // At one, less is off: Remove is the way to take the line out.
    for (let press = 0; press < 4; press += 1) step("\u2212").click();
    expect(count()).toBe("1");
    expect(step("\u2212").disabled).toBe(true);
    await settle();
    expect(changes().at(-1)).toEqual({ id: "101:abc", quantity: 1 });

    // Anything else going wrong puts the cart's own quantity back and says so.
    broken = true;
    step("+").click();
    expect(count()).toBe("2");
    await settle();
    expect(count()).toBe("1");
    expect(widget.all(".sa-notice").at(-1)!.textContent).toBe(
      "That quantity couldn't be set. Your order is as shown above.",
    );
  });

  it("says so when there is nothing in the cart to check out", async () => {
    fetchMock.mockImplementation(() => reply("Sure.", { actions: [{ type: "checkout" }] }));
    cartMock.mockImplementation(() => jsonResponse(cartJson()));
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("checkout");
    await flush();

    expect(widget.$(".sa-notice").textContent).toBe(
      "Your cart is empty. Tell me what you'd like to order.",
    );
    expect(widget.root.querySelector(".sa-order")).toBeNull();
    expect(widget.root.querySelector(".sa-notice a")).toBeNull();
  });

  it("falls back to a plain checkout link when the cart cannot be read", async () => {
    fetchMock.mockImplementation(() =>
      reply("Great, you're all set.", { actions: [{ type: "checkout" }] }),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("I want to buy it");
    await flush();

    const link = widget.$(".sa-notice a");
    expect(link.textContent).toBe("Go to checkout");
    expect(link.getAttribute("href")).toBe("/checkout");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads the cart from the store's locale-aware cart path", async () => {
    fetchMock.mockImplementation(() => reply("Sure.", { actions: [{ type: "checkout" }] }));
    cartMock.mockImplementation(() => jsonResponse(cartJson(cartLine(101, 1, "Tasse", 1800))));
    const widget = mountWidget({ cartUrl: "/fr/cart", cartAddUrl: "/fr/cart/add" });
    widget.launcher.click();
    widget.send("commander");
    await flush();

    expect(cartMock.mock.calls[0][0]).toBe("/fr/cart.js");
    expect(widget.$(".sa-order-item").textContent).toBe("Tasse");
  });

  describe("the cart icon", () => {
    const icon = (widget: ReturnType<typeof mountWidget>) => {
      const button = widget.$<HTMLButtonElement>(".sa-cart-button");
      const count = widget.$(".sa-cart-count");
      return {
        button,
        label: button.getAttribute("aria-label"),
        number: count.hidden ? null : count.textContent,
      };
    };
    const mug = (quantity: number) => ({ ...cartLine(101, quantity, "Trail Mug", 1800), key: "101:abc" });
    const blanket = (quantity: number) => ({ ...cartLine(202, quantity, "Camp Blanket", 6400), key: "202:def" });

    it("sits in the chat's header with the number of items the page says the cart holds", () => {
      const widget = mountWidget({ cartCount: "3" });

      expect(widget.$(".sa-header .sa-cart-button svg")).not.toBeNull();
      expect(icon(widget).number).toBe("3");
      expect(icon(widget).label).toBe("Your cart: 3 items");
      // Read out from the button's name, not a second time from the number.
      expect(widget.$(".sa-cart-count").getAttribute("aria-hidden")).toBe("true");

      expect(icon(mountWidget({ cartCount: "1" })).label).toBe("Your cart: 1 item");
      expect(icon(mountWidget({ cartCount: "250" })).number).toBe("99+");
      expect(icon(mountWidget({ cartCount: "250" })).label).toBe("Your cart: 250 items");
    });

    it("shows no number for an empty cart, or for a page that says nothing usable", () => {
      for (const cartCount of ["0", "", "-2", "lots"]) {
        const widget = mountWidget({ cartCount });
        expect(icon(widget).number).toBeNull();
        expect(icon(widget).label).toBe("Your cart: empty");
      }
    });

    it("asks the cart when the chat is opened, and counts every unit", async () => {
      cartMock.mockImplementation(() =>
        jsonResponse(cartJson(mug(2), cartLine(202, 3, "Camp Blanket", 6400))),
      );
      const widget = mountWidget({ cartCount: "1" });
      // Not on every page view: the page has said how many already.
      expect(cartMock).not.toHaveBeenCalled();

      widget.launcher.click();
      await flush();

      expect(icon(widget).number).toBe("5");
    });

    it("goes by Shopify's own count of the items when the cart gives one", async () => {
      cartMock.mockImplementation(() => jsonResponse({ ...cartJson(mug(2)), item_count: 7 }));
      const widget = mountWidget();
      widget.launcher.click();
      await flush();

      expect(icon(widget).number).toBe("7");
    });

    it("keeps the number it has when the cart cannot be read", async () => {
      const widget = mountWidget({ cartCount: "4" });
      widget.launcher.click();
      await flush();

      expect(cartMock).toHaveBeenCalled();
      expect(icon(widget).number).toBe("4");
    });

    it("counts what the chat adds to the cart", async () => {
      liveCart({ 101: ["Trail Mug", 1800] }, () =>
        reply("Added.", { actions: [{ type: "add_to_cart", variantId: "101", quantity: 2 }] }),
      );
      const widget = mountWidget();
      widget.launcher.click();
      await flush();
      expect(icon(widget).number).toBeNull();

      widget.send("add two mugs");
      await flush();

      expect(icon(widget).number).toBe("2");
    });

    it("reads the cart once, not twice, when an order adds to it and then shows it", async () => {
      liveCart({ 101: ["Trail Mug", 1800] }, () =>
        reply("Here.", { actions: [{ type: "order", items: [{ variantId: "101", quantity: 1 }] }] }),
      );
      const widget = mountWidget();
      widget.launcher.click();
      await flush();
      const reads = cartMock.mock.calls.length;

      widget.send("order a mug");
      await flush();

      expect(widget.all(".sa-order")).toHaveLength(1);
      expect(icon(widget).number).toBe("1");
      // What the cart held before, for the assistant; what it holds, to add
      // only what is missing; and what it holds now, for the summary.
      expect(cartMock.mock.calls).toHaveLength(reads + 3);
    });

    it("follows the quantity set in the order summary, and an emptied cart", async () => {
      let lines = [mug(2)];
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (url === "/cart/clear.js") {
          lines = [];
          return jsonResponse(cartJson());
        }
        if (url !== "/cart/change.js") {
          const text = JSON.parse(init!.body as string).message as string;
          return reply("Here.", { actions: [{ type: text === "empty it" ? "clear_cart" : "checkout" }] });
        }
        lines = [mug(JSON.parse(init!.body as string).quantity)];
        return jsonResponse(cartJson(...lines));
      });
      cartMock.mockImplementation(() => jsonResponse(cartJson(...lines)));
      const widget = mountWidget();
      widget.launcher.click();
      widget.send("checkout");
      await flush();
      expect(icon(widget).number).toBe("2");

      const plus = widget
        .all(".sa-order .sa-stepper-button")
        .find((button) => button.textContent === "+") as HTMLButtonElement;
      plus.click();
      const reads = cartMock.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 420));
      await flush();

      // From the cart's own answer to the change: it is not read again for this.
      expect(icon(widget).number).toBe("3");
      expect(cartMock.mock.calls).toHaveLength(reads);

      widget.send("empty it");
      await flush();
      expect(icon(widget).number).toBeNull();
      expect(icon(widget).label).toBe("Your cart: empty");
    });

    /** A read of the cart that answers only when the test says so. */
    const heldCart = () => {
      const answers: Array<(response: Response) => void> = [];
      cartMock.mockImplementation(() => new Promise<Response>((resolve) => answers.push(resolve)));
      return {
        asked: () => answers.length,
        answer: async (cart: ReturnType<typeof cartJson>) => {
          for (const resolve of answers.splice(0)) resolve(await jsonResponse(cart));
          await flush();
        },
      };
    };

    it("shows the cart in the chat when pressed, with the way to the checkout", async () => {
      cartMock.mockImplementation(() => jsonResponse(cartJson(mug(2))));
      const widget = mountWidget({ cartCount: "2" });
      widget.launcher.click();
      await flush();

      icon(widget).button.click();
      await flush();

      expect(widget.all(".sa-order")).toHaveLength(1);
      expect(widget.$(".sa-order").textContent).toContain("Trail Mug");
      expect(widget.$(".sa-order").textContent).toContain("Go to checkout");
      // Nothing was sent to the assistant for it.
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("puts the cart away when pressed again, and shows it when pressed once more", async () => {
      cartMock.mockImplementation(() => jsonResponse(cartJson(mug(2))));
      const widget = mountWidget({ cartCount: "2" });
      widget.launcher.click();
      await flush();

      icon(widget).button.click();
      await flush();
      expect(widget.all(".sa-order")).toHaveLength(1);

      icon(widget).button.click();
      await flush();
      expect(widget.all(".sa-order")).toHaveLength(0);
      // Gone from the saved chat too: the next page does not bring it back.
      expect(JSON.stringify(window.localStorage)).not.toContain("Trail Mug");

      icon(widget).button.click();
      await flush();
      expect(widget.all(".sa-order")).toHaveLength(1);
    });

    it("says an empty cart is empty, and takes that away when pressed again", async () => {
      cartMock.mockImplementation(() => jsonResponse(cartJson()));
      const widget = mountWidget();
      widget.launcher.click();
      widget.send("hello");
      await flush();
      const empty = () =>
        widget.all(".sa-notice").filter((notice) => notice.textContent === "Your cart is empty. Tell me what you'd like to order.");

      icon(widget).button.click();
      await flush();
      expect(empty()).toHaveLength(1);
      expect(widget.root.querySelector(".sa-order")).toBeNull();

      icon(widget).button.click();
      await flush();
      expect(empty()).toHaveLength(0);
      // The chat before it is untouched.
      expect(widget.bubbles()).toEqual(["Welcome! Ask me anything.", "hello", "Hello!"]);

      icon(widget).button.click();
      await flush();
      expect(empty()).toHaveLength(1);
    });

    it("shows the cart at once from what it last read, without waiting for the cart", async () => {
      cartMock.mockImplementation(() => jsonResponse(cartJson(mug(2))));
      const widget = mountWidget({ cartCount: "2" });
      widget.launcher.click();
      await flush();

      // From here on the cart does not answer.
      const held = heldCart();
      icon(widget).button.click();
      await flush();

      expect(widget.all(".sa-order")).toHaveLength(1);
      expect(widget.$(".sa-order").textContent).toContain("Trail Mug");
      // No waiting, so nothing says it is loading.
      expect(icon(widget).button.classList.contains("sa-busy")).toBe(false);
      expect(widget.root.querySelector(".sa-cart-loading")).toBeNull();
      // It is checked against the cart all the same, in the background.
      expect(held.asked()).toBe(1);
    });

    it("draws the cart again when the check finds it has changed, and leaves it when it has not", async () => {
      cartMock.mockImplementation(() => jsonResponse(cartJson(mug(2))));
      const widget = mountWidget({ cartCount: "2" });
      widget.launcher.click();
      await flush();

      const held = heldCart();
      icon(widget).button.click();
      await flush();
      const first = widget.$(".sa-order");
      expect(widget.$(".sa-order .sa-stepper-count").textContent).toBe("2");

      // The same cart: the summary on screen is left as it is.
      await held.answer(cartJson(mug(2)));
      expect(widget.$(".sa-order")).toBe(first);

      // Put away, shown again from what is known, and this time the cart has more.
      icon(widget).button.click();
      icon(widget).button.click();
      await flush();
      await held.answer(cartJson(mug(3), blanket(1)));

      expect(widget.all(".sa-order")).toHaveLength(1);
      expect(widget.$(".sa-order .sa-stepper-count").textContent).toBe("3");
      expect(widget.$(".sa-order").textContent).toContain("Camp Blanket");
      expect(icon(widget).number).toBe("4");
    });

    it("says an empty cart is not empty after all, when the check finds something in it", async () => {
      cartMock.mockImplementation(() => jsonResponse(cartJson()));
      const widget = mountWidget();
      widget.launcher.click();
      await flush();

      const held = heldCart();
      icon(widget).button.click();
      await flush();
      expect(widget.all(".sa-notice")).toHaveLength(1);

      await held.answer(cartJson(mug(1)));
      expect(widget.all(".sa-notice")).toHaveLength(0);
      expect(widget.all(".sa-order")).toHaveLength(1);
    });

    it("shows that it is loading when the cart has to be read first", async () => {
      const held = heldCart();
      const widget = mountWidget({ cartCount: "2" });
      widget.launcher.click();
      await flush();

      icon(widget).button.click();
      await flush();

      // On the icon, and in the chat where the cart is about to appear.
      expect(icon(widget).button.classList.contains("sa-busy")).toBe(true);
      expect(icon(widget).button.getAttribute("aria-busy")).toBe("true");
      const loading = widget.$(".sa-cart-loading [role=status]");
      expect(loading.getAttribute("aria-label")).toBe("Loading your cart");
      expect(widget.root.querySelector(".sa-order")).toBeNull();
      // The read that opening the chat began is the one waited for.
      expect(held.asked()).toBe(1);

      await held.answer(cartJson(mug(2)));

      expect(icon(widget).button.classList.contains("sa-busy")).toBe(false);
      expect(icon(widget).button.hasAttribute("aria-busy")).toBe(false);
      expect(widget.root.querySelector(".sa-cart-loading")).toBeNull();
      expect(widget.all(".sa-order")).toHaveLength(1);
    });

    it("gives up on a cart still loading when pressed again", async () => {
      const held = heldCart();
      const widget = mountWidget();
      widget.launcher.click();
      icon(widget).button.click();
      await flush();
      expect(widget.root.querySelector(".sa-cart-loading")).not.toBeNull();

      icon(widget).button.click();
      expect(icon(widget).button.classList.contains("sa-busy")).toBe(false);
      expect(widget.root.querySelector(".sa-cart-loading")).toBeNull();

      await held.answer(cartJson(mug(2)));
      expect(widget.root.querySelector(".sa-order")).toBeNull();
      // The number is still worth having.
      expect(icon(widget).number).toBe("2");
    });

    it("reads the cart ahead of the press when the icon is pointed at", async () => {
      const held = heldCart();
      const widget = mountWidget({ cartCount: "2" });

      icon(widget).button.dispatchEvent(new Event("pointerenter"));
      icon(widget).button.dispatchEvent(new Event("focus"));
      expect(held.asked()).toBe(1);
      await held.answer(cartJson(mug(2)));

      // Read a moment ago: pointing at it again reads nothing, and the press shows it at once.
      icon(widget).button.dispatchEvent(new Event("pointerenter"));
      expect(held.asked()).toBe(0);
      icon(widget).button.click();
      await flush();
      expect(widget.all(".sa-order")).toHaveLength(1);
    });

    it("waits for the cart after the chat itself added to it, instead of showing the cart from before", async () => {
      liveCart({ 101: ["Trail Mug", 1800] }, () =>
        reply("Added.", { actions: [{ type: "add_to_cart", variantId: "101", quantity: 1 }] }),
      );
      const widget = mountWidget();
      widget.launcher.click();
      await flush();
      widget.send("add a mug");
      await flush();

      icon(widget).button.click();
      await flush();

      expect(widget.all(".sa-order")).toHaveLength(1);
      expect(widget.$(".sa-order").textContent).toContain("Trail Mug");
    });

    it("keeps a cart put away while a change made in it is still on its way", async () => {
      let lines = [mug(2)];
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        lines = [mug(JSON.parse(init!.body as string).quantity)];
        return jsonResponse(cartJson(...lines));
      });
      cartMock.mockImplementation(() => jsonResponse(cartJson(...lines)));
      const widget = mountWidget({ cartCount: "2" });
      widget.launcher.click();
      await flush();
      icon(widget).button.click();
      await flush();

      (widget.all(".sa-order .sa-stepper-button").find((button) => button.textContent === "+") as HTMLButtonElement).click();
      icon(widget).button.click();
      await new Promise((resolve) => setTimeout(resolve, 420));
      await flush();

      // The cart was told all the same.
      expect(fetchMock.mock.calls.map((call) => call[0])).toEqual(["/cart/change.js"]);
      expect(icon(widget).number).toBe("3");
      expect(widget.root.querySelector(".sa-order")).toBeNull();

      // And shown again, it is the cart as it now is.
      icon(widget).button.click();
      await flush();
      expect(widget.$(".sa-order .sa-stepper-count").textContent).toBe("3");
    });

    it("leaves a cart alone once something has been said after it", async () => {
      cartMock.mockImplementation(() => jsonResponse(cartJson(mug(2))));
      const widget = mountWidget({ cartCount: "2" });
      widget.launcher.click();
      await flush();
      icon(widget).button.click();
      await flush();
      widget.send("thanks");
      await flush();
      const shown = widget.$(".sa-order");

      // Not the last thing in the chat any more: pressing shows the cart
      // again at the end, as it is now, instead of putting it away.
      cartMock.mockImplementation(() => jsonResponse(cartJson(mug(5))));
      icon(widget).button.click();
      await flush();

      expect(widget.all(".sa-order")).toHaveLength(1);
      expect(widget.$(".sa-order")).not.toBe(shown);
      expect(widget.$(".sa-order .sa-stepper-count").textContent).toBe("5");
      expect(widget.root.querySelector(".sa-messages")!.lastElementChild).toBe(widget.$(".sa-order"));
    });

    it("does nothing while a reply is on its way", async () => {
      cartMock.mockImplementation(() => jsonResponse(cartJson(mug(1))));
      let answer: (response: Response) => void = () => {};
      fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (answer = resolve)));
      const widget = mountWidget();
      widget.launcher.click();
      widget.send("hello");
      await flush();

      icon(widget).button.click();
      await flush();
      expect(widget.root.querySelector(".sa-order")).toBeNull();

      answer(await reply("Hi!"));
      await flush();
      icon(widget).button.click();
      await flush();
      expect(widget.all(".sa-order")).toHaveLength(1);
    });

    it("does not let a slow read of the cart undo a change made after it was asked", async () => {
      let slow: (response: Response) => void = () => {};
      const lines = [mug(1)];
      cartMock.mockImplementation(() => jsonResponse(cartJson(...lines)));
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (url !== "/cart/change.js") return reply("Here.", { actions: [{ type: "checkout" }] });
        lines[0] = mug(JSON.parse(init!.body as string).quantity);
        return jsonResponse(cartJson(...lines));
      });
      const widget = mountWidget();
      widget.launcher.click();
      widget.send("checkout");
      await flush();
      expect(icon(widget).number).toBe("1");

      // The cart is asked (the chat is opened again), and is slow to answer...
      const before = cartJson(...lines);
      cartMock.mockImplementation(() => new Promise<Response>((resolve) => (slow = resolve)));
      widget.launcher.click();
      widget.launcher.click();
      await new Promise((resolve) => setTimeout(resolve, 5));
      // ...meanwhile the shopper makes it four.
      const plus = () =>
        widget.all(".sa-order .sa-stepper-button").find((button) => button.textContent === "+") as HTMLButtonElement;
      plus().click();
      plus().click();
      plus().click();
      await new Promise((resolve) => setTimeout(resolve, 420));
      await flush();
      expect(icon(widget).number).toBe("4");

      slow(await jsonResponse(before));
      await flush();
      expect(icon(widget).number).toBe("4");
    });

    describe("when something else on the page changes the cart", () => {
      type Entry = { name: string; responseEnd: number };
      let report: (entries: Entry[]) => void;
      let watched: unknown;
      const original = window.PerformanceObserver;

      beforeEach(() => {
        report = () => {};
        watched = undefined;
        window.PerformanceObserver = class {
          constructor(callback: (list: { getEntries: () => Entry[] }) => void) {
            report = (entries) => callback({ getEntries: () => entries });
          }
          observe(options: unknown) {
            watched = options;
          }
        } as unknown as typeof PerformanceObserver;
        return () => {
          window.PerformanceObserver = original;
        };
      });

      const settle = async () => {
        await new Promise((resolve) => setTimeout(resolve, 340));
        await flush();
      };

      it("reads the cart again after the theme's own add to cart, once for a burst of requests", async () => {
        cartMock.mockImplementation(() => jsonResponse(cartJson(mug(3))));
        const widget = mountWidget({ cartCount: "1" });
        expect(watched).toEqual({ type: "resource" });

        const at = performance.now() + 1;
        report([{ name: "https://shop.example/cart/add.js", responseEnd: at }]);
        report([{ name: "https://shop.example/fr/cart/update?sections=cart-drawer", responseEnd: at + 5 }]);
        await settle();

        expect(cartMock).toHaveBeenCalledTimes(1);
        expect(icon(widget).number).toBe("3");
      });

      it("draws a cart shown in the chat again when the theme changes it", async () => {
        let lines = [mug(1)];
        cartMock.mockImplementation(() => jsonResponse(cartJson(...lines)));
        const widget = mountWidget({ cartCount: "1" });
        widget.launcher.click();
        await flush();
        icon(widget).button.click();
        await flush();
        expect(widget.$(".sa-order .sa-stepper-count").textContent).toBe("1");

        lines = [mug(4)];
        report([{ name: "https://shop.example/cart/add.js", responseEnd: performance.now() + 1 }]);
        await settle();

        expect(widget.all(".sa-order")).toHaveLength(1);
        expect(widget.$(".sa-order .sa-stepper-count").textContent).toBe("4");
        expect(icon(widget).number).toBe("4");
      });

      it("leaves the cart alone for requests that do not change it", async () => {
        const widget = mountWidget({ cartCount: "1" });
        const at = performance.now() + 1;
        report([
          { name: "https://shop.example/cart.js", responseEnd: at },
          { name: "https://shop.example/products/cart-add-on.js", responseEnd: at },
          { name: "https://shop.example/apps/shopi-assist/chat", responseEnd: at },
        ]);
        await settle();

        expect(cartMock).not.toHaveBeenCalled();
        expect(icon(widget).number).toBe("1");
      });

      it("does not read the cart again for a change the widget made and already counted", async () => {
        let lines = [mug(2)];
        fetchMock.mockImplementation((url: string, init?: RequestInit) => {
          if (url !== "/cart/change.js") return reply("Here.", { actions: [{ type: "checkout" }] });
          lines = [mug(JSON.parse(init!.body as string).quantity)];
          return jsonResponse(cartJson(...lines));
        });
        cartMock.mockImplementation(() => jsonResponse(cartJson(...lines)));
        const widget = mountWidget();
        widget.launcher.click();
        widget.send("checkout");
        await flush();
        const plus = widget
          .all(".sa-order .sa-stepper-button")
          .find((button) => button.textContent === "+") as HTMLButtonElement;
        const asked = performance.now();
        plus.click();
        await new Promise((resolve) => setTimeout(resolve, 420));
        await flush();
        const reads = cartMock.mock.calls.length;

        // The browser reports the widget's own request, finished before its answer was counted.
        report([{ name: "https://shop.example/cart/change.js", responseEnd: asked }]);
        await settle();

        expect(cartMock.mock.calls).toHaveLength(reads);
        expect(icon(widget).number).toBe("3");
      });

      it("works without the browser's record of requests", () => {
        // @ts-expect-error -- a browser without it
        delete window.PerformanceObserver;
        expect(icon(mountWidget({ cartCount: "2" })).number).toBe("2");

        window.PerformanceObserver = class {
          observe() {
            throw new TypeError("resource is not supported");
          }
        } as unknown as typeof PerformanceObserver;
        expect(icon(mountWidget({ cartCount: "2" })).number).toBe("2");
      });
    });
  });

  describe("the way to the checkout", () => {
    const usd = (amount: string) => ({ amount, currencyCode: "USD" });
    const orderPosts = () =>
      orderMock.mock.calls
        .filter((call) => (call[1] as RequestInit | undefined)?.method === "POST")
        .map((call) => JSON.parse((call[1] as RequestInit).body as string));

    it("never offers to take the order in the chat, whatever the app says", async () => {
      // What a server from before this change would still send.
      configMock.mockImplementation(() => appConfig({ chatOrders: true }));
      liveCart({ 101: ["Trail Mug", 1800] }, () => reply("Here.", { actions: [{ type: "checkout" }] }), {
        101: 1,
      });
      const widget = mountWidget();
      await flush();
      widget.launcher.click();
      widget.send("I want to pay cash on delivery");
      await flush();

      const order = widget.$(".sa-order");
      // No order form and no button for one: paying, cash on delivery
      // included, is the checkout page's business.
      expect(widget.root.querySelector(".sa-order-here")).toBeNull();
      expect(widget.root.querySelector(".sa-order-form")).toBeNull();
      expect(Array.from(order.querySelectorAll("button, a")).map((control) => control.textContent)).not.toContain(
        "Order here, pay on delivery",
      );
      expect(order.textContent).toContain("Address, delivery and payment are all at checkout.");
      const checkout = widget.$<HTMLAnchorElement>(".sa-order-checkout");
      expect([checkout.textContent, checkout.getAttribute("href")]).toEqual(["Go to checkout", "/checkout"]);
      // The checkout opens in place of the page, not beside the chat.
      expect(checkout.target).toBe("");
    });

    it("sends only the ticked lines to the store's checkout", async () => {
      const opened = vi.spyOn(window, "open");
      try {
        const lines = [
          { ...cartLine(101, 2, "Trail Mug", 1800), key: "101:k", properties: { Engraving: "Ada" } },
          {
            ...cartLine(103, 1, "Camp Blanket", 8950),
            key: "103:k",
            selling_plan_allocation: { selling_plan: { id: 77 } },
          },
        ];
        cartMock.mockImplementation(() =>
          jsonResponse({ ...cartJson(...lines), discount_codes: [{ code: "WELCOME", applicable: true }] }),
        );
        fetchMock.mockImplementation(() => reply("Here.", { actions: [{ type: "checkout" }] }));
        orderMock.mockReset().mockImplementation((_url: string, init?: RequestInit) =>
          init?.method === "POST"
            ? jsonResponse({ ok: true, step: "checkout", checkoutUrl: "https://shop.example/cart/c/abc?key=1" })
            : jsonResponse({ ok: true, countries: [] }),
        );
        opened.mockReset().mockImplementation(() => null);

        const widget = mountWidget();
        await flush();
        widget.launcher.click();
        widget.send("checkout");
        await flush();

        const control = () => widget.$(".sa-order-checkout");
        // The whole cart is ticked: a plain link to the checkout, and both lines can be unticked.
        expect(control().getAttribute("href")).toBe("/checkout");
        const ticks = widget.all(".sa-order-pick") as HTMLInputElement[];
        expect(ticks.map((tick) => tick.checked)).toEqual([true, true]);

        ticks[1].checked = false;
        ticks[1].dispatchEvent(new Event("change", { bubbles: true }));
        expect(widget.$(".sa-order-total").textContent).toBe("Subtotal$36.00");
        expect(control().tagName).toBe("BUTTON");
        expect(control().textContent).toBe("Go to checkout");

        control().click();
        await flush();
        // A subscription or a personalisation goes to the checkout with its line.
        expect(orderPosts()).toEqual([
          {
            step: "checkout",
            items: [{ variantId: "101", quantity: 2, properties: { Engraving: "Ada" } }],
            country: "US",
            discountCodes: ["WELCOME"],
          },
        ]);
        expect(opened.mock.calls).toEqual([["https://shop.example/cart/c/abc?key=1", "_self"]]);
        // The cart on the storefront is not touched.
        expect(fetchMock.mock.calls.some((call) => String(call[0]).startsWith("/cart/"))).toBe(false);

        // Refused, or an address that is not a checkout: say so and go nowhere.
        opened.mockClear();
        orderMock.mockImplementation(() =>
          jsonResponse({ ok: false, error: { code: "unavailable", message: "These items are sold out." } }),
        );
        control().click();
        await flush();
        expect(widget.all(".sa-notice").at(-1)!.textContent).toBe("These items are sold out.");
        expect(opened).not.toHaveBeenCalled();
        orderMock.mockImplementation(() =>
          jsonResponse({ ok: true, step: "checkout", checkoutUrl: "javascript:alert(1)" }),
        );
        control().click();
        await flush();
        expect(widget.all(".sa-notice").at(-1)!.textContent).toBe(
          "The checkout couldn't be opened. Please try again.",
        );
        expect(opened).not.toHaveBeenCalled();
      } finally {
        opened.mockRestore();
      }
    });

    it("ticks what was just picked and leaves the rest of the cart unticked", async () => {
      const catalog: Record<number, [string, number]> = {
        101: ["Trail Mug", 1800],
        102: ["Camp Kettle", 4500],
        103: ["Camp Blanket", 8950],
      };
      // In the cart from before: two mugs and a blanket.
      const held = new Map<number, number>([
        [101, 2],
        [103, 1],
      ]);
      const cartNow = () =>
        cartJson(
          ...[...held].map(([id, quantity]) => ({
            ...cartLine(id, quantity, catalog[id][0], catalog[id][1]),
            key: `${id}:k`,
          })),
        );
      cartMock.mockImplementation(() => jsonResponse(cartNow()));
      const cartCalls: Array<[string, unknown]> = [];
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (!url.startsWith("/cart/")) {
          return reply("Two picks.", {
            cards: [
              card(),
              card({ title: "Camp Kettle", handle: "camp-kettle", variantId: "102", price: usd("45.0") }),
            ],
          });
        }
        const body = JSON.parse(init!.body as string);
        cartCalls.push([url, body]);
        if (url === "/cart/add.js") {
          for (const item of body.items) held.set(item.id, (held.get(item.id) ?? 0) + item.quantity);
          return jsonResponse({ items: [] });
        }
        if (url === "/cart/change.js") {
          const id = Number(String(body.id).split(":")[0]);
          if (body.quantity > 0) held.set(id, body.quantity);
          else held.delete(id);
        }
        return jsonResponse(cartNow());
      });

      const widget = mountWidget();
      await flush();
      widget.launcher.click();
      widget.send("mugs?");
      await flush();

      // One of each, where the cart already holds two mugs.
      for (const item of widget.all(".sa-card")) {
        Array.from(item.querySelectorAll("button"))
          .find((button) => button.textContent === "+")!
          .click();
      }
      Array.from(widget.$(".sa-cards-bar").querySelectorAll("button"))
        .find((button) => button.textContent === "Buy now")!
        .click();
      await flush();

      // The cart now holds exactly what was picked of each, plus the blanket.
      expect(cartCalls).toEqual([
        ["/cart/add.js", { items: [{ id: 102, quantity: 1 }] }],
        ["/cart/change.js", { id: "101:k", quantity: 1 }],
      ]);

      const names = (selector: string) => widget.all(`${selector} .sa-order-item`).map((item) => item.textContent);
      const ticks = () => widget.all(".sa-order-pick") as HTMLInputElement[];
      expect(names(".sa-order-lines:not(.sa-order-waiting)")).toEqual(["Trail Mug", "Camp Kettle"]);
      expect(names(".sa-order-waiting")).toEqual(["Camp Blanket"]);
      expect(ticks().map((tick) => tick.checked)).toEqual([true, true, false]);
      expect(widget.$(".sa-order-also").textContent).toBe(
        "Also in your cart. Tick anything you want in this order.",
      );
      // Only what is ticked is counted, and has a quantity to change.
      expect(widget.$(".sa-order-total").textContent).toBe("Subtotal$63.00");
      expect(widget.all(".sa-order-waiting .sa-stepper")).toHaveLength(0);
      // The checkout takes only the ticked lines too: a button, not a plain link.
      expect(widget.$(".sa-order-checkout").tagName).toBe("BUTTON");

      const tick = (title: string, on: boolean) => {
        const box = ticks().find((entry) => entry.getAttribute("aria-label")!.endsWith(title))!;
        box.checked = on;
        box.dispatchEvent(new Event("change", { bubbles: true }));
      };
      tick("Camp Blanket", true);
      expect(widget.all(".sa-order")).toHaveLength(1);
      expect(widget.all(".sa-order-waiting")).toHaveLength(0);
      expect(widget.$(".sa-order-total").textContent).toBe("Subtotal$152.50");
      // Everything ticked is the whole cart: the plain link to the checkout.
      expect(widget.$(".sa-order-checkout").getAttribute("href")).toBe("/checkout");
      tick("Camp Blanket", false);
      expect(widget.$(".sa-order-total").textContent).toBe("Subtotal$63.00");

      // The ticks are kept with the chat, for the next page.
      const saved = JSON.parse(Object.values({ ...window.localStorage }).join("")) as {
        messages: Array<{ role: string; lines?: Array<{ on: boolean }> }>;
      };
      expect(saved.messages.find((message) => message.role === "order")!.lines!.map((line) => line.on)).toEqual([
        true,
        false,
        true,
      ]);
      // Nothing in the summary takes the order here.
      expect(widget.root.querySelector(".sa-order-here")).toBeNull();
    });
  });

  describe("the address form", () => {
    const orderPosts = () =>
      orderMock.mock.calls
        .filter((call) => (call[1] as RequestInit | undefined)?.method === "POST")
        .map((call) => JSON.parse((call[1] as RequestInit).body as string));

    /** A form layout as the app sends it: fields in rows, named for the country. */
    const formFor = (province: string | null, zip: string, extra: string[] = []) => [
      [
        { name: "firstName", label: "First name (optional)", required: false },
        { name: "lastName", label: "Last name", required: true },
      ],
      ...extra.map((name) => [{ name, label: "Company", required: true }]),
      [{ name: "address1", label: "Address", required: true }],
      [{ name: "address2", label: "Apartment, suite, etc (optional)", required: false }],
      [
        { name: "city", label: "City", required: true },
        ...(province ? [{ name: "province", label: province, required: true }] : []),
        { name: "zip", label: zip, required: true },
      ],
      [{ name: "phone", label: "Phone", required: true }],
    ];
    const TWO_COUNTRIES = {
      ok: true,
      countries: [
        { code: "CA", name: "Canada", form: 0 },
        { code: "US", name: "United States", form: 1 },
      ],
      forms: [formFor("Province", "Postal code"), formFor("State", "ZIP code")],
    };

    /**
     * The form for a new delivery address, opened from the card the assistant
     * shows for an order going to `country`. Null: the card names no country,
     * so every country the store sells to is offered.
     */
    async function openForm(
      respond: (body: Record<string, unknown>) => Promise<Response>,
      options: {
        country?: string | null;
        config?: Record<string, unknown>;
        /** What the app answers when asked what the form needs. */
        asks?: unknown;
        /** Runs once the widget is on the page, before the form is opened. */
        setup?: () => void;
      } = {},
    ) {
      const country = options.country === undefined ? "US" : options.country;
      configMock.mockImplementation(() => appConfig(options.config ?? {}));
      fetchMock.mockImplementation(() =>
        reply("Press the button to enter it.", {
          actions: [
            {
              type: "order_action",
              kind: "address",
              order: "#1005",
              token: "signed-grant-for-1005",
              title: "Change the delivery address for order #1005",
              lines: [],
              confirmLabel: "Enter new address",
              ...(country ? { countryCode: country } : {}),
            },
          ],
        }),
      );
      orderMock.mockImplementation((_url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? respond(JSON.parse(init.body as string))
          : jsonResponse(options.asks ?? TWO_COUNTRIES),
      );
      const widget = mountWidget();
      options.setup?.();
      await flush();
      widget.launcher.click();
      widget.send("change the address on order 1005");
      await flush();
      const open = async () => {
        widget.$<HTMLButtonElement>(".sa-action button").click();
        await flush();
      };
      await open();

      const field = (name: string) =>
        widget.$<HTMLInputElement | HTMLSelectElement>(`.sa-order-form [name="${name}"]`);
      const fill = (values: Record<string, string>) => {
        for (const [name, value] of Object.entries(values)) field(name).value = value;
      };
      const submit = async () => {
        widget
          .$<HTMLFormElement>(".sa-order-form")
          .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
        await flush();
      };
      const labels = () => widget.all(".sa-order-form label").map((label) => label.textContent);
      return { widget, field, fill, submit, labels, open };
    }

    const saved = () =>
      jsonResponse({
        ok: true,
        step: "address",
        order: { name: "#1005" },
        message: "The delivery address for order #1005 is updated.",
      });

    const DETAILS = {
      firstName: " Ada ",
      lastName: "Lovelace",
      phone: "+1 202 555 0143",
      address1: "350 Fifth Avenue",
      city: "New York",
      province: "NY",
      zip: "10118",
    };

    it("draws the form the app sends for the order's country and the store", async () => {
      const asks = {
        ok: true,
        countries: [
          { code: "AE", name: "United Arab Emirates", form: 0 },
          { code: "GB", name: "United Kingdom", form: 1 },
          { code: "ZZ", name: "Elsewhere", form: 9 },
        ],
        forms: [
          // No postal code in the Emirates; an emirate to pick.
          formFor("Emirate", "unused").map((row) => row.filter((entry) => entry.name !== "zip")),
          // No county in the United Kingdom, and this store asks for a company.
          formFor(null, "Postcode", ["company"]),
        ],
      };

      const emirates = await openForm(saved, { country: "AE", asks });
      // The country is the order's, with no choice of another.
      expect(emirates.field("countryCode").value).toBe("AE");
      expect(emirates.field("countryCode").parentElement!.hidden).toBe(true);
      expect(emirates.labels().slice(1)).toEqual([
        "First name (optional)",
        "Last name",
        "Address",
        "Apartment, suite, etc (optional)",
        "City",
        "Emirate",
        "Phone",
      ]);
      expect(emirates.widget.root.querySelector('.sa-order-form [name="zip"]')).toBeNull();

      window.localStorage.clear();
      window.sessionStorage.clear();
      const { widget, field, labels, submit } = await openForm(saved, { country: "GB", asks });
      expect(labels().slice(1)).toEqual([
        "First name (optional)",
        "Last name",
        "Company",
        "Address",
        "Apartment, suite, etc (optional)",
        "City",
        "Postcode",
        "Phone",
      ]);
      expect(widget.root.querySelector('.sa-order-form [name="province"]')).toBeNull();
      expect(field("company").required).toBe(true);
      expect(field("company").getAttribute("autocomplete")).toBe("organization");
      // City and postcode share a row; the company has one to itself.
      expect(widget.all(".sa-field-half label").map((label) => label.textContent)).toEqual([
        "First name (optional)",
        "Last name",
        "City",
        "Postcode",
      ]);

      field("lastName").value = "Lovelace";
      field("company").value = "Analytical Engines";
      field("address1").value = "1 High Street";
      field("city").value = "London";
      field("zip").value = "SE22 8DL";
      field("phone").value = "+44 20 7946 0143";
      await submit();
      expect(orderPosts()).toEqual([
        {
          step: "address",
          token: "signed-grant-for-1005",
          contact: { firstName: "", lastName: "Lovelace", phone: "+44 20 7946 0143", email: "" },
          address: {
            company: "Analytical Engines",
            address1: "1 High Street",
            address2: "",
            city: "London",
            province: "",
            zip: "SE22 8DL",
            countryCode: "GB",
          },
        },
      ]);

      // A country the app sent no form for gets every field; the app checks them.
      window.localStorage.clear();
      window.sessionStorage.clear();
      const elsewhere = await openForm(saved, { country: "ZZ", asks });
      expect(elsewhere.labels().slice(1)).toEqual([
        "First name (optional)",
        "Last name",
        "Address",
        "Apartment, suite, etc. (optional)",
        "City",
        "State / province",
        "Postal code",
        "Phone",
      ]);
    });

    it("asks for no email and no payment details: only who and where", async () => {
      const { widget, labels } = await openForm(saved);
      expect(widget.$(".sa-order-form .sa-order-title").textContent).toBe("New delivery address");
      expect(widget.root.querySelector('.sa-order-form [name="email"]')).toBeNull();
      expect(labels().join(" ")).not.toMatch(/email|card|payment/i);
      expect(widget.all(".sa-order-form button").map((button) => button.textContent)).toEqual([
        "Save address",
        "Cancel",
      ]);
    });

    it("shows the store's field errors next to the fields and keeps what was typed", async () => {
      const { widget, field, fill, submit } = await openForm(() =>
        jsonResponse(
          {
            error: {
              code: "invalid_order",
              message: "Please check the highlighted details.",
              fields: { phone: "Enter a phone number with 7 to 15 digits." },
            },
          },
          422,
        ),
      );
      fill({ ...DETAILS, phone: "12" });
      await submit();

      expect(field("phone").getAttribute("aria-invalid")).toBe("true");
      expect(widget.$(".sa-field-error").textContent).toBe("Enter a phone number with 7 to 15 digits.");
      expect(field("phone").getAttribute("aria-describedby")).toBe(widget.$(".sa-field-error").id);
      expect(widget.$(".sa-order-form .sa-order-status-error").textContent).toBe(
        "Please check the highlighted details.",
      );
      expect(field("lastName").value).toBe("Lovelace");
      expect(field("countryCode").value).toBe("US");
      expect(widget.root.activeElement).toBe(field("phone"));
      // Nothing was saved, so the card that opened the form is still there.
      expect(widget.root.querySelector(".sa-action")).not.toBeNull();
    });

    it("shows the app's message when the change is refused, even as a 200", async () => {
      // How errors arrive through Shopify's proxy: HTTP 200, ok false.
      const { widget, fill, submit } = await openForm(() =>
        jsonResponse({
          ok: false,
          error: { code: "unavailable", status: 409, message: "Order #1005 has shipped, so its address can no longer be changed here." },
        }),
      );
      fill(DETAILS);
      await submit();
      expect(widget.$(".sa-order-form .sa-order-status-error").textContent).toBe(
        "Order #1005 has shipped, so its address can no longer be changed here.",
      );
    });

    it("keeps the form on screen when the store cannot be reached", async () => {
      const { widget, field, fill, submit } = await openForm(() => Promise.reject(new TypeError("Failed to fetch")));
      fill(DETAILS);
      await submit();

      expect(widget.$(".sa-order-form .sa-order-status-error").textContent).toMatch(/couldn't reach the store/);
      expect(widget.$<HTMLButtonElement>(".sa-order-form button[type=submit]").disabled).toBe(false);
      expect(field("address1").value).toBe("350 Fifth Avenue");
    });

    it("offers to fill in test details on a development store only", async () => {
      const real = await openForm(saved);
      expect(real.widget.root.querySelector(".sa-order-test")).toBeNull();

      window.sessionStorage.clear();
      window.localStorage.clear();
      const { widget, field } = await openForm(saved, { config: { testMode: true } });
      const fill = widget.$<HTMLButtonElement>(".sa-order-test");
      expect(fill.textContent).toBe("Fill test details");

      fill.click();
      expect(field("firstName").value).toBe("Test");
      expect(field("lastName").value).toBe("Buyer");
      expect(field("address1").value).toBe("742 Evergreen Terrace");
      expect(field("province").value).toBe("IL");
      expect(field("zip").value).toBe("62704");
      // The details follow the order's country.
      window.sessionStorage.clear();
      window.localStorage.clear();
      const canada = await openForm(saved, { config: { testMode: true }, country: "CA" });
      canada.widget.$<HTMLButtonElement>(".sa-order-test").click();
      expect(canada.field("city").value).toBe("Ottawa");
      expect(canada.field("zip").value).toBe("K2P 2L8");
    });

    describe("states and provinces", () => {
      /** The list Shopify renders for theme address forms, as the Liquid block puts it on the page. */
      const addRegions = () => {
        const select = document.createElement("select");
        select.id = "shopi-assist-regions";
        select.hidden = true;
        const add = (country: string, provinces: unknown) => {
          const option = document.createElement("option");
          option.value = country;
          option.textContent = country;
          option.setAttribute("data-provinces", JSON.stringify(provinces));
          select.appendChild(option);
        };
        add("United States", [
          ["Illinois", "Illinois"],
          ["New York", "New York"],
          ['<img src=x onerror="window.hacked=1">', "Texas"],
        ]);
        add("Canada", [
          ["Ontario", "Ontario"],
          ["Quebec", "Québec"],
        ]);
        add("Germany", []);
        document.body.appendChild(select);
      };

      it("offers the country's states as a list, as the checkout does", async () => {
        const { widget, field, fill, submit } = await openForm(saved, { setup: addRegions });

        const states = field("province") as HTMLSelectElement;
        expect(states.tagName).toBe("SELECT");
        expect(states.required).toBe(true);
        expect(Array.from(states.options).map((option) => option.textContent)).toEqual([
          "Select…",
          "Illinois",
          "New York",
          "Texas",
        ]);
        // Whatever the page's list holds is shown as text, never as markup.
        expect(widget.root.querySelector(".sa-order-form img")).toBeNull();

        fill({ ...DETAILS, province: "Illinois" });
        await submit();
        expect(orderPosts()[0].address).toMatchObject({ countryCode: "US", province: "Illinois" });
      });

      it("swaps the list when the country changes and keeps what was typed", async () => {
        // A card that names no country leaves the choice of one open.
        const { field } = await openForm(saved, { country: null, setup: addRegions });
        expect(field("countryCode").parentElement!.hidden).toBe(false);
        expect(field("countryCode").value).toBe("CA");
        field("lastName").value = "Lovelace";
        (field("province") as HTMLSelectElement).value = "Ontario";

        const country = field("countryCode");
        country.value = "US";
        country.dispatchEvent(new Event("change", { bubbles: true }));

        const states = field("province") as HTMLSelectElement;
        expect(Array.from(states.options).map((option) => option.textContent)).toEqual([
          "Select…",
          "Illinois",
          "New York",
          "Texas",
        ]);
        // The old country's province does not carry over.
        expect(states.value).toBe("");
        expect(field("lastName").value).toBe("Lovelace");
        expect(field("countryCode").value).toBe("US");
      });

      it("asks for the state as text when the country has no list", async () => {
        // No list on the page at all.
        const none = await openForm(saved);
        expect(none.field("province").tagName).toBe("INPUT");
      });

      it("picks the test address's state from the list", async () => {
        const { widget, field } = await openForm(saved, { config: { testMode: true }, setup: addRegions });
        widget.$<HTMLButtonElement>(".sa-order-test").click();

        expect((field("province") as HTMLSelectElement).value).toBe("Illinois");
        expect(field("zip").value).toBe("62704");
      });
    });

    it("closes from Cancel and opens only one form at a time", async () => {
      const { widget, open } = await openForm(saved);

      // Pressing the card's button again does not open a second form.
      await open();
      expect(widget.all(".sa-order-form")).toHaveLength(1);

      const cancel = widget.all(".sa-order-form button").find((button) => button.textContent === "Cancel")!;
      cancel.click();
      expect(widget.root.querySelector(".sa-order-form")).toBeNull();
      // The card is still there, to open the form again from.
      expect(widget.root.querySelector(".sa-action")).not.toBeNull();
      await open();
      expect(widget.all(".sa-order-form")).toHaveLength(1);
    });

    it("falls back to every field when the app cannot say what the form needs", async () => {
      // Address changes switched off since the card was shown, or the app unreachable.
      const { labels, field } = await openForm(saved, {
        asks: { ok: false, error: { code: "disabled", status: 403, message: "Not available." } },
      });
      // The order's own country, with the full set of fields; the app checks what is sent.
      expect(field("countryCode").value).toBe("US");
      expect(labels().slice(1)).toEqual([
        "First name (optional)",
        "Last name",
        "Address",
        "Apartment, suite, etc. (optional)",
        "City",
        "State / province",
        "Postal code",
        "Phone",
      ]);
    });
  });

  describe("the return form", () => {
    const returnForm = (overrides: Record<string, unknown> = {}) => ({
      type: "order_action",
      kind: "return",
      order: "#1010",
      token: "signed-grant-for-1010",
      title: "Return items from order #1010",
      lines: [],
      note: "The store reviews your request and replies by email. It is a request, not an approval.",
      confirmLabel: "Request return",
      items: [
        { id: "501", title: "Trail Mug", quantity: 2 },
        { id: "502", title: "Camp Blanket", quantity: 1 },
        { id: "503", title: '<img src=x onerror="window.hacked=1">', quantity: 3 },
      ],
      reasons: [
        { value: "changed_my_mind", label: "Changed my mind" },
        { value: "too_small", label: "Too small" },
        { value: "other", label: "Other" },
      ],
      ...overrides,
    });
    const posts = () =>
      orderMock.mock.calls
        .filter((call) => (call[1] as RequestInit | undefined)?.method === "POST")
        .map((call) => JSON.parse((call[1] as RequestInit).body as string));
    const sent =
      "Your return request for order #1010 has been sent: 2 \u00d7 Trail Mug. It is a request, not an approval.";

    async function showForm(action: Record<string, unknown> = returnForm()) {
      fetchMock.mockImplementation(() => reply("Fill in the form below.", { actions: [action] }));
      orderMock.mockImplementation(() =>
        jsonResponse({ ok: true, step: "return", order: { name: "#1010" }, message: sent }),
      );
      const widget = mountWidget();
      widget.launcher.click();
      widget.send("i want to return order 1010");
      await flush();
      const form = () => widget.root.querySelector<HTMLFormElement>(".sa-return");
      const rows = () => Array.from(form()!.querySelectorAll<HTMLLIElement>(".sa-order-line"));
      const tick = (index: number) => rows()[index].querySelector<HTMLInputElement>(".sa-order-pick")!;
      const stepper = (index: number) => {
        const row = rows()[index];
        const [less, more] = Array.from(row.querySelectorAll<HTMLButtonElement>(".sa-stepper-button"));
        return {
          shown: !row.querySelector<HTMLElement>(".sa-order-edit")!.hidden,
          count: row.querySelector(".sa-stepper-count")!.textContent,
          less,
          more,
        };
      };
      return {
        widget,
        form,
        rows,
        tick,
        stepper,
        reason: () => form()!.querySelector<HTMLSelectElement>("#sa-return-reason")!,
        note: () => form()!.querySelector<HTMLInputElement>("#sa-return-note")!,
        status: () => form()!.querySelector(".sa-order-status")!,
        pick(index: number) {
          tick(index).click();
        },
        choose(value: string) {
          const select = form()!.querySelector<HTMLSelectElement>("#sa-return-reason")!;
          select.value = value;
          select.dispatchEvent(new Event("change"));
        },
        send() {
          form()!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
        },
      };
    }

    it("lists what can be returned, for the shopper to tick, with nothing ticked for them", async () => {
      const shown = await showForm();
      const form = shown.form()!;

      expect(form.querySelector(".sa-order-title")!.textContent).toBe("Return items from order #1010");
      expect(shown.rows().map((row) => row.querySelector(".sa-order-item")!.textContent)).toEqual([
        "Trail Mug",
        "Camp Blanket",
        '<img src=x onerror="window.hacked=1">',
      ]);
      // Whatever the server sends is shown as text, never as markup.
      expect(form.querySelector("img")).toBeNull();
      expect((window as unknown as { hacked?: number }).hacked).toBeUndefined();

      expect([0, 1, 2].map((index) => shown.tick(index).checked)).toEqual([false, false, false]);
      // How many of each there are to return is said before anything is ticked.
      expect(shown.rows().map((row) => row.querySelector<HTMLElement>(".sa-order-quantity")?.textContent ?? null)).toEqual([
        "2 available",
        null,
        "3 available",
      ]);
      expect([0, 1, 2].map((index) => shown.stepper(index).shown)).toEqual([false, false, false]);
      // A tick box is named by the item beside it.
      expect(shown.tick(0).closest("label")!.textContent).toBe("Trail Mug");

      expect(Array.from(shown.reason().options).map((option) => [option.value, option.textContent])).toEqual([
        ["", "Choose a reason\u2026"],
        ["changed_my_mind", "Changed my mind"],
        ["too_small", "Too small"],
        ["other", "Other"],
      ]);
      expect(form.querySelector<HTMLElement>("#sa-return-note")!.closest<HTMLElement>(".sa-field")!.hidden).toBe(true);
      expect(Array.from(form.querySelectorAll("button")).slice(-2).map((button) => button.textContent)).toEqual([
        "Request return",
        "Not now",
      ]);
      // Nothing has been asked of the store yet.
      expect(posts()).toEqual([]);
    });

    it("lets the shopper set how many of an item, up to what can be returned", async () => {
      const shown = await showForm();
      shown.pick(0);
      expect(shown.stepper(0)).toMatchObject({ shown: true, count: "1" });
      expect(shown.stepper(0).less.disabled).toBe(true);
      // Once ticked, the stepper says how many there are instead.
      expect(shown.rows()[0].querySelector<HTMLElement>(".sa-order-quantity")!.hidden).toBe(true);
      expect(shown.rows()[0].querySelector(".sa-order-limit")!.textContent).toBe("of 2");

      shown.stepper(0).more.click();
      expect(shown.stepper(0).count).toBe("2");
      // No more than can go back.
      expect(shown.stepper(0).more.disabled).toBe(true);
      shown.stepper(0).more.click();
      expect(shown.stepper(0).count).toBe("2");
      shown.stepper(0).less.click();
      expect(shown.stepper(0).count).toBe("1");

      // One of something has no quantity to set.
      shown.pick(1);
      expect(shown.stepper(1).shown).toBe(false);
      // Unticked again, its stepper goes away.
      shown.pick(0);
      expect(shown.stepper(0).shown).toBe(false);
    });

    it("sends exactly what was ticked, how many and why, with the grant, and only when the button is pressed", async () => {
      const shown = await showForm();
      shown.pick(0);
      shown.stepper(0).more.click();
      shown.pick(2);
      shown.choose("too_small");
      expect(posts()).toEqual([]);

      shown.send();
      await flush();

      expect(posts()).toEqual([
        {
          step: "return",
          token: "signed-grant-for-1010",
          items: [
            { id: "501", quantity: 2 },
            { id: "503", quantity: 1 },
          ],
          reason: "too_small",
        },
      ]);
      // The form goes, and the store's answer stands in the chat.
      expect(shown.form()).toBeNull();
      expect(shown.widget.all(".sa-notice").at(-1)!.textContent).toBe(sent);
      // Not a message to the assistant.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("says what is missing, in words, instead of sending half a request", async () => {
      const shown = await showForm();
      shown.send();
      expect(shown.status().textContent).toBe("Tick at least one item to return.");
      expect(shown.status().getAttribute("role")).toBe("alert");

      shown.pick(1);
      shown.send();
      expect(shown.status().textContent).toBe("Choose a reason for the return.");

      // "Other" asks for the shopper's own words, and sends them.
      shown.choose("other");
      expect(shown.note().closest<HTMLElement>(".sa-field")!.hidden).toBe(false);
      shown.send();
      expect(shown.status().textContent).toBe("Tell us the reason in a few words.");
      expect(posts()).toEqual([]);

      shown.note().value = "  It came after the trip  ";
      shown.send();
      await flush();
      expect(posts()).toEqual([
        {
          step: "return",
          token: "signed-grant-for-1010",
          items: [{ id: "502", quantity: 1 }],
          reason: "other",
          note: "It came after the trip",
        },
      ]);
    });

    it("ticks the only item there is, and leaves the rest to the shopper", async () => {
      const shown = await showForm(returnForm({ items: [{ id: "501", title: "Trail Mug", quantity: 2 }] }));
      expect(shown.tick(0).checked).toBe(true);
      // One of the two, until they say otherwise.
      expect(shown.stepper(0)).toMatchObject({ shown: true, count: "1" });
      expect(shown.reason().value).toBe("");
    });

    it("shows the store's answer when the request is refused, and stays for another try where one can work", async () => {
      const shown = await showForm();
      orderMock.mockImplementation(() =>
        jsonResponse(
          { ok: false, error: { code: "order_failed", message: "The store's system did not accept the return request." } },
          502,
        ),
      );
      shown.pick(0);
      shown.choose("changed_my_mind");
      shown.send();
      await flush();

      expect(shown.form()).not.toBeNull();
      expect(shown.status().textContent).toBe("The store's system did not accept the return request.");
      const [send] = Array.from(shown.form()!.querySelectorAll<HTMLButtonElement>("button")).slice(-2);
      expect(send.disabled).toBe(false);

      // A form that has expired, or whose order has changed, cannot be sent again.
      orderMock.mockImplementation(() =>
        jsonResponse({ ok: false, error: { code: "unavailable", message: "What can be returned has changed." } }, 409),
      );
      shown.send();
      await flush();
      expect(shown.status().textContent).toBe("What can be returned has changed.");
      expect(send.disabled).toBe(true);
    });

    it("goes away when the shopper says not now, and sends nothing", async () => {
      const shown = await showForm();
      shown.pick(0);
      const dismiss = Array.from(shown.form()!.querySelectorAll<HTMLButtonElement>("button")).at(-1)!;
      dismiss.click();
      expect(shown.form()).toBeNull();
      expect(posts()).toEqual([]);
    });

    it("draws nothing for a form with nothing to return, or with ids it cannot send back", async () => {
      expect((await showForm(returnForm({ items: [] }))).form()).toBeNull();
      expect((await showForm(returnForm({ reasons: [] }))).form()).toBeNull();
      const odd = await showForm(
        returnForm({
          items: [
            { id: "gid://shopify/FulfillmentLineItem/501", title: "Trail Mug", quantity: 2 },
            { id: "502", title: "Camp Blanket", quantity: 0 },
            { id: "503", title: "Camp Kettle", quantity: 1 },
          ],
        }),
      );
      expect(odd.rows().map((row) => row.querySelector(".sa-order-item")!.textContent)).toEqual(["Camp Kettle"]);
    });
  });

  describe("changes to an existing order", () => {
    const cancelCard = (overrides: Record<string, unknown> = {}) => ({
      type: "order_action",
      kind: "cancel",
      order: "#1005",
      token: "signed-grant-for-1005",
      title: "Cancel order #1005?",
      lines: ["2 \u00d7 Trail Mug", '<img src=x onerror="window.hacked=1">'],
      note: "Nothing has been charged for this order. Cancelling it cannot be undone.",
      confirmLabel: "Cancel order",
      ...overrides,
    });
    const orderPosts = () =>
      orderMock.mock.calls
        .filter((call) => (call[1] as RequestInit | undefined)?.method === "POST")
        .map((call) => JSON.parse((call[1] as RequestInit).body as string));

    async function showCard(action: Record<string, unknown>) {
      fetchMock.mockImplementation(() => reply("Press the button to confirm.", { actions: [action] }));
      const widget = mountWidget();
      widget.launcher.click();
      widget.send("cancel my order 1005");
      await flush();
      const buttons = () =>
        Array.from(widget.root.querySelectorAll<HTMLButtonElement>(".sa-action button"));
      return { widget, buttons };
    }

    it("after a cancellation made to change the address, puts the same items in the cart and shows them for checkout", async () => {
      const { adds } = liveCart({ 101: ["Trail Mug", 1800], 103: ["Camp Blanket", 8900] }, () =>
        reply("Press the button to order again with the new address.", {
          actions: [
            cancelCard({
              title: "Order again with a new address?",
              confirmLabel: "Cancel and order again",
              note: "Delivery is priced by the address, so order #1005 is cancelled and its items go into your cart to order again.",
            }),
          ],
        }),
      );
      orderMock.mockImplementation(() =>
        jsonResponse({
          ok: true,
          step: "cancel",
          order: { name: "#1005" },
          message: "Order #1005 is cancelled. Nothing had been charged for it.",
          reorder: {
            items: [
              { variantId: "101", quantity: 2, title: "Trail Mug" },
              { variantId: "103", quantity: 1, title: "Camp Blanket" },
              // Not something a cart can take: left out, not sent.
              { variantId: "<script>", quantity: 1, title: "x" },
            ],
            note: "Here are the same items to order again. You give the new address at the checkout, where delivery is priced for it.",
          },
        }),
      );
      const widget = mountWidget();
      widget.launcher.click();
      widget.send("send order 1005 to another address");
      await flush();
      const confirm = Array.from(widget.root.querySelectorAll<HTMLButtonElement>(".sa-action button")).find(
        (button) => button.textContent === "Cancel and order again",
      )!;
      // Nothing is added before the button is pressed.
      expect(adds).toEqual([]);

      confirm.click();
      await flush();
      await flush();

      expect(orderPosts()).toEqual([{ step: "cancel", token: "signed-grant-for-1005" }]);
      expect(widget.all(".sa-notice").map((notice) => notice.textContent)).toEqual([
        "Order #1005 is cancelled. Nothing had been charged for it.",
        "Here are the same items to order again. You give the new address at the checkout, where delivery is priced for it.",
      ]);
      // The same items, in the storefront cart, and the order summary to check out from.
      expect(adds).toEqual([
        [
          { id: 101, quantity: 2 },
          { id: 103, quantity: 1 },
        ],
      ]);
      expect(widget.all(".sa-order")).toHaveLength(1);
      expect(widget.$(".sa-order").textContent).toContain("Trail Mug");
      expect(widget.$(".sa-order").textContent).toContain("Go to checkout");
    });

    it("adds nothing to the cart after an ordinary cancellation", async () => {
      const { adds } = liveCart({ 101: ["Trail Mug", 1800] }, () => reply("Press the button.", { actions: [cancelCard()] }));
      orderMock.mockImplementation(() =>
        jsonResponse({ ok: true, step: "cancel", order: { name: "#1005" }, message: "Order #1005 is cancelled." }),
      );
      const widget = mountWidget();
      widget.launcher.click();
      widget.send("cancel my order 1005");
      await flush();
      Array.from(widget.root.querySelectorAll<HTMLButtonElement>(".sa-action button"))[0].click();
      await flush();

      expect(adds).toEqual([]);
      expect(widget.root.querySelector(".sa-order")).toBeNull();
    });

    it("shows a card and changes nothing until the shopper presses its button", async () => {
      orderMock.mockImplementation(() =>
        jsonResponse({ ok: true, step: "cancel", order: { name: "#1005" }, message: "Order #1005 is cancelled." }),
      );
      const { widget, buttons } = await showCard(cancelCard());

      const card = widget.$(".sa-action");
      expect(card.querySelector(".sa-order-title")!.textContent).toBe("Cancel order #1005?");
      expect(Array.from(card.querySelectorAll("li")).map((line) => line.textContent)).toEqual([
        "2 \u00d7 Trail Mug",
        '<img src=x onerror="window.hacked=1">',
      ]);
      // Whatever the server sends is shown as text, never as markup.
      expect(card.querySelector("img")).toBeNull();
      expect(buttons().map((button) => button.textContent)).toEqual(["Cancel order", "Keep my order"]);
      // Showing the card asked the store for nothing.
      expect(orderPosts()).toEqual([]);

      buttons()[0].click();
      await flush();

      expect(orderPosts()).toEqual([{ step: "cancel", token: "signed-grant-for-1005" }]);
      expect(widget.root.querySelector(".sa-action")).toBeNull();
      const notice = widget.all(".sa-notice").at(-1)!;
      expect(notice.textContent).toBe("Order #1005 is cancelled.");
      expect(notice.classList.contains("sa-notice-success")).toBe(true);

      // The confirmation is kept for the next page; the grant is not.
      const stored = JSON.stringify({ ...window.localStorage });
      expect(stored).toContain("Order #1005 is cancelled.");
      expect(stored).not.toContain("signed-grant-for-1005");
    });

    it("does nothing when the shopper keeps the order", async () => {
      const { widget, buttons } = await showCard(cancelCard());
      buttons()[1].click();
      expect(widget.root.querySelector(".sa-action")).toBeNull();
      expect(orderPosts()).toEqual([]);
    });

    it("shows the store's reason when it is too late, and does not offer a second try", async () => {
      orderMock.mockImplementation(() =>
        jsonResponse({
          ok: false,
          error: {
            code: "unavailable",
            status: 409,
            message: "Order #1005 is already being prepared or has shipped, so it can no longer be cancelled or changed here.",
          },
        }),
      );
      const { widget, buttons } = await showCard(cancelCard());
      buttons()[0].click();
      await flush();

      expect(widget.$(".sa-action .sa-order-status-error").textContent).toMatch(/already being prepared/);
      expect(buttons()[0].disabled).toBe(true);
      expect(buttons()[1].disabled).toBe(false);
      expect(widget.all(".sa-notice")).toHaveLength(0);
    });

    it("ignores a card that is not well formed", async () => {
      const { widget } = await showCard(cancelCard({ kind: "refund_everything" }));
      expect(widget.root.querySelector(".sa-action")).toBeNull();
      const noToken = await showCard(cancelCard({ token: undefined }));
      expect(noToken.widget.root.querySelector(".sa-action")).toBeNull();
    });

    it("takes a new address in a form and sends it with the grant", async () => {
      orderMock.mockImplementation((_url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? jsonResponse({
              ok: true,
              step: "address",
              order: { name: "#1005" },
              message: "The delivery address for order #1005 is updated.",
            })
          : jsonResponse({
              ok: true,
              countries: [
                { code: "CA", name: "Canada" },
                { code: "US", name: "United States" },
              ],
            }),
      );
      const { widget, buttons } = await showCard(
        cancelCard({
          kind: "address",
          title: "Change the delivery address for order #1005",
          lines: [],
          confirmLabel: "Enter new address",
          countryCode: "US",
        }),
      );
      buttons()[0].click();
      await flush();

      const form = widget.$<HTMLFormElement>(".sa-order-form");
      expect(form.querySelector(".sa-order-title")!.textContent).toBe("New delivery address");
      // No email, and no choice of country: the order stays where it is going.
      expect(form.querySelector('[name="email"]')).toBeNull();
      const country = form.querySelector<HTMLSelectElement>('[name="countryCode"]')!;
      expect(Array.from(country.options).map((option) => option.value)).toEqual(["US"]);
      expect(country.parentElement!.hidden).toBe(true);

      const values: Record<string, string> = {
        firstName: "Ada",
        lastName: "Lovelace",
        address1: "350 Fifth Avenue",
        city: "New York",
        province: "NY",
        zip: "10118",
        phone: "+1 202 555 0143",
      };
      for (const [name, value] of Object.entries(values)) {
        form.querySelector<HTMLInputElement>(`[name="${name}"]`)!.value = value;
      }
      form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
      await flush();

      expect(orderPosts()).toEqual([
        {
          step: "address",
          token: "signed-grant-for-1005",
          contact: { firstName: "Ada", lastName: "Lovelace", phone: "+1 202 555 0143", email: "" },
          address: {
            company: "",
            address1: "350 Fifth Avenue",
            address2: "",
            city: "New York",
            province: "NY",
            zip: "10118",
            countryCode: "US",
          },
        },
      ]);
      expect(widget.root.querySelector(".sa-order-form")).toBeNull();
      expect(widget.root.querySelector(".sa-action")).toBeNull();
      expect(widget.all(".sa-notice").at(-1)!.textContent).toBe(
        "The delivery address for order #1005 is updated.",
      );
      // The address itself is kept nowhere in the browser.
      const stored = JSON.stringify({ ...window.localStorage }) + JSON.stringify({ ...window.sessionStorage });
      expect(stored).not.toMatch(/Lovelace|Fifth Avenue|10118/);
    });
  });

  it("tells the shopper when the cart rejects an item", async () => {
    fetchMock.mockImplementation((url: string) =>
      url === "/cart/add.js"
        ? jsonResponse({ status: 422, description: "All 3 Trail Mug are in your cart." }, 422)
        : reply("Adding.", { actions: [{ type: "add_to_cart", variantId: "101", quantity: 1 }] }),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("add it");
    await flush();

    expect(widget.$(".sa-notice-error").textContent).toBe("All 3 Trail Mug are in your cart.");
  });

  it("shows the server's error message and retries without repeating the question", async () => {
    fetchMock
      .mockImplementationOnce(() =>
        jsonResponse({ error: { code: "rate_limited", message: "Please wait a moment." } }, 429),
      )
      .mockImplementationOnce(() => reply("Here you go."));
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("best sellers?");
    await flush();

    const notice = widget.$(".sa-notice-error");
    expect(notice.textContent).toContain("Please wait a moment.");

    widget.$<HTMLButtonElement>(".sa-retry").click();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(lastBody(fetchMock).message).toBe("best sellers?");
    // Sent again under the same name, so the app can tell it is the same message and answer it once.
    expect(lastBody(fetchMock, 0).sendId).toMatch(/^[a-f0-9]{32}$/);
    expect(lastBody(fetchMock).sendId).toBe(lastBody(fetchMock, 0).sendId);
    expect(widget.root.querySelector(".sa-notice-error")).toBeNull();
    expect(widget.bubbles()).toEqual([
      "Welcome! Ask me anything.",
      "best sellers?",
      "Here you go.",
    ]);
  });

  it("recovers from a network failure", async () => {
    fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError("Failed to fetch")));
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("hello");
    await flush();

    expect(widget.$(".sa-notice-error").textContent).toContain("Couldn't reach the assistant");
    expect(widget.$<HTMLButtonElement>(".sa-send").disabled).toBe(false);
    expect(widget.root.querySelector(".sa-typing")).toBeNull();
  });

  it("ignores a second send while a reply is pending", async () => {
    let release: (value: Response) => void = () => {};
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (release = resolve)),
    );
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("first");
    widget.send("second");
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(widget.root.querySelector(".sa-typing")).not.toBeNull();
    expect(widget.$<HTMLButtonElement>(".sa-send").disabled).toBe(true);

    release(await reply("Done."));
    await flush();
    expect(widget.root.querySelector(".sa-typing")).toBeNull();
  });

  it("restores the conversation on the next page and continues it", async () => {
    const first = mountWidget();
    first.launcher.click();
    first.send("Do you have mugs?");
    await flush();
    const visitorId = lastBody(fetchMock).visitorId;

    // Simulate navigating to another storefront page.
    const second = mountWidget();
    expect(second.bubbles()).toEqual(["Welcome! Ask me anything.", "Do you have mugs?", "Hello!"]);
    expect(second.all(".sa-chip")).toHaveLength(0);

    second.launcher.click();
    second.send("and kettles?");
    await flush();

    expect(lastBody(fetchMock)).toMatchObject({
      conversationId: "conv12345678",
      visitorId,
      message: "and kettles?",
    });
  });

  it("starts a new chat from the reset button", async () => {
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("hello");
    await flush();

    widget.$<HTMLButtonElement>('[aria-label="Start a new chat"]').click();

    expect(widget.bubbles()).toEqual(["Welcome! Ask me anything."]);
    expect(widget.all(".sa-chip")).toHaveLength(1);
    widget.send("again");
    await flush();
    expect(lastBody(fetchMock).conversationId).toBeNull();
  });

  it("closes with Escape and returns focus to the launcher", async () => {
    const widget = mountWidget();
    await flush();
    widget.launcher.click();

    widget.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    expect(widget.panel.hidden).toBe(true);
    expect(widget.launcher.getAttribute("aria-expanded")).toBe("false");
    expect(widget.root.activeElement).toBe(widget.launcher);
  });

  it("uses the name and welcome message set in the app", async () => {
    configMock.mockImplementation(() =>
      appConfig({ title: "Ava", greeting: "Hi, I'm Ava! <b>Ask</b> me anything." }),
    );
    const widget = mountWidget();

    // Theme editor values show first, so nothing waits on the network.
    expect(widget.$(".sa-title").textContent).toBe("Shop helper");
    await flush();

    expect(configMock.mock.calls[0][0]).toBe("/apps/shopi-assist/chat");
    expect(widget.$(".sa-title").textContent).toBe("Ava");
    expect(widget.panel.getAttribute("aria-label")).toBe("Ava");
    expect(widget.launcher.getAttribute("aria-label")).toBe("Open chat: Ava");
    // Rendered as text, never as markup.
    expect(widget.bubbles()).toEqual(["Hi, I'm Ava! <b>Ask</b> me anything."]);
    expect(widget.root.querySelector(".sa-bubble b")).toBeNull();

    // The next page applies the cached values immediately.
    configMock.mockImplementation(() => new Promise(() => {}));
    const nextPage = mountWidget();
    expect(nextPage.$(".sa-title").textContent).toBe("Ava");
  });

  it("is called Ava and welcomes shoppers before the app has said anything", () => {
    configMock.mockImplementation(() => new Promise(() => {}));
    // As the theme block mounts it: the name and welcome are not theme settings.
    const widget = mountWidget({ title: "", greeting: "" });

    expect(widget.$(".sa-title").textContent).toBe("Ava");
    widget.launcher.click();
    expect(widget.bubbles()).toEqual(["Hi there! 👋 Welcome! How can I help you today?"]);
  });

  it("keeps what it started with when the app has none or cannot be reached", async () => {
    configMock.mockImplementation(() => Promise.reject(new TypeError("offline")));
    const widget = mountWidget();
    await flush();

    expect(widget.$(".sa-title").textContent).toBe("Shop helper");
    expect(widget.bubbles()).toEqual(["Welcome! Ask me anything."]);
    expect(widget.$(".sa").hidden).toBe(false);
  });

  it("hides itself when the merchant has paused chat", async () => {
    configMock.mockImplementation(() => appConfig({ enabled: false }));
    const widget = mountWidget({ stylesheet: "https://cdn.example/shopi-assist.css" });
    await flush();

    // Still hidden once the stylesheet arrives.
    widget.root.querySelector("link")!.dispatchEvent(new Event("load"));
    expect(widget.$(".sa").hidden).toBe(true);
  });

  it("stays visible in themes that hide empty divs (Dawn's div:empty rule)", () => {
    const style = document.createElement("style");
    style.textContent = "div:empty { display: none; }";
    document.head.appendChild(style);
    try {
      const widget = mountWidget();
      // The host has no light-DOM children, so the theme rule matches it...
      expect(widget.host.matches("div:empty")).toBe(true);
      // ...and only an !important inline style keeps it rendered.
      expect(widget.host.style.getPropertyValue("display")).toBe("block");
      expect(widget.host.style.getPropertyPriority("display")).toBe("important");
      expect(getComputedStyle(widget.host).display).toBe("block");
    } finally {
      style.remove();
    }
  });

  it("is stamped with the fingerprint of its current script and stylesheet", async () => {
    // The Liquid block adds this fingerprint to both asset URLs, which is what
    // makes a browser drop an older cached widget. If this fails, the assets
    // changed without the stamp: run `npm run widget:stamp`.
    const { createHash } = await import("node:crypto");
    const root = join(process.cwd(), "extensions/chat-widget");
    const hash = createHash("sha256");
    for (const file of ["assets/shopi-assist.js", "assets/shopi-assist.css"]) {
      hash.update(readFileSync(join(root, file)));
    }
    const block = readFileSync(join(root, "blocks/shopi-assist-chat.liquid"), "utf8");

    expect(block).toContain(`assign shopi_assist_build = '${hash.digest("hex").slice(0, 12)}'`);
    // Both URLs carry it.
    expect(block).toContain("shopi_assist_css | append: shopi_assist_stamp");
    expect(block).toContain("shopi_assist_js | append: shopi_assist_stamp");
  });

  it("never writes HTML strings into the page", () => {
    const code = WIDGET_SOURCE.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(code).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(code).not.toMatch(/\beval\(|new Function\(/);
  });

  it("survives blocked storage and does not mount twice", () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });

    const widget = mountWidget();
    widget.launcher.click();
    expect(widget.panel.hidden).toBe(false);

    const api = (window as unknown as { ShopiAssist: { mount: (host: Element) => unknown } }).ShopiAssist;
    expect(api.mount(widget.host)).toBeNull();
    expect(widget.root.querySelectorAll(".sa-launcher")).toHaveLength(1);

    getItem.mockRestore();
    setItem.mockRestore();
  });
});

describe("a person at the store writing in the chat", () => {
  const staffSays = (...messages: Array<{ id: string; text: string; at?: string }>) =>
    jsonResponse({
      ok: true,
      human: true,
      messages: messages.map((message, index) => ({ at: `2026-12-08T12:00:0${index + 1}.000Z`, ...message })),
    });
  /** A widget with a chat under way, the panel open. */
  const chatting = async () => {
    const widget = mountWidget();
    widget.launcher.click();
    widget.send("Do you have mugs?");
    await flush();
    return widget;
  };
  /** What is said after the chat's own first exchange: there, what a person at the store wrote. */
  const staffRows = (widget: ReturnType<typeof mountWidget>) => widget.bubbles().slice(3);
  /** Every reply's row as it is drawn, less its words: the assistant's and a person's have to be the same. */
  const drawn = (widget: ReturnType<typeof mountWidget>) =>
    widget.all(".sa-row-assistant").map((row) => {
      const copy = row.cloneNode(true) as HTMLElement;
      copy.querySelector(".sa-bubble")!.textContent = "";
      return copy.outerHTML;
    });
  const notices = (widget: ReturnType<typeof mountWidget>) => widget.all(".sa-notice").map((notice) => notice.textContent);

  it("asks about the shopper's own chat, and about nothing while there is none", async () => {
    const fresh = mountWidget();
    fresh.launcher.click();
    await flush();
    expect(staffMock).not.toHaveBeenCalled();

    fresh.send("Do you have mugs?");
    await flush();
    // On the next page the chat is still theirs: asked about as the page is drawn.
    mountWidget();
    await flush();
    expect(staffMock).toHaveBeenCalledTimes(1);
    const [url, init] = staffMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/apps/shopi-assist/messages");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(JSON.parse(init.body as string)).toEqual({
      visitorId: lastBody(fetchMock).visitorId,
      conversationId: "conv12345678",
      after: null,
    });
  });

  it("shows what they wrote as a reply like any other, with no sign of who wrote it, and never as markup", async () => {
    await chatting();
    staffMock.mockImplementation(() =>
      staffSays(
        { id: "s1", text: "Hi, Sam here. <img src=x onerror=alert(1)>" },
        { id: "s2", text: "See [our page](https://shop.example/pages/help) or javascript:alert(1)" },
      ),
    );
    const widget = mountWidget();
    widget.launcher.click();
    await flush();

    expect(staffRows(widget)).toEqual([
      "Hi, Sam here. <img src=x onerror=alert(1)>",
      expect.stringContaining("our page"),
    ]);
    // The shopper is not told whether a reply is the assistant's or a person's:
    // no line saying somebody joined, no name, and the same row for both.
    expect(notices(widget)).toEqual([]);
    expect(new Set(drawn(widget)).size).toBe(1);
    expect(drawn(widget)).toHaveLength(4);
    expect(widget.root.textContent).not.toMatch(/team|member|joined|staff|human|person/i);
    expect(widget.input.placeholder).toBe("Ask a question…");
    expect(widget.root.querySelector("img")).toBeNull();
    const links = widget.all(".sa-row-assistant a").map((link) => link.getAttribute("href"));
    expect(links).toEqual(["https://shop.example/pages/help"]);

    // Asked again, it names the newest it has, and what it is given twice is drawn once.
    widget.launcher.click();
    widget.launcher.click();
    await flush();
    expect(lastBody(staffMock).after).toBe("2026-12-08T12:00:02.000Z");
    expect(staffRows(widget)).toHaveLength(2);

    // On the next page they are still there, in their place in the chat.
    staffMock.mockImplementation(() => jsonResponse({ ok: true, human: true, messages: [] }));
    const next = mountWidget();
    await flush();
    expect(staffRows(next)).toHaveLength(2);
    expect(next.bubbles().slice(0, 3)).toEqual(["Welcome! Ask me anything.", "Do you have mugs?", "Hello!"]);
  });

  it("draws no reply of the assistant's once a person has joined, and asks at once for theirs", async () => {
    const widget = await chatting();
    const asked = staffMock.mock.calls.length;
    fetchMock.mockImplementation(() => reply("", { human: true }));
    staffMock.mockImplementation(() => staffSays({ id: "s1", text: "Sam here, one moment." }));

    widget.send("is anyone there?");
    await flush();

    expect(widget.bubbles()).toEqual([
      "Welcome! Ask me anything.",
      "Do you have mugs?",
      "Hello!",
      "is anyone there?",
      "Sam here, one moment.",
    ]);
    // Nothing says that it is a person answering now.
    expect(notices(widget)).toEqual([]);
    expect(widget.input.placeholder).toBe("Ask a question…");
    expect(staffMock.mock.calls.length).toBe(asked + 1);
    // Nothing went wrong: no error, no "Try again".
    expect(widget.all(".sa-retry")).toHaveLength(0);
    expect(widget.all(".sa-typing")).toHaveLength(0);
  });

  it("marks the chat's button while their message waits to be read", async () => {
    await chatting();
    staffMock.mockImplementation(() => staffSays({ id: "s1", text: "Hi, Sam here." }));
    const widget = mountWidget();
    await flush();

    expect(widget.panel.hidden).toBe(true);
    expect(widget.launcher.classList.contains("sa-unread")).toBe(true);
    expect(widget.launcher.getAttribute("aria-label")).toBe("Open chat: Shop helper (new message)");

    widget.launcher.click();
    expect(widget.launcher.classList.contains("sa-unread")).toBe(false);
    widget.launcher.click();
    expect(widget.launcher.getAttribute("aria-label")).toBe("Open chat: Shop helper");
  });

  it("starts the next chat with nobody in it", async () => {
    const widget = await chatting();
    fetchMock.mockImplementation(() => reply("", { human: true }));
    staffMock.mockImplementation(() => staffSays({ id: "s1", text: "Hi, Sam here." }));
    widget.send("hello?");
    await flush();
    expect(widget.bubbles().at(-1)).toBe("Hi, Sam here.");

    widget.$<HTMLButtonElement>('[aria-label="Start a new chat"]').click();
    expect(widget.bubbles()).toEqual(["Welcome! Ask me anything."]);
    expect(widget.input.placeholder).toBe("Ask a question…");
    fetchMock.mockImplementation(() => reply("Hello again!", { conversationId: "conv87654321" }));
    staffMock.mockImplementation(() => jsonResponse({ ok: true, human: false, messages: [] }));
    widget.send("a new question");
    await flush();
    expect(widget.bubbles()).toEqual(["Welcome! Ask me anything.", "a new question", "Hello again!"]);
    expect(notices(widget)).toEqual([]);

    widget.launcher.click();
    widget.launcher.click();
    await flush();
    expect(lastBody(staffMock)).toMatchObject({ conversationId: "conv87654321", after: null });
  });

  it("takes nothing meant for a chat the shopper has left, and nothing from an answer it cannot read", async () => {
    const widget = await chatting();
    let answer: (response: Response) => void = () => {};
    staffMock.mockImplementation(() => new Promise<Response>((resolve) => (answer = resolve)));
    widget.launcher.click();
    widget.launcher.click();
    await flush();
    widget.$<HTMLButtonElement>('[aria-label="Start a new chat"]').click();
    answer(await staffSays({ id: "s1", text: "For the chat before." }));
    await flush();
    expect(widget.bubbles()).toEqual(["Welcome! Ask me anything."]);

    const again = await chatting();
    for (const broken of [
      () => jsonResponse({ ok: false, human: true, messages: [{ id: "s1", text: "no" }] }),
      () => jsonResponse({ error: { code: "rate_limited" } }, 429),
      () => jsonResponse({ ok: true, human: false, messages: [{ id: 7, text: "no" }, { id: "s2" }, { id: "s3", text: "  " }, null] }),
      () => Promise.reject(new Error("offline")),
    ]) {
      staffMock.mockImplementation(broken);
      again.launcher.click();
      again.launcher.click();
      await flush();
    }
    expect(staffRows(again)).toEqual([]);
  });

  it("asks every few seconds while a chat is under way, sooner once somebody has joined, and never from a page nobody looks at", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "visibilityState", "get");
    try {
      const widget = mountWidget();
      widget.launcher.click();
      widget.send("Do you have mugs?");
      await vi.advanceTimersByTimeAsync(50);
      expect(widget.bubbles().at(-1)).toBe("Hello!");
      const asked = () => staffMock.mock.calls.length;
      expect(asked()).toBe(0);

      // Open: every eight seconds.
      await vi.advanceTimersByTimeAsync(7900);
      expect(asked()).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(asked()).toBe(1);
      await vi.advanceTimersByTimeAsync(8000);
      expect(asked()).toBe(2);

      // Closed: every thirty.
      widget.launcher.click();
      await vi.advanceTimersByTimeAsync(8100);
      expect(asked()).toBe(3);
      await vi.advanceTimersByTimeAsync(29000);
      expect(asked()).toBe(3);
      await vi.advanceTimersByTimeAsync(1100);
      expect(asked()).toBe(4);

      // Somebody joined: every fifteen closed, every four open.
      staffMock.mockImplementation(() => staffSays({ id: "s1", text: "Hi, Sam here." }));
      await vi.advanceTimersByTimeAsync(30000);
      expect(asked()).toBe(5);
      await vi.advanceTimersByTimeAsync(15000);
      expect(asked()).toBe(6);
      widget.launcher.click();
      await vi.advanceTimersByTimeAsync(10);
      const open = asked();
      await vi.advanceTimersByTimeAsync(4000);
      expect(asked()).toBe(open + 1);

      // A page in a tab nobody is looking at asks nothing, and asks as it is looked at again.
      hidden.mockReturnValue("hidden");
      await vi.advanceTimersByTimeAsync(60000);
      expect(asked()).toBe(open + 2 - 1);
      hidden.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(10);
      expect(asked()).toBe(open + 2);

      // Taken off the page: nothing more.
      document.body.replaceChildren();
      await vi.advanceTimersByTimeAsync(60000);
      expect(asked()).toBe(open + 2);
    } finally {
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stops asking about a chat that has gone quiet with nobody in it", async () => {
    vi.useFakeTimers();
    try {
      const widget = mountWidget();
      widget.launcher.click();
      widget.send("Do you have mugs?");
      await vi.advanceTimersByTimeAsync(50);
      await vi.advanceTimersByTimeAsync(29 * 60 * 1000);
      const asked = staffMock.mock.calls.length;
      expect(asked).toBeGreaterThan(100);
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      // The minute that was left of its half hour, and no more.
      expect(staffMock.mock.calls.length).toBeLessThanOrEqual(asked + 10);
      const quiet = staffMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(staffMock.mock.calls.length).toBe(quiet);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("listening instead of asking", () => {
    // The merchant wanted the asking every few seconds gone. An answer to that asking brings a way
    // to listen; while the widget listens it is told when a person writes, and asks on no timer.
    class Ears {
      static made: Ears[] = [];
      readyState = 0;
      closed = false;
      beats: ReturnType<typeof setInterval> | null = null;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      heard: Record<string, Array<() => void>> = {};
      constructor(public url: string) {
        Ears.made.push(this);
      }
      addEventListener(name: string, listener: () => void) {
        (this.heard[name] ??= []).push(listener);
      }
      close() {
        this.closed = true;
        this.readyState = 2;
        if (this.beats) clearInterval(this.beats);
      }
      /** The connection is open, but nothing has come down it. */
      open() {
        this.readyState = 1;
        this.onopen?.();
      }
      /** The connection comes up: the app's beat is heard at once, and every twenty seconds after. */
      up() {
        this.open();
        this.say("beat");
        if (this.beats) clearInterval(this.beats);
        this.beats = setInterval(() => this.say("beat"), 20000);
      }
      /** The app says a person wrote. */
      say(name = "staff") {
        for (const listener of this.heard[name] ?? []) listener();
      }
      /** The connection drops: `forGood` when the browser will not try again. */
      drop(forGood = false) {
        if (this.beats) clearInterval(this.beats);
        this.readyState = forGood ? 2 : 0;
        this.onerror?.();
      }
    }
    const LIVE = { url: "https://app.example/live/chat", ticket: "abcdefghijklmnopqrstuvwxyz.0123456789ABCDEF_-" };
    const withLive = (body: Record<string, unknown> = {}, live: unknown = LIVE) =>
      jsonResponse({ ok: true, human: false, messages: [], live, ...body });
    const asked = () => staffMock.mock.calls.length;

    beforeEach(() => {
      Ears.made = [];
      vi.stubGlobal("EventSource", Ears);
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    /** A chat under way, with the first asking answered by a way to listen. */
    const listening = async () => {
      staffMock.mockImplementation(() => withLive());
      const widget = mountWidget();
      widget.launcher.click();
      widget.send("Do you have mugs?");
      await vi.advanceTimersByTimeAsync(50);
      await vi.advanceTimersByTimeAsync(8000);
      return widget;
    };

    it("opens one connection with the ticket it was given, and then asks on no timer", async () => {
      await listening();
      expect(asked()).toBe(1);
      expect(Ears.made).toHaveLength(1);
      expect(Ears.made[0].url).toBe(`${LIVE.url}?t=${encodeURIComponent(LIVE.ticket)}`);

      // Until the connection is up, the asking goes on as before.
      await vi.advanceTimersByTimeAsync(8000);
      expect(asked()).toBe(2);
      expect(Ears.made).toHaveLength(1);

      // Up: asked once, for what may have been written meanwhile, and then not again.
      Ears.made[0].up();
      await vi.advanceTimersByTimeAsync(10);
      expect(asked()).toBe(3);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(asked()).toBe(3);
      expect(Ears.made).toHaveLength(1);
    });

    it("goes on asking while the connection is open but nothing is heard on it, and gives up listening after two such", async () => {
      // Something between the app and the page can hold such a connection back until it ends.
      await listening();
      Ears.made[0].open();
      await vi.advanceTimersByTimeAsync(8000);
      expect(asked()).toBe(2);
      // Nothing heard in fifteen seconds: put down. The next answer brings a way to listen again.
      await vi.advanceTimersByTimeAsync(8000);
      expect(Ears.made[0].closed).toBe(true);
      await vi.advanceTimersByTimeAsync(8000);
      expect(Ears.made).toHaveLength(2);
      Ears.made[1].open();
      await vi.advanceTimersByTimeAsync(16000);
      expect(Ears.made[1].closed).toBe(true);
      // Twice running: this page asks from now on, as it did before.
      const before = asked();
      await vi.advanceTimersByTimeAsync(80000);
      expect(Ears.made).toHaveLength(2);
      expect(asked()).toBeGreaterThanOrEqual(before + 9);
    });

    it("asks once more when it is told of a message while an earlier ask is still on its way", async () => {
      const widget = await listening();
      Ears.made[0].up();
      await vi.advanceTimersByTimeAsync(10);
      const before = asked();
      // The first ask is slow, and answers with nothing; the message is written while it is out.
      let answer: (response: Response) => void = () => {};
      staffMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
      Ears.made[0].say();
      await vi.advanceTimersByTimeAsync(10);
      expect(asked()).toBe(before + 1);
      staffMock.mockImplementation(() =>
        withLive({ human: true, messages: [{ id: "s1", text: "Hi, Sam here.", at: "2026-12-08T12:00:01.000Z" }] }),
      );
      Ears.made[0].say();
      await vi.advanceTimersByTimeAsync(10);
      expect(asked()).toBe(before + 1);
      answer(await withLive());
      await vi.advanceTimersByTimeAsync(10);
      // Asked again at once, not at the next thing said on the connection.
      expect(asked()).toBe(before + 2);
      expect(widget.bubbles().at(-1)).toBe("Hi, Sam here.");
    });

    it("gives up listening on a page where the connection is refused twice running", async () => {
      await listening();
      Ears.made[0].drop(true);
      await vi.advanceTimersByTimeAsync(8100);
      expect(Ears.made).toHaveLength(2);
      Ears.made[1].drop(true);
      const before = asked();
      await vi.advanceTimersByTimeAsync(40000);
      expect(Ears.made).toHaveLength(2);
      expect(asked()).toBe(before + 5);
    });

    it("goes back to asking when a connection it was listening on goes quiet", async () => {
      await listening();
      const ears = Ears.made[0];
      ears.up();
      await vi.advanceTimersByTimeAsync(60 * 1000);
      const before = asked();
      // The beats stop, with no word that the connection ended.
      clearInterval(ears.beats!);
      await vi.advanceTimersByTimeAsync(50 * 1000);
      expect(ears.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(8100);
      expect(asked()).toBe(before + 1);
      // And that answer brings a way to listen again.
      expect(Ears.made).toHaveLength(2);
    });

    it("asks for the messages when it is told a person wrote, and shows them", async () => {
      const widget = await listening();
      Ears.made[0].up();
      await vi.advanceTimersByTimeAsync(10);
      const before = asked();

      staffMock.mockImplementation(() =>
        withLive({ human: true, messages: [{ id: "s1", text: "Hi, Sam here.", at: "2026-12-08T12:00:01.000Z" }] }),
      );
      Ears.made[0].say();
      await vi.advanceTimersByTimeAsync(10);
      expect(asked()).toBe(before + 1);
      expect(widget.bubbles().at(-1)).toBe("Hi, Sam here.");

      // Still listening, also now that somebody has joined: nothing is asked every four seconds.
      await vi.advanceTimersByTimeAsync(60 * 1000);
      expect(asked()).toBe(before + 1);
      // Other news down the connection is not about a person's message.
      Ears.made[0].say("something-else");
      await vi.advanceTimersByTimeAsync(10);
      expect(asked()).toBe(before + 1);
    });

    it("goes back to asking while the connection is down, and to listening when it is up again", async () => {
      await listening();
      const ears = Ears.made[0];
      ears.up();
      await vi.advanceTimersByTimeAsync(10);
      const before = asked();

      // Dropped, and the browser is trying again: asked meanwhile.
      ears.drop();
      await vi.advanceTimersByTimeAsync(8100);
      expect(asked()).toBe(before + 1);
      ears.up();
      await vi.advanceTimersByTimeAsync(10);
      expect(asked()).toBe(before + 2);
      await vi.advanceTimersByTimeAsync(60 * 1000);
      expect(asked()).toBe(before + 2);

      // Closed for good (the ticket ran out): asked as before, and the answer brings a new way to listen.
      ears.drop(true);
      await vi.advanceTimersByTimeAsync(8100);
      expect(asked()).toBe(before + 3);
      expect(Ears.made).toHaveLength(2);
    });

    it("holds no connection from a page nobody is looking at, or for a chat that was put away", async () => {
      const hidden = vi.spyOn(document, "visibilityState", "get");
      try {
        const widget = await listening();
        Ears.made[0].up();
        await vi.advanceTimersByTimeAsync(10);

        hidden.mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        expect(Ears.made[0].closed).toBe(true);
        const before = asked();
        await vi.advanceTimersByTimeAsync(60 * 1000);
        expect(asked()).toBe(before);

        // Looked at again: asked once, which brings the way to listen back.
        hidden.mockReturnValue("visible");
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(10);
        expect(asked()).toBe(before + 1);
        expect(Ears.made).toHaveLength(2);
        Ears.made[1].up();
        await vi.advanceTimersByTimeAsync(10);

        // Taken off the page: nothing is listened to, and nothing asked.
        expect(widget.bubbles().length).toBeGreaterThan(0);
        document.body.replaceChildren();
        Ears.made[1].drop();
        expect(Ears.made[1].closed).toBe(true);
        const gone = asked();
        await vi.advanceTimersByTimeAsync(60 * 1000);
        expect(asked()).toBe(gone);
      } finally {
        hidden.mockRestore();
      }
    });

    it("stops listening to a chat that has gone quiet with nobody in it", async () => {
      await listening();
      const ears = Ears.made[0];
      ears.up();
      await vi.advanceTimersByTimeAsync(10);
      const before = asked();
      await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
      // Half an hour on, the next beat finds a chat nobody joined: the widget lets go of the connection.
      expect(ears.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(asked()).toBe(before);
      expect(Ears.made).toHaveLength(1);
    });

    it("listens only at an https address with a ticket that looks like one, and asks as before otherwise", async () => {
      for (const live of [
        { url: "http://app.example/live/chat", ticket: LIVE.ticket },
        { url: "javascript:alert(1)", ticket: LIVE.ticket },
        { url: "https://app.example/live/chat?x=<script>", ticket: LIVE.ticket },
        { url: LIVE.url, ticket: "short" },
        { url: LIVE.url, ticket: 'a".b<c>d' + "x".repeat(30) },
        { url: LIVE.url },
        "https://app.example/live/chat",
        null,
      ]) {
        Ears.made = [];
        document.body.replaceChildren();
        window.localStorage.clear();
        staffMock.mockReset().mockImplementation(() => withLive({}, live));
        const widget = mountWidget();
        widget.launcher.click();
        widget.send("Do you have mugs?");
        await vi.advanceTimersByTimeAsync(50);
        await vi.advanceTimersByTimeAsync(8000);
        expect(Ears.made, JSON.stringify(live)).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(8000);
        expect(asked(), JSON.stringify(live)).toBe(2);
      }
    });

    it("asks as before in a browser that cannot listen", async () => {
      vi.stubGlobal("EventSource", undefined);
      await listening();
      await vi.advanceTimersByTimeAsync(16000);
      expect(asked()).toBe(3);
    });
  });

  it("is told by the page's address where to ask, like the chat itself", () => {
    expect(WIDGET_SOURCE).toContain('.replace(/chat$/, "messages")');
    // It only ever asks: the widget cannot write as a person at the store.
    expect(WIDGET_SOURCE).not.toContain("conversation-thread");
  });
});
