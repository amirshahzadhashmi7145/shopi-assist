/**
 * Everything a merchant picks in Settings instead of typing it: what is
 * stored, what the merchant reads, and what the assistant is told.
 *
 * The settings pages draw their lists from here and the server checks what
 * is saved against the same lists, so a choice can never be offered that the
 * server would refuse, and a new choice is added in one place.
 *
 * Nothing here touches Shopify, the database or an LLM.
 */
import { DEFAULT_GREETING } from "./assistant-defaults";
import type { SettingsField } from "./settings.server";

export const NOT_SET = "Not set";

/**
 * How "not set" travels from a list on the page to the server. A setting
 * that is not set is the empty string everywhere else, but Shopify's select
 * cannot carry one: an option whose value is empty sends its text instead
 * ("Not set"), which no list of choices holds, so every save was refused
 * while any pick was left unset. The page puts this in the option's place
 * and both ends read it back as the empty string (`unsetToEmpty`).
 */
export const UNSET = "unset";

/** What a list on the page sent, as the setting it stands for. */
export const unsetToEmpty = (value: string): string => (value === UNSET ? "" : value);

// ---------------------------------------------------------------------------
// Store policies
// ---------------------------------------------------------------------------

/** Policy picks. The empty string always means "not set". */
export const POLICY_CHOICES = {
  returnWindow: ["", "none", "7", "14", "30", "60", "90"],
  returnShipping: ["", "customer", "free"],
  exchanges: ["", "yes", "no"],
  refundMethod: ["", "original", "credit", "either"],
  processingTime: ["", "same_day", "1_2", "3_5"],
  deliveryTime: ["", "2_4", "3_5", "5_8", "7_14"],
  shipsTo: ["", "domestic", "international"],
  shippingFee: ["", "free", "free_over", "flat", "calculated"],
} as const;

export type PolicyField = keyof typeof POLICY_CHOICES;

/**
 * The return window is the one pick that is not only a list: beside the
 * usual lengths the merchant can give a number of days of their own. Stored
 * as the list's own values ("", "none", "30") or that number as text ("45").
 */
export const MAX_RETURN_DAYS = 365;

/** A number of days a return window can be, as text: "1" to "365", no leading zero. */
export const isReturnDays = (value: string): boolean =>
  /^[1-9]\d{0,2}$/.test(value) && Number(value) <= MAX_RETURN_DAYS;

/** Not set, no returns, or a number of days. */
export const isReturnWindow = (value: unknown): value is string =>
  typeof value === "string" && (value === "" || value === "none" || isReturnDays(value));

/**
 * Delivery time is the other: beside the listed ranges the merchant can give
 * one of their own. Stored the way the listed ones are, the shortest and the
 * longest number of business days with a line between: "10_20", or "3_3" for
 * three days exactly.
 */
export const MAX_DELIVERY_DAYS = 90;

/** The two ends of a delivery time, or null when it is not one. */
export function readDeliveryDays(value: string): { from: number; to: number } | null {
  const found = /^([1-9]\d?)_([1-9]\d?)$/.exec(value);
  if (!found) return null;
  const from = Number(found[1]);
  const to = Number(found[2]);
  return from <= to && to <= MAX_DELIVERY_DAYS ? { from, to } : null;
}

/** Not set, or a range of business days. */
export const isDeliveryTime = (value: unknown): value is string =>
  typeof value === "string" && (value === "" || readDeliveryDays(value) !== null);

/** What the merchant reads for each pick. Every choice must have a label. */
export const POLICY_LABELS: {
  [Field in PolicyField]: Record<(typeof POLICY_CHOICES)[Field][number], string>;
} = {
  returnWindow: {
    "": NOT_SET,
    none: "No returns",
    "7": "7 days",
    "14": "14 days",
    "30": "30 days",
    "60": "60 days",
    "90": "90 days",
  },
  returnShipping: { "": NOT_SET, customer: "The customer pays", free: "Free returns" },
  exchanges: { "": NOT_SET, yes: "Exchanges offered", no: "No exchanges" },
  refundMethod: {
    "": NOT_SET,
    original: "Original payment method",
    credit: "Store credit",
    either: "Customer chooses",
  },
  processingTime: {
    "": NOT_SET,
    same_day: "Same business day",
    "1_2": "1 to 2 business days",
    "3_5": "3 to 5 business days",
  },
  deliveryTime: {
    "": NOT_SET,
    "2_4": "2 to 4 business days",
    "3_5": "3 to 5 business days",
    "5_8": "5 to 8 business days",
    "7_14": "7 to 14 business days",
  },
  shipsTo: { "": NOT_SET, domestic: "My country only", international: "Internationally" },
  shippingFee: {
    "": NOT_SET,
    free: "Free on every order",
    free_over: "Free over an order amount",
    flat: "Flat rate per order",
    calculated: "Calculated at checkout",
  },
};

/** The shipping picks that come with an amount: the threshold, or the rate. */
export const SHIPPING_FEES_WITH_AMOUNT: readonly string[] = ["free_over", "flat"];

/** What an item must be, or must not be, to be returned. Several can apply. */
export const RETURN_CONDITIONS = [
  // What an item must be to come back...
  "packaging",
  "tags",
  "complete",
  "receipt",
  // ...what never comes back...
  "no_sale",
  "no_gift_cards",
  "no_hygiene",
  "no_digital",
  // ...and what always can.
  "faulty_ok",
] as const;
export type ReturnCondition = (typeof RETURN_CONDITIONS)[number];

/**
 * How the conditions are set out for ticking: two short lists side by side,
 * each under the words its entries finish, and under them the one that
 * overrides the rest. Every condition is in exactly one of them.
 */
export const RETURN_CONDITION_GROUPS = [
  {
    key: "must",
    label: "Returned items must be",
    conditions: ["packaging", "tags", "complete", "receipt"],
  },
  {
    key: "never",
    label: "Can't be returned",
    conditions: ["no_sale", "no_gift_cards", "no_hygiene", "no_digital"],
  },
  { key: "always", label: "", conditions: ["faulty_ok"] },
] as const satisfies ReadonlyArray<{ key: string; label: string; conditions: readonly ReturnCondition[] }>;

/** What the merchant ticks, under its list's heading. Short, so it never wraps. */
export const RETURN_CONDITION_SHORT: Record<ReturnCondition, string> = {
  packaging: "In original packaging",
  tags: "With tags attached",
  complete: "Complete, with all parts",
  receipt: "With proof of purchase",
  no_sale: "Sale items",
  no_gift_cards: "Gift cards",
  no_hygiene: "Opened hygiene items",
  no_digital: "Digital products",
  faulty_ok: "Faulty items can always be returned",
};

/** Each condition in words that stand on their own, as it is read out. */
export const RETURN_CONDITION_LABELS: Record<ReturnCondition, string> = {
  packaging: "In original packaging",
  tags: "Tags still attached",
  complete: "All parts and accessories included",
  receipt: "Proof of purchase needed",
  no_sale: "Sale items can't be returned",
  no_gift_cards: "Gift cards can't be returned",
  no_hygiene: "Opened hygiene items can't be returned",
  no_digital: "Digital products can't be returned",
  faulty_ok: "Faulty items can always be returned",
};

const RETURN_CONDITION_SAYS: Record<ReturnCondition, string> = {
  packaging: "Items must be in their original packaging.",
  tags: "Tags must still be attached.",
  complete: "Items must come back with all their parts, accessories and any free gift.",
  receipt: "Proof of purchase is needed.",
  no_sale: "Sale items cannot be returned.",
  no_gift_cards: "Gift cards cannot be returned.",
  no_hygiene:
    "For hygiene reasons, items such as underwear, swimwear, earrings and cosmetics cannot be returned once opened or worn.",
  no_digital: "Digital products and downloads cannot be returned.",
  faulty_ok:
    "An item that arrives faulty, damaged or not as ordered can always be returned, whatever the other conditions say.",
};

/**
 * Beside the listed conditions a store can add ones of its own to either
 * list: what a returned item must be, and what can't be returned. Kept with
 * the picked ones, each as its list's name, a colon and the merchant's words
 * ("must:In a resaleable state", "never:Clearance items").
 *
 * One of its own is a tick box like a listed one, and stays in its list when
 * it is unticked, to be ticked again later. A listed one that is unticked is
 * simply not kept; the store's own has to be, or its words would be lost. It
 * is kept with "-off" after its list's name ("must-off:In a resaleable
 * state"), and such an entry is no condition: the assistant is never told it.
 */
export const OWN_CONDITION_GROUPS = ["must", "never"] as const;
export type OwnConditionGroup = (typeof OWN_CONDITION_GROUPS)[number];
/** How many of its own a store can add to each list, and how long each can be. */
export const MAX_OWN_CONDITIONS = 5;
export const MAX_OWN_CONDITION = 80;

/** A condition in the merchant's own words: which list it is in, the words, tidied, and whether it is ticked. */
export function readOwnCondition(
  value: unknown,
): { group: OwnConditionGroup; text: string; on: boolean } | null {
  const found = typeof value === "string" ? /^(must|never)(-off)?:([\s\S]*)$/.exec(value) : null;
  if (!found) return null;
  return {
    group: found[1] as OwnConditionGroup,
    text: found[3].replace(/\s+/g, " ").trim(),
    on: !found[2],
  };
}

export const ownCondition = (group: OwnConditionGroup, text: string, on = true): string =>
  `${group}${on ? "" : "-off"}:${text}`;

/** The conditions that hold: the listed ones picked, and the store's own that are ticked. */
export const conditionsInForce = (conditions: readonly string[]): string[] =>
  conditions.filter((entry) => readOwnCondition(entry)?.on !== false);

/**
 * The conditions as they are kept: the listed ones in the list's own order,
 * then the store's own, ticked or not, list by list, in the order they were
 * added. One left empty is no condition, and the same words twice in a list
 * are one (the first, ticked or not).
 * Anything else is left out: check with `returnConditionsError` first where
 * that should be refused instead.
 */
export function cleanReturnConditions(raw: readonly unknown[]): string[] {
  const listed: string[] = RETURN_CONDITIONS.filter((condition) => raw.includes(condition));
  const own: string[] = [];
  for (const group of OWN_CONDITION_GROUPS) {
    const seen = new Set<string>();
    for (const entry of raw) {
      const read = readOwnCondition(entry);
      if (!read || read.group !== group || !read.text) continue;
      const key = read.text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      own.push(ownCondition(group, read.text, read.on));
    }
  }
  return [...listed, ...own];
}

/** Why a set of conditions cannot be saved, or nothing. */
export function returnConditionsError(raw: readonly unknown[]): string {
  const known = raw.every(
    (entry) => (RETURN_CONDITIONS as readonly unknown[]).includes(entry) || readOwnCondition(entry) !== null,
  );
  if (!known) return "Choose from the listed conditions.";
  const own = cleanReturnConditions(raw).map(readOwnCondition).filter((read) => read !== null);
  if (own.some((read) => read.text.length > MAX_OWN_CONDITION)) {
    return `Keep each of your own conditions under ${MAX_OWN_CONDITION} characters.`;
  }
  if (OWN_CONDITION_GROUPS.some((group) => own.filter((read) => read.group === group).length > MAX_OWN_CONDITIONS)) {
    return `Add up to ${MAX_OWN_CONDITIONS} of your own to each list.`;
  }
  return "";
}

/** The picked conditions as one line for the assistant, or nothing. */
export function describeReturnConditions(conditions: readonly string[]): string {
  const listed = (group: "must" | "never" | "always") =>
    RETURN_CONDITION_GROUPS.find((entry) => entry.key === group)!
      .conditions.filter((condition) => conditions.includes(condition))
      .map((condition) => RETURN_CONDITION_SAYS[condition]);
  // The merchant's words as they wrote them, without a full stop of their own.
  const own = (group: OwnConditionGroup) =>
    cleanReturnConditions(conditions)
      .map(readOwnCondition)
      // One the store has unticked is kept for later, and is no condition now.
      .filter((read) => read?.group === group && read.on)
      .map((read) => read!.text.replace(/[.;,\s]+$/, ""))
      .filter(Boolean);
  const mustOwn = own("must");
  const neverOwn = own("never");
  const says = [
    ...listed("must"),
    mustOwn.length ? `Returned items must also be: ${mustOwn.join("; ")}.` : "",
    ...listed("never"),
    neverOwn.length ? `These cannot be returned either: ${neverOwn.join("; ")}.` : "",
    ...listed("always"),
  ].filter(Boolean);
  return says.length ? `Return conditions: ${says.join(" ")}` : "";
}

// ---------------------------------------------------------------------------
// Common questions
// ---------------------------------------------------------------------------

/** Marks an answer the merchant wrote, as opposed to one picked from the list. */
export const CUSTOM_PREFIX = "custom:";
export const MAX_CUSTOM_ANSWER = 300;

interface TopicOption {
  value: string;
  /** What the merchant picks. */
  label: string;
  /** What the assistant is told. */
  says: string;
}

interface Topic {
  key: string;
  label: string;
  /** The kind of question it answers, shown to the merchant as a hint. */
  asks: string;
  options: readonly TopicOption[];
}

/**
 * Questions shoppers ask most that a store's catalog and policy pages do not
 * answer. Each has a few ready answers; the merchant picks one, writes their
 * own, or leaves it unset, in which case the assistant says it is not sure.
 */
export const TOPICS = [
  {
    key: "warranty",
    label: "Warranty",
    asks: "Is there a warranty?",
    options: [
      { value: "none", label: "No warranty", says: "Warranty: products are sold without a warranty." },
      { value: "30d", label: "30 days", says: "Warranty: products have a 30-day warranty." },
      { value: "90d", label: "90 days", says: "Warranty: products have a 90-day warranty." },
      { value: "6m", label: "6 months", says: "Warranty: products have a 6-month warranty." },
      { value: "1y", label: "1 year", says: "Warranty: products have a 1-year warranty." },
      { value: "2y", label: "2 years", says: "Warranty: products have a 2-year warranty." },
      { value: "lifetime", label: "Lifetime", says: "Warranty: products have a lifetime warranty." },
      {
        value: "manufacturer",
        label: "Manufacturer's warranty",
        says: "Warranty: products are covered by their manufacturer's warranty, whose length depends on the product.",
      },
    ],
  },
  {
    key: "hours",
    label: "Support hours",
    asks: "When can I reach a person?",
    options: [
      {
        value: "weekdays_9_5",
        label: "Monday to Friday, 9am to 5pm",
        says: "Support hours: the store's team answers Monday to Friday, 9am to 5pm, store time.",
      },
      {
        value: "weekdays_9_6",
        label: "Monday to Friday, 9am to 6pm",
        says: "Support hours: the store's team answers Monday to Friday, 9am to 6pm, store time.",
      },
      {
        value: "mon_sat_9_6",
        label: "Monday to Saturday, 9am to 6pm",
        says: "Support hours: the store's team answers Monday to Saturday, 9am to 6pm, store time.",
      },
      {
        value: "everyday_9_5",
        label: "Every day, 9am to 5pm",
        says: "Support hours: the store's team answers every day, 9am to 5pm, store time.",
      },
      {
        value: "everyday_9_9",
        label: "Every day, 9am to 9pm",
        says: "Support hours: the store's team answers every day, 9am to 9pm, store time.",
      },
    ],
  },
] as const satisfies readonly Topic[];

export type TopicKey = (typeof TOPICS)[number]["key"];
/** Per topic: a listed answer's value, or "custom:" followed by the merchant's own words. */
export type TopicAnswers = Partial<Record<TopicKey, string>>;

export const TOPIC_KEYS = TOPICS.map((topic) => topic.key) as TopicKey[];

const isTopicKey = (key: string): key is TopicKey => (TOPIC_KEYS as string[]).includes(key);

/** A stored answer split into what the list shows and what was typed. */
export function readTopicAnswer(stored: string | undefined): { pick: string; text: string } {
  const value = stored ?? "";
  return value.startsWith(CUSTOM_PREFIX)
    ? { pick: "custom", text: value.slice(CUSTOM_PREFIX.length) }
    : { pick: value, text: "" };
}

/**
 * Keeps the answers that are real: a known topic with a listed answer, or the
 * merchant's own words. Anything else is dropped, so a stale or tampered
 * value never reaches the assistant.
 */
export function cleanTopicAnswers(input: unknown): TopicAnswers {
  const answers: TopicAnswers = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return answers;
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!isTopicKey(key) || typeof raw !== "string") continue;
    const topic = TOPICS.find((entry) => entry.key === key)!;
    if (raw.startsWith(CUSTOM_PREFIX)) {
      const text = raw.slice(CUSTOM_PREFIX.length).replace(/\s+/g, " ").trim();
      if (text) answers[key] = CUSTOM_PREFIX + text.slice(0, MAX_CUSTOM_ANSWER);
    } else if (topic.options.some((option) => option.value === raw)) {
      answers[key] = raw;
    }
  }
  return answers;
}

/** The chosen answers as plain lines for the assistant. Unset topics say nothing. */
export function describeTopics(answers: TopicAnswers): string {
  const lines: string[] = [];
  for (const topic of TOPICS) {
    const { pick, text } = readTopicAnswer(answers[topic.key]);
    if (pick === "custom") {
      if (text) lines.push(`${topic.label}: ${text}`);
      continue;
    }
    const option = topic.options.find((entry) => entry.value === pick);
    if (!option) continue;
    lines.push(option.says);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The assistant itself
// ---------------------------------------------------------------------------

/** Ready-made welcome messages. The first is the default. */
export const GREETING_PRESETS: readonly string[] = [
  DEFAULT_GREETING,
  "Hello! Looking for something, or need help with an order?",
  "Welcome! Ask me about products, shipping or returns.",
];

/** Where "About the business" comes from. */
export const ABOUT_STORE_CHOICES = ["shopify", "custom", "none"] as const;
export type AboutStore = (typeof ABOUT_STORE_CHOICES)[number];

/** How long transcripts are kept, to pick from. */
export const RETENTION_CHOICES: readonly number[] = [7, 30, 90, 180, 365];

export const retentionLabel = (days: number) =>
  days === 365 ? "1 year" : days === 1 ? "1 day" : `${days} days`;

// ---------------------------------------------------------------------------
// The address form
// ---------------------------------------------------------------------------

/**
 * What the form for a change of delivery address asks for, as in Shopify's
 * own checkout settings, which apps cannot read. The first value of each is
 * Shopify's default for a new store.
 */
/**
 * What a change of delivery address does. Shopify does not work out an
 * order's delivery charge again when its address changes, so a store whose
 * charge depends on the address has the order placed again instead.
 */
export const ADDRESS_CHANGE_MODES = ["direct", "reorder"] as const;
export type AddressChangeMode = (typeof ADDRESS_CHANGE_MODES)[number];

/** What the merchant reads for each: the choice, and when it is the one to pick. */
export const ADDRESS_CHANGE_LABELS: Record<AddressChangeMode, { label: string; details: string }> = {
  direct: {
    label: "Same delivery charge everywhere",
    details: "The address is updated on the order. Nothing is recalculated.",
  },
  reorder: {
    label: "Delivery charge depends on location",
    details: "The order is cancelled and a new order is placed, with shipping charges recalculated.",
  },
};

export const ORDER_FORM_CHOICES = {
  orderFirstName: ["optional", "required"],
  orderCompany: ["hidden", "optional", "required"],
  orderAddress2: ["optional", "hidden", "required"],
} as const;

export type OrderFormField = keyof typeof ORDER_FORM_CHOICES;

export const ORDER_FORM_LABELS: {
  [Field in OrderFormField]: Record<(typeof ORDER_FORM_CHOICES)[Field][number], string>;
} = {
  orderFirstName: {
    optional: "Only require last name",
    required: "Require first and last name",
  },
  orderCompany: { hidden: "Don't include", optional: "Optional", required: "Required" },
  orderAddress2: { optional: "Optional", hidden: "Don't include", required: "Required" },
};

// ---------------------------------------------------------------------------
// The four parts of Settings
// ---------------------------------------------------------------------------

export const SECTIONS = [
  { key: "assistant", label: "Assistant" },
  { key: "orders", label: "Orders" },
  { key: "policies", label: "Policies" },
  { key: "knowledge", label: "Knowledge" },
] as const;

export type SectionKey = (typeof SECTIONS)[number]["key"];

export const isSectionKey = (value: unknown): value is SectionKey =>
  SECTIONS.some((section) => section.key === value);

/**
 * Which settings each part shows, and so which ones a form for that part may
 * change. A page reads exactly these from what is submitted.
 */
export const SECTION_FIELDS = {
  assistant: [
    "enabled",
    "assistantName",
    "greeting",
    "accentColor",
    "chatRatings",
    "retentionDays",
  ],
  orders: [
    "orderLookupEnabled",
    "allowOrderCancel",
    "allowAddressChange",
    "addressChangeMode",
    "orderFirstName",
    "orderCompany",
    "orderAddress2",
    "allowOrderEdit",
    "allowReturns",
  ],
  policies: [
    "returnWindow",
    "returnConditions",
    "returnShipping",
    "exchanges",
    "refundMethod",
    "returnPolicy",
    "processingTime",
    "deliveryTime",
    "shipsTo",
    "shippingFee",
    "shippingAmount",
    "shippingInfo",
  ],
  knowledge: ["aboutStore", "businessDescription", "topics", "faq", "instructions"],
} as const satisfies Record<SectionKey, readonly SettingsField[]>;

/** The settings of several parts together, for a form that shows them all. */
export const fieldsOf = (sections: readonly SectionKey[]): SettingsField[] =>
  sections.flatMap((section) => [...SECTION_FIELDS[section]]);

/** The parts that hold a field the server refused, so the merchant is taken to it. */
export function sectionsWithErrors(errors: Partial<Record<SettingsField, string>>): SectionKey[] {
  return SECTIONS.map((section) => section.key).filter((key) =>
    (SECTION_FIELDS[key] as readonly SettingsField[]).some((field) => errors[field]),
  );
}
