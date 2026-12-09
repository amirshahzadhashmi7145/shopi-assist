/**
 * What the Conversations page can be narrowed by, as it travels in the
 * page's address: a few words to look for, and seven picks from lists.
 * There is a pick for every tag a chat's row can carry (how it came out, a
 * return request, a person's reply, the rating, signed in, an order): the
 * merchant asked for that.
 * Anything not on a list counts as "all", so an address typed or kept from
 * an older version of the page can never ask for something else.
 */

export const RATING_FILTERS = ["all", "up", "down", "none"] as const;
export const CUSTOMER_FILTERS = ["all", "signed_in", "guest"] as const;
export const WHEN_FILTERS = ["all", "day", "week", "month"] as const;
export const ORDER_FILTERS = ["all", "with_order"] as const;
/** How the chat came out, as the model judged it: see resolution-ledger.ts. */
export const OUTCOME_FILTERS = ["all", "resolved", "unresolved", "none", "unjudged"] as const;
/** Whether a return request was sent from the chat. */
export const RETURN_FILTERS = ["all", "requested", "none"] as const;
/** Whether a person at the store wrote in the chat: see staff-replies.ts. */
export const STAFF_FILTERS = ["all", "replied", "assistant"] as const;

export type RatingFilter = (typeof RATING_FILTERS)[number];
export type CustomerFilter = (typeof CUSTOMER_FILTERS)[number];
export type WhenFilter = (typeof WHEN_FILTERS)[number];
export type OrderFilter = (typeof ORDER_FILTERS)[number];
export type OutcomeFilter = (typeof OUTCOME_FILTERS)[number];
export type ReturnFilter = (typeof RETURN_FILTERS)[number];
export type StaffFilter = (typeof STAFF_FILTERS)[number];

export const RATING_FILTER_LABELS: Record<RatingFilter, string> = {
  all: "Any rating",
  up: "Thumbs up",
  down: "Thumbs down",
  none: "Not rated",
};
export const CUSTOMER_FILTER_LABELS: Record<CustomerFilter, string> = {
  all: "Any customer",
  signed_in: "Signed in",
  guest: "Guest",
};
export const WHEN_FILTER_LABELS: Record<WhenFilter, string> = {
  all: "Any time",
  day: "Last 24 hours",
  week: "Last 7 days",
  month: "Last 30 days",
};
export const ORDER_FILTER_LABELS: Record<OrderFilter, string> = {
  all: "Any topic",
  with_order: "About an order",
};

export const OUTCOME_FILTER_LABELS: Record<OutcomeFilter, string> = {
  all: "Any outcome",
  resolved: "Resolved",
  unresolved: "Not resolved",
  none: "Nothing asked",
  unjudged: "Not judged yet",
};
export const RETURN_FILTER_LABELS: Record<ReturnFilter, string> = {
  all: "Any return",
  requested: "Return requested",
  none: "No return",
};
export const STAFF_FILTER_LABELS: Record<StaffFilter, string> = {
  all: "Any reply",
  replied: "Staff replied",
  assistant: "Assistant only",
};

/** How far back each pick of time reaches, in hours. */
export const WHEN_HOURS: Record<Exclude<WhenFilter, "all">, number> = { day: 24, week: 24 * 7, month: 24 * 30 };

/** The longest text looked for. */
export const SEARCH_MAX = 80;
/** How many conversations are listed at first, and how many more each time more are asked for. */
export const LIST_STEP = 50;
export const LIST_MAX = 200;

export interface ConversationFilters {
  /** Words to find in what was said. Empty: no search. */
  q: string;
  rating: RatingFilter;
  customer: CustomerFilter;
  when: WhenFilter;
  order: OrderFilter;
  outcome: OutcomeFilter;
  returns: ReturnFilter;
  staff: StaffFilter;
  /** How many to list. */
  show: number;
}

export const NO_FILTERS: ConversationFilters = {
  q: "",
  rating: "all",
  customer: "all",
  when: "all",
  order: "all",
  outcome: "all",
  returns: "all",
  staff: "all",
  show: LIST_STEP,
};

const pick = <T extends string>(list: readonly T[], value: string | null): T =>
  (list as readonly string[]).includes(value ?? "") ? (value as T) : list[0];

export function readFilters(params: URLSearchParams): ConversationFilters {
  const show = Number(params.get("show"));
  return {
    q: (params.get("q") ?? "").replace(/\s+/g, " ").trim().slice(0, SEARCH_MAX),
    rating: pick(RATING_FILTERS, params.get("rating")),
    customer: pick(CUSTOMER_FILTERS, params.get("customer")),
    when: pick(WHEN_FILTERS, params.get("when")),
    order: pick(ORDER_FILTERS, params.get("order")),
    outcome: pick(OUTCOME_FILTERS, params.get("outcome")),
    returns: pick(RETURN_FILTERS, params.get("returns")),
    staff: pick(STAFF_FILTERS, params.get("staff")),
    show:
      Number.isInteger(show) && show > LIST_STEP
        ? Math.min(LIST_MAX, Math.ceil(show / LIST_STEP) * LIST_STEP)
        : LIST_STEP,
  };
}

/** True when anything narrows the list. */
export function isFiltered(filters: ConversationFilters): boolean {
  return (
    filters.q !== "" ||
    filters.rating !== "all" ||
    filters.customer !== "all" ||
    filters.when !== "all" ||
    filters.order !== "all" ||
    filters.outcome !== "all" ||
    filters.returns !== "all" ||
    filters.staff !== "all"
  );
}

/** The page's address for these filters and this open conversation; what is "all" is left out. */
export function filterQuery(filters: ConversationFilters, id?: string | null): string {
  const params = new URLSearchParams();
  if (filters.q) params.set("q", filters.q);
  for (const name of ["rating", "customer", "when", "order", "outcome", "returns", "staff"] as const) {
    if (filters[name] !== "all") params.set(name, filters[name]);
  }
  if (filters.show > LIST_STEP) params.set("show", String(filters.show));
  if (id) params.set("id", id);
  const query = params.toString();
  return query ? `?${query}` : "";
}
