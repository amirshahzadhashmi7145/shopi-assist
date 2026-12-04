/**
 * Finding what a merchant searched for in a conversation, the same way on
 * the server (which chats fit) and in the page (what to highlight).
 *
 * The search is for the words as they are read on the page, not as they are
 * stored: the assistant's answers are kept with their formatting marks
 * (`**#1012** cannot be returned`), and nobody types those. So a message is
 * first turned into its lines as drawn, and the phrase is looked for in each.
 */
import { parseRichText, type Inline } from "./rich-text";

/**
 * The phrase as a pattern: its words in order, with any run of spaces or
 * line breaks between them, in any letter case. null for no phrase.
 */
export function searchPattern(phrase: string): RegExp | null {
  const words = phrase.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(escaped.join("\\s+"), "gi");
}

/** Where the phrase is in a text: each as where it starts and ends. */
export function matchRanges(text: string, pattern: RegExp): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const match of text.matchAll(new RegExp(pattern.source, "gi"))) {
    if (match[0]) ranges.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
  }
  return ranges;
}

/** A text cut into the parts that are the phrase and the parts that are not. */
export function splitByMatches(text: string, pattern: RegExp | null): Array<{ text: string; hit: boolean }> {
  if (!pattern) return text ? [{ text, hit: false }] : [];
  const parts: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  for (const [start, end] of matchRanges(text, pattern)) {
    if (start > cursor) parts.push({ text: text.slice(cursor, start), hit: false });
    parts.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false });
  return parts;
}

/** One piece of the assistant's text as it is read in a stored transcript. */
export function inlineText(part: Inline): string {
  // A link is shown as where it points, not as something to press.
  if (part.type === "link") return part.text === part.href ? part.href : `${part.text} (${part.href})`;
  return part.text;
}

/**
 * A message as the lines it is drawn in: a customer's as one piece, the
 * assistant's as its paragraphs' lines and its lists' items, without their
 * formatting marks.
 */
export function visibleLines(role: string, content: string): string[] {
  if (role === "user") return [content];
  return parseRichText(content).flatMap((block) =>
    (block.type === "list" ? block.items : block.lines).map((line) => line.map(inlineText).join("")),
  );
}

/** How many times the phrase is in a message, as drawn. */
export function countMatches(role: string, content: string, pattern: RegExp): number {
  return visibleLines(role, content).reduce((total, line) => total + matchRanges(line, pattern).length, 0);
}

/**
 * The first place the phrase is in a message, with a little of what stands
 * around it; null when it is not there.
 */
export function excerpt(role: string, content: string, pattern: RegExp, around = { before: 40, after: 90 }): string | null {
  for (const line of visibleLines(role, content)) {
    const [first] = matchRanges(line, pattern);
    if (!first) continue;
    const start = Math.max(0, first[0] - around.before);
    const end = Math.min(line.length, first[1] + around.after);
    const cut = line.slice(start, end).replace(/\s+/g, " ").trim();
    return `${start > 0 ? "…" : ""}${cut}${end < line.length ? "…" : ""}`;
  }
  return null;
}
