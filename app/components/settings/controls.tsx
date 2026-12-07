/**
 * The few building blocks every part of Settings is made of: a switch, a
 * list to pick from, a colour, a place that stays hidden until it is needed,
 * and a line that says something came from Shopify.
 *
 * The controls keep their own state. They are given the saved value to start
 * from and never pushed a new one, so nothing the merchant has picked is
 * overwritten while they are still choosing. (The colour is two controls for
 * one value: there, the one not used is shown what the other picked.)
 */
import { useEffect, useRef, type ReactNode } from "react";

import { UNSET } from "../../assistant/setting-options";
import { isAccent } from "../../assistant/widget-look";
import { Css } from "../Css";

export const errorProp = (message: string | undefined) => (message ? { error: message } : {});

/** A feature the merchant switches on or off. */
export function Toggle({
  name,
  label,
  details,
  on,
}: {
  name: string;
  label: string;
  details: string;
  on: boolean;
}) {
  return (
    <s-switch name={name} label={label} details={details} {...(on ? { defaultChecked: true } : {})} />
  );
}

/** One answer from a short list. `value` is the saved one. */
export function Pick({
  name,
  label,
  details,
  value,
  options,
  error,
}: {
  name: string;
  label: string;
  details?: string;
  value: string;
  options: ReadonlyArray<readonly [value: string, label: string]>;
  error?: string;
}) {
  return (
    // "Not set" is never an empty value here: Shopify's select would send
    // the option's text in its place. See UNSET.
    <s-select
      name={name}
      label={label}
      value={value || UNSET}
      {...(details ? { details } : {})}
      {...errorProp(error)}
    >
      {options.map(([optionValue, optionLabel]) => (
        <s-option key={optionValue} value={optionValue || UNSET}>
          {optionLabel}
        </s-option>
      ))}
    </s-select>
  );
}

/**
 * Hidden until it applies: a feature's own options while the feature is off,
 * a text box until "Custom" is picked. What is inside stays on the page, so a
 * choice made earlier is kept, and saved, while it is out of sight.
 */
export function Reveal({
  open,
  nested = false,
  children,
}: {
  open: boolean;
  /** Set apart as belonging to the control above it. */
  nested?: boolean;
  children: ReactNode;
}) {
  return (
    // Never wider than the column it is in: as one of two columns, what is
    // inside must not push its neighbour narrow.
    <div hidden={!open} style={{ minInlineSize: 0 }}>
      {nested ? (
        <s-box padding="base" background="subdued" borderRadius="base">
          <s-stack direction="block" gap="base">
            {children}
          </s-stack>
        </s-box>
      ) : (
        children
      )}
    </div>
  );
}

/** Every colour, round the button: it takes any of them. */
const ANY_COLOUR =
  "conic-gradient(#ef4444, #f59e0b, #eab308, #22c55e, #06b6d4, #3b82f6, #a855f7, #ec4899, #ef4444)";

/**
 * The browser's own colour field, drawn as a circle of the colour picked.
 * What a browser puts round its swatch (a box, a border) is taken off, and
 * the keyboard's place on it is drawn, since the outline went with the box.
 */
const COLOUR_CSS = `
.shopi-colour {
  appearance: none;
  -webkit-appearance: none;
  display: block;
  inline-size: 36px;
  block-size: 36px;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: none;
  cursor: pointer;
}
.shopi-colour::-webkit-color-swatch-wrapper { padding: 0; }
.shopi-colour::-webkit-color-swatch { border: 0; border-radius: 50%; }
.shopi-colour::-moz-color-swatch { border: 0; border-radius: 50%; }
.shopi-colour:focus-visible {
  outline: 2px solid #005bd3;
  outline-offset: 7px;
}`;

/**
 * The chat's colour, picked two ways that are one: a round button in the
 * colour picked, inside a ring of every colour, which opens the browser's
 * colour picker; and beside it Shopify's colour field, for a colour code.
 * Each shows what the other picked. The row of ready-made colours that was
 * here, and the words over it, were taken out.
 */
export function ColourPick({
  name,
  buttonLabel,
  fieldLabel,
  value,
  picked,
  error,
}: {
  name: string;
  /** Read out for the round button, and shown on hover: it has no words of its own. */
  buttonLabel: string;
  fieldLabel: string;
  /** The saved colour, which both start from: "#" and six hex digits. */
  value: string;
  /** The colour as it stands now, as whichever of the two was used last reported it. */
  picked: string;
  error?: string;
}) {
  const button = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLElementTagNameMap["s-color-field"]>(null);
  // Both are left to themselves, like every control here: only the one that
  // was not used is told. A code half typed is no colour yet, so the button
  // keeps the last one that was.
  useEffect(() => {
    const colour = picked.trim();
    if (button.current && isAccent(colour) && button.current.value !== colour.toLowerCase()) {
      button.current.value = colour.toLowerCase();
    }
    if (field.current && (field.current.value ?? "").trim().toLowerCase() !== colour.toLowerCase()) {
      field.current.value = picked;
    }
  }, [picked]);

  return (
    <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
      <Css rules={COLOUR_CSS} />
      <span
        title={buttonLabel}
        style={{
          display: "inline-flex",
          flex: "none",
          // Level with the field's box, which stands under its label.
          marginBlockStart: 20,
          padding: 3,
          borderRadius: "50%",
          background: ANY_COLOUR,
        }}
      >
        <span style={{ display: "inline-flex", padding: 2, borderRadius: "50%", background: "#ffffff" }}>
          <input
            ref={button}
            type="color"
            className="shopi-colour"
            name={name}
            aria-label={buttonLabel}
            // A colour field takes small letters only, and shows black for anything else.
            defaultValue={value.toLowerCase()}
          />
        </span>
      </span>
      <div style={{ flex: "1 1 auto", minInlineSize: 0 }}>
        <s-color-field
          ref={field}
          name={name}
          label={fieldLabel}
          defaultValue={value}
          {...errorProp(error)}
        />
      </div>
    </div>
  );
}

/** Two columns where there is room, one where there is not. */
export function Columns({
  tight = false,
  children,
}: {
  /** Rows close together, for a group of tick boxes. */
  tight?: boolean;
  children: ReactNode;
}) {
  return (
    <s-query-container>
      <s-grid
        gap={tight ? "small-200 base" : "base"}
        gridTemplateColumns="@container (inline-size > 330px) 1fr 1fr, 1fr"
      >
        {children}
      </s-grid>
    </s-query-container>
  );
}

/**
 * synced: Shopify has it. missing: Shopify has none and the store would do
 * well to add it. unknown: Shopify could not be asked.
 */
export type SyncState = "synced" | "missing" | "unknown";

const SYNC_BADGE: Record<SyncState, { tone: "success" | "warning" | "neutral"; text: string }> = {
  synced: { tone: "success", text: "Synced from Shopify" },
  missing: { tone: "warning", text: "Not set in Shopify" },
  unknown: { tone: "neutral", text: "Couldn't check" },
};

/**
 * One thing the app reads from the store itself, so the merchant does not
 * type it: what it is, what Shopify says, and whether that could be read.
 */
export function SyncedLine({
  label,
  value,
  state,
  children,
}: {
  label: string;
  value: string;
  state: SyncState;
  /** A link to where it is set in Shopify, when there is something to do. */
  children?: ReactNode;
}) {
  const { tone, text } = SYNC_BADGE[state];
  return (
    // A grid, so the badge keeps its corner however long the line beside it is.
    <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="start">
      <s-stack direction="block" gap="small-500">
        <s-text type="strong">{label}</s-text>
        <s-text color="subdued">{value}</s-text>
        {children}
      </s-stack>
      <s-badge
        tone={tone}
        {...(state === "synced" ? { icon: "check" as const } : {})}
      >
        {text}
      </s-badge>
    </s-grid>
  );
}

/** Shows a text box the merchant has not asked for yet. */
export function AddOwnWords({
  open,
  label,
  onOpen,
  children,
}: {
  open: boolean;
  label: string;
  onOpen: () => void;
  children: ReactNode;
}) {
  return (
    <>
      {!open && (
        <s-stack direction="inline">
          <s-button variant="tertiary" icon="plus" onClick={onOpen}>
            {label}
          </s-button>
        </s-stack>
      )}
      <Reveal open={open}>{children}</Reveal>
    </>
  );
}
