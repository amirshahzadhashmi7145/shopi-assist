/**
 * Settings: everything the merchant can decide about the assistant, in four
 * parts, with a live preview of the storefront chat beside them.
 *
 * Nothing here has to be typed. Features are switches, policies and common
 * questions are picked from lists, and what Shopify already knows about the
 * store is read from Shopify (see store-facts.server.ts).
 */
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
  ShouldRevalidateFunction,
} from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";

import {
  KNOWLEDGE_FILE_ERRORS,
  KNOWLEDGE_FILE_MAX_BYTES,
} from "../assistant/knowledge-file";
import {
  knowledgeFileInfo,
  readKnowledgeFile,
  removeKnowledgeFile,
  saveKnowledgeFile,
} from "../assistant/knowledge-file.server";
import { getLlmStatus } from "../assistant/llm/index.server";
import {
  SECTIONS,
  fieldsOf,
  isSectionKey,
  sectionsWithErrors,
  type SectionKey,
} from "../assistant/setting-options";
import {
  getSettings,
  saveSettings,
  settingsFromForm,
  type AssistantSettings,
  type SettingsErrors,
} from "../assistant/settings.server";
import { shippingForPage, type ShippingView } from "../assistant/shipping";
import { loadShippingRates } from "../assistant/shipping.server";
import { toGraphqlFn } from "../assistant/shopify-clients.server";
import type { StoreFacts } from "../assistant/store-facts";
import { syncStoreFactsForPage } from "../assistant/store-facts.server";
import { PAGE_WIDTH, PageColumns } from "../components/PageColumns";
import {
  SectionNav,
  SettingsFields,
  type KnowledgeFileControl,
} from "../components/settings/SettingsFields";
import { LivePreview } from "../components/settings/StorefrontPreview";
import { useSettingsDraft } from "../components/settings/useSettingsDraft";
import { factClients } from "../facts-clients.server";
import { authenticate } from "../shopify.server";

const ALL_SECTIONS = SECTIONS.map((section) => section.key);

/**
 * Opening the page asks Shopify afresh. This only keeps the reload that
 * follows a save from asking a second time within seconds of the first.
 */
const FACTS_MAX_AGE_MS = 10 * 1000;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const wanted = new URL(request.url).searchParams.get("section");

  const [synced, rates] = await Promise.all([
    factClients(shop, admin).then((clients) =>
      syncStoreFactsForPage(shop, clients, { maxAgeMs: FACTS_MAX_AGE_MS }),
    ),
    // Shipping zones and rates are never kept: read now, shown as they are.
    loadShippingRates(toGraphqlFn(admin, "Admin")),
  ]);
  // Read once the facts are in: the corner the chat sits in follows the
  // store's language until the merchant picks one, and on a first visit that
  // language has only just been learned. Saved before it was, the form would
  // keep the wrong corner for good.
  const [settings, knowledgeFile] = await Promise.all([
    getSettings(shop),
    // The page never fails for want of the document: it is shown as none.
    knowledgeFileInfo(shop).catch((error: unknown) => {
      console.error(
        `[shopi-assist] could not read the uploaded document shop=${shop} error=${error instanceof Error ? error.name : "unknown"}`,
      );
      return null;
    }),
  ]);
  return {
    shop,
    settings,
    knowledgeFile,
    facts: synced.facts,
    shipping: shippingForPage(rates),
    section: isSectionKey(wanted) ? wanted : ("assistant" as SectionKey),
    llmReady: getLlmStatus().ready,
  };
};

/** The form field that says which of the page's two other jobs a post is for. */
const FILE_UPLOAD = "knowledge-file";
const FILE_REMOVE = "knowledge-file-remove";
/** A form holding the largest file allowed, with room for the form around it. */
const UPLOAD_MAX_BYTES = KNOWLEDGE_FILE_MAX_BYTES + 64 * 1024;

interface ActionResult {
  ok: boolean;
  errors: SettingsErrors;
  /** Why an uploaded document was not taken. */
  fileError?: string;
  /** What was done with the document, when something was. */
  fileDone?: "added" | "removed";
}

/** Keeps the uploaded document's text for this shop, or says why not. */
async function takeKnowledgeFile(shop: string, upload: FormDataEntryValue | null): Promise<ActionResult> {
  if (!upload || typeof upload === "string") {
    return { ok: false, errors: {}, fileError: KNOWLEDGE_FILE_ERRORS.unsupported };
  }
  const read = await readKnowledgeFile(upload);
  if (!read.ok) return { ok: false, errors: {}, fileError: read.error };
  await saveKnowledgeFile(shop, read);
  return { ok: true, errors: {}, fileDone: "added" };
}

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionResult> => {
  // The shop always comes from the authenticated session, never from the form.
  const { session } = await authenticate.admin(request);
  // Turned away before it is read into memory: nothing this page posts is
  // larger than a document of the allowed size.
  if (Number(request.headers.get("content-length") ?? 0) > UPLOAD_MAX_BYTES) {
    return { ok: false, errors: {}, fileError: KNOWLEDGE_FILE_ERRORS.tooBig };
  }
  const form = await request.formData();

  const intent = form.get("intent");
  if (intent === FILE_UPLOAD) {
    try {
      return await takeKnowledgeFile(session.shop, form.get("file"));
    } catch (error) {
      console.error(
        `[shopi-assist] could not keep an uploaded document shop=${session.shop} error=${error instanceof Error ? error.name : "unknown"}`,
      );
      return { ok: false, errors: {}, fileError: KNOWLEDGE_FILE_ERRORS.failed };
    }
  }
  if (intent === FILE_REMOVE) {
    await removeKnowledgeFile(session.shop);
    return { ok: true, errors: {}, fileDone: "removed" };
  }

  const result = await saveSettings(
    session.shop,
    settingsFromForm(form, fieldsOf(ALL_SECTIONS)),
  );
  const errors: SettingsErrors = result.ok ? {} : result.errors;
  return { ok: result.ok, errors };
};

/**
 * A message sent in the preview chat changes nothing this page shows, so the
 * page's data is not fetched again for it. Otherwise every test message would
 * wait on the settings and, once a minute, on Shopify.
 */
export const shouldRevalidate: ShouldRevalidateFunction = ({
  formAction,
  defaultShouldRevalidate,
}) => (formAction === "/app/preview" ? false : defaultShouldRevalidate);

type FormSubmitEvent =
  | FormEvent<HTMLFormElement>
  | (SubmitEvent & { currentTarget: HTMLFormElement });

const NO_ERRORS: SettingsErrors = {};

export default function Settings() {
  const { shop, settings, knowledgeFile, facts, shipping, section: startAt, llmReady } =
    useLoaderData<typeof loader>();
  const save = useFetcher<typeof action>({ key: "settings-save" });
  // The document is its own post, sent the moment it is picked: it is kept
  // or refused at once, and the rest of the page is left as it is.
  const file = useFetcher<typeof action>({ key: "settings-knowledge-file" });
  const shopify = useAppBridge();

  const saving = save.state !== "idle";
  const errors = save.data?.errors ?? NO_ERRORS;
  const failed = save.data?.ok === false;

  // Which part is open lives here, above what is rebuilt after a save, so
  // saving leaves the merchant where they were.
  const [section, setSection] = useState<SectionKey>(startAt);
  // A refused save takes them to the first part with something to fix.
  const [shownErrors, setShownErrors] = useState(errors);
  if (errors !== shownErrors) {
    setShownErrors(errors);
    const wrong = sectionsWithErrors(errors);
    if (wrong.length && !wrong.includes(section)) setSection(wrong[0]);
  }

  useEffect(() => {
    if (save.state === "idle" && save.data?.ok) {
      shopify.toast.show("Settings saved");
    }
  }, [save.state, save.data, shopify]);

  const fileBusy = file.state !== "idle";
  useEffect(() => {
    if (file.state === "idle" && file.data?.fileDone) {
      shopify.toast.show(file.data.fileDone === "added" ? "Document added" : "Document removed");
    }
  }, [file.state, file.data, shopify]);

  const knowledgeFileControl: KnowledgeFileControl = {
    file: knowledgeFile,
    busy: fileBusy,
    error: !fileBusy && file.data?.ok === false ? (file.data.fileError ?? "") : "",
    onUpload: (chosen) => {
      if (fileBusy) return;
      const form = new FormData();
      form.set("intent", FILE_UPLOAD);
      form.set("file", chosen);
      file.submit(form, { method: "POST", encType: "multipart/form-data" });
    },
    onRemove: () => {
      if (fileBusy) return;
      file.submit({ intent: FILE_REMOVE }, { method: "POST" });
    },
  };

  const handleSubmit = (event: FormSubmitEvent) => {
    event.preventDefault();
    if (saving) return;
    save.submit(new FormData(event.currentTarget), { method: "POST" });
  };

  return (
    <s-page heading="Settings" inlineSize={PAGE_WIDTH}>
      {/* Starting again from the saved settings after each save also clears
          the "unsaved changes" bar. */}
      <Workspace
        key={JSON.stringify(settings)}
        shop={shop}
        settings={settings}
        knowledgeFile={knowledgeFileControl}
        facts={facts}
        shipping={shipping}
        errors={errors}
        failed={failed}
        section={section}
        onSection={setSection}
        llmReady={llmReady}
        onSubmit={handleSubmit}
      />
    </s-page>
  );
}

function Workspace({
  shop,
  settings,
  knowledgeFile,
  facts,
  shipping,
  errors,
  failed,
  section,
  onSection,
  llmReady,
  onSubmit,
}: {
  shop: string;
  settings: AssistantSettings;
  knowledgeFile: KnowledgeFileControl;
  facts: StoreFacts;
  shipping: ShippingView;
  errors: SettingsErrors;
  failed: boolean;
  section: SectionKey;
  onSection: (section: SectionKey) => void;
  llmReady: boolean;
  onSubmit: (event: FormSubmitEvent) => void;
}) {
  const draft = useSettingsDraft(settings);

  return (
    <PageColumns
      aside={
        <s-section heading="Preview">
          <LivePreview
            settings={draft.draft}
            unsaved={draft.dirty}
            ready={llmReady}
            fetcherKey="settings-preview"
          />
        </s-section>
      }
      // The bar stays in view; the part under it scrolls, and a part newly
      // opened is shown from its top.
      top={
        <>
          {failed && (
            <s-banner tone="critical" heading="Settings weren't saved">
              Fix the highlighted fields and save again.
            </s-banner>
          )}
          {!draft.draft.enabled && (
            <s-banner tone="warning" heading="The chat is paused">
              Customers don&apos;t see the chat bubble while it is switched off under Assistant.
              Everything else you set here is kept.
            </s-banner>
          )}
          <SectionNav active={section} errors={errors} onChange={onSection} />
        </>
      }
      startAgainOn={section}
    >
      <form data-save-bar onSubmit={onSubmit} onInput={draft.handleInput} onReset={draft.reset}>
        <SettingsFields
          show={ALL_SECTIONS}
          active={section}
          settings={settings}
          knowledgeFile={knowledgeFile}
          facts={facts}
          shipping={shipping}
          errors={errors}
          shop={shop}
          draft={draft}
        />
      </form>
    </PageColumns>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
