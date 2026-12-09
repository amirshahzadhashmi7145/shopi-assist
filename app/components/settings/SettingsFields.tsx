/**
 * The four parts of Settings: Assistant, Orders, Policies and Knowledge.
 * Shared by the Settings page (all four, one shown at a time) and the setup
 * tour (a few at a time), so the two can never drift apart.
 *
 * Only what a merchant decides is here. What every store has (answering
 * about products, adding to the cart, the way to the checkout) has no switch
 * and no line of its own, and nothing here only reports what was read from
 * Shopify: a line from Shopify stands where a question would otherwise be
 * asked, or beside the picks it bears on.
 *
 * Built so a merchant can set the assistant up without writing anything:
 *  - features are switches, and a feature's own options appear only once it
 *    is on;
 *  - policies and common questions are picked from lists;
 *  - what Shopify already answers is not asked: its answer is shown in the
 *    question's place;
 *  - a text box appears only where a name is needed, or after the merchant
 *    picks "Custom" or asks to add something in their own words.
 *
 * Everything sits inside the page's own <form>. Parts and options that are
 * out of sight stay on the page, so what they hold is still saved.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  KNOWLEDGE_FILE_ACCEPT,
  KNOWLEDGE_FILE_ERRORS,
  KNOWLEDGE_FILE_LIMITS_NOTE,
  KNOWLEDGE_FILE_MAX_BYTES,
  type KnowledgeFileInfo,
} from "../../assistant/knowledge-file";

import { DEFAULT_ASSISTANT_NAME } from "../../assistant/assistant-defaults";
import {
  GREETING_PRESETS,
  NOT_SET,
  ORDER_FORM_CHOICES,
  ORDER_FORM_LABELS,
  ADDRESS_CHANGE_LABELS,
  ADDRESS_CHANGE_MODES,
  MAX_DELIVERY_DAYS,
  MAX_OWN_CONDITION,
  MAX_OWN_CONDITIONS,
  MAX_RETURN_DAYS,
  POLICY_CHOICES,
  POLICY_LABELS,
  RETENTION_CHOICES,
  RETURN_CONDITION_GROUPS,
  RETURN_CONDITION_LABELS,
  RETURN_CONDITION_SHORT,
  type OwnConditionGroup,
  type ReturnCondition,
  SECTIONS,
  SHIPPING_FEES_WITH_AMOUNT,
  TOPICS,
  readOwnCondition,
  retentionLabel,
  sectionsWithErrors,
  type OrderFormField,
  type PolicyField,
  type SectionKey,
} from "../../assistant/setting-options";
import type { AssistantSettings, SettingsErrors } from "../../assistant/settings.server";
import type { ShippingView } from "../../assistant/shipping";
import type { StoreFacts } from "../../assistant/store-facts";
import { Css } from "../Css";
import { CardColumn, Cards } from "../PageColumns";
import {
  AddOwnWords,
  ColourField,
  Columns,
  Pick,
  Reveal,
  SyncedLine,
  Toggle,
  errorProp,
} from "./controls";
import { initialDraft, type OwnCondition } from "./draft";
import type { SettingsDraft } from "./useSettingsDraft";

interface SectionProps {
  /** The saved settings: what every control starts from. */
  settings: AssistantSettings;
  /** What Shopify says about the store. */
  facts: StoreFacts;
  /** The store's shipping zones and rates, as Shopify had them when the page was opened. */
  shipping: ShippingView;
  errors: SettingsErrors;
  /** The shop's domain, for links into the Shopify admin. */
  shop: string;
  draft: SettingsDraft;
  /**
   * The document the assistant is given, and the way to change it. Left out
   * where there is nowhere to send one (the setup tour): the upload is then
   * not offered.
   */
  knowledgeFile?: KnowledgeFileControl;
}

/**
 * The uploaded document as a page holds it. It is not part of the settings
 * form: picking a file sends it at once, and it is kept or refused there
 * and then, whatever else on the page is unsaved.
 */
export interface KnowledgeFileControl {
  file: KnowledgeFileInfo | null;
  /** A file is on its way, or being removed. */
  busy: boolean;
  /** Why the last file was not taken; empty when there is nothing to say. */
  error: string;
  onUpload: (file: File) => void;
  onRemove: () => void;
  /** How a file is asked for. The browser's own picker unless a test says otherwise. */
  pick?: () => Promise<File | null>;
}

/**
 * Asks the browser for one file. The input is never put on the page: inside
 * the settings form it would count as an unsaved change.
 */
function pickFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = KNOWLEDGE_FILE_ACCEPT;
    input.addEventListener("change", () => resolve(input.files?.[0] ?? null), { once: true });
    input.addEventListener("cancel", () => resolve(null), { once: true });
    input.click();
  });
}

/**
 * The document the assistant reads: a button to upload one, or the one it
 * has, with the ways to replace and remove it.
 */
function KnowledgeFile({ control }: { control: KnowledgeFileControl }) {
  const { file, busy, onUpload, onRemove } = control;
  // A file too large is turned away here, before it is sent anywhere.
  const [tooBig, setTooBig] = useState(false);
  const error = tooBig ? KNOWLEDGE_FILE_ERRORS.tooBig : control.error;

  const choose = async () => {
    if (busy) return;
    const chosen = await (control.pick ?? pickFile)();
    if (!chosen) return;
    const large = chosen.size > KNOWLEDGE_FILE_MAX_BYTES;
    setTooBig(large);
    if (!large) onUpload(chosen);
  };
  const working = busy ? { loading: true } : {};

  return (
    <s-stack direction="block" gap="small-200" data-knowledge-file>
      {file ? (
        <>
          {/*
            The name wraps wherever it has to, and the buttons have a line of
            their own under it: beside a long name with nowhere to break
            ("Assessment_Study_Guide_Vol2_….pdf") they were pushed out of
            the section, and the merchant could neither replace nor remove
            the file.
          */}
          <div
            data-knowledge-file-name
            style={{
              display: "grid",
              gridTemplateColumns: "auto minmax(0, 1fr)",
              gap: "8px",
              alignItems: "start",
              overflowWrap: "anywhere",
            }}
          >
            <s-icon type="file" />
            <s-text type="strong">{file.name}</s-text>
          </div>
          <s-stack direction="inline" gap="small-200">
            <s-button variant="secondary" onClick={choose} {...working}>
              Replace
            </s-button>
            <s-button
              variant="secondary"
              tone="critical"
              onClick={onRemove}
              {...(busy ? { disabled: true } : {})}
            >
              Remove
            </s-button>
          </s-stack>
          <s-text color="subdued">
            Treat this as public: the assistant can repeat anything in it to customers.
          </s-text>
        </>
      ) : (
        <>
          <s-stack direction="inline">
            <s-button variant="tertiary" icon="plus" onClick={choose} {...working}>
              Upload a PDF or text file
            </s-button>
          </s-stack>
          {/* What a file may be, before one is refused for it. */}
          <s-text color="subdued" data-knowledge-file-limits>
            {KNOWLEDGE_FILE_LIMITS_NOTE}
          </s-text>
        </>
      )}
      {error && <s-text tone="critical">{error}</s-text>}
    </s-stack>
  );
}

const CUSTOM = "custom";
/**
 * The delivery time's pick and the two numbers of a range of the merchant's
 * own, in one row where the section is wide enough for three, else one under
 * the other. The merchant asked for the row.
 */
const DELIVERY_ROW = "@container (inline-size > 330px) 0.72fr 1.14fr 1fr, 1fr";
const selected = (on: boolean) => (on ? { defaultSelected: true } : {});
const adminUrl = (shop: string, path: string) => `https://${shop}/admin/${path}`;

const policyOptions = (field: PolicyField) =>
  (POLICY_CHOICES[field] as readonly string[]).map(
    (value) => [value, (POLICY_LABELS[field] as Record<string, string>)[value]] as const,
  );

const orderFormOptions = (field: OrderFormField) =>
  (ORDER_FORM_CHOICES[field] as readonly string[]).map(
    (value) => [value, (ORDER_FORM_LABELS[field] as Record<string, string>)[value]] as const,
  );

// ---------------------------------------------------------------------------
// Assistant
// ---------------------------------------------------------------------------

function AssistantSection({ settings, errors, draft }: SectionProps) {
  const start = initialDraft(settings).ui;
  const { ui } = draft.state;
  const retention = RETENTION_CHOICES.includes(settings.retentionDays)
    ? RETENTION_CHOICES
    : // A period saved before this was a list stays until it is changed.
      [...RETENTION_CHOICES, settings.retentionDays].sort((a, b) => a - b);

  return (
    <Cards>
      <CardColumn>
        <s-section heading="Storefront chat">
          <Toggle
            name="enabled"
            label="Show the chat on my store"
            details="Switch off to pause. The chat bubble is hidden from customers until you switch it back on."
            on={settings.enabled}
          />
        </s-section>

        <s-section heading="Name and welcome">
          <s-stack direction="block" gap="base">
            <s-text-field
              name="assistantName"
              label="Assistant name"
              details={`Shown at the top of the chat, and what the assistant calls itself. Leave empty for ${DEFAULT_ASSISTANT_NAME}.`}
              placeholder={DEFAULT_ASSISTANT_NAME}
              maxLength={40}
              autocomplete="off"
              defaultValue={settings.assistantName}
              {...errorProp(errors.assistantName)}
            />
            <s-choice-list
              name="ui.greetingMode"
              label="Welcome message"
              details="The first thing customers see when they open the chat."
            >
              {GREETING_PRESETS.map((text, index) => (
                <s-choice key={text} value={String(index)} {...selected(start.greetingMode === String(index))}>
                  {text}
                </s-choice>
              ))}
              <s-choice value={CUSTOM} {...selected(start.greetingMode === CUSTOM)}>
                Write my own
              </s-choice>
            </s-choice-list>
            <Reveal open={ui.greetingMode === CUSTOM}>
              <s-text-area
                name="ui.greetingText"
                label="Your welcome message"
                rows={2}
                maxLength={300}
                defaultValue={start.greetingText}
                {...errorProp(errors.greeting)}
              />
            </Reveal>
            <input type="hidden" name="greeting" value={draft.draft.greeting} />
          </s-stack>
        </s-section>
      </CardColumn>
      <CardColumn>
        <s-section heading="Appearance">
          <s-stack direction="block" gap="base">
            <ColourField
              name="ui.accentText"
              label="Your color"
              value={start.accentText}
              error={errors.accentColor}
            />
            <input type="hidden" name="accentColor" value={draft.draft.accentColor} />
          </s-stack>
        </s-section>

        <s-section heading="Ratings and privacy">
          <s-stack direction="block" gap="base">
            <Toggle
              name="chatRatings"
              label="Chat ratings"
              details="Customers rate a chat with a thumbs-up or thumbs-down. You see the ratings under Conversations."
              on={settings.chatRatings}
            />
            <Pick
              name="retentionDays"
              label="Keep chat transcripts for"
              details="Conversations with no activity for this long are deleted automatically."
              value={String(settings.retentionDays)}
              options={retention.map((days) => [String(days), retentionLabel(days)] as const)}
              error={errors.retentionDays}
            />
          </s-stack>
        </s-section>
      </CardColumn>
    </Cards>
  );
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

function OrdersSection({ settings, errors, draft }: SectionProps) {
  const { values, ui } = draft.state;
  // The address form's options stay out of the way until asked for, unless
  // one of them was changed or has something wrong with it.
  const formOptions =
    ui.open.addressForm ||
    Boolean(errors.orderFirstName || errors.orderCompany || errors.orderAddress2);
  const changesOnOrder = values.addressChangeMode !== "reorder";
  const readsOrders =
    values.orderLookupEnabled ||
    values.allowOrderCancel ||
    values.allowAddressChange ||
    values.allowOrderEdit ||
    values.allowReturns;

  return (
    // Two cards side by side, so the part fits on one screen: what a customer
    // can do with an order, and beside it how a change of address is made.
    <Cards>
      <CardColumn>
        <s-section heading="Order management">
          <s-stack direction="block" gap="base">
            <Toggle
              name="orderLookupEnabled"
              label="Order status"
              details="Customers can check an order using its number. For tracking, they also enter their email or phone."
              on={settings.orderLookupEnabled}
            />
            <Toggle
              name="allowOrderCancel"
              label="Cancellations"
              details="Before fulfillment only. Unpaid orders are cancelled and restocked; paid ones are tagged for you to handle. No refund is ever made."
              on={settings.allowOrderCancel}
            />
            <Toggle
              name="allowOrderEdit"
              label="Edits to unpaid orders"
              details="Before fulfillment, while nothing is paid: customers add or remove items and change quantities."
              on={settings.allowOrderEdit}
            />
            <Toggle
              name="allowReturns"
              label="Return requests"
              details="Customers pick the items and a reason. You approve or decline in Shopify; nothing is refunded automatically."
              on={settings.allowReturns}
            />
            <Reveal open={readsOrders}>
              <s-banner tone="info">
                Each of these needs proof the order is the customer&apos;s, and reads order details
                that Shopify classes as protected customer data. On a live store, request that
                access for this app in your Shopify Dev Dashboard first.
              </s-banner>
            </Reveal>
          </s-stack>
        </s-section>
      </CardColumn>
      <CardColumn>
        <s-section heading="Delivery address">
          <s-stack direction="block" gap="base">
            <Toggle
              name="allowAddressChange"
              label="Delivery address changes"
              details="Before an order is fulfilled, the customer can correct its delivery address in a short form in the chat."
              on={settings.allowAddressChange}
            />
            {/* Which of the two ways: one is always picked. */}
            <Reveal open={values.allowAddressChange} nested>
              <s-choice-list
                name="addressChangeMode"
                label="How does your store charge for delivery?"
                {...errorProp(errors.addressChangeMode)}
              >
                {ADDRESS_CHANGE_MODES.map((mode) => (
                  <s-choice key={mode} value={mode} {...selected(settings.addressChangeMode === mode)}>
                    {ADDRESS_CHANGE_LABELS[mode].label}
                    <s-text slot="details">{ADDRESS_CHANGE_LABELS[mode].details}</s-text>
                  </s-choice>
                ))}
              </s-choice-list>
            </Reveal>
            {/* The address form is only filled in when the address is changed on the order. */}
            <Reveal open={values.allowAddressChange && changesOnOrder && !formOptions}>
              <s-stack direction="inline">
                <s-button variant="tertiary" icon="settings" onClick={() => draft.open("addressForm")}>
                  Address form options
                </s-button>
              </s-stack>
            </Reveal>
            <Reveal open={values.allowAddressChange && changesOnOrder && formOptions} nested>
              <s-text color="subdued">
                The form already follows each country&apos;s address layout. Change these only if
                you changed the same options in your Shopify checkout settings.
              </s-text>
              <Columns>
                <Pick
                  name="orderFirstName"
                  label="Full name"
                  value={settings.orderFirstName}
                  options={orderFormOptions("orderFirstName")}
                  error={errors.orderFirstName}
                />
                <Pick
                  name="orderCompany"
                  label="Company name"
                  value={settings.orderCompany}
                  options={orderFormOptions("orderCompany")}
                  error={errors.orderCompany}
                />
                <Pick
                  name="orderAddress2"
                  label="Address line 2"
                  value={settings.orderAddress2}
                  options={orderFormOptions("orderAddress2")}
                  error={errors.orderAddress2}
                />
              </Columns>
            </Reveal>
          </s-stack>
        </s-section>
      </CardColumn>
    </Cards>
  );
}

// ---------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------

/** The two lists of return conditions a store can add its own to. */
const CONDITION_LISTS = RETURN_CONDITION_GROUPS.filter(
  (group): group is Extract<(typeof RETURN_CONDITION_GROUPS)[number], { key: OwnConditionGroup }> =>
    group.key !== "always",
);

/** What one of the store's own return conditions looks like: shown in the empty box, never saved. */
const OWN_CONDITION_EXAMPLE: Record<OwnConditionGroup, string> = {
  must: "e.g. In resaleable condition",
  never: "e.g. Clearance items",
};

/** What a note on shipping looks like: shown in the empty box, never saved. */
const shippingNoteExample = (currency?: string | null) => {
  // In the store's currency, or with none named where Shopify has not said which.
  const money = (amount: number) => (currency ? `${amount} ${currency}` : String(amount));
  return `Example: We deliver across the country in 3 to 5 business days. Shipping is ${money(5)}, free on orders over ${money(50)}. Orders placed before 2 pm ship the same day.`;
};

/**
 * Where one of the store's own return conditions is typed, after "Add your
 * own": a text box that becomes a tick box, like the listed ones, on Add or
 * the Enter key. The Enter key is kept from the form, which it would save.
 * Added with nothing typed, or left with the Escape key, the box goes away:
 * half a card has no room for a button to say so as well.
 */
function OwnConditionBox({
  own,
  list,
  onAdd,
  onCancel,
}: {
  own: OwnCondition;
  /** The list it is for, as its heading says it. */
  list: string;
  onAdd: () => void;
  onCancel: () => void;
}) {
  const box = useRef<HTMLElementTagNameMap["s-text-field"]>(null);
  // Asked for a moment ago: ready to type in, without another press.
  useEffect(() => {
    box.current?.focus?.();
  }, []);
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Enter") onAdd();
    else onCancel();
  };
  return (
    <div onKeyDownCapture={onKey}>
      <s-grid gridTemplateColumns="1fr auto" gap="small-300" alignItems="start">
        <s-text-field
          ref={box}
          name={`ui.ownCondition.${own.id}`}
          label={`${list}: your own`}
          labelAccessibilityVisibility="exclusive"
          placeholder={OWN_CONDITION_EXAMPLE[own.group]}
          defaultValue={own.text}
          // Said here and at once, not by a counter: in half a
          // card a counter takes the room the words need.
          {...errorProp(
            own.text.trim().length > MAX_OWN_CONDITION ? `Keep it under ${MAX_OWN_CONDITION} characters.` : undefined,
          )}
        />
        <s-button onClick={onAdd}>Add</s-button>
      </s-grid>
    </div>
  );
}

function PoliciesSection({ settings, facts, shipping, errors, draft }: SectionProps) {
  const { values, ui } = draft.state;
  const start = initialDraft(settings).ui;
  const noReturns = draft.draft.returnWindow === "none";
  const returnCondition = (condition: ReturnCondition) => (
    <s-checkbox
      key={condition}
      name="returnConditions"
      value={condition}
      label={RETURN_CONDITION_SHORT[condition]}
      // Read out in full: the short label leans on the heading above it.
      accessibilityLabel={RETURN_CONDITION_LABELS[condition]}
      {...(settings.returnConditions.includes(condition) ? { defaultChecked: true } : {})}
    />
  );
  const ownWindow = ui.returnWindowMode === CUSTOM;
  const ownDelivery = ui.deliveryTimeMode === CUSTOM;
  const takesAmount = SHIPPING_FEES_WITH_AMOUNT.includes(values.shippingFee);

  // Shopify's own answers are not shown here, and a question it answers is
  // not asked: a pick appears only for what Shopify does not say.
  const liveRates = shipping.state === "live" && shipping.rates;
  // Where the store delivers: its own delivery settings when they could be
  // read. Without them Shopify still lists the countries with a shipping
  // zone, which is right only for a store that keeps its shipping in zones:
  // on one that has moved to markets, that list is left behind.
  const fromZones = !liveRates && shipping.model === "profiles" && Boolean(facts.shipsTo?.length);
  const knowsWhere = liveRates ? shipping.delivers : fromZones;

  return (
    <Cards>
      <CardColumn>
        <s-section heading="Returns">
          <s-stack direction="block" gap="base">
            <Columns>
              <s-stack direction="block" gap="small">
                <Pick
                  name="ui.returnWindowMode"
                  label="Return window"
                  value={start.returnWindowMode}
                  options={[...policyOptions("returnWindow"), [CUSTOM, "Custom"]]}
                  error={ownWindow ? undefined : errors.returnWindow}
                />
                {/* A length of the merchant's own: asked for only after "Custom". */}
                <Reveal open={ownWindow}>
                  <s-number-field
                    name="ui.returnWindowDays"
                    label="Number of days"
                    labelAccessibilityVisibility="exclusive"
                    min={1}
                    max={MAX_RETURN_DAYS}
                    step={1}
                    suffix="days"
                    defaultValue={start.returnWindowDays}
                    {...errorProp(ownWindow ? errors.returnWindow : undefined)}
                  />
                </Reveal>
                <input type="hidden" name="returnWindow" value={draft.draft.returnWindow} />
              </s-stack>
              <Pick
                name="exchanges"
                label="Exchanges"
                value={settings.exchanges}
                options={policyOptions("exchanges")}
                error={errors.exchanges}
              />
            </Columns>
            <Reveal open={!noReturns}>
              <s-stack direction="block" gap="base">
                <Columns>
                  <Pick
                    name="returnShipping"
                    label="Return shipping"
                    value={settings.returnShipping}
                    options={policyOptions("returnShipping")}
                    error={errors.returnShipping}
                  />
                  <Pick
                    name="refundMethod"
                    label="Refund method"
                    value={settings.refundMethod}
                    options={policyOptions("refundMethod")}
                    error={errors.refundMethod}
                  />
                </Columns>
                <s-stack direction="block" gap="small">
                  {/* Two short lists side by side, so everything a return
                      note usually says can be ticked without making the
                      part longer than a screen. */}
                  <Columns>
                    {CONDITION_LISTS.map((group) => (
                      <s-stack key={group.key} direction="block" gap="small-400">
                        <s-text>{group.label}</s-text>
                        {group.conditions.map(returnCondition)}
                        {/* The store's own: tick boxes like the ones above, in its words. */}
                        {ui.ownConditions
                          .filter((own) => own.group === group.key)
                          .map((own) =>
                            own.typing ? (
                              <OwnConditionBox
                                key={own.id}
                                own={own}
                                list={group.label}
                                onAdd={() => draft.commitCondition(own.id)}
                                onCancel={() => draft.removeCondition(own.id)}
                              />
                            ) : (
                              <s-grid key={own.id} gridTemplateColumns="1fr auto" gap="small-300" alignItems="center">
                                <s-checkbox
                                  name={`ui.ownConditionOn.${own.id}`}
                                  label={own.text}
                                  accessibilityLabel={`${group.label}: ${own.text}`}
                                  {...(own.on ? { defaultChecked: true } : {})}
                                />
                                <s-button
                                  variant="tertiary"
                                  icon="x"
                                  accessibilityLabel={`Remove: ${own.text}`}
                                  onClick={() => draft.removeCondition(own.id)}
                                />
                              </s-grid>
                            ),
                          )}
                        {/* One at a time, and only while the list has room for another. */}
                        {ui.ownConditions.filter((own) => own.group === group.key).length < MAX_OWN_CONDITIONS &&
                          !ui.ownConditions.some((own) => own.group === group.key && own.typing) && (
                            <s-stack direction="inline">
                              <s-button
                                variant="tertiary"
                                icon="plus"
                                onClick={() => draft.addCondition(group.key)}
                              >
                                Add your own
                              </s-button>
                            </s-stack>
                          )}
                      </s-stack>
                    ))}
                  </Columns>
                  {RETURN_CONDITION_GROUPS.filter((group) => !group.label).flatMap((group) =>
                    group.conditions.map(returnCondition),
                  )}
                  {/* What the merchant wrote can hold a comma, so it is sent apart from the ticks. */}
                  <input
                    type="hidden"
                    name="returnConditionsOwn"
                    value={JSON.stringify(draft.draft.returnConditions.filter((entry) => readOwnCondition(entry)))}
                  />
                  {errors.returnConditions && (
                    <s-text tone="critical">{errors.returnConditions}</s-text>
                  )}
                </s-stack>
              </s-stack>
            </Reveal>
            <AddOwnWords
              open={ui.open.returnPolicy}
              label="Add a note in your own words"
              onOpen={() => draft.open("returnPolicy")}
            >
              <s-text-area
                name="returnPolicy"
                label="Your note on returns"
                rows={3}
                maxLength={1500}
                defaultValue={settings.returnPolicy}
                {...errorProp(errors.returnPolicy)}
              />
            </AddOwnWords>
          </s-stack>
        </s-section>
      </CardColumn>
      <CardColumn>
        <s-section heading="Shipping">
          <s-stack direction="block" gap="base">
            {/* Asked only when Shopify has no list to give: its own says it better. */}
            <Reveal open={!knowsWhere}>
              <Pick
                name="shipsTo"
                label="Shipping regions"
                value={settings.shipsTo}
                options={policyOptions("shipsTo")}
                error={errors.shipsTo}
              />
            </Reveal>
            <Columns>
              {/* Asked only where the store has not set it in Shopify. */}
              <Reveal open={!shipping.processing}>
                <Pick
                  name="processingTime"
                  label="Order processing time"
                  value={settings.processingTime}
                  options={policyOptions("processingTime")}
                  error={errors.processingTime}
                />
              </Reveal>
              {/* Asked only where the store's rates in Shopify do not all say it themselves. */}
              {/* With a range of the merchant's own it takes the whole row: the pick and its two numbers side by side. */}
              <Reveal open={!(liveRates && shipping.deliveryTimes)} wide={ownDelivery}>
                <s-grid
                  gap="small-200"
                  alignItems="end"
                  gridTemplateColumns={ownDelivery ? DELIVERY_ROW : "1fr"}
                  data-delivery-time
                >
                  <Pick
                    name="ui.deliveryTimeMode"
                    label="Delivery time"
                    value={start.deliveryTimeMode}
                    options={[...policyOptions("deliveryTime"), [CUSTOM, "Custom"]]}
                    error={ownDelivery ? undefined : errors.deliveryTime}
                  />
                  {/* A range of the merchant's own: asked for only after "Custom". */}
                  <Reveal open={ownDelivery}>
                    <s-number-field
                      name="ui.deliveryFrom"
                      label="Shortest delivery time, in business days"
                      labelAccessibilityVisibility="exclusive"
                      min={1}
                      max={MAX_DELIVERY_DAYS}
                      step={1}
                      prefix="From"
                      suffix="days"
                      defaultValue={start.deliveryFrom}
                      {...errorProp(ownDelivery ? errors.deliveryTime : undefined)}
                    />
                  </Reveal>
                  <Reveal open={ownDelivery}>
                    <s-number-field
                      name="ui.deliveryTo"
                      label="Longest delivery time, in business days"
                      labelAccessibilityVisibility="exclusive"
                      min={1}
                      max={MAX_DELIVERY_DAYS}
                      step={1}
                      prefix="To"
                      suffix="days"
                      defaultValue={start.deliveryTo}
                    />
                  </Reveal>
                </s-grid>
                <input type="hidden" name="deliveryTime" value={draft.draft.deliveryTime} />
              </Reveal>
              {/* Asked only while Shopify's own rates cannot be read. */}
              <Reveal open={!liveRates}>
                <Pick
                  name="shippingFee"
                  label="Shipping fees"
                  value={settings.shippingFee}
                  options={policyOptions("shippingFee")}
                  error={errors.shippingFee}
                />
              </Reveal>
              <Reveal open={!liveRates && takesAmount}>
                <s-number-field
                  name="shippingAmount"
                  label={values.shippingFee === "flat" ? "Flat rate" : "Free on orders over"}
                  min={0}
                  step={0.01}
                  {...(facts.currencyCode ? { suffix: facts.currencyCode } : {})}
                  defaultValue={settings.shippingAmount}
                  {...errorProp(errors.shippingAmount)}
                />
              </Reveal>
            </Columns>
            {/*
              Always within reach: a note that has fallen behind must be easy to change or clear.
              Named for what it is to the merchant, a note of their own that they may leave out.
              (It once said it was for "when Shopify can't be read", which nobody understood.)
              When it is used is not the page's to explain: while Shopify answers, never.
            */}
            <AddOwnWords
              open={ui.open.shippingInfo}
              label="Add a custom note on shipping (optional)"
              onOpen={() => draft.open("shippingInfo")}
            >
              <s-text-area
                name="shippingInfo"
                label="Custom note on shipping (optional)"
                rows={3}
                maxLength={1500}
                placeholder={shippingNoteExample(facts.currencyCode)}
                defaultValue={settings.shippingInfo}
                {...errorProp(errors.shippingInfo)}
              />
            </AddOwnWords>
          </s-stack>
        </s-section>
      </CardColumn>
    </Cards>
  );
}

// ---------------------------------------------------------------------------
// Knowledge
// ---------------------------------------------------------------------------

function KnowledgeSection({ settings, facts, errors, shop, draft, knowledgeFile }: SectionProps) {
  const start = initialDraft(settings).ui;
  const { values, ui } = draft.state;

  return (
    <Cards>
      <CardColumn>
        <s-section heading="About your store">
          <s-stack direction="block" gap="base">
            <s-choice-list
              name="aboutStore"
              label="What the assistant is told your business is"
              {...errorProp(errors.aboutStore)}
            >
              <s-choice value="shopify" {...selected(settings.aboutStore === "shopify")}>
                Use my store description from Shopify
              </s-choice>
              <s-choice value="custom" {...selected(settings.aboutStore === "custom")}>
                Write my own
              </s-choice>
              <s-choice value="none" {...selected(settings.aboutStore === "none")}>
                Nothing: the catalog says enough
              </s-choice>
            </s-choice-list>
            <Reveal open={values.aboutStore === "shopify"}>
              {facts.description ? (
                <SyncedLine label="Store description" value={facts.description} state="synced" />
              ) : (
                <SyncedLine
                  label="Store description"
                  value={
                    facts.syncedAt
                      ? "Your store has no description in Shopify, so the assistant goes by your catalog."
                      : "Shopify couldn't be reached to check."
                  }
                  state={facts.syncedAt ? "missing" : "unknown"}
                >
                  {facts.syncedAt && (
                    <s-link href={adminUrl(shop, "online_store/preferences")} target="_top">
                      Add one in Shopify
                    </s-link>
                  )}
                </SyncedLine>
              )}
            </Reveal>
            <Reveal open={values.aboutStore === "custom"}>
              <s-text-area
                name="businessDescription"
                label="Your description"
                details="A few sentences: what you sell and who it is for."
                rows={3}
                maxLength={1500}
                defaultValue={settings.businessDescription}
                {...errorProp(errors.businessDescription)}
              />
            </Reveal>
          </s-stack>
        </s-section>

        <s-section heading="Anything else">
          <s-stack direction="block" gap="base">
            <AddOwnWords
              open={ui.open.faq}
              label="Add your own questions and answers"
              onOpen={() => draft.open("faq")}
            >
              <s-text-area
                name="faq"
                label="Other questions customers often ask"
                details="One per line, question then answer. Leave empty to remove them."
                rows={3}
                maxLength={3000}
                defaultValue={settings.faq}
                {...errorProp(errors.faq)}
              />
            </AddOwnWords>
            <AddOwnWords
              open={ui.open.instructions}
              label="Add custom instructions"
              onOpen={() => draft.open("instructions")}
            >
              <s-text-area
                name="instructions"
                label="Anything else the assistant should know or do"
                details="Treat this as public: a determined customer can get the assistant to repeat it, so include nothing confidential."
                rows={4}
                maxLength={2000}
                defaultValue={settings.instructions}
                {...errorProp(errors.instructions)}
              />
            </AddOwnWords>
            {knowledgeFile && <KnowledgeFile control={knowledgeFile} />}
          </s-stack>
        </s-section>
      </CardColumn>
      <CardColumn>
        <s-section heading="Common questions">
          <s-stack direction="block" gap="base">
            <s-paragraph color="subdued">
              Pick an answer and the assistant uses it. Left on Not set, it says it isn&apos;t sure
              and points the customer to your store.
            </s-paragraph>
            {errors.topics && <s-banner tone="critical">{errors.topics}</s-banner>}
            <Columns>
              {TOPICS.map((topic) => (
                <s-stack key={topic.key} direction="block" gap="small">
                  <Pick
                    name={`ui.topic.${topic.key}`}
                    label={topic.label}
                    details={`“${topic.asks}”`}
                    value={start.topicPick[topic.key] ?? ""}
                    options={[
                      ["", NOT_SET],
                      ...topic.options.map((option) => [option.value, option.label] as const),
                      [CUSTOM, "Custom answer"],
                    ]}
                  />
                  <Reveal open={ui.topicPick[topic.key] === CUSTOM}>
                    <s-text-field
                      name={`ui.topicText.${topic.key}`}
                      label={`Your answer: ${topic.label.toLowerCase()}`}
                      labelAccessibilityVisibility="exclusive"
                      placeholder="Your answer"
                      maxLength={300}
                      defaultValue={start.topicText[topic.key] ?? ""}
                    />
                  </Reveal>
                </s-stack>
              ))}
            </Columns>
            <input type="hidden" name="topics" value={JSON.stringify(draft.draft.topics)} />
          </s-stack>
        </s-section>
      </CardColumn>
    </Cards>
  );
}

// ---------------------------------------------------------------------------
// Together
// ---------------------------------------------------------------------------

const SECTION_VIEWS: Record<SectionKey, (props: SectionProps) => JSX.Element> = {
  assistant: AssistantSection,
  orders: OrdersSection,
  policies: PoliciesSection,
  knowledge: KnowledgeSection,
};

/**
 * The parts named in `show`, top to bottom. With `active`, only that one is
 * visible, as in tabs; the rest stay on the page so their picks are saved
 * with it.
 */
export function SettingsFields({
  show,
  active,
  ...props
}: SectionProps & { show: readonly SectionKey[]; active?: SectionKey }) {
  return (
    <s-stack direction="block" gap="base">
      {show.map((key) => {
        const View = SECTION_VIEWS[key];
        return (
          <div key={key} data-section={key} hidden={active !== undefined && active !== key}>
            <s-stack direction="block" gap="base">
              <View {...props} />
            </s-stack>
          </div>
        );
      })}
    </s-stack>
  );
}

/**
 * How the bar of parts is drawn. Shopify's own group of buttons cannot show
 * which one is current beyond an icon (a filled button put in it is left
 * out), so these are plain buttons, with Shopify's colours.
 */
const NAV_CSS = `
.shopi-nav {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 3px;
  padding: 4px;
  border: 1px solid #e3e3e3;
  border-radius: 12px;
  background: #ffffff;
  box-shadow: 0 1px 0 rgba(26, 26, 26, 0.07);
}
.shopi-nav-item {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  padding: 9px 16px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: #303030;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "San Francisco", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
  cursor: pointer;
}
.shopi-nav-item:hover {
  background: #f1f1f1;
}
.shopi-nav-item[aria-pressed="true"] {
  background: #303030;
  color: #ffffff;
}
.shopi-nav-item[data-mark="wrong"] {
  color: #8e1f0b;
}
.shopi-nav-item[data-mark="wrong"][aria-pressed="true"] {
  background: #8e1f0b;
  color: #ffffff;
}
.shopi-nav-item:focus-visible {
  outline: 2px solid #005bd3;
  outline-offset: 1px;
}
.shopi-nav-arrow {
  padding: 9px 10px;
}
.shopi-nav-item:disabled {
  color: #b5b5b5;
  cursor: default;
}
.shopi-nav-item:disabled:hover {
  background: transparent;
}`;

const NAV_ICONS = {
  current: "M5 12.5l4.5 4.5L19 7.5",
  wrong: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 8v5M12 16.2v.1",
  back: "M14.5 6l-6 6 6 6",
  on: "M9.5 6l6 6-6 6",
};

function NavIcon({ name, size = 18 }: { name: keyof typeof NAV_ICONS; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d={NAV_ICONS[name]}
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** The parts on either side of one: what "back" and "on" lead to. */
function neighbours(active: SectionKey) {
  const at = SECTIONS.findIndex((section) => section.key === active);
  return { back: SECTIONS[at - 1], on: SECTIONS[at + 1] };
}

/**
 * Moves between the parts. The current one is filled in, with a tick; the
 * parts with something to fix are marked in red. An arrow at each end goes
 * to the part before and the part after, and so do the arrow keys.
 */
export function SectionNav({
  active,
  errors,
  onChange,
}: {
  active: SectionKey;
  errors: SettingsErrors;
  onChange: (section: SectionKey) => void;
}) {
  const wrong = sectionsWithErrors(errors);
  const { back, on } = neighbours(active);
  const bar = useRef<HTMLDivElement>(null);
  const withKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = event.key === "ArrowLeft" ? back : event.key === "ArrowRight" ? on : undefined;
    if (!next) return;
    event.preventDefault();
    onChange(next.key);
    // The focus follows, so the keys can be pressed again.
    bar.current?.querySelector<HTMLButtonElement>(`[data-part="${next.key}"]`)?.focus();
  };
  return (
    <div>
      <Css rules={NAV_CSS} />
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the keys act on the buttons inside */}
      <div
        ref={bar}
        className="shopi-nav"
        role="group"
        aria-label="Settings sections"
        data-settings-nav
        onKeyDown={withKeys}
      >
        <button
          type="button"
          className="shopi-nav-item shopi-nav-arrow"
          aria-label={back ? `Back to ${back.label}` : "Back"}
          title={back ? `Back to ${back.label}` : undefined}
          disabled={!back}
          onClick={() => back && onChange(back.key)}
        >
          <NavIcon name="back" size={20} />
        </button>
        {SECTIONS.map((section) => {
          const current = section.key === active;
          const mark = wrong.includes(section.key) ? "wrong" : current ? "current" : undefined;
          return (
            <button
              key={section.key}
              type="button"
              className="shopi-nav-item"
              aria-pressed={current}
              data-mark={mark}
              data-part={section.key}
              onClick={() => onChange(section.key)}
            >
              {mark && <NavIcon name={mark} />}
              {section.label}
              {mark === "wrong" && <span style={VISUALLY_HIDDEN}> (something to fix)</span>}
            </button>
          );
        })}
        <button
          type="button"
          className="shopi-nav-item shopi-nav-arrow"
          aria-label={on ? `On to ${on.label}` : "On"}
          title={on ? `On to ${on.label}` : undefined}
          disabled={!on}
          onClick={() => on && onChange(on.key)}
        >
          <NavIcon name="on" size={20} />
        </button>
      </div>
    </div>
  );
}

/** Read out, not shown. */
const VISUALLY_HIDDEN = {
  position: "absolute",
  width: 1,
  height: 1,
  overflow: "hidden",
  clipPath: "inset(50%)",
  whiteSpace: "nowrap",
} as const;
