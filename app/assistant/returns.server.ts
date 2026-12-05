/**
 * Return requests: what on an order can be returned right now, and sending
 * the store a request for some of it.
 *
 * A request is only ever a request. The store approves or declines it in
 * Shopify; nothing here approves a return or moves money.
 *
 * Two callers share this. The shopper's own form in the chat, where they
 * tick the items, set how many and pick a reason (`order-actions.server.ts`,
 * reached only with a signed grant from a button press). And, for a widget
 * too old to draw that form, the return tool, which sends what the shopper
 * told the assistant. Both read what can be returned from Shopify at the
 * moment they send, never from what was shown or said earlier.
 */
import type { RateLimiter } from "./rate-limit";
import type { GraphqlFn } from "./types";

/** Admin API. What on an order can still be returned. */
export const RETURNABLE_ITEMS_QUERY = `#graphql
  query ShopiAssistReturnableItems($orderId: ID!) {
    returnableFulfillments(orderId: $orderId, first: 10) {
      nodes {
        returnableFulfillmentLineItems(first: 30) {
          nodes {
            quantity
            fulfillmentLineItem {
              id
              lineItem { title }
            }
          }
        }
      }
    }
  }
`;

/**
 * Admin API. Shopify's own reason categories: a return request must name one
 * ("Return reason can't be blank" otherwise).
 */
export const RETURN_REASONS_QUERY = `#graphql
  query ShopiAssistReturnReasons($handles: [String!]) {
    returnReasonDefinitions(first: 5, handles: $handles) {
      nodes { id handle }
    }
  }
`;

/** Admin API. Creates a return request for the merchant to approve or decline. */
export const RETURN_REQUEST_MUTATION = `#graphql
  mutation ShopiAssistReturnRequest($input: ReturnRequestInput!) {
    returnRequest(input: $input) {
      return { id name status }
      userErrors { field message }
    }
  }
`;

/** The reasons a return can be given, and Shopify's handle for each. */
export const RETURN_REASON_HANDLES = {
  changed_my_mind: "changed-my-mind",
  not_as_described: "item-not-as-described",
  wrong_item: "received-the-wrong-item",
  damaged_or_defective: "damaged-or-defective",
  too_small: "too-small",
  too_big: "too-big",
  other: "other-reason",
} as const;
export type ReturnReasonKind = keyof typeof RETURN_REASON_HANDLES;
export const RETURN_REASON_KINDS = Object.keys(RETURN_REASON_HANDLES) as [
  ReturnReasonKind,
  ...ReturnReasonKind[],
];

/** Each reason as a shopper reads it. "Other" is theirs to put into words. */
export const RETURN_REASON_NAMES: Record<ReturnReasonKind, string> = {
  changed_my_mind: "Changed my mind",
  not_as_described: "Not as described",
  wrong_item: "Wrong item",
  damaged_or_defective: "Damaged or defective",
  too_small: "Too small",
  too_big: "Too big",
  other: "Other",
};

/** The reasons as a shopper is offered them in words; "other" is theirs to type. */
export const RETURN_REASON_LABELS = [
  "Changed my mind",
  "Not as described",
  "Wrong item",
  "Damaged or defective",
  "Too small",
  "Too big",
] as const;

/**
 * What the chat widget calls the return form in its list of what it can
 * draw. Only a widget that names it is sent the form.
 */
export const RETURN_FORM = "return_form";

/**
 * Shopify itself stops the same item being requested twice: an item with a
 * request waiting is no longer returnable. This only keeps one order from
 * being used to pile requests into the merchant's admin.
 */
export const RETURN_REQUESTS_PER_ORDER_PER_DAY = 3;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export interface ReturnableItem {
  /** "gid://shopify/FulfillmentLineItem/123" */
  fulfillmentLineItemId: string;
  title: string;
  /** How many of it can be returned now. */
  quantity: number;
}

/** The digits of a returnable item's id: what the form sends back for it. */
export const returnItemKey = (item: ReturnableItem): string =>
  item.fulfillmentLineItemId.split("/").pop() ?? "";

/** What on the order can be returned at this moment, as Shopify has it. */
export async function loadReturnableItems(admin: GraphqlFn, orderId: string): Promise<ReturnableItem[]> {
  const data = await admin<{
    returnableFulfillments: {
      nodes: Array<{
        returnableFulfillmentLineItems: {
          nodes: Array<{
            quantity: number;
            fulfillmentLineItem: { id: string; lineItem: { title: string } };
          }>;
        };
      }>;
    };
  }>(RETURNABLE_ITEMS_QUERY, { orderId });

  return data.returnableFulfillments.nodes
    .flatMap((fulfillment) => fulfillment.returnableFulfillmentLineItems.nodes)
    .filter((item) => item.quantity > 0)
    .map((item) => ({
      fulfillmentLineItemId: item.fulfillmentLineItem.id,
      title: item.fulfillmentLineItem.lineItem.title,
      quantity: item.quantity,
    }));
}

export const ORDER_TAGS_ADD_MUTATION = `#graphql
  mutation ShopiAssistOrderTagsAdd($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) {
      userErrors { field message }
    }
  }
`;

/**
 * Put on the order of every return request the chat sent, so the merchant
 * finds them in Shopify's own orders list, by a name that says where the
 * request came from.
 */
export const RETURN_REQUESTED_TAG = "shopi-assist-return-requested";

export type ReturnSent =
  | { ok: true; reference: string; returnId: string }
  /** Several requests were already sent for this order today. */
  | { ok: false; why: "too_many" }
  /** Shopify did not take the request; `detail` is its own first reason, if it gave one. */
  | { ok: false; why: "refused"; detail?: string };

/**
 * Sends the store a return request for these items, each with how many.
 * The caller has already checked them against what can be returned now.
 * A request Shopify turns down does not count towards the day's limit.
 */
export async function sendReturnRequest(
  admin: GraphqlFn,
  request: {
    shop: string;
    orderId: string;
    lines: Array<{ item: ReturnableItem; quantity: number }>;
    reasonKind: ReturnReasonKind;
    /** Why, in the shopper's words. Shown to the merchant with the request. */
    note: string;
  },
  deps: {
    rateLimiter: RateLimiter;
    now: number;
    /**
     * Notes the request once Shopify has taken it, so the merchant finds it
     * on the app's Returns page. A request is never undone or reported as
     * failed because the note could not be written.
     */
    record?: (made: { returnId: string; returnName: string }) => Promise<void>;
  },
): Promise<ReturnSent> {
  // Shopify wants one of its own reason categories with every request.
  const handle = RETURN_REASON_HANDLES[request.reasonKind];
  const reasons = await admin<{
    returnReasonDefinitions: { nodes: Array<{ id: string; handle: string }> };
  }>(RETURN_REASONS_QUERY, { handles: [...new Set([handle, RETURN_REASON_HANDLES.other])] });
  const definitions = reasons.returnReasonDefinitions?.nodes ?? [];
  const definition =
    definitions.find((candidate) => candidate.handle === handle) ??
    definitions.find((candidate) => candidate.handle === RETURN_REASON_HANDLES.other);

  const onceKey = `return-requested:${request.shop}:${request.orderId}`;
  const once = deps.rateLimiter.hit(onceKey, RETURN_REQUESTS_PER_ORDER_PER_DAY, ONE_DAY_MS, deps.now);
  if (!once.allowed) return { ok: false, why: "too_many" };

  const result = await admin<{
    returnRequest: {
      return: { id: string; name: string; status: string } | null;
      userErrors: Array<{ message: string }>;
    } | null;
  }>(RETURN_REQUEST_MUTATION, {
    input: {
      orderId: request.orderId,
      returnLineItems: request.lines.map((entry) => ({
        fulfillmentLineItemId: entry.item.fulfillmentLineItemId,
        quantity: entry.quantity,
        customerNote: request.note,
        ...(definition ? { returnReasonDefinitionId: definition.id } : {}),
      })),
    },
  }).catch((error: unknown) => {
    deps.rateLimiter.forget(onceKey);
    throw error;
  });

  const created = result.returnRequest?.return;
  if (!created) {
    deps.rateLimiter.forget(onceKey);
    return { ok: false, why: "refused", detail: result.returnRequest?.userErrors[0]?.message };
  }
  // Without the return's id there is nothing to find it by later.
  await (created.id ? deps.record?.({ returnId: created.id, returnName: created.name }) : undefined)?.catch((error: unknown) => {
    console.error(
      `[shopi-assist] could not note a return request shop=${request.shop} error=${error instanceof Error ? error.name : "unknown"}`,
    );
  });
  // A missing tag never undoes the request it describes.
  await admin(ORDER_TAGS_ADD_MUTATION, { id: request.orderId, tags: [RETURN_REQUESTED_TAG] }).catch(
    () => undefined,
  );
  return { ok: true, reference: created.name, returnId: created.id };
}
