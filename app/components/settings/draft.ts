/**
 * What the merchant has picked in Settings so far, before saving.
 *
 * The settings controls are left to themselves (uncontrolled): this only
 * listens to what they report and keeps a copy. The copy decides what else
 * is shown (a feature's own options only once it is on, a text box only once
 * "Custom" is picked), fills in the fields that are worked out from several
 * controls, and feeds the live preview.
 *
 * Plain data in, plain data out: nothing here touches the page.
 */
import {
  CUSTOM_PREFIX,
  GREETING_PRESETS,
  MAX_OWN_CONDITION,
  MAX_OWN_CONDITIONS,
  ORDER_FORM_CHOICES,
  POLICY_CHOICES,
  RETURN_CONDITIONS,
  TOPICS,
  cleanReturnConditions,
  isReturnDays,
  ownCondition,
  readDeliveryDays,
  readOwnCondition,
  readTopicAnswer,
  type OwnConditionGroup,
  type TopicAnswers,
} from "../../assistant/setting-options";
import type { AssistantSettings } from "../../assistant/settings.server";
import { isAccent } from "../../assistant/widget-look";

/**
 * Parts that stay away until the merchant asks for them: the text boxes for
 * their own words, and the address form's options, which few stores change.
 */
export type OpenKey = "returnPolicy" | "shippingInfo" | "faq" | "instructions" | "addressForm";

/**
 * A return condition in the merchant's own words. While it is being typed it
 * is a text box; once added it is a tick box like the listed ones, ticked or
 * not, and stays in its list until it is taken out.
 */
export interface OwnCondition {
  /** Its own for as long as the page is open, so taking one away leaves the others' boxes alone. */
  id: string;
  group: OwnConditionGroup;
  /** The words, as the text box last reported them. */
  text: string;
  /** Ticked: it holds. Unticked, it is kept for later and the assistant is not told it. */
  on: boolean;
  /** Still a text box: asked for with "Add your own" and not added yet. */
  typing: boolean;
}

export interface DraftUi {
  /** Which welcome message: a preset's position as text, or "custom". */
  greetingMode: string;
  greetingText: string;
  /** The chat's colour, as the colour button last reported it. */
  accentText: string;
  /** How long returns are taken: "" for not set, a listed length, or "custom". */
  returnWindowMode: string;
  /** The merchant's own number of days, as the number field last reported it. */
  returnWindowDays: string;
  /** How long delivery takes: "" for not set, a listed range, or "custom". */
  deliveryTimeMode: string;
  /** The merchant's own shortest and longest number of days, as the number fields last reported them. */
  deliveryFrom: string;
  deliveryTo: string;
  /** The return conditions the store added itself, in the order they are shown. */
  ownConditions: OwnCondition[];
  /** Per topic: "" for not set, a listed answer's value, or "custom". */
  topicPick: Record<string, string>;
  topicText: Record<string, string>;
  open: Record<OpenKey, boolean>;
}

export interface DraftState {
  /** Each setting as its own control last reported it. */
  values: AssistantSettings;
  ui: DraftUi;
}

/** What a control reported: read off the element by the page, see useSettingsDraft. */
export interface ControlInput {
  name: string;
  /** The element's tag, lower case: "s-switch", "s-select"... */
  tag: string;
  checked: boolean;
  value: string;
  values: string[];
}

const CUSTOM = "custom";

/** A stored text as a pick: one of the presets, the merchant's own, or (where allowed) none. */
function toMode(stored: string, presets: readonly string[]): { mode: string; text: string } {
  if (!stored) return { mode: "", text: "" };
  const index = presets.indexOf(stored);
  return index >= 0 ? { mode: String(index), text: "" } : { mode: CUSTOM, text: stored };
}

function fromMode(mode: string, text: string, presets: readonly string[]): string {
  if (mode === CUSTOM) return text.trim();
  if (mode === "") return "";
  return presets[Number(mode)] ?? "";
}

export function initialDraft(settings: AssistantSettings): DraftState {
  const greeting = toMode(settings.greeting, GREETING_PRESETS);
  const listedWindow = (POLICY_CHOICES.returnWindow as readonly string[]).includes(settings.returnWindow);
  const listedDelivery = (POLICY_CHOICES.deliveryTime as readonly string[]).includes(settings.deliveryTime);
  // "Custom" starts from the range in use, so picking it changes nothing by
  // itself; from 10 to 20 days where there is none yet.
  const delivery = readDeliveryDays(settings.deliveryTime) ?? { from: 10, to: 20 };

  const topicPick: Record<string, string> = {};
  const topicText: Record<string, string> = {};
  for (const topic of TOPICS) {
    const answer = readTopicAnswer(settings.topics[topic.key]);
    topicPick[topic.key] = answer.pick;
    topicText[topic.key] = answer.text;
  }

  return {
    values: { ...settings },
    ui: {
      // A store always has a welcome message, so there is no "none" here.
      greetingMode: greeting.mode || "0",
      greetingText: greeting.text,
      accentText: settings.accentColor,
      returnWindowMode: listedWindow ? settings.returnWindow : CUSTOM,
      // "Custom" starts from the length in use, so picking it changes nothing
      // by itself; from 30 days where there is none yet.
      returnWindowDays: isReturnDays(settings.returnWindow) ? settings.returnWindow : "30",
      deliveryTimeMode: listedDelivery ? settings.deliveryTime : CUSTOM,
      deliveryFrom: String(delivery.from),
      deliveryTo: String(delivery.to),
      ownConditions: settings.returnConditions.flatMap((entry, index) => {
        const own = readOwnCondition(entry);
        return own ? [{ id: `saved${index}`, ...own, typing: false }] : [];
      }),
      topicPick,
      topicText,
      // Shown from the start only where the merchant already wrote something.
      open: {
        returnPolicy: settings.returnPolicy.length > 0,
        shippingInfo: settings.shippingInfo.length > 0,
        faq: settings.faq.length > 0,
        instructions: settings.instructions.length > 0,
        // The address form's options: on show only once one of them is no
        // longer what Shopify's own checkout starts with.
        addressForm:
          settings.orderFirstName !== ORDER_FORM_CHOICES.orderFirstName[0] ||
          settings.orderCompany !== ORDER_FORM_CHOICES.orderCompany[0] ||
          settings.orderAddress2 !== ORDER_FORM_CHOICES.orderAddress2[0],
      },
    },
  };
}

const UI_TEXT = ["greetingText", "accentText", "returnWindowDays", "deliveryFrom", "deliveryTo"] as const;
const UI_MODE = ["greetingMode", "returnWindowMode", "deliveryTimeMode"] as const;

/** The state after one control reported a change. Unknown controls change nothing. */
export function applyInput(state: DraftState, control: ControlInput): DraftState {
  const { name } = control;
  // A list of choices reports what is picked as a list, even when only one can be.
  const single = control.tag === "s-choice-list" ? (control.values[0] ?? "") : control.value;

  if (name.startsWith("ui.")) {
    const [, key, topic] = name.split(".");
    if ((UI_TEXT as readonly string[]).includes(key) || (UI_MODE as readonly string[]).includes(key)) {
      return { ...state, ui: { ...state.ui, [key]: single } };
    }
    if (key === "ownConditionOn" && topic) {
      return {
        ...state,
        ui: {
          ...state.ui,
          ownConditions: state.ui.ownConditions.map((own) =>
            own.id === topic ? { ...own, on: control.checked } : own,
          ),
        },
      };
    }
    if (key === "ownCondition" && topic) {
      return {
        ...state,
        ui: {
          ...state.ui,
          ownConditions: state.ui.ownConditions.map((own) => (own.id === topic ? { ...own, text: single } : own)),
        },
      };
    }
    if (key === "topic" && topic) {
      return { ...state, ui: { ...state.ui, topicPick: { ...state.ui.topicPick, [topic]: single } } };
    }
    if (key === "topicText" && topic) {
      return { ...state, ui: { ...state.ui, topicText: { ...state.ui.topicText, [topic]: single } } };
    }
    return state;
  }

  if (!(name in state.values)) return state;
  const field = name as keyof AssistantSettings;
  const current = state.values[field];
  const ticks = control.tag === "s-checkbox" || control.tag === "s-switch";
  const next =
    typeof current === "boolean"
      ? control.checked
      : typeof current === "number"
        ? Number(single) || current
        : Array.isArray(current)
          ? ticks
            ? // One tick box per value, all under the same name.
              [
                ...current.filter((entry) => entry !== control.value),
                ...(control.checked ? [control.value] : []),
              ]
            : control.values
          : typeof current === "string"
            ? single
            : current;
  return { ...state, values: { ...state.values, [field]: next } };
}

export function openBox(state: DraftState, key: OpenKey): DraftState {
  return { ...state, ui: { ...state.ui, open: { ...state.ui.open, [key]: true } } };
}

/**
 * An empty text box for one more condition of the store's own, while its list
 * has room for one and none is being typed there already.
 */
export function addOwnCondition(state: DraftState, group: OwnConditionGroup): DraftState {
  const own = state.ui.ownConditions;
  const inList = own.filter((entry) => entry.group === group);
  if (inList.length >= MAX_OWN_CONDITIONS || inList.some((entry) => entry.typing)) return state;
  const taken = new Set(own.map((entry) => entry.id));
  let number = own.length;
  while (taken.has(`added${number}`)) number += 1;
  return {
    ...state,
    ui: {
      ...state.ui,
      ownConditions: [...own, { id: `added${number}`, group, text: "", on: true, typing: true }],
    },
  };
}

/**
 * Turns what was typed into a tick box, ticked. Nothing typed: the text box
 * is taken away. Words already in the list: that one is ticked, and no second
 * one made. Too long: it stays a text box, which says so.
 */
export function commitOwnCondition(state: DraftState, id: string): DraftState {
  const own = state.ui.ownConditions;
  const typed = own.find((entry) => entry.id === id && entry.typing);
  if (!typed) return state;
  const text = typed.text.replace(/\s+/g, " ").trim();
  if (!text) return removeOwnCondition(state, id);
  if (text.length > MAX_OWN_CONDITION) return state;
  const same = own.find(
    (entry) => entry.id !== id && entry.group === typed.group && entry.text.toLowerCase() === text.toLowerCase(),
  );
  const next = same
    ? own.filter((entry) => entry.id !== id).map((entry) => (entry.id === same.id ? { ...entry, on: true } : entry))
    : own.map((entry) => (entry.id === id ? { ...entry, text, on: true, typing: false } : entry));
  return { ...state, ui: { ...state.ui, ownConditions: next } };
}

export function removeOwnCondition(state: DraftState, id: string): DraftState {
  return { ...state, ui: { ...state.ui, ownConditions: state.ui.ownConditions.filter((own) => own.id !== id) } };
}

function topicAnswers(ui: DraftUi): TopicAnswers {
  const answers: TopicAnswers = {};
  for (const topic of TOPICS) {
    const pick = ui.topicPick[topic.key] ?? "";
    if (pick === CUSTOM) {
      const text = (ui.topicText[topic.key] ?? "").trim();
      if (text) answers[topic.key] = CUSTOM_PREFIX + text;
    } else if (pick) {
      answers[topic.key] = pick;
    }
  }
  return answers;
}

/**
 * The colour picked, in capitals as it is stored. Anything that is not a
 * colour is passed on as it stands, for the server to refuse by name instead
 * of quietly saving another.
 */
function accentOf(ui: DraftUi): string {
  const own = ui.accentText.trim();
  return isAccent(own) ? own.toUpperCase() : own;
}

/**
 * How long returns are taken: a listed length, or the merchant's own number
 * of days. One of their own that is not a number of days (the field cleared,
 * a zero) is passed on, for the server to refuse by name instead of quietly
 * saving "not set".
 */
function returnWindowOf(ui: DraftUi): string {
  if (ui.returnWindowMode !== CUSTOM) return ui.returnWindowMode;
  const own = ui.returnWindowDays.trim();
  // "045" is 45 days; anything else that is not a whole number stays as typed.
  return /^\d+$/.test(own) ? String(Number(own)) : own || "0";
}

/**
 * How long delivery takes: a listed range, or the merchant's own two numbers
 * of days. Ones that are no range (a field cleared, the longest before the
 * shortest) are passed on, for the server to refuse by name instead of
 * quietly saving "not set".
 */
function deliveryTimeOf(ui: DraftUi): string {
  if (ui.deliveryTimeMode !== CUSTOM) return ui.deliveryTimeMode;
  const days = (typed: string) => {
    const own = typed.trim();
    return /^\d+$/.test(own) ? String(Number(own)) : own || "0";
  };
  return `${days(ui.deliveryFrom)}_${days(ui.deliveryTo)}`;
}

/**
 * The settings as they would be saved now. The fields worked out from
 * several controls (a welcome message that is a preset or the merchant's own
 * words, a colour that is a swatch or their own, the answers to common
 * questions) are filled in here.
 */
export function resolveDraft(state: DraftState): AssistantSettings {
  const { values, ui } = state;
  return {
    ...values,
    // In the list's own order, however the boxes were ticked: ticking one off
    // and on again is not a change. Then the store's own, as its boxes stand,
    // ticked or not: an empty one is no condition, and one still being typed
    // counts as it stands, so saving before pressing Add loses nothing.
    returnConditions: cleanReturnConditions([
      ...RETURN_CONDITIONS.filter((condition) => values.returnConditions.includes(condition)),
      ...ui.ownConditions.map((own) => ownCondition(own.group, own.text, own.on)),
    ]),
    greeting: fromMode(ui.greetingMode, ui.greetingText, GREETING_PRESETS),
    accentColor: accentOf(ui),
    returnWindow: returnWindowOf(ui),
    deliveryTime: deliveryTimeOf(ui),
    topics: topicAnswers(ui),
  };
}

export function sameDraft(a: AssistantSettings, b: AssistantSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
