import { Fragment } from "react";

import { parseRichText, type Inline } from "../assistant/rich-text";
import { inlineText, matchRanges } from "../assistant/text-search";

type LinkMode = "active" | "plain";

/** A stretch of text, with the parts that are being searched for marked. */
function Marked({ text, hits }: { text: string; hits: Array<[number, number]> }) {
  if (!hits.length) return <>{text}</>;
  const pieces: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  for (const [start, end] of hits) {
    if (start > cursor) pieces.push({ text: text.slice(cursor, start), hit: false });
    pieces.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) pieces.push({ text: text.slice(cursor), hit: false });
  return (
    <>
      {pieces.map((piece, index) =>
        piece.hit ? (
          <mark key={index} className="shopi-mark">
            {piece.text}
          </mark>
        ) : (
          <Fragment key={index}>{piece.text}</Fragment>
        ),
      )}
    </>
  );
}

function InlineParts({
  parts,
  links,
  highlight,
}: {
  parts: Inline[];
  links: LinkMode;
  highlight?: RegExp | null;
}) {
  // What is searched for is looked for in the line as it is read, so a
  // phrase that runs from bold text into plain text is still found whole.
  const shown = parts.map((part) => (part.type === "link" && links === "plain" ? inlineText(part) : part.text));
  const found = highlight ? matchRanges(shown.join(""), highlight) : [];
  // Where each part starts in that line.
  const starts = shown.reduce<number[]>(
    (all, text, index) => [...all, index === 0 ? 0 : all[index - 1] + shown[index - 1].length],
    [],
  );

  return (
    <>
      {parts.map((part, index) => {
        const text = shown[index];
        const from = starts[index];
        // The marks that fall in this part, counted from its own start.
        const hits = found
          .filter(([start, end]) => start < from + text.length && end > from)
          .map(([start, end]): [number, number] => [Math.max(0, start - from), Math.min(text.length, end - from)]);

        if (part.type === "bold") {
          return (
            <s-text key={index} type="strong">
              <Marked text={text} hits={hits} />
            </s-text>
          );
        }
        if (part.type === "link" && links === "active") {
          return (
            <s-link key={index} href={part.href} target="_blank">
              <Marked text={text} hits={hits} />
            </s-link>
          );
        }
        // Plain text, and a link shown as where it points instead of made clickable.
        return <Marked key={index} text={text} hits={hits} />;
      })}
    </>
  );
}

/**
 * Renders assistant output (a small, safe Markdown subset) with Polaris elements.
 *
 * Use `links="plain"` for text an anonymous visitor could have steered, such
 * as stored shopper transcripts: a link label can hide its destination, so
 * there the destination is printed and nothing is clickable.
 */
export function RichText({
  text,
  links = "active",
  highlight,
}: {
  text: string;
  links?: LinkMode;
  /** Words being searched for: marked wherever they are read. */
  highlight?: RegExp | null;
}) {
  const blocks = parseRichText(text);

  return (
    <s-stack direction="block" gap="small">
      {blocks.map((block, blockIndex) => {
        if (block.type === "list") {
          const items = block.items.map((item, itemIndex) => (
            <s-list-item key={itemIndex}>
              <InlineParts parts={item} links={links} highlight={highlight} />
            </s-list-item>
          ));
          return block.ordered ? (
            <s-ordered-list key={blockIndex}>{items}</s-ordered-list>
          ) : (
            <s-unordered-list key={blockIndex}>{items}</s-unordered-list>
          );
        }
        return (
          <s-paragraph key={blockIndex}>
            {block.lines.map((line, lineIndex) => (
              <Fragment key={lineIndex}>
                {lineIndex > 0 && <br />}
                <InlineParts parts={line} links={links} highlight={highlight} />
              </Fragment>
            ))}
          </s-paragraph>
        );
      })}
    </s-stack>
  );
}
