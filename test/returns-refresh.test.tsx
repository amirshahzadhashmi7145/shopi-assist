// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createRoutesStub, Outlet } from "react-router";
import { expect, it, vi } from "vitest";

import type { ChatReturnRow } from "../app/assistant/chat-returns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The page itself, with Shopify and the server taken away from around it.
const toast = vi.fn();
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: () => ({ toast: { show: toast } }) }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({
  boundary: { headers: () => new Headers(), error: () => null },
}));
vi.mock("../app/shopify.server", () => ({ authenticate: {} }));
vi.mock("../app/db.server", () => ({ default: {} }));
vi.mock("../app/assistant/chat-returns.server", () => ({
  approveChatReturn: vi.fn(),
  declineChatReturn: vi.fn(),
  listChatReturns: vi.fn(),
}));
vi.mock("../app/assistant/shopify-clients.server", () => ({ toGraphqlFn: vi.fn() }));

const { default: Returns } = await import("../app/routes/app.returns");

const row = (state: ChatReturnRow["state"]): ChatReturnRow => ({
  id: "a",
  returnName: "#1005-R1",
  orderName: "#1005",
  orderAdminId: "100500",
  requestedAt: "2026-12-04T10:00:00.000Z",
  state,
  items: [{ title: "Trail Mug", variant: "", sku: "", quantity: 2, image: null, unitPrice: null, total: null }],
  value: null,
  reason: "Too small",
  reasonKind: "Size was too small",
  reasonWords: "Too small",
  approvedAt: null,
  closedAt: null,
  order: null,
  customer: null,
  declined: null,
  conversation: null,
});

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));

it("has the counter asked for again as soon as a request is answered, and only then", async () => {
  // The frame around every page: it hands each page the count and the way to ask for it again.
  const refreshWaitingReturns = vi.fn();
  let state: ChatReturnRow["state"] = "REQUESTED";
  const posted: Array<Record<string, FormDataEntryValue>> = [];
  const Stub = createRoutesStub([
    {
      path: "/app",
      Component: () => <Outlet context={{ waitingReturns: 1, refreshWaitingReturns }} />,
      children: [
        {
          path: "returns",
          Component: Returns,
          loader: () => ({ shop: "alpine.myshopify.com", rows: [row(state)], live: true }),
          action: async ({ request }) => {
            posted.push(Object.fromEntries(await request.formData()));
            state = "OPEN";
            return { ok: true, done: "approved" };
          },
        },
      ],
    },
  ]);

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<Stub initialEntries={["/app/returns"]} />));
  await settle();

  // Opening the page answers nothing: the frame asks on its own then.
  expect(refreshWaitingReturns).not.toHaveBeenCalled();

  const approve = [...host.querySelectorAll('[data-return="a"] s-button')].find(
    (button) => button.textContent?.trim() === "Approve",
  )!;
  await act(async () => {
    approve.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  // The first press only asks.
  expect(posted).toEqual([]);
  const confirm = [...host.querySelectorAll('[data-return="a"] s-button')].find(
    (button) => button.textContent?.trim() === "Yes, approve",
  )!;
  await act(async () => {
    confirm.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();

  expect(posted).toEqual([{ intent: "approve", id: "a" }]);
  expect(toast).toHaveBeenCalledWith("Return approved");
  // Once for the one answer: not again each time the page is drawn.
  expect(refreshWaitingReturns).toHaveBeenCalledTimes(1);

  act(() => root.unmount());
  host.remove();
});
