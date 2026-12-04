/**
 * The document a merchant can upload for the assistant to know (Settings,
 * Knowledge): what is accepted, and how much.
 *
 * There is no search over it. The text read from the file is given to the
 * model whole, with every reply, which is why it is capped: a longer one
 * would be paid for on every turn and would crowd out the conversation.
 */

/** The largest file taken. A PDF's size says little about how much text it holds. */
export const KNOWLEDGE_FILE_MAX_BYTES = 2 * 1024 * 1024;

/** The most text kept from a file: about eight pages. */
export const KNOWLEDGE_FILE_MAX_CHARS = 20_000;

/** For the browser's file picker. The server decides by the file's contents. */
export const KNOWLEDGE_FILE_ACCEPT = ".pdf,.txt,.md,application/pdf,text/plain,text/markdown";

/** What the page knows about the stored file: never its text. */
export interface KnowledgeFileInfo {
  name: string;
  /** How many characters of text were read from it. */
  chars: number;
}

export const KNOWLEDGE_FILE_ERRORS = {
  tooBig: "That file is larger than 2 MB. Upload a smaller one.",
  empty: "That file is empty.",
  unsupported: "Upload a PDF or a text file (.txt or .md).",
  unreadable: "That PDF couldn't be read. If it has a password, remove it and try again.",
  noText:
    "No text could be read from that file. A scanned PDF holds pictures of its pages, not text.",
  tooLong: (chars: number) =>
    `That file has about ${chars.toLocaleString("en-US")} characters of text. The limit is ${KNOWLEDGE_FILE_MAX_CHARS.toLocaleString("en-US")}, about 8 pages.`,
  failed: "The file couldn't be saved. Try again.",
} as const;
