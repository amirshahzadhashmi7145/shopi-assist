/**
 * Turns a question the assistant asked with its answers written out as a
 * list into the same question with the answers as buttons.
 *
 * The assistant has a tool for offering buttons, but models often write the
 * options into the reply instead. A shopper should get buttons either way,
 * so the reply is read here, after the model is done: a short list of short
 * answers that follows a question is lifted out of the text and handed to the
 * widget as choices. Lists that are not answers (products with prices, steps,
 * policy points) are left where they are.
 *
 * Nothing here touches Shopify, the database or an LLM.
 */

/** A line of a list, "- Too big" or "2. Too big", with what it says. */
export const LIST_ITEM = /^\s*(?:[-*•]|\d{1,2}[.)])\s+(.+?)\s*$/;
const MAX_CHOICES = 8;
const MAX_CHOICE_LENGTH = 50;

/** "**Too big**." -> "Too big". */
function plain(item: string): string {
  return item
    .replace(/\*\*|__|`/g, "")
    .replace(/[\s.;,?!]+$/, "")
    .trim();
}

/** Short enough, and plainly a thing to pick rather than a product, a price or a link. */
function isAnswer(item: string): boolean {
  if (!item || item.length > MAX_CHOICE_LENGTH) return false;
  if (item.split(/\s+/).length > 6) return false;
  if (/[$€£¥₹]|\d[.,]\d{2}\b|https?:|\]\(|:\s/.test(item)) return false;
  return true;
}

interface Block {
  /** Index of the block's first and last line. */
  start: number;
  end: number;
  items: string[];
}

/** The lists in a reply, each as the lines it spans. Blank lines may sit between items. */
function listBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let current: Block | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const match = LIST_ITEM.exec(lines[index]);
    if (match) {
      if (!current) {
        current = { start: index, end: index, items: [] };
        blocks.push(current);
      }
      current.items.push(plain(match[1]));
      current.end = index;
    } else if (lines[index].trim() !== "") {
      current = null;
    }
  }
  return blocks;
}

const isChoiceBlock = (block: Block) =>
  block.items.length >= 2 &&
  block.items.length <= MAX_CHOICES &&
  block.items.every(isAnswer);

export interface LiftedChoices {
  /** The reply without the list. */
  text: string;
  choices: string[];
}

/** True when the text is asking the shopper to pick or to say something. */
const isAsking = (text: string) =>
  /\?|\b(choose|select|pick|which|options?)\b/i.test(text);

/**
 * Answers written into a sentence instead of a list: "Here are some options:
 * Changed my mind, Wrong item, or Too big." The sentence that lists them is
 * taken out, and so is a closing remark after it.
 */
function liftInlineChoices(reply: string): LiftedChoices | null {
  const sentences = reply.trim().split(/(?<=[.?!])\s+/);
  for (let index = 0; index < sentences.length; index += 1) {
    const colon = sentences[index].indexOf(":");
    if (colon < 0) continue;
    const items = sentences[index]
      .slice(colon + 1)
      .split(",")
      .map((item) => plain(item.replace(/^\s*(?:or|and)\s+/i, "")))
      .filter(Boolean);
    if (items.length < 3 || items.length > MAX_CHOICES) continue;
    if (!items.every((item) => isAnswer(item) && item.split(/\s+/).length <= 4))
      continue;

    const before = sentences.slice(0, index).join(" ").trim();
    // The list's own sentence may be the question: "Which fits best: A, B, or C?"
    const opener = sentences[index].slice(0, colon).trim();
    const question = before || `${opener}?`.replace(/\?+$/, "?");
    if (!isAsking(before || opener)) continue;

    const after = sentences
      .slice(index + 1)
      .join(" ")
      .trim();
    const keepAfter = after && (after.length > 80 || after.includes("?"));
    const choices = [
      ...new Map(items.map((item) => [item.toLowerCase(), item])).values(),
    ];
    if (choices.length < 3) continue;
    return { text: keepAfter ? `${question}\n\n${after}` : question, choices };
  }
  return null;
}

/**
 * The reply's first list of answers, lifted out. Null when the reply has no
 * such list, or the list does not follow a question.
 */
export function liftChoices(reply: string): LiftedChoices | null {
  return liftListChoices(reply) ?? liftInlineChoices(reply);
}

function liftListChoices(reply: string): LiftedChoices | null {
  const lines = reply.split("\n");
  const blocks = listBlocks(lines);
  const first = blocks.findIndex(isChoiceBlock);
  if (first < 0) return null;
  const block = blocks[first];

  // What leads up to the list has to be asking something.
  const before = lines.slice(0, block.start).join("\n").trim();
  const leadIn = before.split(/\n\s*\n/).pop() ?? "";
  if (!isAsking(leadIn)) return null;

  // "Which order? Here are your recent orders to choose from:" keeps the
  // question and loses the announcement of a list that is no longer there.
  const sentences = before.split(/(?<=[.?!])\s+/);
  const last = sentences[sentences.length - 1] ?? "";
  const question =
    last.trim().endsWith(":") &&
    sentences.slice(0, -1).some((sentence) => sentence.includes("?"))
      ? sentences.slice(0, -1).join(" ").trim()
      : before;
  if (!question) return null;

  // One question at a time: a second list of answers further down is the
  // next question, which the assistant asks again once this one is answered.
  // Otherwise what follows stays, unless it is only a closing pleasantry.
  const after = lines
    .slice(block.end + 1)
    .join("\n")
    .trim();
  const moreChoices = blocks.slice(first + 1).some(isChoiceBlock);
  const keepAfter =
    !moreChoices && after && (after.length > 80 || after.includes("?"));

  const choices = [
    ...new Map(block.items.map((item) => [item.toLowerCase(), item])).values(),
  ];
  if (choices.length < 2) return null;
  return { text: keepAfter ? `${question}\n\n${after}` : question, choices };
}

/** The last sentence of a reply, when it is a question. */
function closingQuestion(reply: string): string | null {
  const sentences = reply.trim().split(/(?<=[.?!])\s+/);
  const last = (sentences[sentences.length - 1] ?? "").trim();
  return last.endsWith("?") ? last : null;
}

/**
 * True when the reply ends by asking something a plain yes or no answers:
 * "Would you like to cancel it instead?". Not when it offers alternatives
 * ("...this one or that one?") or asks for something to be typed.
 */
export function asksYesOrNo(reply: string): boolean {
  const question = closingQuestion(reply);
  if (!question || question.length > 160) return false;
  if (
    /\bor\b|\bwhich\b|\bwhat\b|\bhow\b|\bwhen\b|\bwhere\b|\bwho\b/i.test(
      question,
    )
  )
    return false;
  return /^(would you like|do you want|shall i|should i|want me to|is that (right|correct|ok|okay)|are you sure|can i go ahead|may i)\b/i.test(
    question,
  );
}

/** True when the reply asks the shopper which of their orders they mean. */
export function asksWhichOrder(reply: string): boolean {
  // "Let me know which order..." asks it too, without a question mark.
  if (/\bwhich order\b/i.test(reply)) return true;
  return reply.includes("?") && /\bwhich one\b|\border number\b/i.test(reply);
}

/** True when the reply asks why the shopper wants to return something. */
export function asksReturnReason(reply: string): boolean {
  return (
    reply.includes("?") &&
    /\breturn/i.test(reply) &&
    // "Why would you like to return it?", not "I am not sure why the return is delayed."
    (/\breason\b/i.test(reply) ||
      /\bwhy (?:would you like|do you want|are you|did you want|you(?:['\u2019]d| would) like)\b/i.test(reply))
  );
}

/**
 * The word itself: "track", "tracks", "tracked", "tracking". Not letters
 * inside another word ("Fastrack", "soundtrack"), and not another word that
 * begins with them ("tracker", "tracksuit").
 */
const ABOUT_TRACKING = /\btrack(?:s|ed|ing)?\b/i;

/** Letters and digits only, lower case: how a tracking number is compared. */
const bare = (value: string) => value.replace(/[^a-z0-9]/gi, "").toLowerCase();

/**
 * True when the reply gives a tracking number or a tracking link that no
 * tool returned in this turn. A model shown one order's tracking number has
 * made one up for another order that had none, by changing a digit.
 *
 * Only sentences about tracking are looked at. In them, a link must be one
 * the tools returned, and anything that reads as a tracking number (eight
 * or more letters and digits, six of them digits) must be one too, unless
 * the shopper wrote it themselves (a phone number read back to them) or it
 * is a date.
 *
 * A sentence is about tracking when it says the word (`ABOUT_TRACKING`),
 * not when the letters turn up inside another: asked for black watches, the
 * model listed "Fastrack ... Analogue Watch 3247NM03", the brand was read as
 * "track" and the model number as a tracking number, and the shopper was
 * told their tracking details could not be confirmed. And what is part of a
 * product the tools returned in this turn is that product's (`products`):
 * a code in its title, the address of its page. Those are no tracking
 * details, whatever else the sentence says ("GPS tracking watch SM-R8701234").
 */
export function statesUnknownTracking(
  reply: string,
  known: readonly string[],
  shopperSaid = "",
  products: ReadonlyArray<{ title: string; url?: string | null }> = [],
): boolean {
  if (!ABOUT_TRACKING.test(reply)) return false;
  const tidy = (value: string) => value.trim().replace(/[).,]+$/, "");
  const numbers = known.map(bare).filter(Boolean);
  const links = [...known, ...products.map((product) => product.url ?? "")].filter(Boolean).map(tidy);
  const titles = products.map((product) => bare(product.title)).filter(Boolean);
  const said = bare(shopperSaid);

  for (const sentence of reply.split(/(?<=[.!?])\s+|\n+/)) {
    if (!ABOUT_TRACKING.test(sentence)) continue;
    const urls = sentence.match(/https?:\/\/[^\s)\]>"]+/gi) ?? [];
    for (const url of urls) {
      if (!links.includes(url.replace(/[).,]+$/, ""))) return true;
    }
    // A link's address holds the number too: checked above, not again here.
    const words = urls.reduce((text, url) => text.replace(url, " "), sentence);
    for (const token of words.match(/[A-Za-z0-9][A-Za-z0-9-]{6,38}[A-Za-z0-9]/g) ?? []) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(token)) continue;
      const value = bare(token);
      if (value.length < 8 || value.replace(/\D/g, "").length < 6) continue;
      if (numbers.includes(value) || (said && said.includes(value))) continue;
      // Part of the name of a product the tools gave: a model number, not a parcel's.
      if (titles.some((title) => title.includes(value))) continue;
      return true;
    }
  }
  return false;
}

/**
 * True when the reply asks the shopper for an email address or a phone
 * number: as a question, or as a request ("Please provide the email address
 * or phone number used for this order").
 */
export function asksForProof(reply: string): boolean {
  if (!/\b(e-?mail|phone number)\b/i.test(reply)) return false;
  return (
    reply.includes("?") ||
    /\b(provide|give me|share|send me|enter|i(?:'ll| will)? need|need (?:the|your|an|either))\b/i.test(reply)
  );
}

/**
 * True when the reply asks the shopper for something only they can type: an
 * order number, an email address, a phone number. Buttons do not answer such
 * a question. A model has put "I have the order number" and "I need help
 * finding it" under "What is your order number?", which answers a different
 * question and leaves the shopper pressing a button to be asked again.
 */
export function asksForTypedAnswer(reply: string): boolean {
  // Sentence by sentence: the one that names the thing has to be the one
  // that asks for it. Read across the whole reply, "We'll send a
  // confirmation email once it ships. Which size would you like?" lost the
  // sizes it offered, and so did "Your order number is #1015. Cancel it?".
  return sentencesOf(reply).some(
    (sentence) => TYPED_THING.test(sentence) && (sentence.endsWith("?") || ASKS_FOR_IT.test(sentence)),
  );
}

/** The sentences and lines of a reply, each trimmed. */
function sentencesOf(reply: string): string[] {
  return reply
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

const TYPED_THING = /\b(?:order (?:number|no\.?)|e-?mail address|phone number|(?:your|the|an|what|which) e-?mail)\b/i;
/** "Please send me...", "Send me...", "I'll need...": asked for without a question mark. */
const ASKS_FOR_IT =
  /(?:^|[,;:] )(?:please |kindly )?(?:send|give|tell|share|provide|enter|type)\b|\bplease (?:send|give|tell|share|provide|enter|type)\b|\b(?:i|we)(?:['\u2019]ll| will)? need\b/i;

/**
 * True when the reply says nothing of its own about returning the orders it
 * names: "Which of #1012, #1008 or #1007 would you like to return?", with or
 * without "Sure, I can help with a return." before it. Such a reply claims
 * nothing that needs checking. A sentence that states something about a
 * return and names an order, or gives a verdict without naming one, does:
 * "Order #1012 is too old to return.", "I've sent your return request for
 * order #1012.", "Both are returnable. Which one?" are things only Shopify
 * can say.
 */
export function onlyAsksAboutReturn(reply: string): boolean {
  const about = sentencesOf(reply).filter((sentence) => RETURN_TALK.test(sentence));
  return about.every((sentence) =>
    sentence.endsWith("?")
      ? // A question can carry a verdict too: "Would you like to return
        // order #1012, which is no longer eligible?".
        !RULES_ON_RETURN.test(sentence)
      : !NAMES_AN_ORDER.test(sentence) && !RETURN_VERDICT.test(sentence),
  );
}

const RETURN_TALK =
  /\breturn|\brefund|\beligib|\bqualif|\bsen[dt] (?:(?:it|them|this|that|something) )?back\b|\btoo (?:late|old)\b/i;
/** A ruling in so many words, wherever it stands in a sentence. */
const RULES_ON_RETURN =
  /\b(?:returnable|(?:in)?eligib\w*|qualif\w*|too (?:late|old)|no longer|expired|cannot|can(?:['\u2019]t| not| only| still)|could ?n(?:o|['\u2019])t)\b/i;
/** What a sentence about a return says when it rules on one without naming the order. */
const RETURN_VERDICT =
  /\b(?:returnable|(?:in)?eligib\w*|qualif\w*|too (?:late|old)|no longer|expired|closed|already|both|neither|none|sent|submitted|requested)\b/i;

/** True when the buttons are themselves answers to such a question: order numbers to pick from. */
export function choicesNameOrders(options: readonly string[]): boolean {
  // A number of nine digits or more is a phone number, not an order's.
  return options.some((option) => /\d{3}/.test(option) && option.replace(/\D/g, "").length < 9);
}

/** True when the shopper's message is about sending something back. */
export function asksAboutReturn(message: string): boolean {
  return /\breturn(s|ed|ing)?\b|\bsend (it|them|this|that|something) back\b/i.test(message);
}

/**
 * True when the reply speaks of returning a particular order: it names an
 * order number and says something about a return. Whether an order, or
 * anything on it, can be returned is known only from asking Shopify in that
 * turn; a model has answered it from an order's status, and from what the
 * chat said earlier about a return that had since been sent.
 */
export function speaksOfReturningAnOrder(reply: string): boolean {
  return /\breturn/i.test(reply) && NAMES_AN_ORDER.test(reply);
}

// One run of spaces at each place, never two side by side: with three in a
// row, a message of "order" and two thousand spaces took over a second to
// be found to name none (the time grows with the cube of the spaces).
const NAMES_AN_ORDER = /(?:#|\border\s*(?:(?:number|no\.?)\s*)?(?:#\s*)?)\d{3,}/i;

/**
 * The order numbers a reply names, without the "#", lower case: "#1015",
 * "order 1015" and "order number #1015" all give "1015".
 */
export function ordersNamed(reply: string): string[] {
  const found = new Set<string>();
  const pattern = /(?:#|\border\s*(?:(?:number|no\.?)\s*)?(?:#\s*)?)([A-Za-z0-9][A-Za-z0-9\-_]{2,19})/gi;
  for (const match of reply.matchAll(pattern)) {
    const name = match[1].replace(/[-_]+$/, "");
    if (/\d{3}/.test(name)) found.add(name.toLowerCase());
  }
  return [...found];
}

/**
 * True when the reply says whether a particular order can be returned: it
 * names an order and says that it, or something on it, can or cannot go
 * back ("Order #1008 cannot be returned right now because it has already
 * been delivered"). Unlike speaksOfReturningAnOrder this does not need the
 * shopper to have used the word: a model said exactly that to "and for
 * order 1008", after returns of other orders, from the order's bare status
 * and without checking that the order was the shopper's.
 *
 * An offer made in passing is not such a claim ("If you would like to
 * return something from it, tell me"), and nor is saying that a return can
 * be asked for later ("it has shipped, so it cannot be cancelled; once it
 * arrives you can ask for a return"): held to the rule, that answer to a
 * shopper cancelling an order was replaced by one about returns.
 */
export function saysWhetherOrderReturns(reply: string): boolean {
  if (!NAMES_AN_ORDER.test(reply)) return false;
  // What can be done later is no claim about the order as it stands: "Once
  // it arrives, you can return it" is the cancel tool's own "once it
  // arrives they can ask for a return" in other words, and held to the rule
  // it cost a shopper cancelling a shipped order their answer, one time in
  // three. Only where nothing is ruled out: "once delivered, it cannot be
  // returned" is still a claim.
  const said = sentencesOf(reply)
    .filter((sentence) => !(SPEAKS_OF_LATER.test(sentence) && !RULES_OUT.test(sentence)))
    .join(" ");
  return (
    // "can be returned", "cannot be returned", "you can return", "can't return anything"
    /\b(?:can(?:not|['\u2019]t| not)?|could(?: not|n['\u2019]t)?|(?:un)?able to)\s+(?:be\s+)?return(?:ed)?\b/i.test(said) ||
    // "not eligible for a return", "no items eligible for return"
    /\b(?:in)?eligible\b[^.?!\n]{0,30}\breturn|\breturn eligibility\b/i.test(said) ||
    // "a return for it is already in progress", "a return is not possible"
    /\breturn\b[^.?!\n]{0,40}\b(?:not possible|in progress)\b/i.test(said)
  );
}

/** "Once it arrives", "after it is delivered", "when you receive it". */
const SPEAKS_OF_LATER =
  /\b(?:once|when|after)\b[^.?!\n]{0,40}\b(?:arrives?|arrived|delivered|delivery|receive[sd]?|get it|have it)\b/i;
const RULES_OUT =
  /\b(?:cannot|can['\u2019]t|can not|could not|couldn['\u2019]t|unable|not|no longer|never|won['\u2019]t|ineligible)\b/i;
