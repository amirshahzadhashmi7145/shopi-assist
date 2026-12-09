/**
 * A person at the store answering a customer's chat from the Conversations
 * page: the rules that need no database.
 *
 * A message they send is kept in the chat with a role of its own ("staff"),
 * and from the first one the assistant no longer replies in that chat: what
 * the customer writes there is kept and waits for a person. The chat is told
 * apart by having such a message in it; nothing else is stored about it.
 * (The merchant asked for exactly this: a field to write from, and the
 * assistant silent once a person has written.)
 */

/** The role of a message a person at the store wrote. */
export const STAFF_ROLE = "staff";

/** The longest message a person at the store can send, the same as a customer's. */
export const STAFF_MESSAGE_MAX = 2000;

/** What a widget lists in `supports` when it can show a person's messages and ask for them. */
export const HUMAN = "human";

/**
 * What a widget too old to show a person's messages is answered with in a
 * chat a person has joined: it can neither ask for their messages nor draw
 * them, and a reloaded page runs the current widget, which can. It does not
 * say that a person is answering: a shopper is not told whether a reply is
 * the assistant's or a person's.
 */
export const HUMAN_JOINED_REPLY = "Please reload this page to see new messages in this chat.";

/** The most of a person's messages given to a widget at once. */
export const STAFF_MESSAGES_AT_ONCE = 30;

export const STAFF_REPLY_ERRORS = {
  empty: "Type a message first.",
  tooLong: `Messages can be up to ${STAFF_MESSAGE_MAX} characters. Shorten yours.`,
  missing: "That conversation is no longer on record.",
  failed: "The message couldn't be sent. Try again.",
} as const;

/** A message as a person typed it, ready to keep: null when it says nothing or is too long. */
export function readStaffMessage(value: unknown): { text: string } | { error: string } {
  if (typeof value !== "string") return { error: STAFF_REPLY_ERRORS.empty };
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
  if (!text) return { error: STAFF_REPLY_ERRORS.empty };
  if (text.length > STAFF_MESSAGE_MAX) return { error: STAFF_REPLY_ERRORS.tooLong };
  return { text };
}

/** Who said a message, of the three there are: anything unknown counts as the assistant's. */
export type Speaker = "user" | "assistant" | "staff";
export const speakerOf = (role: string): Speaker =>
  role === "user" ? "user" : role === STAFF_ROLE ? "staff" : "assistant";

/** A message of a chat as the admin draws it. */
export interface ThreadMessage {
  id: string;
  role: Speaker;
  content: string;
  /** When it was said, as an ISO date. */
  at: string;
}

/** A message a person at the store wrote, as the customer's widget is given it. */
export interface StaffMessage {
  id: string;
  text: string;
  at: string;
}
