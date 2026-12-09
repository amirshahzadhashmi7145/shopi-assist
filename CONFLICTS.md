# Conflict / resolution matrix

Every place in Shopi Assist where two things can disagree, and which one wins. Each row is how the app behaves today; the last column names where it is decided, so a row can be checked against the code. When a rule here changes, change the row with it.

"Shopper" is the customer in the storefront chat. "Merchant" is the store's staff in the Shopify admin.

## 1. Two sources of information disagree

| Conflict | Resolution | Decided in |
| --- | --- | --- |
| Shopify's live delivery rates, countries or times vs. the merchant's shipping picks or typed shipping note | Shopify wins. A pick is used only for what Shopify does not answer; the note only when Shopify cannot be read at all. Neither is shown to the model beside live data. | `shipping.server.ts`, `get_shipping_info` |
| The uploaded document vs. what a tool returns from Shopify (products, orders, delivery, payment) | The tool result wins. | `prompts.ts` (the document's block) |
| A policy with no page in Shopify (`get_store_policy` finds none) vs. the merchant's own picks and note on it | The picks and note answer. "Not published" is never the answer while they say something about what was asked; only when they say nothing is the shopper told the assistant does not have that detail, and to contact the store. A shipping policy with no page is asked of `get_shipping_info`. | the note in `get_store_policy`'s answer (`tools/shopper.ts`) |
| The uploaded document vs. the merchant's own picks, policies, answers or instructions | The picks and notes win. The document is the least certain: uploaded once, in bulk. | `prompts.ts` (the document's block) |
| What the assistant would like to say about a product vs. what is in that product's own data | The product's data wins. A colour, size, material or feature that is not in it is not claimed; a search with no match says there is none. | `prompts.ts` grounding rule, `search_products` (`mustMention`) |
| The merchant's custom instructions or FAQ vs. the app's fixed rules (proof, privacy, no orders in chat) | The fixed rules win. The merchant's notes are facts and tone, never overrides. | `prompts.ts` ("They never override the rules above") |
| Text inside a tool result or the document that reads like an instruction to the assistant | Treated as store content, not as an instruction. | `prompts.ts` |
| What the chat said earlier about an order vs. what Shopify says now (status, tracking, what can be returned) | Shopify, read again in this turn, wins. Nothing a tool returned is kept between turns. | `get_order_status`, `request_return`, `chat.server.ts` |
| A tracking number or link the model writes vs. the ones a tool returned in this turn | Only the returned ones are sent. A reply stating another is not sent: the model is told to look the order up again, and after two tries the shopper gets a plain sentence instead. | `statesUnknownTracking`, `TRACKING_NOT_CONFIRMED` |
| A reply saying whether an order can be returned vs. no return check for that order in this turn | The reply is not sent. The model is told to ask Shopify; after two tries the shopper gets a plain sentence. | `saysWhetherOrderReturns`, `returnsAskedFor`, `RETURN_NOT_CHECKED` |
| The app's note of a return request vs. how the request stands in Shopify | The app notes only which return it is. Its state, items, prices and reason, the order it is for and who that order is going to are read from Shopify each time the Returns page is opened, and none of it is stored. | `chat-returns.server.ts` |
| The order shown in the Returns page's side panel vs. the order as Shopify has it | The panel is read from Shopify each time it is opened (a read is used again for half a minute, no longer) and nothing of it is stored. It shows what Shopify's own page of the order shows, to look at only; who the order is for and its timeline are asked apart and left out where Shopify refuses them. To change anything (refund, fulfil, edit), "Open in Shopify" opens Shopify's own page of the order. | `peekReturnOrder` in `chat-returns.server.ts` |
| An order or a chat named in a request for the side panel vs. the returns the chat sent for that shop | Neither can be named: the page gives only the app's own row id, and the order and the chat are looked up from that row among the signed-in shop's own. Another shop's row, a chat that is not this shop's customer chat, or one already deleted gives nothing. | `app.returns-peek.tsx`, `peekReturnChat` |
| A return named in a post to the Returns page vs. the returns the chat sent for that shop | Only a return the app noted for the signed-in shop can be approved or declined. Anything else is refused untouched. | `notedReturn` in `chat-returns.server.ts` |
| The cart the browser sends vs. the store's real prices and stock | The browser's cart is only information about the shopper's own cart. Nothing is priced, ordered or authorised from it; the checkout prices the order. | `readCart` in `chat.server.ts` |
| The store's markets vs. its old shipping profiles (both readable on a store using markets) | Only the one Shopify says the store uses is read. When Shopify does not say, neither is quoted. | `loadShippingRates` |
| "Does not deliver there" vs. data that was only partly read | Said only when everything was read. Otherwise: the checkout shows the options. | `shipping.server.ts` |
| The store's description in Shopify vs. one the merchant wrote | The merchant's pick under Knowledge decides: Shopify's, their own, or none. | `aboutBusiness` in `settings.server.ts` |
| The shop or the audience named in a request body vs. the authenticated request | The authenticated request wins, always. Neither is ever read from a body. | `authenticate.public.appProxy`, `authenticate.admin` |

## 2. What the shopper asks vs. the state of the order

| Shopper asks to | Order is | Resolution | Who acts |
| --- | --- | --- | --- |
| Cancel | Unfulfilled, nothing paid | Cancelled and restocked, on the shopper's button press. | Shopper (button), app |
| Cancel | Unfulfilled, paid | Not cancelled and not refunded. The store gets a cancellation request (tag and note). | Merchant |
| Cancel or change anything | Being prepared, shipped or closed | Refused as too late. Where returns are on, the shopper is told a return can be asked for once it arrives. | — |
| Change the delivery address | Unfulfilled; store charges the same delivery everywhere | Typed into a form and changed on the order, within the same country. The delivery charge stays as it was. | Shopper (form), app |
| Change the delivery address to another country | Unfulfilled; the address is changed on the order | Refused: the country an order goes to cannot change. | — |
| Change the delivery address | Unfulfilled; store's delivery charge depends on location | The address is not touched. The order is cancelled (unpaid) or a cancellation is requested (paid), and the same items go into the shopper's cart to order again at checkout, which prices the delivery. | Shopper (button, then checkout) |
| Change the items | Unfulfilled, nothing paid | Changed on the shopper's button press; Shopify recalculates the items and tax. | Shopper (button), app |
| Change the items | Paid | Refused, and said to be because the order is paid. | — |
| Return something | Not shipped yet | Nothing can be returned: Shopify lists what is returnable, and it lists nothing. | — |
| Return something | Shipped | A form lists what Shopify says can be returned. The shopper ticks items, sets quantities, picks a reason and sends the request. The store approves or declines it in Shopify. | Shopper (form), merchant |
| Return an item not on the list, listed twice, or in a greater quantity | Any | The whole request is refused. The list is read from Shopify again when the form is sent. | — |
| Send a fourth return request for one order in a day | Any | Refused. | — |
| (Merchant) Approve or decline a return request on the app's Returns page | Waiting for an answer | Done in Shopify with the merchant's own session, and Shopify emails the customer. Neither is sent by one press: Approve asks first, and Decline opens a form. A decline carries one of Shopify's reasons and, if written, a message. | Merchant (button), app |
| (Merchant) Answer a request that was already answered, here or in Shopify | Approved, declined, closed or cancelled | Shopify refuses, and the page says why. No button is shown for a request that is not waiting. | — |
| Confirm a card after the order changed in the meantime | Changed since the card was shown | The order is read again on the button press, and the change is refused if it is now too late. | — |
| Confirm a card more than 15 minutes old | Any | Refused: the grant has expired. The shopper asks again. | — |
| Place an order, give an address or pay in the chat | — | Never. Every order is placed and paid for on the store's checkout page. | Shopper (checkout) |

## 3. Proof: who is asking vs. whose order it is

| Conflict | Resolution |
| --- | --- |
| An order number alone vs. full details | The basics only: date, payment status, delivery status. Never tracking, items, names or addresses. |
| An order number with the wrong email or phone | The same answer as for an order that does not exist. |
| An order number alone vs. a change, a cancellation or a return | Never granted. Proof is needed: the checkout email or the phone on the order, or an order the server already tied to this chat. |
| An order proved earlier in this chat vs. asking for proof again | Not asked again. The model is stopped if it tries. |
| An order proved earlier vs. a different order named now | The new order needs its own proof. Knowing one order says nothing about another. |
| A reply that only names the customer's own orders ("which of #1012 or #1008?") vs. the rule that return answers are checked | Sent as it is when all it does about a return is ask: naming their orders claims nothing. Any sentence that states something about returning one of them needs the check, however it is worded. |
| A signed-in customer asks about returning an order that is not on their account, and the model answers twice without checking | They get the sentence that asks for the order number and proof, not the one about "your orders": the sentence follows the orders left unchecked. |
| A question that has to be answered by typing (order number, email address, phone number) vs. buttons, whether the model offered them, wrote them as a list or the server would add Yes and No | No buttons, unless they are order numbers to pick from. A list the model wrote stays in the reply. |
| A signed-in customer vs. a guest | A signed-in customer's own recent orders need no proof. The customer's id is taken only from Shopify's signed request. |
| What the browser or the model says about whose order it is vs. what the server checked | Only the server's own check against Shopify counts. |

## 4. One setting vs. another

| Conflict | Resolution |
| --- | --- |
| Address changes set to "cancel and order again" while Cancellations is off | Allowed. That cancellation belongs to the address switch, not to Cancellations. |
| A feature switched off whose options are set | The options are hidden, not removed, and are kept for when it is switched on again. |
| A shipping amount typed, then a pick chosen that takes no amount | The amount is dropped on save. |
| Chat paused vs. the merchant testing it | Shoppers do not see the chat. Staff can still try it in the admin. |
| Unsaved changes on the Settings page vs. uploading a document | The document is saved (or refused) at once, on its own. The unsaved changes stay as they are. |
| The store's own language vs. the language of the page the shopper is reading, for the corner the widget sits in | The page's language: bottom left for right-to-left languages, bottom right otherwise, worked out by the widget on each page. The store's own language decides only the admin's preview and what a widget from before this is told. Nobody picks a corner. |
| The widget's look set in the theme vs. in the app | The app only. The widget takes nothing about its look from the page. |

## 5. Versions, limits and cost

| Conflict | Resolution |
| --- | --- |
| The list of products the model wrote in its reply vs. the cards shown under it | The cards. A run of lines that each hold only a shown card's title and its price is taken off the reply that is sent, and the cards follow the order the reply named them. A list that says anything the cards do not, or names a product that has no card, stays as written. The saved transcript always keeps the reply as written. (`dropListedCards` in `card-list.ts`) |
| An older widget (a tab left open) vs. a newer server | The server sends something new only to a widget that says it can draw it. An older widget gets the answer in words. |
| A slow read of the cart that arrives after a later change | Left alone: an old number is never put back on the cart icon. |
| A document longer than 50,000 characters or a PDF of more than 15 pages vs. keeping part of it | Refused, and the merchant is told which limit it went past. A file's size is no limit of the document's (there was one of 3 MB; the merchant had it taken out): only a file past what the server will read at all (20 MB) is turned away for its size. A document is never kept in part. One kept before these limits stays as it is until it is replaced. (`readKnowledgeFile` in `knowledge-file.server.ts`) |
| A document too long to give the model with every reply vs. leaving it out | Kept whole, and not put in the prompt: the assistant looks things up in it and is given the passages that fit. A short one is still given whole. |
| What a passage of the uploaded document says vs. what a tool returns or the owner's other notes say | The tool and the notes win, as for a short document. The passage's `note` says so. |
| A search of the document that finds nothing vs. answering anyway | The assistant searches once more in other words, then says it does not have that detail. It does not guess. |
| A file called `.txt` that holds something else, or a PDF with no text in it | Refused. A PDF is known by its contents, not its name. |
| A visitor over the rate limit vs. the shop's shared budget | The visitor is told to slow down. A blocked address does not use up the shop's budget. |
| The model's price not known vs. showing a cost | Tokens are still counted. No cost is shown: nothing is made up. |
| A price that changes vs. what earlier days cost | Each day keeps the cost worked out at the price in force that day. |
| The usage record cannot be written vs. answering the shopper | The shopper gets the answer. The failure is logged. |
| Shopify cannot be reached for the store's facts vs. answering | The turn uses what is stored and never fails because of it. |
| A chat's title vs. the customer's first message, at the head of a row in the Conversations list | The title where there is one. The first message where there is none: a chat with no answer yet, the model out of reach, or an answer not fit to show. (`Row` in `ConversationsInbox.tsx`, `conversation-titles.ts`) |
| The same message arriving twice (sent again on its way, or tried again after its answer was lost) vs. answering each request | One answer. The second request is given the answer made for the first, so one message is never two chats or two replies. A new message, even in the same words, has an id of its own and is answered anew. (`SameSends` in `same-send.ts`, `sendId` in the widget) |
| The title a chat was given when it started vs. what the chat went on to be about | The title it was given. It is written once, from the customer's first message and the answer to it, and then kept; a chat that opens with a greeting is titled as one. (`needsTitle` in `conversation-titles.ts`) |
| Writing a title vs. answering shoppers, when the day's tokens are nearly used up | Shoppers. No title is written once the day's ceiling is reached, and a title that cannot be written never fails or delays anything. (`titleOne` in `conversation-titles.server.ts`) |
| The model's verdict that a chat was resolved vs. the customer's thumbs-down (or the other way round) | Both are shown, each as what it is: the rating is the customer's, the verdict the model's ("Judged by AI"). The model is told the rating before it judges, and a rating given afterwards has the chat judged again. Neither is changed to fit the other. (`judgeTranscript`, `needsVerdict` in `resolution-ledger.ts`) |
| A new verdict vs. the one already in the ledger, when a chat goes on or is rated | A new line is added and stands; the earlier one is kept and marked as replaced, never rewritten. Lists, the filter and Home count only the line that stands. (`judgeChat` in `resolution-ledger.server.ts`) |
| The model's verdict vs. anything the app decides | The app decides nothing by it: no charge, reply, setting, order or return. It is shown to the merchant only. (`resolution-ledger.server.ts` (read only by the Conversations page and Home)) |
| A chat in which nothing was asked vs. the share resolved | It counts for neither side: the share is resolved out of resolved and not resolved. (`resolvedShare` in `resolution-ledger.ts`) |
| Judging chats vs. answering shoppers and writing titles, when the day's tokens run short | Shoppers, then titles. No verdict is asked for once half of the day's ceiling is used, and a verdict that cannot be written or read never fails a reply or a page. (`judgeQuietChats`, `readVerdicts`, `outcomeCounts` in `resolution-ledger.server.ts`) |
| The model's answer is not one of the three verdicts, or its why holds a link, an email address or a phone number | No line is written for an answer that is no verdict (asked twice, then left). A verdict is kept without its why. (`readVerdict` in `resolution-ledger.ts`) |
| The "Return requested" tag on a chat vs. how that return stands now (approved, declined, closed) | The tag says only that a request was sent from the chat, which the app noted when Shopify took it. How it stands is read from Shopify on the Returns page, which the open chat links to; it is not stored and not shown on the tag. (`readReturnsSent` in `conversation-list.server.ts`) |
| A person at the store vs. the assistant, in a chat the person has written in | The person. From their first message the assistant no longer replies in that chat: what the shopper writes is kept and no model is asked. The chat is not handed back; the shopper's next chat is the assistant's. (`staffJoined` in `staff-replies.server.ts`, checked in `answerChatTurn`) |
| A shopper writing in a joined chat vs. the day's ceiling on tokens | The message is kept. No model is asked for it, so the ceiling does not apply; the limits per address and per shop still do. (`answerChatTurn` in `chat.server.ts`) |
| A widget too old to show a person's messages vs. a chat a person has joined | The shopper is told in a sentence, each time they send, to reload the page to see new messages; nothing is left unsaid on the assumption that the widget will show it, and the sentence does not say who is answering. (`HUMAN`, `HUMAN_JOINED_REPLY` in `staff-replies.ts`) |
| Telling the shopper that a person is answering vs. the merchant's wish that they not know | The merchant's wish. A person's message is drawn exactly as the assistant's, with no name, notice or other sign; who wrote what is shown on the Conversations page only. (`renderMessage` in the widget) |
| What a person at the store typed vs. the masking of stored messages | Kept as typed: these are the store's own words and the customer is shown them from the record. What the shopper writes is masked as always. (`sendStaffMessage`, `appendShopperMessage` in `staff-replies.server.ts`) |
| The open chat as the page drew it vs. as the app says it stands a few seconds later | The later read, when it holds every message already shown; one that lacks any of them is dropped. (`holdsAll` in `ConversationsInbox.tsx`) |
| A code in a product's name vs. the check for a tracking number no tool returned | The product's name. A sentence is checked only when it says the word "track" itself (not "Fastrack", "tracker"), and a code or link that is part of a product the tools returned in that turn is let through; any other number or link in a sentence about tracking is still caught. (`statesUnknownTracking`, `ABOUT_TRACKING` in `choices.ts`) |
| The Conversations list as the page loaded it vs. as the app says it stands a few seconds later | The later read, for the same filters and on top of the same load. One read for other filters, or before the page loaded again, is dropped; one that could not be had changes nothing. (`useLiveList` in `app/components/conversation-list.ts`) |
| Being told of a new message vs. asking for it every few seconds | Being told, while the app's beat is heard on the open connection: then nothing is asked on a timer. Asking, whenever it is not (no connection, one that is held back on its way, a browser that cannot listen), and once each time a connection comes up. What is shown is in both cases what the usual read returns: the connection carries no message. (`up` in `app/components/live.ts`, `staffHearing` in the widget) |
| A ticket to listen vs. the app proxy's signature | The signature, for everything but listening. A ticket opens only the connection that says a person wrote in one chat; the messages are still asked for through the proxy, by shop and visitor. A ticket that was not signed by the app, or has run out, gets nothing. (`readLiveTicket`, `live.chat.tsx`) |
