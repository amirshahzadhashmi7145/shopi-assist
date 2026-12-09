/**
 * Reads the text out of a document a merchant uploads, and keeps it.
 *
 * The file itself is never stored: only its name and its text, with the
 * shop's settings. Every query here filters by the shop, which the caller
 * takes from the authenticated admin session.
 *
 * Nothing about the file is logged: not its name, not its text.
 */
import type { PrismaClient } from "@prisma/client";

import prisma from "../db.server";
import {
  KNOWLEDGE_FILE_ERRORS,
  KNOWLEDGE_FILE_MAX_BYTES,
  KNOWLEDGE_FILE_MAX_CHARS,
  KNOWLEDGE_FILE_MAX_PAGES,
  KNOWLEDGE_FILE_TEXT_CEILING,
  type KnowledgeFileInfo,
} from "./knowledge-file";

/** No PDF is given longer than this to be read. */
const READ_DEADLINE_MS = 15_000;

export type ReadKnowledgeFile =
  | { ok: true; name: string; text: string }
  | { ok: false; error: string };

/** What an uploaded file is asked for: a browser's `File` has all three. */
export interface UploadedFile {
  name: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

const PDF_MARK = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"

/** A PDF says so in its first bytes, whatever the file is called. */
function isPdf(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length - PDF_MARK.length, 1024);
  for (let start = 0; start <= limit; start += 1) {
    if (PDF_MARK.every((byte, offset) => bytes[start + offset] === byte)) return true;
  }
  return false;
}

/** A PDF's text, or null for one with more pages than are taken: that one is not read. */
async function pdfText(bytes: Uint8Array): Promise<string | null> {
  // Loaded only when a PDF arrives: it is large, and no chat turn needs it.
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(bytes);
  try {
    if (pdf.numPages > KNOWLEDGE_FILE_MAX_PAGES) return null;
    const { text } = await extractText(pdf, { mergePages: false });
    return text.join("\n\n");
  } finally {
    await pdf.loadingTask.destroy().catch(() => undefined);
  }
}

function deadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("deadline")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Text as it is kept: no control characters, no runs of spaces or blank
 * lines, and no run of quotation marks that could be taken for the end of
 * the block it is shown to the model in.
 */
export function tidyText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\ufeff]/g, "")
    .replace(/"{3,}/g, '"')
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The file's own name, without any folder, safe to show and short. */
function tidyName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  return base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120) || "Document";
}

/**
 * The text in an uploaded file, or why it cannot be used. A PDF is known by
 * its contents; anything else must be a `.txt` or `.md` file holding text.
 */
export async function readKnowledgeFile(file: UploadedFile): Promise<ReadKnowledgeFile> {
  if (file.size > KNOWLEDGE_FILE_MAX_BYTES) return { ok: false, error: KNOWLEDGE_FILE_ERRORS.tooBig };
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > KNOWLEDGE_FILE_MAX_BYTES) return { ok: false, error: KNOWLEDGE_FILE_ERRORS.tooBig };
  if (!bytes.length) return { ok: false, error: KNOWLEDGE_FILE_ERRORS.empty };

  let raw: string;
  if (isPdf(bytes)) {
    let read: string | null;
    try {
      read = await deadline(pdfText(bytes), READ_DEADLINE_MS);
    } catch {
      return { ok: false, error: KNOWLEDGE_FILE_ERRORS.unreadable };
    }
    if (read === null) return { ok: false, error: KNOWLEDGE_FILE_ERRORS.tooManyPages };
    raw = read;
  } else {
    if (!/\.(txt|md)$/i.test(file.name)) return { ok: false, error: KNOWLEDGE_FILE_ERRORS.unsupported };
    try {
      raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { ok: false, error: KNOWLEDGE_FILE_ERRORS.unsupported };
    }
    // Text has no zero bytes; a file that does is something else renamed.
    if (raw.includes("\u0000")) return { ok: false, error: KNOWLEDGE_FILE_ERRORS.unsupported };
  }

  const text = tidyText(raw);
  if (!text) return { ok: false, error: KNOWLEDGE_FILE_ERRORS.noText };
  // Counted as it is kept, so spacing that is tidied away does not count. A
  // longer document is turned away, never kept in part.
  if (text.length > KNOWLEDGE_FILE_MAX_CHARS) return { ok: false, error: KNOWLEDGE_FILE_ERRORS.tooLong };
  return { ok: true, name: tidyName(file.name), text };
}

/** The shop's document, for the assistant; null when it has none. */
export async function getKnowledgeFile(
  shop: string,
  db: PrismaClient = prisma,
): Promise<{ name: string; text: string } | null> {
  const row = await db.shopSettings.findUnique({
    where: { shop },
    select: { knowledgeFileName: true, knowledgeFileText: true },
  });
  if (!row?.knowledgeFileText) return null;
  return {
    name: row.knowledgeFileName,
    text: row.knowledgeFileText.slice(0, KNOWLEDGE_FILE_TEXT_CEILING),
  };
}

/** What Settings shows of it: the name and the length, never the text. */
export async function knowledgeFileInfo(
  shop: string,
  db: PrismaClient = prisma,
): Promise<KnowledgeFileInfo | null> {
  const file = await getKnowledgeFile(shop, db);
  return file ? { name: file.name, chars: file.text.length } : null;
}

/** Keeps this document as the shop's, in place of any it had. */
export async function saveKnowledgeFile(
  shop: string,
  file: { name: string; text: string },
  db: PrismaClient = prisma,
): Promise<void> {
  const kept = {
    knowledgeFileName: file.name,
    knowledgeFileText: file.text.slice(0, KNOWLEDGE_FILE_TEXT_CEILING),
  };
  await db.shopSettings.upsert({
    where: { shop },
    update: kept,
    create: { shop, ...kept },
    // Megabytes just written are not read back.
    select: { shop: true },
  });
}

export async function removeKnowledgeFile(shop: string, db: PrismaClient = prisma): Promise<void> {
  await db.shopSettings.updateMany({
    where: { shop },
    data: { knowledgeFileName: "", knowledgeFileText: "" },
  });
}
