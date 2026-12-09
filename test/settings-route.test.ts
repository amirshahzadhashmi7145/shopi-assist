/**
 * The Settings page's action, as the server runs it: an uploaded document
 * arrives as a real multipart form, and the shop comes from the session.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { KNOWLEDGE_FILE_ERRORS, KNOWLEDGE_FILE_MAX_BYTES, KNOWLEDGE_FILE_MAX_CHARS } from "../app/assistant/knowledge-file";

const SHOP = "real-shop.myshopify.com";
const kept: Array<{ shop: string; name: string; text: string }> = [];
const removed: string[] = [];
const saved: Array<{ shop: string; fields: Record<string, unknown> }> = [];

vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: async () => ({ session: { shop: SHOP }, admin: {} }) },
}));
vi.mock("../app/assistant/knowledge-file.server", async (importOriginal) => {
  const original = await importOriginal<typeof import("../app/assistant/knowledge-file.server")>();
  return {
    ...original,
    saveKnowledgeFile: async (shop: string, file: { name: string; text: string }) => {
      kept.push({ shop, name: file.name, text: file.text });
    },
    removeKnowledgeFile: async (shop: string) => {
      removed.push(shop);
    },
  };
});
vi.mock("../app/assistant/settings.server", async (importOriginal) => {
  const original = await importOriginal<typeof import("../app/assistant/settings.server")>();
  return {
    ...original,
    saveSettings: async (shop: string, fields: Record<string, unknown>) => {
      saved.push({ shop, fields });
      return { ok: true };
    },
  };
});

const { action } = await import("../app/routes/app.settings");

const post = (form: FormData, headers: Record<string, string> = {}) =>
  action({
    request: new Request("https://app.example/app/settings", { method: "POST", body: form, headers }),
    params: {},
    context: {},
  } as Parameters<typeof action>[0]);

beforeEach(() => {
  kept.length = 0;
  removed.length = 0;
  saved.length = 0;
});

describe("the Settings page's action", () => {
  it("keeps the text of an uploaded document for the signed-in shop, whatever the form says", async () => {
    const form = new FormData();
    form.set("intent", "knowledge-file");
    form.set("shop", "someone-else.myshopify.com");
    form.set("file", new File(["Boards run small.\n"], "size guide.txt", { type: "text/plain" }));

    expect(await post(form)).toEqual({ ok: true, errors: {}, fileDone: "added" });
    expect(kept).toEqual([{ shop: SHOP, name: "size guide.txt", text: "Boards run small." }]);
    // An upload saves the document and nothing else.
    expect(saved).toEqual([]);
  });

  it("says why a file was not taken, and keeps nothing", async () => {
    const form = new FormData();
    form.set("intent", "knowledge-file");
    form.set("file", new File(["PK\u0003\u0004"], "guide.docx"));
    expect(await post(form)).toEqual({ ok: false, errors: {}, fileError: KNOWLEDGE_FILE_ERRORS.unsupported });

    const none = new FormData();
    none.set("intent", "knowledge-file");
    none.set("file", "not a file");
    expect(await post(none)).toEqual({ ok: false, errors: {}, fileError: KNOWLEDGE_FILE_ERRORS.unsupported });
    expect(kept).toEqual([]);
  });

  it("takes a document of the full 50,000 characters, and refuses a longer or larger one whole", async () => {
    const whole = "Boards run small. ".repeat(Math.floor(KNOWLEDGE_FILE_MAX_CHARS / 18)).trim();
    const form = new FormData();
    form.set("intent", "knowledge-file");
    form.set("file", new File([whole], "handbook.txt", { type: "text/plain" }));
    expect(await post(form)).toEqual({ ok: true, errors: {}, fileDone: "added" });
    expect(kept).toHaveLength(1);
    expect(kept[0].text.length).toBeGreaterThan(49_900);
    expect(kept[0].text).toBe(whole);

    // More text than that is refused, and nothing is kept in part.
    kept.length = 0;
    const long = new FormData();
    long.set("intent", "knowledge-file");
    long.set("file", new File(["a".repeat(KNOWLEDGE_FILE_MAX_CHARS + 1)], "long.txt"));
    expect(await post(long)).toEqual({ ok: false, errors: {}, fileError: KNOWLEDGE_FILE_ERRORS.tooLong });
    expect(kept).toEqual([]);

    // So is a file larger than the server will read at all.
    const over = new FormData();
    over.set("intent", "knowledge-file");
    over.set("file", new File(["a".repeat(KNOWLEDGE_FILE_MAX_BYTES + 1)], "more.txt"));
    expect(await post(over)).toEqual({ ok: false, errors: {}, fileError: KNOWLEDGE_FILE_ERRORS.tooBig });
    expect(kept).toEqual([]);
  });

  it("turns away a post larger than any document it takes before reading it", async () => {
    const form = new FormData();
    form.set("intent", "knowledge-file");
    form.set("file", new File(["small"], "notes.txt"));
    const result = await post(form, { "content-length": String(KNOWLEDGE_FILE_MAX_BYTES + 70_000) });
    expect(result).toEqual({ ok: false, errors: {}, fileError: KNOWLEDGE_FILE_ERRORS.tooBig });
    expect(kept).toEqual([]);
  });

  it("removes the signed-in shop's document", async () => {
    const form = new FormData();
    form.set("intent", "knowledge-file-remove");
    expect(await post(form)).toEqual({ ok: true, errors: {}, fileDone: "removed" });
    expect(removed).toEqual([SHOP]);
  });

  it("still saves the settings when the post is the settings form", async () => {
    const form = new FormData();
    form.set("assistantName", "Mia");
    expect(await post(form)).toEqual({ ok: true, errors: {} });
    expect(saved).toHaveLength(1);
    expect(saved[0].shop).toBe(SHOP);
    expect(kept).toEqual([]);
    expect(removed).toEqual([]);
  });
});
