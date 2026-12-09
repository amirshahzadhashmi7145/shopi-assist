// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import {
  KNOWLEDGE_FILE_ERRORS,
  KNOWLEDGE_FILE_LIMITS_NOTE,
  KNOWLEDGE_FILE_MAX_BYTES,
  KNOWLEDGE_FILE_MAX_CHARS,
  KNOWLEDGE_FILE_MAX_PAGES,
} from "../app/assistant/knowledge-file";
import { SECTIONS, UNSET, type SectionKey } from "../app/assistant/setting-options";
import type { AssistantSettings, SettingsErrors } from "../app/assistant/settings.server";
import {
  NO_SHIPPING_RATES,
  shippingForPage,
  type ShippingRates,
} from "../app/assistant/shipping";
import type { StoreFacts } from "../app/assistant/store-facts";
import { DEFAULT_ACCENT, readableOn } from "../app/assistant/widget-look";
import {
  SectionNav,
  SettingsFields,
  type KnowledgeFileControl,
} from "../app/components/settings/SettingsFields";
import { roundSwatch } from "../app/components/settings/controls";
import { PreviewWindow, TryAsking } from "../app/components/settings/StorefrontPreview";
import { useSettingsDraft } from "../app/components/settings/useSettingsDraft";

// The settings pages are drawn with Shopify's web components, which a test
// page does not load: each <s-...> is a plain element here. That is enough to
// check what the page decides for itself: what is shown, what is hidden, and
// what would be saved.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The defaults, without the server module that holds them (it opens the database). */
const DEFAULTS: AssistantSettings = {
  enabled: true,
  instructions: "",
  orderLookupEnabled: false,
  retentionDays: 30,
  aboutStore: "shopify",
  businessDescription: "",
  returnPolicy: "",
  shippingInfo: "",
  faq: "",
  topics: {},
  assistantName: "Ava",
  greeting: "Hi there! 👋 Welcome! How can I help you today?",
  accentColor: "#1F3D2F",
  allowReturns: false,
  allowOrderCancel: false,
  allowAddressChange: false,
  addressChangeMode: "direct",
  allowOrderEdit: false,
  chatRatings: true,
  orderFirstName: "optional",
  orderCompany: "hidden",
  orderAddress2: "optional",
  returnWindow: "",
  returnConditions: [],
  returnShipping: "",
  exchanges: "",
  refundMethod: "",
  processingTime: "",
  deliveryTime: "",
  shipsTo: "",
  shippingFee: "",
  shippingAmount: "",
};

const FACTS: StoreFacts = {
  syncedAt: "2026-11-26T10:00:00.000Z",
  description: "Small-batch snowboards, built in Canada.",
  currencyCode: "CAD",
  shipsTo: ["US", "CA"],
};

/** A store on shipping zones whose rates could not be read: Shopify still lists its countries. */
const ZONES_UNREAD: ShippingRates = { ...NO_SHIPPING_RATES, state: "no_access", model: "profiles" };

/** The store's shipping settings as Shopify returns them: two zones with rates. */
const LIVE_RATES: ShippingRates = {
  state: "live",
  model: "profiles",
  otherProfiles: false,
  truncated: false,
  zones: [
    {
      name: "North America",
      countries: ["CA", "US"],
      restOfWorld: false,
      rates: [
        {
          name: "Standard",
          price: { amount: "10.0", currencyCode: "CAD" },
          conditions: ["orders up to 99.99 CAD"],
        },
        {
          name: "Free shipping",
          price: { amount: "0.0", currencyCode: "CAD" },
          conditions: ["orders of 100.00 CAD or more"],
        },
      ],
    },
    {
      name: "Everywhere else",
      countries: [],
      restOfWorld: true,
      rates: [{ name: "DHL Express", price: null, carrier: "DHL", conditions: [] }],
    },
  ],
};

const ALL = SECTIONS.map((section) => section.key);

/**
 * What a control was given to start from. React keeps an element's props on
 * the element itself, which is where Shopify's components read a starting
 * value (`defaultValue`, `defaultChecked`) from; nothing is written to the
 * markup for those.
 */
function given(element: Element): Record<string, unknown> {
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"));
  return key ? (element as unknown as Record<string, Record<string, unknown>>)[key] : {};
}
const TYPED = "s-text-field, s-text-area, s-number-field, s-color-field";
/**
 * The text boxes a new store sees, both already filled in: the assistant's
 * name, and the chat's color (Shopify's color field, whose swatch opens a picker).
 */
const FILLED_IN = ["assistantName", "ui.accentText"];

function Page({
  settings,
  facts,
  shipping = NO_SHIPPING_RATES,
  show,
  active,
  errors = {},
  knowledgeFile,
}: {
  settings: AssistantSettings;
  facts: StoreFacts;
  /** The uploaded document and the way to change it. None unless a test says so. */
  knowledgeFile?: KnowledgeFileControl;
  /** The shipping rates as read from Shopify. Not readable unless a test says so. */
  shipping?: ShippingRates;
  show: readonly SectionKey[];
  active?: SectionKey;
  errors?: SettingsErrors;
}) {
  const draft = useSettingsDraft(settings);
  return (
    <form onInput={draft.handleInput} onReset={draft.reset}>
      <SettingsFields
        show={show}
        active={active}
        settings={settings}
        facts={facts}
        shipping={shippingForPage(shipping)}
        errors={errors}
        shop="alpine.myshopify.com"
        draft={draft}
        knowledgeFile={knowledgeFile}
      />
      <output data-dirty={String(draft.dirty)}>{JSON.stringify(draft.draft)}</output>
    </form>
  );
}

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

function open(props: Partial<Parameters<typeof Page>[0]> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(<Page settings={DEFAULTS} facts={FACTS} show={ALL} {...props} />),
  );

  const find = (selector: string) => host.querySelector<HTMLElement>(selector);
  const field = (name: string) => {
    const element = find(`[name="${name}"]`);
    if (!element) throw new Error(`no control named ${name}`);
    return element;
  };
  /** Not inside anything that is hidden. */
  const shown = (element: Element) => element.closest("[hidden]") === null;
  /** What a web component does when the merchant uses it: update itself, then report. */
  const report = (element: Element, state: Record<string, unknown>) =>
    act(() => {
      Object.assign(element, state);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });

  return {
    host,
    find,
    field,
    shown,
    isShown: (name: string) => shown(field(name)),
    toggle: (name: string, checked: boolean) => report(field(name), { checked }),
    pick: (name: string, value: string) => report(field(name), { value }),
    choose: (name: string, value: string) => report(field(name), { values: [value] }),
    type: (name: string, value: string) => report(field(name), { value }),
    tick: (name: string, value: string, checked: boolean) =>
      report(host.querySelector(`[name="${name}"][value="${value}"]`)!, { checked, value }),
    press: (label: string) =>
      act(() => {
        const button = [...host.querySelectorAll("s-button")].find(
          (candidate) => candidate.textContent?.trim() === label,
        );
        if (!button) throw new Error(`no button "${label}"`);
        button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      }),
    typedOnShow: () =>
      [...host.querySelectorAll(TYPED)].filter(shown).map((element) => element.getAttribute("name")),
    saved: (name: string) => (field(name) as HTMLInputElement).value,
    draft: () => JSON.parse(find("output")!.textContent!) as AssistantSettings,
    dirty: () => find("output")!.dataset.dirty === "true",
  };
}

describe("the words on the page", () => {
  it("calls the people who chat customers, not shoppers", () => {
    const page = open();
    expect(page.host.textContent).not.toMatch(/shopper/i);
    // The lines under each switch are attributes, not text.
    const said = [...page.host.querySelectorAll("[details], [label], [value]")].flatMap((control) =>
      ["details", "label", "value"].map((name) => control.getAttribute(name) ?? ""),
    );
    expect(said.filter((words) => /shopper/i.test(words))).toEqual([]);
    expect(said.some((words) => /customers/i.test(words))).toBe(true);
  });
});

describe("Settings without typing", () => {
  it("asks a new store to type nothing: the only text boxes on show are the assistant's name and the color's code, both already filled in", () => {
    const page = open();
    expect(page.typedOnShow()).toEqual(FILLED_IN);
    expect(given(page.field("assistantName")).defaultValue).toBe("Ava");
    expect(
      given(page.host.querySelector('s-color-field[name="ui.accentText"]')!).defaultValue,
    ).toBe(DEFAULT_ACCENT);
    // Features are switches, policies and answers are lists.
    expect(page.host.querySelectorAll("s-switch[name]").length).toBe(7);
    expect(page.host.querySelectorAll("s-select").length).toBeGreaterThan(10);
    expect(page.dirty()).toBe(false);
  });

  it("shows the setup tour's steps as switches and lists only", () => {
    const abilities = open({ show: ["orders"] });
    expect(abilities.typedOnShow()).toEqual([]);
    expect(abilities.find('[name="assistantName"]')).toBeNull();
    expect(abilities.find('[name="topics"]')).toBeNull();

    act(() => root?.unmount());
    document.body.replaceChildren();
    const policies = open({ show: ["policies"] });
    expect(policies.typedOnShow()).toEqual([]);
    expect(policies.find('[name="orderLookupEnabled"]')).toBeNull();
  });

  it("shows one part at a time and keeps the others on the page, so one save covers them all", () => {
    const page = open({ active: "policies" });
    const parts = [...page.host.querySelectorAll<HTMLElement>("[data-section]")];
    expect(parts.map((part) => [part.dataset.section, part.hidden])).toEqual([
      ["assistant", true],
      ["orders", true],
      ["policies", false],
      ["knowledge", true],
    ]);
    // Out of sight, still in the form.
    expect(page.field("assistantName").closest("form")).not.toBeNull();
    expect(page.field("topics").closest("form")).not.toBeNull();
  });
});

describe("a feature's own options appear only once it is on", () => {
  it("order status is one switch, with no options of its own", () => {
    const page = open();
    page.toggle("orderLookupEnabled", true);
    expect(page.draft().orderLookupEnabled).toBe(true);
    expect(page.dirty()).toBe(true);
    // The order number alone and signed-in customers come with it on every
    // store: neither is a switch, a line or a field.
    for (const gone of ["orderLookupByNumber", "recogniseCustomers"]) {
      expect(page.host.querySelector(`[name="${gone}"]`)).toBeNull();
    }
    expect(page.host.textContent).not.toMatch(/order number alone|signed-in customers/i);

    page.toggle("orderLookupEnabled", false);
    expect(page.dirty()).toBe(false);
  });

  it("has no switch for taking orders in the chat: every order goes through the checkout", () => {
    const page = open();
    expect(page.find('[name="allowChatOrders"]')).toBeNull();
    expect(page.find('[name="orderPaymentName"]')).toBeNull();
    expect(page.find('[name="ui.paymentNameMode"]')).toBeNull();
    expect(page.host.textContent).not.toMatch(/orders in the chat|pay on delivery/i);
  });

  it("has no Shopping part: products, the cart and the checkout are on for every store", () => {
    const page = open();
    expect(page.find('[data-section="shopping"]')).toBeNull();
    expect(page.find('[name="allowAddToCart"]')).toBeNull();
    expect(page.find('[name="allowCheckout"]')).toBeNull();
    // Nor a line that lists them as always on.
    const headings = [...page.host.querySelectorAll("s-section")].map((section) =>
      section.getAttribute("heading"),
    );
    expect(headings).not.toContain("Shopping");
    expect(page.host.querySelector("s-switch[disabled]")).toBeNull();
    expect(page.host.textContent).not.toMatch(/always on|checkout help/i);
  });

  it("starts the order settings with their first switch, with no line of explanation above it", () => {
    const page = open();
    const orders = page.find('[data-section="orders"]')!;
    expect(orders.textContent).not.toMatch(/already placed|checkout page/i);
    expect(orders.querySelector("s-section s-stack")!.firstElementChild!.getAttribute("name")).toBe(
      "orderLookupEnabled",
    );
    expect(page.field("allowAddressChange").getAttribute("details")).toBe(
      "Before an order is fulfilled, the customer can correct its delivery address in a short form in the chat.",
    );
    // The same words for the same moment on the switches around it.
    expect(page.field("allowOrderCancel").getAttribute("details")).toMatch(/^Before fulfillment only\./);
    expect(page.field("allowOrderEdit").getAttribute("details")).toBe(
      "Before fulfillment, while nothing is paid: customers add or remove items and change quantities.",
    );
    for (const control of orders.querySelectorAll("s-switch[details]")) {
      expect(control.getAttribute("details")).not.toMatch(/\bship|same country|The order is tagged for you/i);
    }
  });

  it("asks which way an address change is made, once address changes are on: one of two, always one picked", () => {
    const page = open();
    expect(page.isShown("addressChangeMode")).toBe(false);
    page.toggle("allowAddressChange", true);
    expect(page.isShown("addressChangeMode")).toBe(true);

    const choices = [...page.field("addressChangeMode").querySelectorAll("s-choice")];
    expect(choices.map((choice) => [choice.getAttribute("value"), choice.firstChild!.textContent, choice.querySelector('[slot="details"]')!.textContent])).toEqual([
      ["direct", "Same delivery charge everywhere", "The address is updated on the order. Nothing is recalculated."],
      ["reorder", "Delivery charge depends on location", "The order is cancelled and a new order is placed, with shipping charges recalculated."],
    ]);
    // Changing the address on the order is what a store starts with.
    expect(choices.map((choice) => given(choice).defaultSelected === true)).toEqual([true, false]);
    expect(page.draft().addressChangeMode).toBe("direct");

    page.choose("addressChangeMode", "reorder");
    expect(page.draft().addressChangeMode).toBe("reorder");
    expect(page.dirty()).toBe(true);

    // A store that picked the other way opens with it picked.
    const other = open({ settings: { ...DEFAULTS, allowAddressChange: true, addressChangeMode: "reorder" } });
    const picked = [...other.field("addressChangeMode").querySelectorAll("s-choice")].map(
      (choice) => given(choice).defaultSelected === true,
    );
    expect(picked).toEqual([false, true]);
  });

  it("offers the address form's options only where the address is changed on the order", () => {
    const page = open();
    page.toggle("allowAddressChange", true);
    const optionsButton = () =>
      [...page.host.querySelectorAll("s-button")].find((button) => button.textContent === "Address form options");
    expect(page.shown(optionsButton()!)).toBe(true);

    // Ordering again goes through the checkout, which has its own address form.
    page.choose("addressChangeMode", "reorder");
    expect(page.shown(optionsButton()!)).toBe(false);
    for (const name of ["orderFirstName", "orderCompany", "orderAddress2"]) {
      expect(page.isShown(name)).toBe(false);
      // Hidden, not removed: what was picked is still saved.
      expect(page.field(name).closest("form")).not.toBeNull();
    }
    page.choose("addressChangeMode", "direct");
    expect(page.shown(optionsButton()!)).toBe(true);
  });

  it("keeps the address form's options behind a button, since most stores change none of them", () => {
    const page = open();
    const picks = ["orderFirstName", "orderCompany", "orderAddress2"];
    const optionsButton = () =>
      [...page.host.querySelectorAll("s-button")].find((button) => button.textContent === "Address form options");
    for (const name of picks) expect(page.isShown(name)).toBe(false);
    // The button belongs to address changes: nothing to offer while they are off.
    expect(page.shown(optionsButton()!)).toBe(false);

    // Switching address changes on adds one button, and nothing to pick or type.
    page.toggle("allowAddressChange", true);
    expect(page.shown(optionsButton()!)).toBe(true);
    for (const name of picks) expect(page.isShown(name)).toBe(false);
    expect(page.typedOnShow()).toEqual(FILLED_IN);

    page.press("Address form options");
    for (const name of picks) expect(page.isShown(name)).toBe(true);
    expect(page.shown(optionsButton()!)).toBe(false);
    // Three picks from lists: still nothing to type.
    expect(page.typedOnShow()).toEqual(FILLED_IN);

    page.toggle("allowAddressChange", false);
    for (const name of picks) {
      expect(page.isShown(name)).toBe(false);
      // Hidden, not removed: what was picked is still saved with the form.
      expect(page.field(name).closest("form")).not.toBeNull();
      expect(page.field(name).closest('[data-section="orders"]')).not.toBeNull();
    }

    // A store that changed one of them sees them straight away, with no button to press.
    act(() => root?.unmount());
    document.body.replaceChildren();
    const changed = open({ settings: { ...DEFAULTS, allowAddressChange: true, orderCompany: "required" } });
    for (const name of picks) expect(changed.isShown(name)).toBe(true);
  });

  it("warns about protected customer data only while something reads orders", () => {
    const page = open();
    const banner = () => page.find('[data-section="orders"] s-banner')!;
    expect(page.shown(banner())).toBe(false);
    page.toggle("allowReturns", true);
    expect(page.shown(banner())).toBe(true);
  });

  it("no returns means nothing more to ask about returns", () => {
    const page = open();
    expect(page.isShown("returnShipping")).toBe(true);
    page.pick("ui.returnWindowMode", "none");
    for (const name of ["returnShipping", "refundMethod", "returnConditions"]) {
      expect(page.isShown(name)).toBe(false);
    }
    // Exchanges can still be offered.
    expect(page.isShown("exchanges")).toBe(true);
  });

  it("takes a return window of the merchant's own number of days, after Custom is picked", () => {
    const page = open();
    const window = page.field("ui.returnWindowMode");
    // The usual lengths, then Custom: nothing to type unless the merchant asks to.
    expect([...window.querySelectorAll("s-option")].map((option) => option.textContent)).toEqual([
      "Not set",
      "No returns",
      "7 days",
      "14 days",
      "30 days",
      "60 days",
      "90 days",
      "Custom",
    ]);
    expect(page.isShown("ui.returnWindowDays")).toBe(false);
    expect(page.saved("returnWindow")).toBe("");

    page.pick("ui.returnWindowMode", "custom");
    expect(page.isShown("ui.returnWindowDays")).toBe(true);
    const days = page.field("ui.returnWindowDays");
    expect(days.tagName.toLowerCase()).toBe("s-number-field");
    expect(given(days)).toMatchObject({ min: 1, max: 365, step: 1, suffix: "days", defaultValue: "30" });
    expect(page.saved("returnWindow")).toBe("30");

    page.type("ui.returnWindowDays", "45");
    expect(page.saved("returnWindow")).toBe("45");
    expect(page.draft().returnWindow).toBe("45");
    expect(page.dirty()).toBe(true);
    // Still returns: the rest of the return picks stay.
    expect(page.isShown("returnShipping")).toBe(true);

    // Back on a listed length the number box goes away again.
    page.pick("ui.returnWindowMode", "14");
    expect(page.isShown("ui.returnWindowDays")).toBe(false);
    expect(page.saved("returnWindow")).toBe("14");
  });

  it("opens a store's own return window as Custom, and puts a refused number's message on the number", () => {
    const own = open({ settings: { ...DEFAULTS, returnWindow: "45" } });
    expect(own.field("ui.returnWindowMode").getAttribute("value")).toBe("custom");
    expect(own.isShown("ui.returnWindowDays")).toBe(true);
    expect(given(own.field("ui.returnWindowDays")).defaultValue).toBe("45");
    expect(own.saved("returnWindow")).toBe("45");
    expect(own.dirty()).toBe(false);

    act(() => root?.unmount());
    document.body.replaceChildren();
    const refused = open({
      settings: { ...DEFAULTS, returnWindow: "45" },
      errors: { returnWindow: "Enter a number of days from 1 to 365." },
    });
    expect(refused.field("ui.returnWindowDays").getAttribute("error")).toBe("Enter a number of days from 1 to 365.");
    expect(refused.field("ui.returnWindowMode").hasAttribute("error")).toBe(false);
  });

  it("offers a delivery time of the merchant's own, asked for only after Custom", () => {
    const page = open();
    const time = page.field("ui.deliveryTimeMode");
    expect([...time.querySelectorAll("s-option")].map((option) => option.textContent)).toEqual([
      "Not set",
      "2 to 4 business days",
      "3 to 5 business days",
      "5 to 8 business days",
      "7 to 14 business days",
      "Custom",
    ]);
    expect(page.isShown("ui.deliveryFrom")).toBe(false);
    expect(page.isShown("ui.deliveryTo")).toBe(false);
    expect(page.saved("deliveryTime")).toBe("");
    expect(page.dirty()).toBe(false);
    // On a listed range the pick is one of two columns, like the picks beside it.
    const row = () => page.host.querySelector("[data-delivery-time]") as HTMLElement;
    expect(row().closest("[data-wide]")).toBeNull();

    page.pick("ui.deliveryTimeMode", "custom");
    expect(page.isShown("ui.deliveryFrom")).toBe(true);
    expect(page.isShown("ui.deliveryTo")).toBe(true);
    // The pick and its two numbers share one row, which takes the section's whole width.
    for (const name of ["ui.deliveryTimeMode", "ui.deliveryFrom", "ui.deliveryTo"]) {
      expect(page.field(name).closest("[data-delivery-time]"), name).toBe(row());
    }
    expect((row().closest("[data-wide]") as HTMLElement).style.gridColumn).toBe("1 / -1");
    // Three columns where there is room for them; a list of columns takes no comma inside one.
    const columns = row().getAttribute("gridtemplatecolumns") ?? (row() as unknown as { gridTemplateColumns: string }).gridTemplateColumns;
    expect(columns).toMatch(/^@container \(inline-size > \d+px\) \S+ \S+ \S+, 1fr$/);
    for (const name of ["ui.deliveryFrom", "ui.deliveryTo"]) {
      expect(page.field(name).tagName.toLowerCase()).toBe("s-number-field");
      expect(given(page.field(name))).toMatchObject({ min: 1, max: 90, step: 1, suffix: "days" });
    }
    expect(page.saved("deliveryTime")).toBe("10_20");

    page.type("ui.deliveryFrom", "15");
    page.type("ui.deliveryTo", "30");
    expect(page.saved("deliveryTime")).toBe("15_30");
    expect(page.draft().deliveryTime).toBe("15_30");
    expect(page.dirty()).toBe(true);

    // Back on a listed range the two boxes go away again.
    page.pick("ui.deliveryTimeMode", "3_5");
    expect(page.isShown("ui.deliveryFrom")).toBe(false);
    expect(page.saved("deliveryTime")).toBe("3_5");
    expect(row().closest("[data-wide]")).toBeNull();
  });

  it("opens a store's own delivery time as Custom, and puts a refused range's message on the numbers", () => {
    const own = open({ settings: { ...DEFAULTS, deliveryTime: "10_21" } });
    expect(own.field("ui.deliveryTimeMode").getAttribute("value")).toBe("custom");
    expect(given(own.field("ui.deliveryFrom")).defaultValue).toBe("10");
    expect(given(own.field("ui.deliveryTo")).defaultValue).toBe("21");
    expect(own.saved("deliveryTime")).toBe("10_21");
    expect(own.dirty()).toBe(false);

    act(() => root?.unmount());
    document.body.replaceChildren();
    const refused = open({
      settings: { ...DEFAULTS, deliveryTime: "10_21" },
      errors: { deliveryTime: "Enter days from 1 to 90, the shortest first." },
    });
    expect(refused.field("ui.deliveryFrom").getAttribute("error")).toBe("Enter days from 1 to 90, the shortest first.");
    expect(refused.field("ui.deliveryTimeMode").hasAttribute("error")).toBe(false);
  });

  it("takes an amount only for the shipping picks that have one, in the store's currency", () => {
    const page = open();
    expect(page.isShown("shippingAmount")).toBe(false);

    page.pick("shippingFee", "free_over");
    expect(page.isShown("shippingAmount")).toBe(true);
    expect(page.field("shippingAmount").getAttribute("label")).toBe("Free on orders over");
    expect(page.field("shippingAmount").getAttribute("suffix")).toBe("CAD");

    page.pick("shippingFee", "flat");
    expect(page.field("shippingAmount").getAttribute("label")).toBe("Flat rate");
    page.pick("shippingFee", "calculated");
    expect(page.isShown("shippingAmount")).toBe(false);
  });
});

describe("how the chat looks is picked in the app", () => {
  const codeField = (page: ReturnType<typeof open>) =>
    page.host.querySelector<HTMLElement & { value?: string }>('s-color-field[name="ui.accentText"]')!;
  const report = (element: Element, value: string) =>
    act(() => {
      Object.assign(element, { value });
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("takes the color in Shopify's color field alone: no list of colors, and no button of the app's own", () => {
    const page = open();
    // The field for a color code, always there, starting from the color in use.
    // Its own swatch opens a picker, so nothing has to be typed.
    expect(codeField(page).getAttribute("label")).toBe("Your color");
    expect(given(codeField(page)).defaultValue).toBe(DEFAULT_ACCENT);
    expect(page.shown(codeField(page))).toBe(true);
    expect(page.saved("accentColor")).toBe(DEFAULT_ACCENT);
    expect(page.dirty()).toBe(false);

    const look = page.find('[data-section="assistant"]')!;
    // No row of ready-made colors, no words over one, and no round button beside the field.
    expect(look.querySelectorAll('input[type="radio"]')).toHaveLength(0);
    expect(look.querySelectorAll('input[type="color"]')).toHaveLength(0);
    expect(look.textContent).not.toContain("Chat color");
    expect(look.textContent).not.toContain("Custom color");

    // Picked or typed: saved at once, in capitals.
    report(codeField(page), "#ab12cd");
    expect(page.saved("accentColor")).toBe("#AB12CD");
    expect(page.draft().accentColor).toBe("#AB12CD");
    expect(page.dirty()).toBe(true);
    // Half typed is no color yet: passed on as it stands for the server to refuse.
    report(codeField(page), "#25");
    expect(page.saved("accentColor")).toBe("#25");

    // Back on the saved color is no change.
    report(codeField(page), DEFAULT_ACCENT.toLowerCase());
    expect(page.dirty()).toBe(false);
  });

  it("makes the field's swatch round by the measure the field itself reads, whatever Shopify names it", () => {
    // Shopify's field as it is really drawn: its own style sheet, out of the
    // page's reach, reads one measure for the swatch's corners.
    const drawn = (css: string) => {
      const field = document.createElement("s-color-field");
      field.attachShadow({ mode: "open" }).innerHTML = `<style>${css}</style><div class="color-preview"></div>`;
      return field;
    };
    const field = drawn(".color-preview { border-radius: var(--p-border-radius-preview-f4125,.25rem); }");
    expect(roundSwatch(field)).toBe(true);
    expect(field.style.getPropertyValue("--p-border-radius-preview-f4125")).toBe("50%");

    // The ending of that name changes with Shopify's releases: read, not written here.
    const later = drawn(".color-preview { border-radius: var(--p-border-radius-preview-9zz01,.25rem); }");
    expect(roundSwatch(later)).toBe(true);
    expect(later.style.getPropertyValue("--p-border-radius-preview-9zz01")).toBe("50%");

    // Drawn another way, or not drawn yet: nothing is touched, and nothing breaks.
    const other = drawn(".swatch { border-radius: 4px; }");
    expect(roundSwatch(other)).toBe(false);
    expect(other.getAttribute("style")).toBeNull();
    expect(roundSwatch(document.createElement("s-color-field"))).toBe(false);
    // As in these tests, where Shopify's components are plain elements: the page still stands.
    expect(codeField(open()).getAttribute("style")).toBeNull();
  });

  it("a store with a color of its own sees the field in that color", () => {
    const page = open({ settings: { ...DEFAULTS, accentColor: "#AB12CD" } });
    expect(given(codeField(page)).defaultValue).toBe("#AB12CD");
    expect(page.saved("accentColor")).toBe("#AB12CD");
    expect(page.dirty()).toBe(false);
  });

  it("says so on the color field when a color is refused", () => {
    const refused = { accentColor: "Pick a colour, or enter one like #1F3D2F." };
    const page = open({ errors: refused });
    expect(codeField(page).getAttribute("error")).toBe(refused.accentColor);
  });

  it("does not ask which corner of the page: the chat follows the language of the customer's page", () => {
    const page = open();
    expect(page.host.querySelector('[name="widgetPosition"]')).toBeNull();
    const look = page.find('[data-section="assistant"]')!;
    for (const words of ["Position on the page", "Bottom right", "Bottom left"]) {
      expect(look.textContent, words).not.toContain(words);
    }
    expect(page.draft()).not.toHaveProperty("widgetPosition");
  });
});

describe("a pick left on Not set", () => {
  it("is never an option with an empty value, which Shopify's select would send as its text", () => {
    const page = open();
    const options = [...page.host.querySelectorAll("s-option")];
    expect(options.length).toBeGreaterThan(40);
    for (const option of options) expect(option.getAttribute("value")).toBeTruthy();
    // The option for it carries the word for it, under the words the merchant reads.
    const exchanges = page.field("exchanges");
    expect([...exchanges.querySelectorAll("s-option")].map((option) => [option.getAttribute("value"), option.textContent])).toEqual([
      [UNSET, "Not set"],
      ["yes", "Exchanges offered"],
      ["no", "No exchanges"],
    ]);
    // A setting that is not set starts on that option; one that is set, on its own.
    expect(exchanges.getAttribute("value")).toBe(UNSET);
    expect(open({ settings: { ...DEFAULTS, exchanges: "yes" } }).field("exchanges").getAttribute("value")).toBe("yes");
  });

  it("is read back as not set, so nothing counts as changed and nothing odd is saved", () => {
    const page = open();
    // As the select reports it when the merchant picks an answer and then Not set again.
    page.pick("exchanges", "yes");
    expect(page.draft().exchanges).toBe("yes");
    expect(page.dirty()).toBe(true);
    page.pick("exchanges", UNSET);
    expect(page.draft().exchanges).toBe("");
    expect(page.dirty()).toBe(false);

    // The same for an answer to a common question.
    page.pick("ui.topic.warranty", "1y");
    expect(page.draft().topics).toEqual({ warranty: "1y" });
    page.pick("ui.topic.warranty", UNSET);
    expect(page.draft().topics).toEqual({});
    expect(page.saved("topics")).toBe("{}");
  });
});

describe("a text box appears only for Custom, or when asked for", () => {
  it("the welcome message is a preset until the merchant writes their own", () => {
    const page = open();
    expect(page.isShown("ui.greetingText")).toBe(false);
    expect(page.saved("greeting")).toBe(DEFAULTS.greeting);

    page.choose("ui.greetingMode", "1");
    expect(page.saved("greeting")).toBe("Hello! Looking for something, or need help with an order?");
    expect(page.isShown("ui.greetingText")).toBe(false);

    page.choose("ui.greetingMode", "custom");
    expect(page.isShown("ui.greetingText")).toBe(true);
    page.type("ui.greetingText", "Hello from Alpine!");
    expect(page.saved("greeting")).toBe("Hello from Alpine!");
  });

  it("a store that already wrote its own welcome sees it selected and editable", () => {
    const page = open({ settings: { ...DEFAULTS, greeting: "Hey, welcome to Alpine!" } });
    expect(page.isShown("ui.greetingText")).toBe(true);
    expect(given(page.field("ui.greetingText")).defaultValue).toBe("Hey, welcome to Alpine!");
    expect(page.saved("greeting")).toBe("Hey, welcome to Alpine!");
    expect(page.dirty()).toBe(false);
  });

  it("a common question is answered from a list, with Custom for the merchant's own words", () => {
    const page = open();
    expect(page.saved("topics")).toBe("{}");

    page.pick("ui.topic.warranty", "1y");
    expect(JSON.parse(page.saved("topics"))).toEqual({ warranty: "1y" });
    expect(page.isShown("ui.topicText.warranty")).toBe(false);

    page.pick("ui.topic.hours", "custom");
    expect(page.isShown("ui.topicText.hours")).toBe(true);
    // Custom with nothing written is not an answer yet.
    expect(JSON.parse(page.saved("topics"))).toEqual({ warranty: "1y" });
    page.type("ui.topicText.hours", "Weekdays 10 to 4");
    expect(JSON.parse(page.saved("topics"))).toEqual({
      warranty: "1y",
      hours: "custom:Weekdays 10 to 4",
    });
  });

  it("a note in the merchant's own words is offered as a button, and opens by itself where one exists", () => {
    const page = open();
    expect(page.isShown("returnPolicy")).toBe(false);
    expect(page.isShown("faq")).toBe(false);
    page.press("Add your own questions and answers");
    expect(page.isShown("faq")).toBe(true);
    expect(page.isShown("instructions")).toBe(false);

    act(() => root?.unmount());
    document.body.replaceChildren();
    const written = open({ settings: { ...DEFAULTS, returnPolicy: "Waxed boards are exchange only." } });
    expect(written.isShown("returnPolicy")).toBe(true);
    expect(given(written.field("returnPolicy")).defaultValue).toBe("Waxed boards are exchange only.");
    expect(written.isShown("shippingInfo")).toBe(false);
  });

  it("the business is described from Shopify unless the merchant writes their own", () => {
    const page = open();
    expect(page.isShown("businessDescription")).toBe(false);
    expect(page.host.textContent).toContain("Small-batch snowboards, built in Canada.");
    page.choose("aboutStore", "custom");
    expect(page.isShown("businessDescription")).toBe(true);
    page.choose("aboutStore", "none");
    expect(page.isShown("businessDescription")).toBe(false);
  });

  it("tick boxes for return eligibility each add or remove one condition", () => {
    const page = open({ settings: { ...DEFAULTS, returnConditions: ["tags"] } });
    const boxes = [...page.host.querySelectorAll('s-checkbox[name="returnConditions"]')];
    expect(boxes.map((box) => [box.getAttribute("value"), given(box).defaultChecked === true])).toEqual([
      // What an item must be to come back...
      ["packaging", false],
      ["tags", true],
      ["complete", false],
      ["receipt", false],
      // ...what never comes back...
      ["no_sale", false],
      ["no_gift_cards", false],
      ["no_hygiene", false],
      ["no_digital", false],
      // ...and what always can.
      ["faulty_ok", false],
    ]);
    page.tick("returnConditions", "packaging", true);
    page.tick("returnConditions", "tags", false);
    expect(page.draft().returnConditions).toEqual(["packaging"]);
    // Saved in the list's own order, whatever order they were ticked in.
    page.tick("returnConditions", "faulty_ok", true);
    page.tick("returnConditions", "no_gift_cards", true);
    expect(page.draft().returnConditions).toEqual(["packaging", "no_gift_cards", "faulty_ok"]);
  });

  /** The two lists of return conditions, as the page draws them. */
  const conditionLists = (page: ReturnType<typeof open>) =>
    [...page.find('[data-section="policies"]')!.querySelectorAll("s-stack")].filter((stack) =>
      ["Returned items must be", "Can't be returned"].includes(stack.querySelector(":scope > s-text")?.textContent ?? ""),
    );
  const pressIn = (list: Element, label: string) =>
    act(() => {
      [...list.querySelectorAll("s-button")]
        .find((button) => button.textContent?.trim() === label)!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  /** The store's own conditions in a list: its tick boxes, and the text box of one being typed. */
  const ownBoxes = (list: Element) => [...list.querySelectorAll('s-checkbox[name^="ui.ownConditionOn."]')];
  const typingBoxes = (root: Element) => [...root.querySelectorAll('s-text-field[name^="ui.ownCondition."]')];
  const setTick = (box: Element, checked: boolean) =>
    act(() => {
      Object.assign(box, { checked });
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const key = (box: Element, name: string) => {
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
    act(() => {
      box.dispatchEvent(event);
    });
    return event;
  };

  it("lets a store add return conditions of its own to either list: typed once, then a tick box like the others", () => {
    const page = open();
    const lists = () => conditionLists(page);
    const sent = () => JSON.parse(page.saved("returnConditionsOwn")) as string[];
    // Nothing to type until the merchant asks: one button under each list.
    expect(typingBoxes(page.host)).toHaveLength(0);
    expect(sent()).toEqual([]);
    expect(lists().map((list) => [...list.querySelectorAll("s-button")].map((b) => b.textContent?.trim()))).toEqual([
      ["Add your own"],
      ["Add your own"],
    ]);

    pressIn(lists()[1], "Add your own");
    const typing = () => typingBoxes(page.host)[0];
    expect(typingBoxes(page.host)).toHaveLength(1);
    // The text box is in the list it was asked for, after its tick boxes, with an example.
    expect(lists()[1].contains(typing())).toBe(true);
    expect(typing().getAttribute("placeholder")).toBe("e.g. Clearance items");
    // One at a time: while it is open its list offers "Add", not another "Add your own".
    expect([...lists()[1].querySelectorAll("s-button")].map((b) => b.textContent?.trim())).toEqual(["Add"]);
    // No counter in so narrow a box: one that runs long is told so at once, and is not added.
    expect(typing().hasAttribute("maxLength")).toBe(false);
    page.type(typing().getAttribute("name")!, "x".repeat(81));
    expect(typing().getAttribute("error")).toBe("Keep it under 80 characters.");
    pressIn(lists()[1], "Add");
    expect(typingBoxes(page.host)).toHaveLength(1);
    page.type(typing().getAttribute("name")!, "");
    expect(typing().hasAttribute("error")).toBe(false);
    // An empty box changes nothing.
    expect(page.dirty()).toBe(false);
    expect(sent()).toEqual([]);

    // Typed and not yet added, it already counts, so saving now loses nothing.
    page.type(typing().getAttribute("name")!, "Opened software, games and films");
    expect(sent()).toEqual(["never:Opened software, games and films"]);
    expect(page.dirty()).toBe(true);

    // Added: a tick box in the style of the listed ones, ticked, with the merchant's words on it.
    pressIn(lists()[1], "Add");
    expect(typingBoxes(page.host)).toHaveLength(0);
    const added = () => ownBoxes(lists()[1])[0];
    expect(added().tagName).toBe("S-CHECKBOX");
    expect(added().getAttribute("label")).toBe("Opened software, games and films");
    expect(given(added()).defaultChecked).toBe(true);
    expect(page.draft().returnConditions).toEqual(["never:Opened software, games and films"]);
    // Its list offers another again.
    expect([...lists()[1].querySelectorAll("s-button")].map((b) => b.textContent?.trim())).toContain("Add your own");

    // Unticked: it stays in its list, is kept as unticked, and is ticked again the same way.
    setTick(added(), false);
    expect(ownBoxes(lists()[1])).toHaveLength(1);
    expect(sent()).toEqual(["never-off:Opened software, games and films"]);
    expect(page.draft().returnConditions).toEqual(["never-off:Opened software, games and films"]);
    setTick(added(), true);
    expect(page.draft().returnConditions).toEqual(["never:Opened software, games and films"]);

    // The other list, added with the Enter key, which is kept from saving the form.
    pressIn(lists()[0], "Add your own");
    expect(typing().getAttribute("placeholder")).toBe("e.g. In resaleable condition");
    page.type(typing().getAttribute("name")!, "In a resaleable state");
    const enter = key(typing(), "Enter");
    expect(enter.defaultPrevented).toBe(true);
    expect(typingBoxes(page.host)).toHaveLength(0);
    expect(ownBoxes(lists()[0]).map((box) => box.getAttribute("label"))).toEqual(["In a resaleable state"]);
    page.tick("returnConditions", "tags", true);
    expect(page.draft().returnConditions).toEqual([
      "tags",
      "must:In a resaleable state",
      "never:Opened software, games and films",
    ]);

    // Asked for and not wanted after all: the Escape key, or Add with nothing typed, takes the text box away.
    pressIn(lists()[0], "Add your own");
    page.type(typing().getAttribute("name")!, "half a thou");
    key(typing(), "Escape");
    expect(typingBoxes(page.host)).toHaveLength(0);
    pressIn(lists()[0], "Add your own");
    pressIn(lists()[0], "Add");
    expect(typingBoxes(page.host)).toHaveLength(0);
    expect(ownBoxes(lists()[0])).toHaveLength(1);

    // Its own button takes a condition out for good.
    act(() => {
      lists()[1]
        .querySelector('s-button[accessibilityLabel="Remove: Opened software, games and films"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(page.draft().returnConditions).toEqual(["tags", "must:In a resaleable state"]);
    expect(ownBoxes(lists()[1])).toHaveLength(0);
  });

  it("opens a store's own return conditions as tick boxes in their lists, ticked or not, and offers no sixth", () => {
    const five = ["1", "2", "3", "4"].map((n) => `never:Thing ${n}`).concat("never-off:Thing 5");
    const page = open({ settings: { ...DEFAULTS, returnConditions: ["tags", "must:In a resaleable state", ...five] } });
    const lists = conditionLists(page);
    const boxes = (list: Element) =>
      ownBoxes(list).map((box) => [box.getAttribute("label"), given(box).defaultChecked === true]);
    expect(boxes(lists[0])).toEqual([["In a resaleable state", true]]);
    expect(boxes(lists[1])).toEqual([
      ["Thing 1", true],
      ["Thing 2", true],
      ["Thing 3", true],
      ["Thing 4", true],
      // Unticked when it was saved: still there, to tick again.
      ["Thing 5", false],
    ]);
    // Nothing to type for what is already saved.
    expect(typingBoxes(page.host)).toHaveLength(0);
    expect(JSON.parse(page.saved("returnConditionsOwn"))).toEqual(["must:In a resaleable state", ...five]);
    expect(page.dirty()).toBe(false);
    // A full list has no button for another, counting the unticked one.
    const adds = (list: Element) =>
      [...list.querySelectorAll("s-button")].filter((button) => button.textContent?.trim() === "Add your own");
    expect(adds(lists[0])).toHaveLength(1);
    expect(adds(lists[1])).toHaveLength(0);
  });

  it("has a tick box for what return notes usually say, each told to the assistant in a sentence", () => {
    const page = open();
    const boxes = [...page.host.querySelectorAll('s-checkbox[name="returnConditions"]')];
    expect(boxes).toHaveLength(9);
    // Read out in words that stand on their own...
    const spoken = boxes.map((box) => box.getAttribute("accessibilityLabel"));
    for (const label of [
      "Tags still attached",
      "All parts and accessories included",
      "Gift cards can't be returned",
      "Opened hygiene items can't be returned",
      "Digital products can't be returned",
      "Faulty items can always be returned",
    ]) {
      expect(spoken).toContain(label);
    }
    // ...and shown in two short lists side by side, each under the words its
    // entries finish, so the part stays one screen long.
    const returns = page.find('[data-section="policies"]')!;
    const lists = [...returns.querySelectorAll("s-stack")].filter((stack) =>
      ["Returned items must be", "Can't be returned"].includes(stack.querySelector(":scope > s-text")?.textContent ?? ""),
    );
    expect(
      lists.map((list) => [...list.querySelectorAll("s-checkbox")].map((box) => box.getAttribute("label"))),
    ).toEqual([
      ["In original packaging", "With tags attached", "Complete, with all parts", "With proof of purchase"],
      ["Sale items", "Gift cards", "Opened hygiene items", "Digital products"],
    ]);
    // The one that overrides the rest stands under both, in full.
    expect(boxes.at(-1)!.getAttribute("label")).toBe("Faulty items can always be returned");
    expect(lists.some((list) => list.contains(boxes.at(-1)!))).toBe(false);
    // Short enough never to wrap in half a section.
    for (const list of lists) {
      for (const box of list.querySelectorAll("s-checkbox")) {
        expect(box.getAttribute("label")!.length).toBeLessThanOrEqual(24);
      }
    }
  });
});

describe("what Shopify already answers is not asked, and not reported either", () => {
  const cleanUp = () => {
    act(() => root?.unmount());
    document.body.replaceChildren();
  };
  /** The Returns and Shipping sections: everything the Policies part shows. */
  const policies = (page: ReturnType<typeof open>) => page.find('[data-section="policies"]')!;

  it("shows no status from Shopify in the Policies part: no line, no badge, no list of rates, no link", () => {
    const stores: Array<Parameters<typeof open>[0]> = [
      {},
      { shipping: LIVE_RATES },
      { shipping: { ...LIVE_RATES, processingDays: 1, truncated: true, otherProfiles: true } },
      { shipping: ZONES_UNREAD },
      { shipping: { ...NO_SHIPPING_RATES, state: "live" }, facts: { ...FACTS, shipsTo: [] } },
      { shipping: { ...NO_SHIPPING_RATES, state: "unreachable" } },
      { facts: { syncedAt: null } },
    ];
    for (const store of stores) {
      const part = policies(open(store));
      expect(part.querySelector("s-badge")).toBeNull();
      expect(part.querySelector("s-link")).toBeNull();
      expect(part.textContent).not.toMatch(
        /from Shopify|in Shopify|Delivers to|Standard:|handed to the carrier|couldn't|approval/i,
      );
      // Every section still has something to set.
      for (const section of part.querySelectorAll("s-section")) {
        expect(section.querySelector("s-select, s-checkbox, s-text-area, s-button")).not.toBeNull();
      }
      cleanUp();
    }
  });

  it("does not ask where the store ships when Shopify has said", () => {
    const page = open({ shipping: ZONES_UNREAD });
    expect(page.isShown("shipsTo")).toBe(false);
    // Kept in the form, so a pick saved earlier is not lost.
    expect(page.field("shipsTo").closest("form")).not.toBeNull();
  });

  it("does not go by Shopify's list of shipping zones for a store that no longer ships by them", () => {
    // On a store that has moved its shipping to markets that list is left
    // behind: it would name countries the store's real settings do not.
    for (const shipping of [
      { ...NO_SHIPPING_RATES, state: "no_access" as const, model: "markets" as const },
      // Not known which the store is on: not trusted either.
      NO_SHIPPING_RATES,
    ]) {
      const page = open({ shipping });
      expect(page.isShown("shipsTo")).toBe(true);
      expect(page.field("shipsTo").getAttribute("label")).toBe("Shipping regions");
      cleanUp();
    }
  });

  it("asks where the store ships when Shopify could not be reached, or lists no countries", () => {
    expect(open({ facts: { syncedAt: null } }).isShown("shipsTo")).toBe(true);
    cleanUp();

    const none = open({ facts: { ...FACTS, shipsTo: [] }, shipping: ZONES_UNREAD });
    expect(none.isShown("shipsTo")).toBe(true);
    // One plain pick, whatever the reason it is asked.
    expect(none.field("shipsTo").getAttribute("label")).toBe("Shipping regions");
    expect(none.field("shipsTo").hasAttribute("details")).toBe(false);
  });

  it("asks nothing about shipping cost or area while the store's real rates are read live", () => {
    const page = open({ shipping: LIVE_RATES });
    // Shopify has answered, so the merchant's own picks for these are not shown...
    for (const name of ["shippingFee", "shippingAmount", "shipsTo"]) {
      expect(page.isShown(name)).toBe(false);
      // ...but stay in the form, so nothing saved earlier is lost.
      expect(page.field(name).closest("form")).not.toBeNull();
    }
    // What Shopify cannot tell is still picked.
    expect(page.isShown("processingTime")).toBe(true);
    expect(page.isShown("deliveryTime")).toBe(true);
  });

  it("keeps a typed shipping note within reach while the store's settings are read live, named as the merchant's own and optional", () => {
    const written = { ...DEFAULTS, shippingInfo: "We ship to Canada and Mexico too." };
    const live = open({ settings: written, shipping: LIVE_RATES });
    // A note that has fallen behind is the assistant's answer if Shopify
    // cannot be read, so it must be there to change or clear.
    expect(live.isShown("shippingInfo")).toBe(true);
    expect(given(live.field("shippingInfo")).defaultValue).toBe("We ship to Canada and Mexico too.");
    expect(live.field("shippingInfo").getAttribute("label")).toBe("Custom note on shipping (optional)");
    // The label says what it is; no line of explanation under it.
    expect(live.field("shippingInfo").hasAttribute("details")).toBe(false);
    // An empty box shows what such a note looks like, in the store's currency; it is never a value.
    expect(live.field("shippingInfo").getAttribute("placeholder")).toMatch(/^Example: We deliver .* business days\./);
    expect(live.field("shippingInfo").getAttribute("placeholder")).toContain("Shipping is 5 CAD, free on orders over 50 CAD.");

    cleanUp();
    const fallback = open({ settings: written });
    expect(fallback.isShown("shippingInfo")).toBe(true);
    // The same words whether or not Shopify's rates are read: nothing about "backup" or reading Shopify.
    expect(fallback.field("shippingInfo").getAttribute("label")).toBe("Custom note on shipping (optional)");
    // The example is a placeholder only: nothing of it is a value, so nothing of it is saved.
    expect(given(fallback.field("shippingInfo")).defaultValue).toBe("We ship to Canada and Mexico too.");
    expect(fallback.field("shippingInfo").hasAttribute("details")).toBe(false);
    expect(fallback.field("returnPolicy").hasAttribute("details")).toBe(false);

    cleanUp();
    // Where Shopify has not said which currency, the example names none, and never a guessed one.
    const unknown = open({ facts: { ...FACTS, currencyCode: undefined } });
    expect(unknown.field("shippingInfo").getAttribute("placeholder")).toContain("Shipping is 5, free on orders over 50.");
    expect(given(unknown.field("shippingInfo")).defaultValue).toBe("");

    // With no note written, it is a button, not a text box.
    cleanUp();
    const none = open({ shipping: LIVE_RATES });
    expect(none.isShown("shippingInfo")).toBe(false);
    expect(none.host.textContent).toContain("Add a custom note on shipping (optional)");
    expect(none.host.textContent).not.toMatch(/can't be read|backup/i);
    none.press("Add a custom note on shipping (optional)");
    expect(none.isShown("shippingInfo")).toBe(true);
  });

  it("asks for a delivery time only where one of the store's rates has none", () => {
    const rate = (name: string, amount: string, delivery?: string) => ({
      name,
      price: { amount, currencyCode: "USD" },
      conditions: [],
      ...(delivery ? { delivery } : {}),
    });
    const united = {
      name: "United States",
      countries: ["US"],
      restOfWorld: false,
      rates: [
        { ...rate("Standard", "8.0", "3 to 5 business days"), freeFrom: { amount: "70.0", currencyCode: "USD" } },
        rate("Express", "15.0", "1 to 2 business days"),
      ],
    };
    const canada = { name: "Canada", countries: ["CA"], restOfWorld: false, rates: [rate("International Shipping", "30.0")] };
    const onMarkets = (zones: ShippingRates["zones"]): ShippingRates => ({
      state: "live",
      model: "markets",
      otherProfiles: false,
      truncated: false,
      zones,
    });

    // Canada's rate has no delivery time in Shopify, so the pick is still offered: a plain pick.
    const page = open({ shipping: onMarkets([canada, united]) });
    expect(page.isShown("deliveryTime")).toBe(true);
    expect(page.field("ui.deliveryTimeMode").hasAttribute("details")).toBe(false);

    cleanUp();
    // Every rate says how long it takes: nothing to ask, and the earlier pick is kept.
    const timed = open({ shipping: onMarkets([united]) });
    expect(timed.isShown("deliveryTime")).toBe(false);
    expect(timed.field("deliveryTime").closest("form")).not.toBeNull();

    cleanUp();
    // With markets that were not read, the ones read cannot speak for all: still asked.
    const cut = open({ shipping: { ...onMarkets([united]), truncated: true } });
    expect(cut.isShown("deliveryTime")).toBe(true);
  });

  it("does not ask for a processing time where Shopify has one", () => {
    const page = open({ shipping: { ...LIVE_RATES, processingDays: 1 } });
    expect(page.isShown("processingTime")).toBe(false);
    expect(page.field("processingTime").closest("form")).not.toBeNull();
    // Delivery time is not something Shopify tells apps: still a pick.
    expect(page.isShown("deliveryTime")).toBe(true);
  });

  it("asks for the merchant's own picks while Shopify's rates cannot be read, or there are none", () => {
    for (const shipping of [
      { ...NO_SHIPPING_RATES, state: "no_access" as const },
      { ...NO_SHIPPING_RATES, state: "unreachable" as const },
      { ...NO_SHIPPING_RATES, state: "live" as const },
      { ...NO_SHIPPING_RATES, state: "live" as const, model: "markets" as const, truncated: true },
    ]) {
      const page = open({ facts: { ...FACTS, shipsTo: [] }, shipping });
      expect(page.isShown("shippingFee")).toBe(true);
      expect(page.isShown("shipsTo")).toBe(true);
      page.pick("shippingFee", "flat");
      expect(page.isShown("shippingAmount")).toBe(true);
      cleanUp();
    }
  });

  it("asks nothing about how shoppers pay, and says nothing about it: that is the checkout's business", () => {
    const page = open();
    expect(page.find('[name="codAvailable"]')).toBeNull();
    const headings = [...page.host.querySelectorAll("s-section")].map((section) =>
      section.getAttribute("heading"),
    );
    expect(headings).not.toContain("Payment");
    expect(page.host.textContent).not.toMatch(/online payments|your checkout takes/i);
  });

  it("has no line that only says there is nothing to set", () => {
    // What has no setting is simply not on the page: the tone of voice is the
    // same for every store, and how shoppers pay is the checkout's business.
    const text = open().host.textContent ?? "";
    expect(text).not.toContain("Tone of voice");
    expect(text).not.toMatch(/nothing to (set|type)/i);
  });

  it("has no block that only reports what was read from Shopify", () => {
    // A line from Shopify stands where a question would otherwise be asked, or
    // beside the picks it bears on. A section holding nothing to set is gone.
    const page = open();
    const sections = [...page.host.querySelectorAll("s-section")];
    expect(sections.map((section) => section.getAttribute("heading"))).toEqual([
      "Storefront chat",
      "Name and welcome",
      "Appearance",
      "Ratings and privacy",
      "Order management",
      "Delivery address",
      "Returns",
      "Shipping",
      "About your store",
      "Anything else",
      "Common questions",
    ]);
    for (const section of sections) {
      expect(
        section.querySelectorAll("[name], s-button").length,
        `"${section.getAttribute("heading")}" has something to set`,
      ).toBeGreaterThan(0);
    }
    expect(page.host.textContent).not.toMatch(
      /what the assistant already knows|from your shopify store|active products|gift cards|store details/i,
    );
  });
});

describe("saving and discarding", () => {
  it("goes back to the saved settings when the form is reset", () => {
    const page = open();
    page.toggle("orderLookupEnabled", true);
    page.pick("ui.topic.warranty", "1y");
    expect(page.dirty()).toBe(true);

    act(() => page.host.querySelector("form")!.dispatchEvent(new Event("reset", { bubbles: true })));
    expect(page.dirty()).toBe(false);
    expect(page.draft().orderLookupEnabled).toBe(false);
    expect(page.saved("topics")).toBe("{}");
  });

  it("shows the server's message on the field it refused, and marks that part", () => {
    const errors: SettingsErrors = { shippingAmount: "Enter an amount like 50 or 4.99." };
    const page = open({ errors });
    expect(page.field("shippingAmount").getAttribute("error")).toBe("Enter an amount like 50 or 4.99.");

    const host = document.createElement("div");
    document.body.appendChild(host);
    const nav = createRoot(host);
    const picked: SectionKey[] = [];
    act(() =>
      nav.render(<SectionNav active="assistant" errors={errors} onChange={(key) => picked.push(key)} />),
    );
    const buttons = [...host.querySelectorAll<HTMLButtonElement>("[role=group] button[data-part]")];
    // The label, plus words read out for the part with something to fix.
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Assistant",
      "Orders",
      "Policies (something to fix)",
      "Knowledge",
    ]);
    expect(buttons.map((button) => button.getAttribute("aria-pressed"))).toEqual([
      "true",
      "false",
      "false",
      "false",
    ]);
    // The current part is filled in, not only ticked; the one to fix is marked.
    expect(buttons.map((button) => button.getAttribute("data-mark"))).toEqual([
      "current",
      null,
      "wrong",
      null,
    ]);
    expect(buttons.map((button) => button.querySelectorAll("svg").length)).toEqual([1, 0, 1, 0]);
    const css = host.querySelector("style")!.textContent!;
    expect(css).toMatch(/\.shopi-nav-item\[aria-pressed="true"\] \{\s+background: #303030;\s+color: #ffffff;/);
    // Not Shopify's group of buttons: it leaves a filled button out.
    expect(host.querySelector("s-button-group")).toBeNull();
    act(() => buttons[2].dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(picked).toEqual(["policies"]);
    act(() => nav.unmount());
  });
});

describe("the document the assistant reads", () => {
  const control = (over: Partial<KnowledgeFileControl> = {}) => {
    const calls = { uploaded: [] as File[], removed: 0 };
    const given: KnowledgeFileControl = {
      file: null,
      busy: false,
      error: "",
      onUpload: (file) => calls.uploaded.push(file),
      onRemove: () => (calls.removed += 1),
      pick: async () => new File(["Sizes run small."], "size-guide.txt", { type: "text/plain" }),
      ...over,
    };
    return { given, calls };
  };
  const part = (page: ReturnType<typeof open>) => page.find("[data-knowledge-file]")!;
  const press = async (page: ReturnType<typeof open>, label: string) => {
    const button = [...part(page).querySelectorAll("s-button")].find(
      (candidate) => candidate.textContent?.trim() === label,
    )!;
    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  };

  it("is offered under Knowledge as one button, and sends the file the moment it is picked", async () => {
    const { given: knowledgeFile, calls } = control();
    const page = open({ knowledgeFile });
    expect(part(page).closest('[data-section="knowledge"]')).not.toBeNull();
    expect(part(page).querySelector("s-button")!.textContent).toBe("Upload a PDF or text file");
    // What a file may be is said beside the button, in the limits' own numbers: the merchant asked for it.
    expect(part(page).querySelector("[data-knowledge-file-limits]")!.textContent).toBe(
      "A PDF of up to 15 pages, or a text file (.txt or .md), with at most 50,000 characters of text.",
    );
    expect(KNOWLEDGE_FILE_LIMITS_NOTE).toContain(String(KNOWLEDGE_FILE_MAX_PAGES));
    expect(KNOWLEDGE_FILE_LIMITS_NOTE).toContain(KNOWLEDGE_FILE_MAX_CHARS.toLocaleString("en-US"));
    // The file's size is no limit of the document's, and is not said.
    expect(KNOWLEDGE_FILE_LIMITS_NOTE).not.toMatch(/MB/);
    // Nothing to type, and no file input left in the settings form to count as a change.
    expect(page.typedOnShow()).toEqual(FILLED_IN);
    expect(page.host.querySelector('input[type="file"]')).toBeNull();

    await press(page, "Upload a PDF or text file");
    expect(calls.uploaded.map((file) => file.name)).toEqual(["size-guide.txt"]);
    // It is not one of the settings: the page has nothing unsaved for it.
    expect(page.dirty()).toBe(false);
  });

  it("shows the document it has by name, with the ways to replace and remove it", async () => {
    const { given: knowledgeFile, calls } = control({ file: { name: "size-guide.pdf", chars: 4210 } });
    const page = open({ knowledgeFile });
    expect(part(page).textContent).toContain("size-guide.pdf");
    expect(part(page).textContent).toContain("Treat this as public");
    expect(part(page).textContent).not.toContain("Upload a PDF or text file");

    await press(page, "Replace");
    await press(page, "Remove");
    expect(calls.uploaded).toHaveLength(1);
    expect(calls.removed).toBe(1);
  });

  it("keeps Replace and Remove in reach beside a long name with nowhere to break", () => {
    const name = "Assessment_Study_Guide_Vol2_SQL_TS_JS_NextJS_PostgreSQL_Redis_FastAPI_GCP.pdf";
    const page = open({ knowledgeFile: control({ file: { name, chars: 48_000 } }).given });
    const named = part(page).querySelector("[data-knowledge-file-name]") as HTMLElement;
    expect(named.textContent).toBe(name);
    // The name may break anywhere and can never be wider than the section.
    expect(named.style.overflowWrap).toBe("anywhere");
    expect(named.style.gridTemplateColumns).toMatch(/minmax\(0(px)?, 1fr\)/);
    // The buttons are on a line of their own, not in the row the name can fill.
    const buttons = [...part(page).querySelectorAll("s-button")];
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(["Replace", "Remove"]);
    for (const button of buttons) expect(named.contains(button)).toBe(false);
  });

  it("turns a file that is too large away without sending it, and shows why a file was refused", async () => {
    const large = new File([new Uint8Array(KNOWLEDGE_FILE_MAX_BYTES + 1)], "catalogue.pdf");
    const { given: knowledgeFile, calls } = control({ pick: async () => large });
    const page = open({ knowledgeFile });
    await press(page, "Upload a PDF or text file");
    expect(calls.uploaded).toEqual([]);
    expect(part(page).querySelector('s-text[tone="critical"]')!.textContent).toBe(KNOWLEDGE_FILE_ERRORS.tooBig);

    act(() => root?.unmount());
    document.body.replaceChildren();
    const refused = open({ knowledgeFile: control({ error: KNOWLEDGE_FILE_ERRORS.noText }).given });
    expect(part(refused).querySelector('s-text[tone="critical"]')!.textContent).toBe(KNOWLEDGE_FILE_ERRORS.noText);
  });

  it("does nothing when the merchant closes the file picker, or while a file is on its way", async () => {
    const closed = control({ pick: async () => null });
    const page = open({ knowledgeFile: closed.given });
    await press(page, "Upload a PDF or text file");
    expect(closed.calls.uploaded).toEqual([]);

    act(() => root?.unmount());
    document.body.replaceChildren();
    const busy = control({ busy: true });
    const waiting = open({ knowledgeFile: busy.given });
    await press(waiting, "Upload a PDF or text file");
    expect(busy.calls.uploaded).toEqual([]);
  });

  it("is not offered where there is nowhere to send a file", () => {
    expect(open().find("[data-knowledge-file]")).toBeNull();
  });
});

describe("moving between the parts of Settings", () => {
  function bar(start: SectionKey) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const nav = createRoot(host);
    const state = { active: start, went: [] as SectionKey[] };
    const draw = () =>
      act(() =>
        nav.render(
          <SectionNav active={state.active} errors={{}} onChange={go} />,
        ),
      );
    const go = (key: SectionKey) => {
      state.went.push(key);
      state.active = key;
      draw();
    };
    draw();
    const arrows = () => [...host.querySelectorAll<HTMLButtonElement>(".shopi-nav .shopi-nav-arrow")];
    return {
      host,
      state,
      back: () => arrows()[0],
      on: () => arrows()[1],
      current: () => host.querySelector('.shopi-nav [aria-pressed="true"]')!.textContent,
      press: (button: Element) => act(() => button.dispatchEvent(new MouseEvent("click", { bubbles: true }))),
      key: (name: string) =>
        act(() =>
          host
            .querySelector(".shopi-nav")!
            .dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })),
        ),
      close: () => act(() => nav.unmount()),
    };
  }

  it("has an arrow at each end of the bar, to the part before and the part after", () => {
    const nav = bar("assistant");
    // Nothing before the first part.
    expect(nav.back().disabled).toBe(true);
    expect(nav.on().getAttribute("aria-label")).toBe("On to Orders");
    // The arrows sit at the two ends, around the parts.
    const all = [...nav.host.querySelectorAll(".shopi-nav button")];
    expect(all[0]).toBe(nav.back());
    expect(all.at(-1)).toBe(nav.on());

    nav.press(nav.on());
    nav.press(nav.on());
    expect(nav.current()).toBe("Policies");
    expect(nav.back().getAttribute("aria-label")).toBe("Back to Orders");

    nav.press(nav.on());
    expect(nav.current()).toBe("Knowledge");
    // Nothing after the last, and pressing it goes nowhere.
    expect(nav.on().disabled).toBe(true);
    nav.press(nav.on());
    nav.press(nav.back());
    expect(nav.state.went).toEqual(["orders", "policies", "knowledge", "policies"]);
    nav.close();
  });

  it("moves with the left and right arrow keys, and keeps the focus on the current part", () => {
    const nav = bar("orders");
    nav.key("ArrowRight");
    expect(nav.current()).toBe("Policies");
    expect(document.activeElement!.textContent).toBe("Policies");
    nav.key("ArrowLeft");
    nav.key("ArrowLeft");
    expect(nav.current()).toBe("Assistant");
    // No further than the ends, and other keys are left alone.
    nav.key("ArrowLeft");
    nav.key("ArrowDown");
    expect(nav.state.went).toEqual(["policies", "orders", "assistant"]);
    nav.close();
  });

  it("has no second set of buttons at the foot of a part, and never saves by moving", () => {
    const nav = bar("assistant");
    expect(nav.host.querySelector(".shopi-steps")).toBeNull();
    expect(nav.host.textContent).not.toMatch(/Next|Back/);
    // None of them is a submit button: moving about never saves.
    for (const button of nav.host.querySelectorAll("button")) expect(button.type).toBe("button");
    nav.close();
  });
});

describe("the storefront preview", () => {
  function preview(props: Partial<Parameters<typeof PreviewWindow>[0]> = {}) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const sent: string[] = [];
    act(() =>
      root!.render(
        <PreviewWindow
          name="Mia"
          greeting="Hello from Alpine!"
          entries={[]}
          pending={false}
          ratings
          blocked={null}
          onSend={(text) => sent.push(text)}
          onReset={() => {}}
          {...props}
        />,
      ),
    );
    return { host, sent };
  }

  it("shows the name and the welcome, and sends what is typed", () => {
    const { host, sent } = preview();
    expect(host.textContent).toContain("Mia");
    expect(host.textContent).toContain("Hello from Alpine!");
    // Nothing to rate before the assistant has answered.
    expect(host.textContent).not.toContain("How is this chat going?");

    const input = host.querySelector<HTMLInputElement>('input[name="message"]')!;
    input.value = "  Do you ship to Canada?  ";
    act(() => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(sent).toEqual(["  Do you ship to Canada?  "]);
    expect(input.value).toBe("");
  });

  it("is drawn in the color and corner picked, with text that can be read on the color", () => {
    const rgb = (hex: string) =>
      `rgb(${[1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(", ")})`;
    const drawn = (host: HTMLElement) => {
      const header = host.querySelector<HTMLElement>("[data-preview] > div")!;
      const row = host.querySelector<HTMLElement>("[data-launcher]")!;
      const bubble = row.querySelector<HTMLElement>("span")!;
      return {
        header: [header.style.background, header.style.color],
        send: host.querySelector<HTMLElement>('button[type="submit"]')!.style.background,
        bubble: [bubble.style.background, bubble.style.color],
        side: [row.dataset.launcher, row.style.justifyContent],
      };
    };

    // Left as it was: the app's own color, bottom right.
    expect(drawn(preview().host)).toEqual({
      header: [rgb(DEFAULT_ACCENT), "rgb(255, 255, 255)"],
      send: rgb(DEFAULT_ACCENT),
      bubble: [rgb(DEFAULT_ACCENT), "rgb(255, 255, 255)"],
      side: ["right", "flex-end"],
    });

    act(() => root?.unmount());
    document.body.replaceChildren();
    // A light color gets dark text, as the widget gives it.
    expect(readableOn("#FFE680")).toBe("#111111");
    expect(drawn(preview({ accent: "#FFE680", position: "left" }).host)).toEqual({
      header: [rgb("#FFE680"), "rgb(17, 17, 17)"],
      send: rgb("#FFE680"),
      bubble: [rgb("#FFE680"), "rgb(17, 17, 17)"],
      side: ["left", "flex-start"],
    });

    act(() => root?.unmount());
    document.body.replaceChildren();
    // Half typed in Settings: not a color yet, so the app's own stands in.
    expect(drawn(preview({ accent: "#ab1" }).host).header[0]).toBe(rgb(DEFAULT_ACCENT));
  });

  it("offers questions to try under the chat, not inside it", () => {
    const { host } = preview();
    // The widget's own suggested questions are a theme setting: none are made up here.
    expect(host.querySelectorAll("[data-preview] button")).toHaveLength(2);

    const tryHost = document.createElement("div");
    document.body.appendChild(tryHost);
    const tryRoot = createRoot(tryHost);
    const asked: string[] = [];
    const render = (disabled: boolean) =>
      act(() =>
        tryRoot.render(
          <TryAsking
            questions={["What are your best sellers?", "Where is my order?"]}
            disabled={disabled}
            onAsk={(question) => asked.push(question)}
          />,
        ),
      );
    render(false);
    const buttons = () => [...tryHost.querySelectorAll("s-button")];
    expect(buttons().map((button) => button.textContent)).toEqual([
      "What are your best sellers?",
      "Where is my order?",
    ]);
    act(() => buttons()[1].dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(asked).toEqual(["Where is my order?"]);

    render(true);
    expect(buttons().every((button) => button.hasAttribute("disabled"))).toBe(true);
    act(() => tryRoot.unmount());
  });

  it("shows replies as text, never as markup, with the product cards under them", () => {
    const { host } = preview({
      entries: [
        { id: 1, role: "user", text: "<b>hi</b>" },
        {
          id: 1.5,
          role: "assistant",
          text: "Try the **Trail Mug**. <img src=x onerror=alert(1)>",
          cards: [{ title: "Trail Mug", price: "18.0 USD" }],
        },
      ],
    });
    expect(host.querySelector("b")).toBeNull();
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("<b>hi</b>");
    expect(host.textContent).toContain("Trail Mug18.0 USD");
    expect(host.textContent).toContain("How is this chat going?");
  });

  it("sends nothing while changes are unsaved", () => {
    const { host, sent } = preview({ blocked: "Save your changes to chat with them." });
    const input = host.querySelector<HTMLInputElement>('input[name="message"]')!;
    expect(input.disabled).toBe(true);
    for (const button of host.querySelectorAll<HTMLButtonElement>("button")) {
      if (button.getAttribute("aria-label") !== "Start a new chat") expect(button.disabled).toBe(true);
    }
    act(() => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(sent).toEqual([]);
  });
});
