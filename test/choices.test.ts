import { describe, expect, it } from "vitest";

import {
  asksReturnReason,
  asksWhichOrder,
  asksYesOrNo,
  liftChoices,
  asksAboutReturn,
  asksForProof,
  ordersNamed,
  saysWhetherOrderReturns,
  speaksOfReturningAnOrder,
  statesUnknownTracking,
  asksForTypedAnswer,
  choicesNameOrders,
  onlyAsksAboutReturn,
} from "../app/assistant/choices";

describe("answers as buttons", () => {
  it("lifts a list of answers out of the question that offers them", () => {
    const reply = [
      "I can help with that! Could you please let me know which order you want to return and the reason for the return? Your options are:",
      "",
      "- changed my mind",
      "- not as described",
      "- **damaged or defective**",
      "- other",
      "",
      "Just let me know!",
    ].join("\n");

    expect(liftChoices(reply)).toEqual({
      // The announcement of the list and the closing pleasantry go with it.
      text: "I can help with that! Could you please let me know which order you want to return and the reason for the return?",
      choices: ["changed my mind", "not as described", "damaged or defective", "other"],
    });
  });

  it("takes one question at a time when a reply asks two", () => {
    const reply = [
      "Which order would you like to return? Here are your recent orders to choose from:",
      "",
      "1. #1012",
      "2. #1008",
      "",
      "Please also let me know why you want to return it. You can select from these reasons:",
      "",
      "- Changed my mind",
      "- Too big",
    ].join("\n");

    expect(liftChoices(reply)).toEqual({
      text: "Which order would you like to return?",
      choices: ["#1012", "#1008"],
    });
  });

  it("keeps what follows the list when it says something", () => {
    const reply = "Which size do you want?\n- Small\n- Large\n\nSmall fits riders under 160 cm, and Large fits everyone taller than that, as the store's notes say.";
    const lifted = liftChoices(reply)!;
    expect(lifted.choices).toEqual(["Small", "Large"]);
    expect(lifted.text).toBe(
      "Which size do you want?\n\nSmall fits riders under 160 cm, and Large fits everyone taller than that, as the store's notes say.",
    );
  });

  it("leaves lists that are not answers to a question", () => {
    // Products with prices: their cards are what the shopper picks from.
    expect(
      liftChoices("Which one would you like?\n- **Trail Mug** - $18.00\n- **Camp Kettle** - $45.00"),
    ).toBeNull();
    // Information, not a question.
    expect(liftChoices("We ship to these countries:\n- Canada\n- United States")).toBeNull();
    // Too long to be buttons, a single item, or no list at all.
    expect(
      liftChoices(
        "Which applies?\n- The item arrived damaged and the box was open when the courier handed it over\n- Other",
      ),
    ).toBeNull();
    expect(liftChoices("Which one?\n- Only this")).toBeNull();
    expect(liftChoices("How can I help you today?")).toBeNull();
    // More than a handful is a list to read, not buttons to press.
    expect(liftChoices(`Which one?\n${Array.from({ length: 9 }, (_, n) => `- Option ${n}`).join("\n")}`)).toBeNull();
    // A link is not an answer.
    expect(liftChoices("Which page?\n- [Shipping](https://x.example/a)\n- [Returns](https://x.example/b)")).toBeNull();
  });

  it("offers the same answer once", () => {
    expect(liftChoices("Pick one:\n- Yes\n- yes\n- No")!.choices).toEqual(["yes", "No"]);
  });

  it("knows a closing question that yes or no answers", () => {
    expect(asksYesOrNo("Order #1012 has not shipped yet, so it cannot be returned. Would you like to cancel it instead?")).toBe(true);
    expect(asksYesOrNo("Shall I go ahead?")).toBe(true);
    // Alternatives, open questions and statements are not yes-or-no.
    expect(asksYesOrNo("Would you like more details or to see other options?")).toBe(false);
    expect(asksYesOrNo("What is the reason for the return?")).toBe(false);
    expect(asksYesOrNo("Would you like to know how to reach them? Their page has the details.")).toBe(false);
    expect(asksYesOrNo("Your order is on its way.")).toBe(false);
  });

  it("knows when the shopper is asked which order they mean", () => {
    expect(asksWhichOrder("Could you please tell me which order you'd like to return?")).toBe(true);
    expect(asksWhichOrder("Sure. What is the order number?")).toBe(true);
    expect(asksWhichOrder("Please let me know which order you want to return and the reason.")).toBe(true);
    expect(asksWhichOrder("Your order number is #1012.")).toBe(false);
    expect(asksWhichOrder("What is the reason for the return?")).toBe(false);
  });

  it("lifts answers written into a sentence instead of a list", () => {
    const reply =
      "What is the reason for the return? Here are some options to choose from: Changed my mind, Not as described, Wrong item, Damaged or defective, Too small, or Too big. You can also provide a different reason if you'd like.";
    expect(liftChoices(reply)).toEqual({
      text: "What is the reason for the return?",
      choices: ["Changed my mind", "Not as described", "Wrong item", "Damaged or defective", "Too small", "Too big"],
    });

    // The sentence with the answers can be the question itself.
    expect(liftChoices("Which size would you like: Small, Medium, or Large?")).toEqual({
      text: "Which size would you like?",
      choices: ["Small", "Medium", "Large"],
    });
    // Information with commas in it is not a set of answers.
    expect(liftChoices("We ship to: Canada, Mexico, and the United States.")).toBeNull();
    expect(liftChoices("Your order has three items: a mug, a kettle, and a blanket. Anything else?")).toBeNull();
    expect(liftChoices("Which one: Trail Mug at $18.00, Camp Kettle at $45.00, or both?")).toBeNull();
  });

  it("knows when the shopper is asked why they want to return something", () => {
    expect(asksReturnReason("What is the reason for the return?")).toBe(true);
    expect(asksReturnReason("Could you tell me the reason you'd like to return order #1012?")).toBe(true);
    expect(asksReturnReason("Your return request has been sent with the reason you gave.")).toBe(false);
    expect(asksReturnReason("Which order would you like to return?")).toBe(false);
    expect(asksReturnReason("What is the order number, and why would you like to return it?")).toBe(true);
    // Not every "why" beside "return" asks for the shopper's reason.
    expect(asksReturnReason("I am not sure why the return is delayed. Would you like the store's contact details?")).toBe(false);
  });
});

describe("a tracking number or link the tools did not return", () => {
  const known = ["1010100101011", "https://track.example/p/1010100101011"];

  it("is caught: the number made up for another order by changing a digit", () => {
    // What a shopper was really told, for an order that had no tracking at all.
    expect(
      statesUnknownTracking(
        "Order #1010 was delivered on November 26, 2026. The tracking number is 1010100101010, and you can track it [here](https://track.example/p/1010100101010).",
        [],
      ),
    ).toBe(true);
    // Also when another order's was looked up in the same turn.
    expect(statesUnknownTracking("The tracking number is 1010100101010.", known)).toBe(true);
    expect(statesUnknownTracking("Tracking: 1Z-999-AA1-0123.", known)).toBe(true);
    // A link is checked whatever its label says.
    expect(statesUnknownTracking("You can track it [here](https://track.example/p/999).", known)).toBe(true);
    expect(statesUnknownTracking("Track it at https://carrier.example/x1", known)).toBe(true);
  });

  it("lets through what the tools returned, however it is written out", () => {
    for (const reply of [
      "Your order #1011 was delivered on November 26, 2026. The tracking number is 1010100101011, and you can track it [here](https://track.example/p/1010100101011).",
      "Tracking number: 1010 1001 01011.",
      "You can track it here: https://track.example/p/1010100101011.",
      "Tracking number **1010100101011** (track it [here](https://track.example/p/1010100101011)).",
    ]) {
      expect(statesUnknownTracking(reply, known), reply).toBe(false);
    }
  });

  it("leaves alone a reply that gives no tracking details", () => {
    for (const reply of [
      "No tracking number has been added to order #1010 yet.",
      "Order #1010 was delivered on 2026-11-26. If you would like to track the parcel, please give the email address or phone number used on the order.",
      "To share tracking I need the phone number on the order. Is it +103198754964?",
      "Your order #100234 has shipped. I'll share tracking once you confirm your email.",
      // Nothing about tracking: other numbers are not this check's business.
      "The Trail Mug (SKU 8840123456) is in stock.",
    ]) {
      expect(statesUnknownTracking(reply, [], "my phone is +103198754964"), reply).toBe(false);
    }
    // A phone number is let through only because the shopper wrote it.
    expect(statesUnknownTracking("To track it, is your phone +103198754964?", [])).toBe(true);
  });

  it("takes a product's name for a product's name: the letters inside another word are not the word", () => {
    // What a shopper asking for black watches was really shown instead of them:
    // "Fastrack" was read as "track", and the model number as a tracking number.
    const watch = "Fastrack Men Black Brass Dial & Black Stainless Steel Straps Analogue Watch 3247NM03";
    expect(statesUnknownTracking(`Here are some black watches:\n- ${watch} - $40.00`, [])).toBe(false);
    for (const reply of [
      "The Soundtrack Speaker 20240118X comes in black.",
      "This fitness tracker (model FT-2024-0099) counts steps.",
      "The Racer tracksuit, item 880012345, is back in stock.",
    ]) {
      expect(statesUnknownTracking(reply, []), reply).toBe(false);
    }
    // The word itself still counts, in each of its forms.
    for (const reply of [
      "Tracking: 1Z-999-AA1-0123.",
      "It was tracked as 1010100101010.",
      "Track 1010100101010 on the carrier's site.",
      "The carrier tracks it as 1010100101010.",
    ]) {
      expect(statesUnknownTracking(reply, []), reply).toBe(true);
    }
  });

  it("leaves alone what is part of a product the tools returned, and nothing else", () => {
    const products = [
      { title: "Pacer GPS Tracking Watch SM-R8701234", url: "https://shop.example/products/pacer-gps" },
      { title: "Trail Mug", url: null },
    ];
    const listed =
      "The Pacer GPS Tracking Watch SM-R8701234 has step tracking: https://shop.example/products/pacer-gps.";
    // Without knowing the product it reads as tracking details; with it, as the product.
    expect(statesUnknownTracking(listed, [])).toBe(true);
    expect(statesUnknownTracking(listed, [], "", products)).toBe(false);
    expect(statesUnknownTracking("With tracking: Pacer Watch (SM-R870-1234).", [], "", products)).toBe(false);
    // A number or a link that is no product's is still caught beside one.
    expect(
      statesUnknownTracking("The Pacer GPS Tracking Watch SM-R8701234 ships with tracking 1010100101010.", [], "", products),
    ).toBe(true);
    expect(
      statesUnknownTracking("Track the Pacer watch at https://track.example/p/1010100101010.", [], "", products),
    ).toBe(true);
  });
});

describe("a reply that asks for proof", () => {
  it("is one that asks for an email address or phone number, as a question or as a request", () => {
    for (const reply of [
      "Could you give me the email address or phone number used on it?",
      // What a shopper was really sent for an order the chat had already proved.
      "You can return order #1010, which includes 1 × The Collection Snowboard: Liquid. Please provide the email address or phone number used for this order to proceed with the return process.",
      "I need either the email address or the phone number used for order #1012 to proceed with the return.",
      "To go on I'll need the phone number on the order.",
    ]) {
      expect(asksForProof(reply), reply).toBe(true);
    }
    for (const reply of [
      "The store will reply by email with its decision.",
      "Your order was placed with the phone number ending 4964.",
      "Which order do you mean?",
    ]) {
      expect(asksForProof(reply), reply).toBe(false);
    }
  });
});

describe("an answer about returning an order", () => {
  it("is known by the shopper asking about a return and the reply naming an order", () => {
    for (const message of ["i want to return a order", "can i return order 1011", "Returning the mug", "I'd like to send it back"]) {
      expect(asksAboutReturn(message), message).toBe(true);
    }
    for (const message of ["where is my order 1011", "do you have turning boards", "hey"]) {
      expect(asksAboutReturn(message), message).toBe(false);
    }

    for (const reply of [
      "You can return order #1010, which includes 1 × The Collection Snowboard: Liquid.",
      "Order #1011 has been delivered, but I cannot confirm whether it can be returned without knowing the items in it.",
      "Order 1012 cannot be returned right now because a return for it is already in progress.",
    ]) {
      expect(speaksOfReturningAnOrder(reply), reply).toBe(true);
    }
    for (const reply of [
      // No order named: a question, or the store's policy.
      "Please provide your order number so I can help with the return.",
      "You can return unused items within 30 days of delivery.",
      // An order, and nothing about a return.
      "Order #1011 was delivered on November 26, 2026.",
    ]) {
      expect(speaksOfReturningAnOrder(reply), reply).toBe(false);
    }
  });
});

describe("a reply that says whether an order can be returned", () => {
  it("is caught whatever words the shopper used", () => {
    for (const reply of [
      // What a shopper was really told for "and for order 1008": made up from the
      // order's bare status, for an order that was never shown to be theirs.
      "Order #1008 cannot be returned right now because it has already been delivered. If you need further assistance, please contact the store.",
      "You can return order #1010, which includes 1 × The Collection Snowboard: Liquid.",
      "Order #1011 has been delivered, but I cannot confirm whether it can be returned.",
      "Order 1012 can't be returned.",
      "Unfortunately order #1009 is not eligible for a return.",
      "A return for order #1012 is already in progress.",
    ]) {
      expect(saysWhetherOrderReturns(reply), reply).toBe(true);
    }
    for (const reply of [
      // An offer in passing, a question, the store's policy, or no order at all.
      "Order #1011 was delivered. If you would like to return something from it, tell me.",
      "Which order would you like to return: #1010 or #1012?",
      "You can return unused items within 30 days of delivery.",
      "Order #1008 was delivered on November 26, 2026.",
      "Please fill in the return form below.",
      // What a shopper cancelling a shipped order is rightly told. Taken for a
      // claim, it was replaced by a sentence about returns.
      "Order #1020 has already shipped, so it can no longer be cancelled. Once it arrives, you can ask for a return, which I can help with.",
      "Order #1020 is on its way and cannot be changed now. You can request a return after delivery.",
    ]) {
      expect(saysWhetherOrderReturns(reply), reply).toBe(false);
    }
    expect(saysWhetherOrderReturns("You cannot return anything from order #1015 right now, as there are no items eligible for return.")).toBe(true);
    // Written with a typographic apostrophe, as models write it.
    expect(saysWhetherOrderReturns("Order #1015 can\u2019t be returned.")).toBe(true);
  });

  it("does not take what can be done later for a claim about the order as it stands", () => {
    for (const reply of [
      "Order #1082 has shipped, so it can no longer be cancelled. Once it arrives, you can return it and I can help with that.",
      "Order #1082 can no longer be cancelled. When you receive it, you can return it.",
      "Order #1082 is already on its way. After it is delivered you can return it.",
    ]) {
      expect(saysWhetherOrderReturns(reply), reply).toBe(false);
    }
    // Ruling a return out, now or later, is still a claim.
    for (const reply of [
      "Order #1082 has shipped. Once it arrives, it cannot be returned.",
      "Order #1082 was delivered, and you can return it.",
      "Order #1082 can be returned. Once it arrives, I can help.",
    ]) {
      expect(saysWhetherOrderReturns(reply), reply).toBe(true);
    }
  });
});

describe("the orders a reply names", () => {
  it("are read however the number is written", () => {
    expect(
      ordersNamed(
        "You cannot return anything from order #1015 right now. Additionally, order 1014 has a pending return request, and Order number #1016 too.",
      ),
    ).toEqual(["1015", "1014", "1016"]);
    expect(ordersNamed("Order #SH-1001 was delivered.")).toEqual(["sh-1001"]);
    expect(ordersNamed("#1014, #1014 and order #1014.")).toEqual(["1014"]);
    // Not order numbers: a price, a date, a phone number with no order beside it.
    expect(ordersNamed("It costs $785.95 and was delivered on November 26, 2026. Call +12025550143.")).toEqual([]);
    expect(ordersNamed("Please give me your order number.")).toEqual([]);
  });

  it("are looked for in no more time than the message is long", () => {
    // Three runs of spaces side by side once made this take over a second.
    const long = `can I return my order${" ".repeat(20000)}x`;
    const started = performance.now();
    expect(ordersNamed(long)).toEqual([]);
    expect(speaksOfReturningAnOrder(long)).toBe(false);
    expect(saysWhetherOrderReturns(long)).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("a reply that only asks about a return", () => {
  it("claims nothing about the orders it names", () => {
    for (const reply of [
      "Which order would you like to return: #1012 or #1008?",
      "Which of #1012, #1008 or #1007 do you mean? Would you like to return all of it?",
      "Sure, I can help with a return. Which order is it: #1012 or #1008?",
      "Your recent orders are #1012 and #1008. Which one would you like to send back?",
    ]) {
      expect(onlyAsksAboutReturn(reply), reply).toBe(true);
    }
  });

  it("is not one that states something about a return, however it is worded", () => {
    for (const reply of [
      "Order #1012 can no longer be returned.",
      "Orders #1012 and #1008 are both returnable. Which one?",
      "You have #1012 and #1008. Both are returnable. Which one would you like to return?",
      "I've sent your return request for order #1012.",
      "Order #1012 is too old to return. Would you like to return #1008 instead?",
      "The return window for order #1012 ended last week.",
      "Your return has been requested. Anything else for #1012?",
      // A verdict inside a question is still a verdict.
      "Would you like to return order #1012, which is no longer eligible?",
      "Order #1008 is fine, but can't #1012 only be returned in store?",
    ]) {
      expect(onlyAsksAboutReturn(reply), reply).toBe(false);
    }
  });
});

describe("buttons under a question that has to be answered by typing", () => {
  it("knows a question that asks for an order number, an email address or a phone number", () => {
    for (const reply of [
      "What is your order number?",
      "What’s the order number?",
      "Please send me the order number so I can check.",
      "Could you give me the email address used on the order?",
      "Which phone number did you use at checkout?",
      "I need the email address used on the order. Would you like to provide it?",
      "Order #1015 was found. To show tracking, I'll need your email.",
      "What email did you use at checkout?",
      "To check that, send me your order number.",
      "We'll need the phone number on the order.",
    ]) {
      expect(asksForTypedAnswer(reply), reply).toBe(true);
    }
    for (const reply of [
      "Which order do you mean?",
      "Why are you returning it?",
      "Shall I add it to your cart?",
      // Said, not asked for.
      "Your order number is on the confirmation we emailed.",
      // The thing is named in one sentence and something else is asked in another.
      "We'll send a confirmation email once it ships. Which size would you like?",
      "Your order number is #1015. Would you like to cancel it?",
      "You can reach the store by email or phone. Which do you prefer?",
    ]) {
      expect(asksForTypedAnswer(reply), reply).toBe(false);
    }
  });

  it("tells buttons that are order numbers from buttons that are not", () => {
    expect(choicesNameOrders(["#1012", "#1008"])).toBe(true);
    expect(choicesNameOrders(["Order 1012", "Another order"])).toBe(true);
    expect(choicesNameOrders(["I have the order number", "I need help finding it"])).toBe(false);
    // A phone number is not an order to pick.
    expect(choicesNameOrders(["+1 202 555 0143", "0300 1234567"])).toBe(false);
  });
});
