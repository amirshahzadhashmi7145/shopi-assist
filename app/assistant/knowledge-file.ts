/**
 * The document a merchant can upload for the assistant to know (Settings,
 * Knowledge): what is accepted, how much, and how the assistant reads it.
 *
 * A document is taken up to 50,000 characters of text and a PDF up to 15
 * pages (about the same): a longer one is refused and the merchant is told
 * which limit it went past. (For a while the file's size was the only limit;
 * the merchant asked for these two, and later had the 3 MB limit on the
 * file's size taken out: a PDF's size is mostly its pictures, and one within
 * both limits was refused for them.) A short
 * document is given to the model whole, with every reply, and a longer one
 * is looked things up in, when a shopper asks (`searchDocument`, the
 * `search_store_document` tool). Given whole with every reply, a long one
 * would be paid for on every turn and would crowd out the conversation.
 */

/**
 * The most the server will take in to read. Not one of the document's
 * limits, and not said to the merchant beforehand: a guard, so that nothing
 * of any size at all is read into memory. A PDF of fifteen pages, pictures
 * included, is far inside it.
 */
export const KNOWLEDGE_FILE_MAX_BYTES = 20 * 1024 * 1024;

/** The most text a document may hold, in characters as it is kept. */
export const KNOWLEDGE_FILE_MAX_CHARS = 50_000;

/** The most pages a PDF may have. */
export const KNOWLEDGE_FILE_MAX_PAGES = 15;

/**
 * Up to this much text (about eight pages) is given to the model whole, with
 * every reply. A document with more is searched instead. Not a limit on what
 * can be uploaded.
 */
export const KNOWLEDGE_FILE_INLINE_CHARS = 20_000;

/**
 * The most text ever read back from a stored document: one kept before the
 * limit on characters may be longer than that limit, and stays as it is.
 */
export const KNOWLEDGE_FILE_TEXT_CEILING = 6 * 1024 * 1024;

/** For the browser's file picker. The server decides by the file's contents. */
export const KNOWLEDGE_FILE_ACCEPT = ".pdf,.txt,.md,application/pdf,text/plain,text/markdown";

/** What the page knows about the stored file: never its text. */
export interface KnowledgeFileInfo {
  name: string;
  /** How many characters of text were read from it. */
  chars: number;
}

/**
 * What a document may be, said beside the button that uploads one, in the
 * limits' own numbers. The merchant asked for it: before, the limits were
 * learned only from a file being refused.
 */
export const KNOWLEDGE_FILE_LIMITS_NOTE = `A PDF of up to ${KNOWLEDGE_FILE_MAX_PAGES} pages, or a text file (.txt or .md), with at most ${KNOWLEDGE_FILE_MAX_CHARS.toLocaleString("en-US")} characters of text.`;

export const KNOWLEDGE_FILE_ERRORS = {
  tooBig: `That file is too large to read (over ${KNOWLEDGE_FILE_MAX_BYTES / (1024 * 1024)} MB). Upload a smaller one.`,
  empty: "That file is empty.",
  unsupported: "Upload a PDF or a text file (.txt or .md).",
  unreadable: "That PDF couldn't be read. If it has a password, remove it and try again.",
  noText:
    "No text could be read from that file. A scanned PDF holds pictures of its pages, not text.",
  tooManyPages: "That PDF has more than 15 pages. Upload a shorter one.",
  tooLong: "That file holds more than 50,000 characters of text (about 15 pages). Upload a shorter one.",
  failed: "The file couldn't be saved. Try again.",
} as const;

// ---------------------------------------------------------------------------
// Looking something up in a long document
// ---------------------------------------------------------------------------

/** About how long a passage is, and the longest one given to the model. */
const PASSAGE_CHARS = 900;
const PASSAGE_MAX_CHARS = 1400;
/** How many passages one search gives. */
export const DOCUMENT_PASSAGES = 4;

/** Words that say nothing about what is being looked for. */
const COMMON_WORDS = new Set(
  "a an and are as at be by can do does for from how i if in is it its me my of on or our so that the their them there these they this to was we what when where which who will with you your".split(
    " ",
  ),
);

/** A word as it is compared: small letters, without a plural's or a possessive's ending. */
function root(word: string): string {
  const plain = word.toLowerCase().replace(/['’]s$/, "");
  if (plain.length <= 3 || !plain.endsWith("s") || plain.endsWith("ss")) return plain;
  if (plain.endsWith("ies") && plain.length > 4) return `${plain.slice(0, -3)}y`;
  if (/(?:s|x|z|ch|sh)es$/.test(plain)) return plain.slice(0, -2);
  return plain.slice(0, -1);
}

/** Writing that puts no space between words: there, two signs side by side stand in for a word. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const UNSPACED_RUN = new RegExp(`${UNSPACED.source}+|[^${UNSPACED.source.slice(1, -1)}]+`, "gu");

/** The words of a text that are worth looking for, each as its root. */
export function searchWords(text: string): string[] {
  const words: string[] = [];
  for (const found of text.match(/[\p{L}\p{N}\p{M}]+(?:['’][\p{L}]+)?/gu) ?? []) {
    if (!UNSPACED.test(found)) {
      const word = root(found);
      if (word.length > 1 && !COMMON_WORDS.has(word)) words.push(word);
      continue;
    }
    for (const run of found.match(UNSPACED_RUN) ?? []) {
      if (!UNSPACED.test(run)) {
        const word = root(run);
        if (word.length > 1 && !COMMON_WORDS.has(word)) words.push(word);
        continue;
      }
      const signs = [...run];
      if (signs.length === 1) words.push(run);
      for (let at = 0; at + 1 < signs.length; at += 1) words.push(signs[at] + signs[at + 1]);
    }
  }
  return words;
}

/**
 * The document cut into passages: paragraphs kept together up to about a
 * third of a page, and a longer paragraph cut at the end of a sentence.
 */
export function documentPassages(text: string): string[] {
  const passages: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim()) passages.push(current.trim());
    current = "";
  };
  for (const paragraph of text.split(/\n{2,}/)) {
    let rest = paragraph.trim();
    while (rest.length > PASSAGE_MAX_CHARS) {
      push();
      // The last end of a sentence, or failing that the last space, within reach.
      const reach = rest.slice(0, PASSAGE_MAX_CHARS);
      const stop = Math.max(reach.lastIndexOf(". "), reach.lastIndexOf("\n"), reach.lastIndexOf("? "), reach.lastIndexOf("! "));
      const cut = stop > PASSAGE_CHARS / 2 ? stop + 1 : reach.lastIndexOf(" ") > 0 ? reach.lastIndexOf(" ") : PASSAGE_MAX_CHARS;
      passages.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (!rest) continue;
    if (current && current.length + rest.length + 2 > PASSAGE_CHARS) push();
    current = current ? `${current}\n\n${rest}` : rest;
  }
  push();
  return passages;
}

/** A document made ready to be looked things up in. */
export interface StoreDocument {
  /** The passages that say most about what is looked for, best first; none when nothing fits. */
  search(query: string, most?: number): string[];
  /** How the document begins: shown when nothing was found, so its language and its words are seen. */
  opening: string;
}

/**
 * Makes a document ready to be searched. It is cut into passages and its
 * words counted on the first search, not before: most turns ask nothing of it.
 *
 * A word that few passages have counts for more than one that most have, a
 * passage with every word wanted comes before one with a single word said
 * often, and one that holds the words as they were given, side by side,
 * comes first.
 *
 * Nothing is kept between turns: the document is read as it stands.
 */
export function storeDocument(text: string): StoreDocument {
  let ready: { passages: string[]; counts: Map<string, number>[]; holding: Map<string, number> } | undefined;
  const prepare = () => {
    if (ready) return ready;
    const passages = documentPassages(text);
    const holding = new Map<string, number>();
    const counts = passages.map((passage) => {
      const count = new Map<string, number>();
      for (const word of searchWords(passage)) count.set(word, (count.get(word) ?? 0) + 1);
      for (const word of count.keys()) holding.set(word, (holding.get(word) ?? 0) + 1);
      return count;
    });
    return (ready = { passages, counts, holding });
  };
  return {
    opening: text.slice(0, 300).trim(),
    search(query, most = DOCUMENT_PASSAGES) {
      const wanted = [...new Set(searchWords(query))];
      if (wanted.length === 0) return [];
      const { passages, counts, holding } = prepare();
      const weight = new Map(
        wanted.map((word) => {
          const has = holding.get(word) ?? 0;
          return [word, has ? Math.log(1 + passages.length / has) : 0] as const;
        }),
      );
      const phrase = wanted.length > 1 ? query.toLowerCase().replace(/\s+/g, " ").trim() : "";
      return passages
        .map((passage, index) => {
          let score = 0;
          let found = 0;
          for (const word of wanted) {
            const times = counts[index].get(word) ?? 0;
            if (!times) continue;
            found += 1;
            score += weight.get(word)! * (1 + Math.log(times));
          }
          if (found) score *= 1 + found / wanted.length;
          if (score && phrase && passage.toLowerCase().replace(/\s+/g, " ").includes(phrase)) score *= 2;
          return { passage, index, score };
        })
        .filter((entry) => entry.score > 0)
        .sort((one, other) => other.score - one.score || one.index - other.index)
        .slice(0, most)
        .map((entry) => entry.passage);
    },
  };
}

/** One search of a document: see storeDocument. */
export const searchDocument = (text: string, query: string, most: number = DOCUMENT_PASSAGES): string[] =>
  storeDocument(text).search(query, most);
