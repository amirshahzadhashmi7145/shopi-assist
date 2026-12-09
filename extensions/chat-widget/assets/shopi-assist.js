/*
 * Shopi Assist storefront chat widget.
 *
 * Plain JavaScript with no dependencies, loaded with `defer` by the app embed
 * block. Everything renders inside a shadow root. Text from the assistant is
 * always inserted with textContent / DOM nodes, never as HTML.
 */
(function () {
  "use strict";

  var STORAGE_KEY = "shopi-assist:v1";
  var OPEN_KEY = "shopi-assist:open";
  var CONFIG_KEY = "shopi-assist:config";
  // The widget's colour until the app says which the merchant picked.
  var DEFAULT_ACCENT = "#1F3D2F";
  // How long the widget waits for the app to say how it should look before
  // showing itself as it is.
  var LOOK_WAIT_MS = 2500;
  var MAX_STORED_MESSAGES = 40;
  var IDLE_RESET_MS = 24 * 60 * 60 * 1000;
  var REQUEST_TIMEOUT_MS = 60000;
  var MAX_MESSAGE_LENGTH = 2000;
  var MAX_ORDER_ITEMS = 10;
  var MAX_ITEM_QUANTITY = 10;
  // Told to the app with every message; see `request`.
  var WIDGET_SUPPORTS = ["choices", "return_form", "human"];
  // A person at the store can write in the shopper's chat, and the assistant
  // then stops answering in it. The shopper is not told which of the two is
  // writing: what a person wrote is drawn exactly as the assistant's own
  // replies are, with no name, no line saying somebody joined and no other
  // sign of it (the merchant asked for that; there was a "Team member" label
  // and a notice at first). The widget asks whether they have: this often
  // while the chat is open, less often while it is closed, and sooner once
  // somebody has joined. That asking is only how it starts and what it falls
  // back on: an answer brings a way to listen (`hearStaff`), and while the
  // widget is listening it is told when a person writes and asks nothing.
  var STAFF_ASK_MS = { open: 8000, closed: 30000, joinedOpen: 4000, joinedClosed: 15000 };
  // A chat nobody has joined is asked about only this long after it was last
  // used, and once on every page: a shopper who left is not asked about for hours.
  var STAFF_WATCH_MS = 30 * 60 * 1000;
  // While listening, the app writes a beat at once and every twenty seconds:
  // none this soon after connecting, or for this long later, and the
  // connection is taken for one that does not reach this page.
  var STAFF_HEAR_MS = { first: 15000, quiet: 50000 };
  // Up to this many answers to a question are shown as buttons; more become a list.
  var MAX_CHOICE_BUTTONS = 4;
  // How long after the last press on − or + the cart is told the new quantity.
  // Several quick presses become one request.
  var CART_CHANGE_DELAY_MS = 350;
  var EMPTY_CART_TEXT = "Your cart is empty. Tell me what you'd like to order.";
  // A request that changes the storefront cart, whoever on the page made it.
  var CART_CHANGE_URL = /\/cart\/(add|change|update|clear)(\.js)?(\?|$)/;
  // How long after the page changed the cart the cart icon's number is read
  // again. A theme often makes a few requests for one change.
  var CART_WATCH_DELAY_MS = 300;
  // The cart icon says "99+" for more than this.
  var MAX_CART_COUNT = 99;
  // Pointing at the cart icon reads the cart ahead of the press, unless it
  // was read this recently.
  var CART_AHEAD_MS = 5000;
  var MAX_CARD_VARIANTS = 12;
  var MAX_SUMMARY_LINES = 12;

  // Icons are built with DOM calls (never innerHTML), like everything else here.
  var SVG_NS = "http://www.w3.org/2000/svg";
  var ICONS = {
    chat: {
      size: 26,
      filled: true,
      d: "M12 3C6.9 3 3 6.5 3 11c0 2 .8 3.8 2.2 5.2L4.3 20.4a.6.6 0 0 0 .8.7l4.3-1.7c.8.2 1.7.3 2.6.3 5.1 0 9-3.5 9-8.7S17.1 3 12 3z",
    },
    close: { size: 20, stroke: 2, d: "M6 6l12 12M18 6L6 18" },
    cart: {
      size: 20,
      stroke: 1.9,
      d: "M3 4h2.2l2.3 10.4h9.8L19.6 7.5H6.2M9.3 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM16.7 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2z",
    },
    reset: { size: 18, stroke: 2, d: "M4 5v5h5M4.6 14a8 8 0 1 0 1.6-7.5L4 10" },
    send: { size: 18, stroke: 2.2, d: "M12 19V5M6 11l6-6 6 6" },
    // A raised thumb. Turned over by its button's class for the other answer.
    thumb: {
      size: 17,
      stroke: 1.9,
      d: "M7 10.5l3.6-6.9c1.4-.3 2.5.7 2.5 2.1v3.4h5.1c1.5 0 2.5 1.3 2.2 2.7l-1.3 6.6c-.2 1.2-1.2 2-2.4 2H7zM7 10.5H3.5v10H7",
    },
  };

  function icon(name) {
    var spec = ICONS[name];
    var svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(spec.size));
    svg.setAttribute("height", String(spec.size));
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");

    var path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", spec.d);
    if (spec.filled) {
      path.setAttribute("fill", "currentColor");
    } else {
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", "currentColor");
      path.setAttribute("stroke-width", String(spec.stroke));
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
    }
    svg.appendChild(path);
    return svg;
  }

  /** Replaces a button's content with one icon. */
  function setIcon(button, name) {
    button.textContent = "";
    button.appendChild(icon(name));
  }

  // ---------------------------------------------------------------- helpers

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function randomId() {
    var bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (var i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    var out = "";
    for (var j = 0; j < bytes.length; j += 1) out += ("0" + bytes[j].toString(16)).slice(-2);
    return out;
  }

  function readJson(storage, key) {
    try {
      var raw = storage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }

  function writeJson(storage, key, value) {
    try {
      storage.setItem(key, JSON.stringify(value));
    } catch (error) {
      // Storage can be blocked or full; the chat still works for this page view.
    }
  }

  /** Only http(s) links and same-site paths are ever turned into anchors. */
  function safeHref(raw) {
    var href = String(raw || "").trim();
    if (/^https?:\/\/[^\s]+$/i.test(href)) return href;
    if (/^\/(?!\/)[^\s]*$/.test(href)) return href;
    return null;
  }

  // Languages written from right to left, for a browser that cannot say which
  // way a language runs. The app keeps the same list (widget-look.ts).
  var RIGHT_TO_LEFT = ["ar", "ckb", "dv", "fa", "he", "ks", "ps", "sd", "ug", "ur", "yi"];

  /**
   * Whether a language ("ar", "pt-BR") is written from right to left. Anything
   * that is not a language counts as left to right.
   */
  function isRightToLeft(language) {
    var tag = String(language || "")
      .trim()
      .replace(/_/g, "-");
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(tag)) return false;
    try {
      var locale = new Intl.Locale(tag);
      var info = typeof locale.getTextInfo === "function" ? locale.getTextInfo() : locale.textInfo;
      var direction = info && info.direction;
      if (direction === "rtl" || direction === "ltr") return direction === "rtl";
    } catch (error) {
      // Not a language the browser knows: the list above decides.
    }
    return RIGHT_TO_LEFT.indexOf(tag.split("-")[0].toLowerCase()) !== -1;
  }

  /**
   * The corner of the page the chat sits in: bottom left where the page's
   * language is written from right to left, bottom right otherwise. The app
   * has the same rule (`positionFor` in widget-look.ts).
   */
  function positionFor(language) {
    return isRightToLeft(language) ? "left" : "right";
  }

  /** Picks black or white text for the merchant's accent color. */
  function readableOn(hex) {
    var match = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!match) return "#ffffff";
    var value = parseInt(match[1], 16);
    var channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map(function (c) {
      var s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    var luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    return luminance > 0.45 ? "#111111" : "#ffffff";
  }

  function formatMoney(money, locale) {
    if (!money || money.amount === undefined) return "";
    try {
      return new Intl.NumberFormat(locale || undefined, {
        style: "currency",
        currency: money.currencyCode,
      }).format(Number(money.amount));
    } catch (error) {
      return money.amount + " " + (money.currencyCode || "");
    }
  }

  /** Shopify's cart reports money in hundredths of the cart currency. */
  function fromCents(value) {
    var cents = Number(value);
    return value === null || value === undefined || !isFinite(cents) ? null : cents / 100;
  }

  /** Keeps only well-formed order lines, one per variant, within the limits. */
  function cleanOrderItems(items) {
    var byVariant = {};
    var order = [];
    (Array.isArray(items) ? items : []).forEach(function (item) {
      var id = item ? String(item.variantId) : "";
      if (!/^\d{1,20}$/.test(id)) return;
      var quantity = Math.max(1, Math.min(MAX_ITEM_QUANTITY, parseInt(item.quantity, 10) || 1));
      if (byVariant[id]) {
        byVariant[id].quantity = Math.max(byVariant[id].quantity, quantity);
        return;
      }
      if (order.length >= MAX_ORDER_ITEMS) return;
      byVariant[id] = { variantId: id, quantity: quantity };
      order.push(byVariant[id]);
    });
    return order;
  }

  /**
   * The versions of a product its card lets the shopper pick from. Empty when
   * there is nothing to choose between.
   */
  function cardVariants(card) {
    var seen = {};
    var choices = [];
    (Array.isArray(card.variants) ? card.variants : []).forEach(function (variant) {
      var id = variant ? String(variant.id) : "";
      if (!/^\d{1,20}$/.test(id) || seen[id] || typeof variant.title !== "string") return;
      if (choices.length >= MAX_CARD_VARIANTS) return;
      seen[id] = true;
      choices.push({
        id: id,
        title: variant.title.slice(0, 80),
        price: variant.price || null,
        available: variant.available === true,
      });
    });
    return choices.length > 1 ? choices : [];
  }

  /** The time on the page's own clock, which its record of requests uses too. */
  function now() {
    return window.performance && typeof window.performance.now === "function" ? window.performance.now() : 0;
  }

  /**
   * How many items a cart holds, counted as the store's own cart icon counts
   * them: two of one product are two items.
   */
  function cartItemCount(cart) {
    if (typeof cart.item_count === "number" && cart.item_count >= 0) return Math.floor(cart.item_count);
    return cart.items.reduce(function (sum, line) {
      return sum + Math.max(0, parseInt(line.quantity, 10) || 0);
    }, 0);
  }

  /** True when an order summary on screen says what this cart holds: no need to draw it again. */
  function showsCart(entry, cart) {
    var now = orderSummary(cart, null, null);
    var lines = Array.isArray(entry.lines) ? entry.lines : [];
    return (
      entry.currency === now.currency &&
      entry.subtotal === now.subtotal &&
      entry.more === now.more &&
      lines.length === now.lines.length &&
      now.lines.every(function (line, index) {
        var shown = lines[index] || {};
        return (
          shown.key === line.key &&
          shown.title === line.title &&
          shown.quantity === line.quantity &&
          shown.total === line.total
        );
      })
    );
  }

  /** The cart in the few words the assistant needs: what, and how many. */
  function cartSnapshot(cart) {
    var byVariant = {};
    var lines = [];
    cart.items.forEach(function (line) {
      var id = String(line.variant_id);
      var quantity = parseInt(line.quantity, 10) || 0;
      if (!/^\d{1,20}$/.test(id) || quantity < 1) return;
      if (byVariant[id]) {
        byVariant[id].quantity += quantity;
        return;
      }
      if (lines.length >= 20) return;
      byVariant[id] = {
        variantId: id,
        title: String(line.title || line.product_title || "Item").slice(0, 120),
        quantity: quantity,
      };
      lines.push(byVariant[id]);
    });
    return lines;
  }

  /**
   * What the order summary shows, taken from the storefront cart as it is now.
   * `picked` holds the variants the shopper has just asked to buy: those lines
   * are ticked for the order and the rest of the cart is not. Without it a
   * line keeps the tick it had in the summary this one replaces (`before`,
   * by line key), and a line that is new to the cart is ticked.
   */
  function orderSummary(cart, picked, before) {
    var lines = cart.items.slice(0, MAX_SUMMARY_LINES).map(function (line) {
      var amount = line.final_line_price !== undefined ? line.final_line_price : line.line_price;
      var key = typeof line.key === "string" ? line.key.slice(0, 200) : "";
      return {
        title: String(line.title || line.product_title || "Item").slice(0, 120),
        quantity: Math.max(1, parseInt(line.quantity, 10) || 1),
        total: fromCents(amount),
        // Identifies the cart line, so it can be changed from the summary.
        key: key,
        on: picked
          ? picked[String(line.variant_id)] === true
          : before && Object.prototype.hasOwnProperty.call(before, key)
            ? before[key]
            : true,
      };
    });
    return {
      role: "order",
      currency: typeof cart.currency === "string" ? cart.currency : "",
      lines: lines,
      more: Math.max(0, cart.items.length - lines.length),
      subtotal: fromCents(cart.total_price),
    };
  }

  var INLINE_PATTERN =
    /\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,!?;:'"])/g;

  /** Appends text with **bold** and [links](url) to `parent` as DOM nodes. */
  function appendInline(parent, text) {
    var cursor = 0;
    var match;
    INLINE_PATTERN.lastIndex = 0;
    while ((match = INLINE_PATTERN.exec(text)) !== null) {
      if (match.index > cursor) {
        parent.appendChild(document.createTextNode(text.slice(cursor, match.index)));
      }
      if (match[1] !== undefined) {
        parent.appendChild(el("strong", null, match[1]));
      } else {
        var label = match[2] !== undefined ? match[2] : match[4];
        var href = safeHref(match[2] !== undefined ? match[3] : match[4]);
        if (href) {
          var link = el("a", null, label);
          link.href = href;
          if (/^https?:/i.test(href) && href.indexOf(window.location.origin) !== 0) {
            link.target = "_blank";
            link.rel = "noopener noreferrer";
          }
          parent.appendChild(link);
        } else {
          parent.appendChild(document.createTextNode(label));
        }
      }
      cursor = match.index + match[0].length;
    }
    if (cursor < text.length) {
      parent.appendChild(document.createTextNode(text.slice(cursor)));
    }
  }

  /** Renders the assistant's small Markdown subset: paragraphs, lists, bold, links. */
  function renderRichText(container, source) {
    var lines = String(source || "").replace(/\r\n?/g, "\n").split("\n");
    var paragraph = null;
    var list = null;

    lines.forEach(function (rawLine) {
      var line = rawLine.replace(/^\s*#{1,6}\s+(.*)$/, "**$1**");
      var bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
      var numbered = bullet ? null : /^\s*\d{1,3}[.)]\s+(.*)$/.exec(line);

      if (bullet || numbered) {
        var tag = numbered ? "ol" : "ul";
        paragraph = null;
        if (!list || list.tagName.toLowerCase() !== tag) {
          list = el(tag);
          container.appendChild(list);
        }
        var item = el("li");
        appendInline(item, (bullet || numbered)[1]);
        list.appendChild(item);
      } else if (!line.trim()) {
        paragraph = null;
        list = null;
      } else {
        list = null;
        if (!paragraph) {
          paragraph = el("p");
          container.appendChild(paragraph);
        } else {
          paragraph.appendChild(el("br"));
        }
        appendInline(paragraph, line.trim());
      }
    });
  }

  // ----------------------------------------------------------------- widget

  function Widget(host) {
    this.host = host;
    var data = host.dataset;
    this.config = {
      endpoint: data.endpoint || "/apps/shopi-assist/chat",
      stylesheet: data.stylesheet || "",
      // The app's own defaults, shown until the app has answered with the
      // name and welcome message the merchant set there.
      title: data.title || "Ava",
      greeting: data.greeting || "Hi there! 👋 Welcome! How can I help you today?",
      // The colour is the merchant's pick in the app as well, and arrives
      // with the name and welcome message.
      accent: DEFAULT_ACCENT,
      // The corner of the page is nobody's pick: it follows the language of
      // the page the shopper is reading, as Shopify names it on the block, so
      // it is known at once and moves when the shopper switches language.
      position: positionFor(data.locale || document.documentElement.lang),
      suggestions: [data.suggestion1, data.suggestion2, data.suggestion3].filter(function (s) {
        return s && s.trim();
      }),
      country: data.country || "",
      locale: data.locale || document.documentElement.lang || "",
      cartUrl: data.cartUrl || "/cart",
      cartAddUrl: data.cartAddUrl || "/cart/add",
      checkoutUrl: "/checkout",
      orderEndpoint:
        data.orderEndpoint || (data.endpoint || "/apps/shopi-assist/chat").replace(/chat$/, "order"),
      ratingEndpoint:
        data.ratingEndpoint || (data.endpoint || "/apps/shopi-assist/chat").replace(/chat$/, "rating"),
      messagesEndpoint:
        data.messagesEndpoint || (data.endpoint || "/apps/shopi-assist/chat").replace(/chat$/, "messages"),
    };
    // True when the merchant lets shoppers rate the chat.
    this.ratings = false;
    // False until the app's settings have arrived. A page that loaded while
    // the app was unreachable asks again once a reply shows it is back.
    this.remoteLoaded = false;
    // Quantity changes on their way to the cart, by cart line: see queueCartQuantity.
    this.cartQueue = {};
    // The most of a line the store would put in the cart, once it has said so.
    this.cartLimits = {};
    // Lines the shopper has removed and the cart has not heard about yet.
    this.cartRemoving = {};
    // Removals reach the cart one after another, in the order they were made.
    this.cartWork = Promise.resolve();
    // The number on the cart icon. The page says how many items the cart held
    // when it was drawn; after that the cart itself is asked. See noteCart.
    this.cartCount = Math.max(0, parseInt(data.cartCount, 10) || 0);
    // When the cart behind that number was read, and when the page last
    // changed the cart, both on the page's clock.
    this.cartSeenAt = 0;
    this.cartChangedAt = 0;
    // When the cart was last asked what it holds.
    this.cartAskedAt = 0;
    // The cart as Shopify last gave it, kept for this page only, so pressing
    // the cart icon can show it at once. See showCart.
    this.cart = null;
    // The read of the cart the cart icon is waiting for, if any.
    this.cartLoading = null;
    // Counts the presses on the cart icon: a read that comes back after the
    // shopper pressed again is not drawn.
    this.cartPress = 0;
    // The open address form (for a change of delivery address on an order),
    // if any. Its contents are never stored.
    this.orderForm = null;
    // True on a development store: the address form offers to fill in test details.
    this.testMode = false;
    this.pending = false;
    this.lastFailedMessage = null;
    // False only while the stylesheet is still loading.
    this.stylesReady = !this.config.stylesheet;
    // False until the app has said which colour the merchant picked, or
    // could not be asked. See reveal.
    this.lookKnown = false;
    // True when the merchant has paused chat in the app.
    this.pausedByShop = false;
    this.state = this.loadState();
  }

  Widget.prototype.loadState = function () {
    var stored = readJson(window.localStorage, STORAGE_KEY) || {};
    var state = {
      visitorId: /^[A-Za-z0-9_-]{8,64}$/.test(stored.visitorId || "") ? stored.visitorId : randomId(),
      conversationId: typeof stored.conversationId === "string" ? stored.conversationId : null,
      messages: Array.isArray(stored.messages) ? stored.messages : [],
      // What the shopper said of this chat: "up", "down", or nothing yet.
      rating: stored.rating === "up" || stored.rating === "down" ? stored.rating : null,
      // True once a person at the store has written in this chat.
      human: stored.human === true,
      // When the newest of their messages shown here was written, as the app said it.
      staffAfter:
        typeof stored.staffAfter === "string" && stored.staffAfter.length <= 40 ? stored.staffAfter : null,
      updatedAt: Number(stored.updatedAt) || 0,
    };
    // A stale conversation is confusing; start fresh after a day of silence.
    if (state.updatedAt && Date.now() - state.updatedAt > IDLE_RESET_MS) {
      state.conversationId = null;
      state.messages = [];
      state.rating = null;
      state.human = false;
      state.staffAfter = null;
    }
    return state;
  };

  Widget.prototype.saveState = function () {
    this.state.updatedAt = Date.now();
    this.state.messages = this.state.messages.slice(-MAX_STORED_MESSAGES);
    writeJson(window.localStorage, STORAGE_KEY, this.state);
  };

  Widget.prototype.mount = function () {
    var self = this;
    var config = this.config;
    var root = this.host.attachShadow ? this.host.attachShadow({ mode: "open" }) : this.host;
    this.root = root;

    // The host element has no light-DOM children, so theme rules like Dawn's
    // `div:empty { display: none }` would hide it and everything in its shadow
    // root. Force it visible; the wrapper inside is position: fixed anyway.
    this.host.style.setProperty("display", "block", "important");

    var wrapper = el("div", "sa");
    this.wrapper = wrapper;
    wrapper.setAttribute("data-position", config.position);
    this.applyLook(config.accent);
    // Held back until nothing is left that would change how it looks: see reveal.
    wrapper.hidden = true;

    if (config.stylesheet) {
      var link = el("link");
      link.rel = "stylesheet";
      link.href = config.stylesheet;
      var styled = function () {
        self.stylesReady = true;
        self.reveal();
      };
      link.addEventListener("load", styled);
      link.addEventListener("error", styled);
      root.appendChild(link);
    }

    // Launcher
    var launcher = el("button", "sa-launcher");
    launcher.type = "button";
    setIcon(launcher, "chat");
    launcher.setAttribute("aria-label", "Open chat: " + config.title);
    launcher.setAttribute("aria-expanded", "false");
    launcher.setAttribute("aria-controls", "sa-panel");
    launcher.addEventListener("click", function () {
      self.toggle();
    });
    this.launcher = launcher;

    // Panel
    var panel = el("section", "sa-panel");
    panel.id = "sa-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", config.title);
    panel.hidden = true;
    this.panel = panel;

    var header = el("header", "sa-header");
    this.titleEl = el("h2", "sa-title", config.title);
    header.appendChild(this.titleEl);
    var headerActions = el("div", "sa-header-actions");

    var reset = el("button", "sa-icon-button");
    reset.type = "button";
    setIcon(reset, "reset");
    reset.setAttribute("aria-label", "Start a new chat");
    reset.title = "Start a new chat";
    reset.addEventListener("click", function () {
      self.resetConversation();
    });

    var close = el("button", "sa-icon-button");
    close.type = "button";
    setIcon(close, "close");
    close.setAttribute("aria-label", "Close chat");
    close.addEventListener("click", function () {
      self.close();
    });

    // The cart, with how many items it holds. Pressing it shows the cart in
    // the chat, with the way to the checkout.
    var cartButton = el("button", "sa-icon-button sa-cart-button");
    cartButton.type = "button";
    setIcon(cartButton, "cart");
    cartButton.title = "Your cart";
    this.cartCountEl = el("span", "sa-cart-count");
    this.cartCountEl.setAttribute("aria-hidden", "true");
    cartButton.appendChild(this.cartCountEl);
    cartButton.addEventListener("click", function () {
      self.showCart();
    });
    // About to be pressed: read the cart now, so the press shows it at once.
    ["pointerenter", "focus"].forEach(function (about) {
      cartButton.addEventListener(about, function () {
        if (!self.cart || now() - self.cartSeenAt > CART_AHEAD_MS) self.loadCart();
      });
    });
    this.cartButton = cartButton;
    this.setCartCount(this.cartCount);

    headerActions.appendChild(cartButton);
    headerActions.appendChild(reset);
    headerActions.appendChild(close);
    header.appendChild(headerActions);

    var messages = el("div", "sa-messages");
    messages.setAttribute("role", "log");
    messages.setAttribute("aria-live", "polite");
    messages.setAttribute("aria-label", "Chat messages");
    messages.tabIndex = 0;
    this.messagesEl = messages;

    var suggestions = el("div", "sa-suggestions");
    this.suggestionsEl = suggestions;

    // Thumbs up or down for the chat as a whole, under the messages.
    var rating = el("div", "sa-rating");
    rating.hidden = true;
    rating.setAttribute("role", "group");
    rating.setAttribute("aria-label", "Rate this chat");
    this.ratingEl = rating;
    this.ratingTextEl = el("span", "sa-rating-text", "");
    rating.appendChild(this.ratingTextEl);
    this.ratingButtons = {};
    [
      ["up", "Good"],
      ["down", "Not good"],
    ].forEach(function (choice) {
      var button = el("button", "sa-rating-button sa-rating-" + choice[0]);
      button.type = "button";
      button.setAttribute("aria-label", choice[1]);
      button.title = choice[1];
      button.appendChild(icon("thumb"));
      button.addEventListener("click", function () {
        self.rateChat(choice[0]);
      });
      rating.appendChild(button);
      self.ratingButtons[choice[0]] = button;
    });

    var form = el("form", "sa-form");
    form.noValidate = true;
    var input = el("textarea", "sa-input");
    input.rows = 1;
    input.maxLength = MAX_MESSAGE_LENGTH;
    input.placeholder = "Ask a question…";
    input.setAttribute("aria-label", "Message");
    input.setAttribute("enterkeyhint", "send");
    this.input = input;

    var send = el("button", "sa-send");
    send.type = "submit";
    setIcon(send, "send");
    send.setAttribute("aria-label", "Send message");
    this.sendButton = send;

    form.appendChild(input);
    form.appendChild(send);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      self.submitInput();
    });
    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        self.submitInput();
      }
    });
    input.addEventListener("input", function () {
      self.resizeInput();
    });

    var footnote = el("p", "sa-footnote", "AI assistant. Answers can contain mistakes.");

    panel.appendChild(header);
    panel.appendChild(messages);
    panel.appendChild(suggestions);
    panel.appendChild(rating);
    panel.appendChild(form);
    panel.appendChild(footnote);
    panel.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        event.stopPropagation();
        self.close();
      }
    });

    wrapper.appendChild(panel);
    wrapper.appendChild(launcher);
    root.appendChild(wrapper);

    this.renderAll();
    this.loadRemoteConfig();
    this.watchCart();
    this.watchStaff();

    // Keep the chat open across page loads on larger screens, so following a
    // product link does not close the conversation.
    var wasOpen = false;
    try {
      wasOpen = window.sessionStorage.getItem(OPEN_KEY) === "1";
    } catch (error) {
      wasOpen = false;
    }
    if (wasOpen && window.matchMedia && window.matchMedia("(min-width: 750px)").matches) {
      this.open({ focus: false });
    }
  };

  /**
   * Draws the widget in a colour. A value that is not a colour changes
   * nothing: the one in use stays.
   */
  Widget.prototype.applyLook = function (accent) {
    if (typeof accent === "string" && /^#[0-9a-f]{6}$/i.test(accent)) this.config.accent = accent;
    this.wrapper.style.setProperty("--sa-accent", this.config.accent);
    this.wrapper.style.setProperty("--sa-on-accent", readableOn(this.config.accent));
  };

  /**
   * Shows the widget once nothing is left that would change how it looks:
   * its stylesheet has loaded, and the app has said which colour the
   * merchant picked (or could not be asked). Shown sooner, the bubble would
   * appear in one colour and then change to another. A chat the merchant has
   * paused stays hidden.
   */
  Widget.prototype.reveal = function () {
    this.wrapper.hidden = !this.stylesReady || !this.lookKnown || this.pausedByShop;
  };

  /**
   * Applies what the merchant set in the app: the assistant's name and
   * welcome message, the colour, and whether chat is paused. Values are plain
   * text and only ever used as text; the colour is used only if it is six hex
   * digits. The corner of the page is not the app's to say: see `positionFor`.
   */
  Widget.prototype.applyRemoteConfig = function (remote) {
    if (!remote || remote.ok !== true) return;

    this.pausedByShop = remote.enabled === false;
    this.applyLook(remote.accent);
    this.lookKnown = true;
    this.reveal();
    if (this.pausedByShop) return;

    var changed = false;
    this.testMode = remote.testMode === true;
    this.ratings = remote.ratings === true;
    this.renderRating();
    if (typeof remote.title === "string" && remote.title.trim()) {
      var title = remote.title.trim().slice(0, 60);
      if (title !== this.config.title) {
        this.config.title = title;
        this.titleEl.textContent = title;
        this.panel.setAttribute("aria-label", title);
        if (!this.isOpen()) this.launcher.setAttribute("aria-label", "Open chat: " + title);
      }
    }
    if (typeof remote.greeting === "string" && remote.greeting.trim()) {
      var greeting = remote.greeting.trim().slice(0, 400);
      if (greeting !== this.config.greeting) {
        this.config.greeting = greeting;
        changed = true;
      }
    }
    // The greeting is the first bubble. Skip the redraw while a reply is on
    // its way; the new greeting shows on the next page instead.
    if (changed && !this.pending) this.renderAll();
  };

  /**
   * Uses the settings kept from an earlier page at once, so the widget shows
   * straight away and as it did there, then refreshes them in the background.
   */
  Widget.prototype.loadRemoteConfig = function () {
    var self = this;
    var cached = null;
    try {
      cached = readJson(window.sessionStorage, CONFIG_KEY);
    } catch (error) {
      cached = null;
    }
    this.applyRemoteConfig(cached);

    // Whatever the app answers, and if it does not answer at all, the widget
    // is not held back for long: it shows as it is and the chat still works.
    var known = function () {
      self.lookKnown = true;
      self.reveal();
    };
    var waiting = window.setTimeout(known, LOOK_WAIT_MS);

    window
      .fetch(this.config.endpoint, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "same-origin",
      })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (remote) {
        if (!remote || remote.ok !== true) return;
        self.remoteLoaded = true;
        try {
          writeJson(window.sessionStorage, CONFIG_KEY, remote);
        } catch (error) {
          // Ignore: only costs one extra request on the next page.
        }
        self.applyRemoteConfig(remote);
      })
      .catch(function () {
        // The app could not be asked. Its defaults stay; the chat still works.
      })
      .then(function () {
        window.clearTimeout(waiting);
        known();
      });
  };

  Widget.prototype.isOpen = function () {
    return !this.panel.hidden;
  };

  Widget.prototype.toggle = function () {
    if (this.isOpen()) {
      this.close();
      return;
    }
    this.open({ focus: true });
    // The cart icon is about to be looked at: make sure its number is right,
    // and a cart shown in the chat with it.
    this.refreshCart();
  };

  Widget.prototype.open = function (options) {
    this.panel.hidden = false;
    this.wrapper.classList.add("sa-open");
    this.launcher.setAttribute("aria-expanded", "true");
    this.launcher.setAttribute("aria-label", "Close chat");
    setIcon(this.launcher, "close");
    // Opened: what a person at the store wrote is being read, and is asked for sooner.
    this.markUnread(false);
    this.askStaff();
    try {
      window.sessionStorage.setItem(OPEN_KEY, "1");
    } catch (error) {
      // Ignore: only affects reopening on the next page.
    }
    this.scrollToEnd();
    if (!options || options.focus !== false) this.input.focus();
  };

  Widget.prototype.close = function () {
    this.panel.hidden = true;
    this.wrapper.classList.remove("sa-open");
    this.launcher.setAttribute("aria-expanded", "false");
    this.launcher.setAttribute("aria-label", "Open chat: " + this.config.title);
    setIcon(this.launcher, "chat");
    try {
      window.sessionStorage.removeItem(OPEN_KEY);
    } catch (error) {
      // Ignore.
    }
    this.launcher.focus();
  };

  Widget.prototype.resetConversation = function () {
    if (this.pending) return;
    this.state.conversationId = null;
    this.state.messages = [];
    // A new chat has not been rated.
    this.state.rating = null;
    // Nor has anybody joined it: the assistant answers in it.
    this.state.human = false;
    this.state.staffAfter = null;
    // And nothing is listened to for the chat that was put away.
    this.deafen();
    this.lastFailedMessage = null;
    this.saveState();
    this.renderAll();
    this.input.focus();
  };

  Widget.prototype.resizeInput = function () {
    this.input.style.height = "auto";
    this.input.style.height = Math.min(this.input.scrollHeight, 112) + "px";
  };

  Widget.prototype.scrollToEnd = function () {
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  };

  /**
   * Brings a new reply into view. A short reply ends up at the bottom as
   * usual; a reply taller than the window (text plus product cards) is
   * aligned to its first line so the shopper reads it from the start.
   */
  Widget.prototype.scrollToMessage = function (row) {
    var list = this.messagesEl;
    var bottom = list.scrollHeight - list.clientHeight;
    var top = row ? row.offsetTop - 12 : bottom;
    list.scrollTop = Math.max(0, Math.min(top, bottom));
  };

  // -------------------------------------------------------------- rendering

  Widget.prototype.renderAll = function () {
    var self = this;
    this.messagesEl.textContent = "";
    this.orderForm = null;
    this.appendBubble("assistant", this.config.greeting);
    this.state.messages.forEach(function (message) {
      self.renderMessage(message);
    });
    this.renderSuggestions();
    this.renderRating();
    this.scrollToEnd();
  };

  /**
   * The thumbs under the chat. Shown once the assistant has answered in a
   * chat the app knows, where the merchant asks for ratings.
   */
  Widget.prototype.renderRating = function () {
    var answered = this.state.messages.some(function (message) {
      return message.role === "assistant";
    });
    var show = this.ratings && Boolean(this.state.conversationId) && answered;
    this.ratingEl.hidden = !show;
    if (!show) return;
    var given = this.state.rating;
    this.ratingTextEl.textContent = this.ratingFailed
      ? "That rating couldn't be saved. Try again?"
      : given
        ? "Thanks for your feedback."
        : "How is this chat going?";
    var self = this;
    ["up", "down"].forEach(function (value) {
      var button = self.ratingButtons[value];
      button.setAttribute("aria-pressed", given === value ? "true" : "false");
      button.classList.toggle("sa-rating-on", given === value);
    });
  };

  /**
   * Gives the chat a thumbs-up or thumbs-down, or takes it back when the same
   * thumb is pressed again. Shown at once and sent in the background.
   */
  Widget.prototype.rateChat = function (value) {
    var self = this;
    var conversationId = this.state.conversationId;
    if (!conversationId) return Promise.resolve();
    var before = this.state.rating;
    var rating = before === value ? null : value;
    this.state.rating = rating;
    this.ratingFailed = false;
    this.saveState();
    this.renderRating();

    return window
      .fetch(this.config.ratingEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          visitorId: this.state.visitorId,
          conversationId: conversationId,
          rating: rating,
        }),
      })
      .then(function (response) {
        return response.json().then(
          function (body) {
            return response.ok && body && body.ok === true;
          },
          function () {
            return false;
          },
        );
      })
      .catch(function () {
        return false;
      })
      .then(function (saved) {
        // The shopper may have moved on, or pressed again, since.
        if (saved || self.state.conversationId !== conversationId || self.state.rating !== rating) return;
        self.state.rating = before;
        self.ratingFailed = true;
        self.saveState();
        self.renderRating();
      });
  };

  Widget.prototype.renderSuggestions = function () {
    var self = this;
    this.suggestionsEl.textContent = "";
    var show = this.state.messages.length === 0 && !this.pending;
    this.suggestionsEl.hidden = !show || this.config.suggestions.length === 0;
    if (this.suggestionsEl.hidden) return;

    this.config.suggestions.forEach(function (text) {
      var chip = el("button", "sa-chip", text);
      chip.type = "button";
      chip.addEventListener("click", function () {
        self.send(text);
      });
      self.suggestionsEl.appendChild(chip);
    });
  };

  Widget.prototype.appendBubble = function (role, text) {
    var row = el("div", "sa-row sa-row-" + role);
    var bubble = el("div", "sa-bubble");
    if (role === "assistant") renderRichText(bubble, text);
    else bubble.textContent = text;
    row.appendChild(bubble);
    this.messagesEl.appendChild(row);
    return row;
  };

  Widget.prototype.renderMessage = function (message) {
    if (message.role === "notice") {
      return this.appendNotice(message.text, message.tone, message.link);
    }
    if (message.role === "order") return this.appendOrder(message);
    // What a person at the store wrote looks like any reply: see STAFF_ASK_MS.
    if (message.role === "staff") return this.appendBubble("assistant", message.text);
    var row = this.appendBubble(message.role === "user" ? "user" : "assistant", message.text);
    if (message.cards && message.cards.length) this.appendCards(message.cards);
    return row;
  };

  Widget.prototype.appendNotice = function (text, tone, link) {
    var notice = el(
      "div",
      "sa-notice" +
        (tone === "error" ? " sa-notice-error" : tone === "success" ? " sa-notice-success" : ""),
    );
    notice.appendChild(el("span", null, text));
    if (link && safeHref(link.href)) {
      var anchor = el("a", null, link.label);
      anchor.href = safeHref(link.href);
      notice.appendChild(document.createTextNode(" "));
      notice.appendChild(anchor);
    }
    this.messagesEl.appendChild(notice);
    return notice;
  };

  /**
   * The order summary: what is in the cart, the subtotal and a link to the
   * store's own checkout. The widget never takes payment or delivery details.
   */
  Widget.prototype.appendOrder = function (entry) {
    var self = this;
    var lines = (Array.isArray(entry.lines) ? entry.lines : []).filter(function (line) {
      return line && typeof line.title === "string";
    });
    if (!lines.length) return null;

    var money = function (amount) {
      return typeof amount === "number"
        ? formatMoney({ amount: amount, currencyCode: entry.currency }, self.config.locale)
        : "";
    };

    // The shopper ticks which of the cart's lines this order holds: what
    // they just asked for is ticked, what was in the cart before waits
    // underneath. Ordering here or paying at the checkout, only the ticked
    // lines are bought; the rest stay in the cart.
    var isOn = function (line) {
      return !line.key || line.on !== false;
    };
    var chosen = lines.filter(isOn);
    var waiting = lines.filter(function (line) {
      return !isOn(line);
    });
    var ticks = lines.length > 1 || waiting.length > 0;

    var box = el("section", "sa-order");
    box.setAttribute("aria-label", "Order summary");
    box.appendChild(el("h3", "sa-order-title", "Your order"));

    /**
     * Draws the summary again in place after a line is ticked, unticked or
     * given another quantity, and puts the focus back where it was.
     */
    var redraw = function (line, control) {
      self.saveState();
      var fresh = self.appendOrder(entry);
      if (!fresh || !box.parentNode) return null;
      box.parentNode.insertBefore(fresh, box);
      box.parentNode.removeChild(box);
      var at = lines.indexOf(line);
      var again = control
        ? fresh.querySelector('[data-step="' + control + ":" + at + '"]:not([disabled])') ||
          fresh.querySelector('[data-step$=":' + at + '"]:not([disabled])')
        : fresh.querySelector('.sa-order-pick[data-line="' + at + '"]');
      if (again) again.focus();
      return fresh;
    };

    var addLine = function (list, line) {
      var on = isOn(line);
      var quantity = parseInt(line.quantity, 10) || 1;
      var item = el("li", on ? "sa-order-line" : "sa-order-line sa-order-line-off");
      if (ticks && line.key) {
        var tick = el("input", "sa-order-pick");
        tick.type = "checkbox";
        tick.checked = on;
        tick.setAttribute("data-line", String(lines.indexOf(line)));
        tick.setAttribute("aria-label", "Include in this order: " + line.title);
        tick.addEventListener("change", function () {
          line.on = tick.checked;
          redraw(line);
        });
        item.appendChild(tick);
      }
      // A line that cannot be changed from here just says how many.
      if (!line.key || !on) item.appendChild(el("span", "sa-order-quantity", quantity + " ×"));
      item.appendChild(el("span", "sa-order-item", line.title));
      item.appendChild(el("span", "sa-order-amount", money(line.total)));
      if (line.key && on) {
        var edit = el("div", "sa-order-edit");
        var stepper = el("div", "sa-stepper sa-stepper-small");
        var less = el("button", "sa-stepper-button", "−");
        less.type = "button";
        less.setAttribute("aria-label", "One less: " + line.title);
        less.disabled = quantity <= 1;
        var count = el("span", "sa-stepper-count", String(quantity));
        count.setAttribute("aria-label", "Quantity of " + line.title);
        var more = el("button", "sa-stepper-button", "+");
        more.type = "button";
        more.setAttribute("aria-label", "One more: " + line.title);
        // No more than the store has said it can put in the cart.
        var stock = self.cartLimits[line.key];
        var most = Math.min(MAX_ITEM_QUANTITY, stock || MAX_ITEM_QUANTITY);
        more.disabled = quantity >= most;
        less.setAttribute("data-step", "less:" + lines.indexOf(line));
        more.setAttribute("data-step", "more:" + lines.indexOf(line));
        // The new quantity shows at once, with the price worked out from the
        // line as it stood. The cart is told a moment later, once for however
        // many presses, and the summary is then drawn again from its answer.
        var step = function (next, control) {
          var each = typeof line.total === "number" ? line.total / quantity : null;
          if (each !== null) {
            if (typeof entry.subtotal === "number") entry.subtotal += each * (next - quantity);
            line.total = each * next;
          }
          line.quantity = next;
          self.queueCartQuantity(line.key, next);
          redraw(line, control);
        };
        less.addEventListener("click", function () {
          step(quantity - 1, "less");
        });
        more.addEventListener("click", function () {
          step(quantity + 1, "more");
        });
        stepper.appendChild(less);
        stepper.appendChild(count);
        stepper.appendChild(more);
        edit.appendChild(stepper);
        if (stock && quantity >= stock) {
          edit.appendChild(el("span", "sa-order-limit", "Only " + stock + " available"));
        }

        var remove = el("button", "sa-order-remove", "Remove");
        remove.type = "button";
        remove.setAttribute("aria-label", "Remove " + line.title);
        // Gone from the summary at once. The cart is told in the background,
        // and the line comes back, with a note, only if the cart says no.
        remove.addEventListener("click", function () {
          var at = lines.indexOf(line);
          entry.lines = entry.lines.filter(function (other) {
            return other !== line;
          });
          if (typeof entry.subtotal === "number" && typeof line.total === "number") {
            entry.subtotal -= line.total;
          }
          var left = lines.length - 1;
          self.removeFromCart(line.key, left === 0);
          if (left === 0) {
            self.dropOrderSummary();
            self.pushEntry({ role: "notice", text: EMPTY_CART_TEXT });
            return;
          }
          var fresh = redraw(null);
          var buttons = fresh ? fresh.querySelectorAll(".sa-order-remove") : [];
          var next = buttons[Math.min(at, buttons.length - 1)] || (fresh && fresh.querySelector("button, input"));
          if (next) next.focus();
        });
        edit.appendChild(remove);
        item.appendChild(edit);
      }
      list.appendChild(item);
    };

    if (chosen.length) {
      var list = el("ul", "sa-order-lines");
      chosen.forEach(function (line) {
        addLine(list, line);
      });
      box.appendChild(list);
    } else {
      box.appendChild(el("p", "sa-order-note", "Nothing is ticked yet."));
    }
    if (waiting.length) {
      box.appendChild(
        el("p", "sa-order-note sa-order-also", "Also in your cart. Tick anything you want in this order."),
      );
      var rest = el("ul", "sa-order-lines sa-order-waiting");
      waiting.forEach(function (line) {
        addLine(rest, line);
      });
      box.appendChild(rest);
    }
    if (entry.more > 0) {
      box.appendChild(el("p", "sa-order-note", "Plus " + parseInt(entry.more, 10) + " more in your cart."));
    }

    var total = el("p", "sa-order-total");
    total.appendChild(el("span", null, "Subtotal"));
    total.appendChild(
      el(
        "strong",
        null,
        money(
          waiting.length
            ? chosen.reduce(function (sum, line) {
                return sum + (typeof line.total === "number" ? line.total : 0);
              }, 0)
            : entry.subtotal,
        ),
      ),
    );
    box.appendChild(total);

    // One way on from here: the store's checkout page, which takes it from
    // there (email, address, delivery, and payment by whichever way).
    box.appendChild(el("p", "sa-order-note", "Address, delivery and payment are all at checkout."));
    var actions = el("div", "sa-order-actions");
    var pay = this.checkoutControl(
      "sa-card-button sa-card-button-primary sa-order-checkout",
      "Go to checkout",
      { partial: waiting.length > 0, newTab: false },
    );
    if (!chosen.length) pay.disabled = true;
    actions.appendChild(pay);
    box.appendChild(actions);

    this.messagesEl.appendChild(box);
    return box;
  };

  /**
   * The way to the store's checkout. With everything in the cart ticked it
   * is a plain link to the checkout. With some lines left unticked it is a
   * button: Shopify's checkout always takes a whole cart, so the app is
   * asked for a checkout holding just the ticked lines.
   */
  Widget.prototype.checkoutControl = function (className, label, options) {
    var self = this;
    if (!options.partial) {
      var link = el("a", className, label);
      link.href = this.config.checkoutUrl;
      if (options.newTab) {
        link.target = "_blank";
        link.rel = "noopener";
      }
      return link;
    }
    var button = el("button", className + " sa-order-partial", label);
    button.type = "button";
    button.addEventListener("click", function () {
      if (button.disabled) return;
      button.disabled = true;
      var enable = function () {
        button.disabled = false;
      };
      self.checkoutTicked(options.newTab).then(enable, enable);
    });
    return button;
  };

  /**
   * Opens the store's checkout for the ticked lines only. In a new tab the
   * tab is opened at once, while the press still counts as the shopper's
   * own, and pointed at the checkout when the app has answered.
   */
  Widget.prototype.checkoutTicked = function (newTab) {
    var self = this;
    var tab = newTab ? window.open("", "_blank") : null;
    if (tab) tab.opener = null;
    var fail = function (message) {
      if (tab) tab.close();
      self.pushEntry({
        role: "notice",
        tone: "error",
        text: message || "The checkout couldn't be opened. Please try again.",
      });
    };

    return this.fetchCart()
      .then(function (cart) {
        var ticked = self.tickedLines();
        var lines = !cart
          ? []
          : !ticked
            ? cart.items
            : cart.items.filter(function (line) {
                return ticked[line.key] === true;
              });
        if (!lines.length) return null;
        var codes = (Array.isArray(cart.discount_codes) ? cart.discount_codes : [])
          .filter(function (entry) {
            return entry && entry.applicable !== false && typeof entry.code === "string" && entry.code;
          })
          .map(function (entry) {
            return entry.code;
          })
          .slice(0, 5);
        var payload = {
          step: "checkout",
          items: lines.map(function (line) {
            var item = { variantId: String(line.variant_id), quantity: Number(line.quantity) };
            // A subscription or a personalisation goes with its line.
            var plan = line.selling_plan_allocation && line.selling_plan_allocation.selling_plan;
            if (plan && plan.id) item.sellingPlanId = String(plan.id);
            if (line.properties && Object.keys(line.properties).length) {
              item.properties = {};
              Object.keys(line.properties).forEach(function (name) {
                item.properties[name] = String(line.properties[name]);
              });
            }
            return item;
          }),
        };
        if (/^[A-Za-z]{2}$/.test(self.config.country || "")) payload.country = self.config.country;
        if (codes.length) payload.discountCodes = codes;
        return self.postOrder(payload);
      })
      .then(function (result) {
        if (!result) return fail("Tick what you want to buy first.");
        var url = result.ok && typeof result.body.checkoutUrl === "string" ? result.body.checkoutUrl : "";
        if (!/^https:\/\/[^\s]+$/.test(url)) {
          var error = result.body && result.body.error;
          return fail(error && typeof error.message === "string" ? error.message : "");
        }
        if (tab) tab.location.replace(url);
        else window.open(url, "_self");
      });
  };

  /** A − / count / + control for one quantity. `change` hears every new value. */
  function quantityStepper(name, change) {
    var box = el("div", "sa-stepper");
    var less = el("button", "sa-stepper-button", "−");
    less.type = "button";
    less.setAttribute("aria-label", "One less: " + name);
    var count = el("span", "sa-stepper-count", "0");
    count.setAttribute("aria-label", "Quantity of " + name);
    var more = el("button", "sa-stepper-button", "+");
    more.type = "button";
    more.setAttribute("aria-label", "One more: " + name);

    var value = 0;
    var set = function (quantity) {
      value = Math.max(0, Math.min(MAX_ITEM_QUANTITY, quantity));
      count.textContent = String(value);
      less.disabled = value === 0;
      more.disabled = value === MAX_ITEM_QUANTITY;
      box.classList.toggle("sa-stepper-on", value > 0);
      change(value);
    };
    less.addEventListener("click", function () {
      set(value - 1);
    });
    more.addEventListener("click", function () {
      set(value + 1);
    });

    box.appendChild(less);
    box.appendChild(count);
    box.appendChild(more);
    return { node: box, set: set };
  }

  /** "3 items · $44.85" for what has been picked, or `empty` when nothing has. */
  function pickedText(lines, empty, locale) {
    var count = 0;
    var sum = 0;
    var currency = null;
    var priced = true;
    lines.forEach(function (line) {
      count += line.quantity;
      if (line.price && (!currency || currency === line.price.currencyCode)) {
        currency = line.price.currencyCode;
        sum += line.quantity * Number(line.price.amount);
      } else {
        priced = false;
      }
    });
    if (!count) return empty;
    return (
      count +
      (count === 1 ? " item" : " items") +
      (priced && currency
        ? " · " + formatMoney({ amount: String(sum), currencyCode: currency }, locale)
        : "")
    );
  }

  /**
   * "Add to cart" and "Buy now", acting on whatever `picked` returns when
   * one of them is pressed.
   */
  Widget.prototype.buyButtons = function (picked) {
    var self = this;
    var add = el("button", "sa-card-button sa-card-button-primary", "Add to cart");
    add.type = "button";
    add.addEventListener("click", function () {
      var items = picked();
      if (!items.length) return;
      add.disabled = true;
      add.textContent = "Adding…";
      self
        .addItems(
          items.map(function (entry) {
            return { id: Number(entry.variantId), quantity: entry.quantity };
          }),
        )
        .then(function (result) {
          add.textContent = result.ok ? "Added" : "Add to cart";
          add.disabled = result.ok;
          if (result.ok) {
            window.setTimeout(function () {
              add.textContent = "Add to cart";
              add.disabled = picked().length === 0;
            }, 2500);
          } else {
            self.appendNotice(result.message, "error");
            self.scrollToEnd();
          }
        });
    });

    // The same as asking the assistant to order it: the items go in the
    // cart and the order summary appears.
    var buy = el("button", "sa-card-button", "Buy now");
    buy.type = "button";
    buy.addEventListener("click", function () {
      var items = picked().map(function (entry) {
        return { variantId: entry.variantId, quantity: entry.quantity };
      });
      if (!items.length) return;
      buy.disabled = true;
      var done = function () {
        buy.disabled = picked().length === 0;
      };
      // The shopper set these numbers, so the order holds exactly that many.
      self.runAction({ type: "order", items: items, exact: true }).then(done, done);
    });
    return [add, buy];
  };

  Widget.prototype.appendCards = function (cards) {
    var self = this;
    var locale = this.config.locale;
    var list = el("ul", "sa-cards");
    list.setAttribute("aria-label", "Suggested products");

    var shown = cards.slice(0, 6).filter(function (card) {
      return card && typeof card.title === "string";
    });
    // A list of products shares one set of buttons, under the last card, for
    // everything picked across the cards. A product shown on its own keeps
    // the buttons on its card.
    var several = shown.length > 1;
    var pickers = [];
    var refreshAll = function () {};

    shown.forEach(function (card) {
      var item = el("li", "sa-card");
      var href = safeHref(card.url);

      if (card.imageUrl && safeHref(card.imageUrl)) {
        var image = el("img", "sa-card-image");
        image.src = safeHref(card.imageUrl);
        image.alt = card.imageAlt || "";
        image.loading = "lazy";
        image.width = 64;
        image.height = 64;
        item.appendChild(image);
      } else {
        item.appendChild(el("div", "sa-card-image sa-card-image-empty"));
      }

      var body = el("div", "sa-card-body");
      var title = href ? el("a", "sa-card-title", card.title) : el("span", "sa-card-title", card.title);
      if (href) title.href = href;
      body.appendChild(title);

      // The versions to pick between, each with its own quantity. A product
      // that comes in one version has just that one to buy.
      var choices = card.available ? cardVariants(card) : [];
      var single =
        !choices.length && card.available && /^\d+$/.test(String(card.variantId))
          ? String(card.variantId)
          : null;
      var options = single
        ? [{ id: single, title: card.title, price: card.price || null, available: true }]
        : choices;
      var quantities = {};
      // On its own card, a product with one version is bought one at a time.
      if (single && !several) quantities[single] = 1;
      /** Every version the shopper gave a quantity. */
      var lines = function () {
        return options
          .filter(function (option) {
            return quantities[option.id] > 0;
          })
          .map(function (option) {
            return { variantId: option.id, quantity: quantities[option.id], price: option.price };
          });
      };
      if (options.length) pickers.push(lines);
      var pricesDiffer = choices.some(function (choice) {
        return !choice.price || !choices[0].price || choice.price.amount !== choices[0].price.amount;
      });

      var price = el("div", "sa-card-price");
      price.appendChild(el("span", null, (pricesDiffer ? "From " : "") + formatMoney(card.price, locale)));
      if (card.compareAtPrice) {
        var was = el("s", null, formatMoney(card.compareAtPrice, locale));
        was.setAttribute("aria-label", "Was " + was.textContent);
        price.appendChild(was);
      }
      if (!card.available) price.appendChild(el("span", "sa-card-soldout", "Sold out"));
      body.appendChild(price);

      var actions = el("div", "sa-card-actions");
      var ownButtons = [];
      if (!options.length) {
        // Too many versions for a card: they are chosen on the product page.
        if (href && card.available) {
          var choose = el("a", "sa-card-button", "Choose options");
          choose.href = href;
          actions.appendChild(choose);
        }
      } else if (!several) {
        ownButtons = self.buyButtons(lines);
        ownButtons.forEach(function (button) {
          actions.appendChild(button);
        });
      }

      var total = null;
      var refresh = function () {
        var picked = lines();
        ownButtons.forEach(function (button) {
          button.disabled = picked.length === 0;
        });
        if (total) total.textContent = pickedText(picked, "Set how many you want of each.", locale);
        item.classList.toggle("sa-card-on", several && picked.length > 0);
        refreshAll();
      };

      // The picker takes the card's full width, under the picture and title.
      var picker = null;
      if (choices.length) {
        picker = el("div", "sa-card-pick");
        var rows = el("ol", "sa-card-variants");
        rows.setAttribute("aria-label", "Options for " + card.title);
        if (!several) {
          total = el("div", "sa-card-total");
          total.setAttribute("role", "status");
        }

        choices.forEach(function (choice, index) {
          var row = el("li", "sa-variant");
          var label = el("span", "sa-variant-name");
          label.appendChild(el("span", "sa-variant-number", index + 1 + "."));
          label.appendChild(el("span", null, choice.title));
          row.appendChild(label);

          if (!choice.available) {
            row.classList.add("sa-variant-off");
            row.appendChild(el("span", "sa-variant-note", "Sold out"));
            rows.appendChild(row);
            return;
          }
          // One price for every version is on the card already.
          if (pricesDiffer && choice.price) {
            row.appendChild(el("span", "sa-variant-note", formatMoney(choice.price, locale)));
          }

          var control = quantityStepper(choice.title, function (value) {
            quantities[choice.id] = value;
            row.classList.toggle("sa-variant-on", value > 0);
            refresh();
          });
          choice.set = control.set;
          row.appendChild(control.node);
          rows.appendChild(row);
        });

        // On its own card, one version left in stock is nothing to choose:
        // start it at one. Otherwise everything starts at none.
        var inStock = choices.filter(function (choice) {
          return choice.available;
        });
        inStock.forEach(function (choice) {
          choice.set(!several && inStock.length === 1 ? 1 : 0);
        });
        refresh();

        picker.appendChild(rows);
        if (total) picker.appendChild(total);
        item.classList.add("sa-card-choices");
      }

      var view = null;
      if (href) {
        view = el("a", "sa-card-button", "View");
        view.href = href;
        view.setAttribute("aria-label", "View " + card.title);
      }
      if (several && options.length) {
        var bar = el("div", "sa-card-actions");
        if (picker) {
          // In a list of products the picker stays folded away until it is
          // asked for, so the list stays short enough to scan.
          var unfold = el(
            "button",
            "sa-card-button sa-card-button-primary",
            "Choose from " + choices.length + " options",
          );
          unfold.type = "button";
          unfold.addEventListener("click", function () {
            picker.hidden = false;
            bar.removeChild(unfold);
            var first = picker.querySelector("button:not([disabled])");
            if (first) first.focus();
          });
          bar.appendChild(unfold);
          picker.hidden = true;
        } else {
          var only = quantityStepper(card.title, function (value) {
            quantities[single] = value;
            refresh();
          });
          only.set(0);
          bar.appendChild(only.node);
        }
        if (view) bar.appendChild(view);
        body.appendChild(bar);
      } else {
        if (view) actions.appendChild(view);
        (picker || body).appendChild(actions);
      }

      item.appendChild(body);
      if (picker) item.appendChild(picker);
      list.appendChild(item);
    });

    if (!list.children.length) return;
    this.messagesEl.appendChild(list);
    if (!several || !pickers.length) return;

    // One place to add or buy everything picked on the cards above.
    var everything = function () {
      return pickers.reduce(function (found, lines) {
        return found.concat(lines());
      }, []);
    };
    var basket = el("div", "sa-cards-bar");
    var sum = el("div", "sa-card-total");
    sum.setAttribute("role", "status");
    var both = el("div", "sa-card-actions");
    var buttons = self.buyButtons(everything);
    buttons.forEach(function (button) {
      both.appendChild(button);
    });
    refreshAll = function () {
      var picked = everything();
      sum.textContent = pickedText(picked, "Set how many you want of each product above.", locale);
      buttons.forEach(function (button) {
        button.disabled = picked.length === 0;
      });
    };
    refreshAll();
    basket.appendChild(sum);
    basket.appendChild(both);
    this.messagesEl.appendChild(basket);
  };

  Widget.prototype.showTyping = function () {
    var row = el("div", "sa-row sa-row-assistant sa-typing-row");
    var bubble = el("div", "sa-bubble sa-typing");
    bubble.setAttribute("role", "status");
    bubble.setAttribute("aria-label", "Assistant is typing");
    for (var i = 0; i < 3; i += 1) bubble.appendChild(el("span", "sa-dot"));
    row.appendChild(bubble);
    this.messagesEl.appendChild(row);
    this.typingEl = row;
    this.scrollToEnd();
  };

  Widget.prototype.hideTyping = function () {
    if (this.typingEl && this.typingEl.parentNode) {
      this.typingEl.parentNode.removeChild(this.typingEl);
    }
    this.typingEl = null;
  };

  Widget.prototype.setPending = function (pending) {
    this.pending = pending;
    this.sendButton.disabled = pending;
    this.wrapper.classList.toggle("sa-pending", pending);
  };

  // ------------------------------------------------------------- messaging

  Widget.prototype.submitInput = function () {
    var text = this.input.value.trim();
    if (!text || this.pending) return;
    this.input.value = "";
    this.resizeInput();
    this.send(text);
  };

  Widget.prototype.send = function (text) {
    if (this.pending) return Promise.resolve();

    this.lastFailedMessage = null;
    this.removeRetry();
    // This send's own name, the same when it is sent again ("Try again", or
    // a request repeated on its way): the app answers one send once, so a
    // message is never two chats or two answers.
    this.sendId = randomId();
    // Answered, by a button or in their own words: the buttons have done their job.
    this.dropChoices();
    this.input.placeholder = "Ask a question…";
    this.state.messages.push({ role: "user", text: text });
    this.saveState();
    this.appendBubble("user", text);
    this.renderSuggestions();
    return this.request(text);
  };

  Widget.prototype.request = function (text) {
    var self = this;
    this.setPending(true);
    this.renderSuggestions();
    this.showTyping();

    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = window.setTimeout(function () {
      if (controller) controller.abort();
    }, REQUEST_TIMEOUT_MS);

    // The assistant is told what is in the cart, so it can answer questions
    // about it and warn when an order will include items already there.
    return this.fetchCart()
      .then(function (cart) {
        var payload = {
          message: text,
          sendId: self.sendId,
          visitorId: self.state.visitorId,
          conversationId: self.state.conversationId,
          country: self.config.country,
          language: (self.config.locale || "").slice(0, 2),
          // What this version of the widget can draw besides text and cards.
          // The app holds back anything a widget has not said it can show.
          supports: WIDGET_SUPPORTS,
        };
        if (cart) payload.cart = cartSnapshot(cart);
        return window.fetch(self.config.endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          credentials: "same-origin",
          signal: controller ? controller.signal : undefined,
          body: JSON.stringify(payload),
        });
      })
      .then(function (response) {
        return response
          .json()
          .catch(function () {
            return null;
          })
          .then(function (body) {
            return { ok: response.ok, body: body };
          });
      })
      .then(function (result) {
        window.clearTimeout(timer);
        self.hideTyping();
        self.setPending(false);

        if (!result.ok || !result.body || typeof result.body.reply !== "string") {
          var message =
            result.body && result.body.error && typeof result.body.error.message === "string"
              ? result.body.error.message
              : "Sorry, something went wrong. Please try again.";
          self.fail(text, message);
          return;
        }

        var body = result.body;
        if (typeof body.conversationId === "string") {
          // Another chat than the one that was rated: its rating starts empty,
          // and nobody has joined it.
          if (body.conversationId !== self.state.conversationId) {
            self.state.rating = null;
            self.state.human = false;
            self.state.staffAfter = null;
            // Another chat: what was listened to was the last one's.
            self.deafen();
          }
          self.state.conversationId = body.conversationId;
        }
        if (body.human === true) {
          // A person at the store answers in this chat now. The assistant
          // said nothing: the message was kept for them, and what they
          // write is asked for at once.
          self.takeStaff({ human: true, messages: [] });
          self.saveState();
          self.askStaff();
          return;
        }
        var cards = Array.isArray(body.cards) ? body.cards : [];
        var entry = { role: "assistant", text: body.reply, cards: cards };
        self.state.messages.push(entry);
        self.saveState();
        self.renderRating();
        self.scrollToMessage(self.renderMessage(entry));

        // A failed action reports itself in the chat. It must never look like
        // the reply failed, so nothing here reaches the handler below.
        self.runActions(Array.isArray(body.actions) ? body.actions : []).catch(function () {});
        if (!self.remoteLoaded) self.loadRemoteConfig();
        self.planStaff();
      })
      .catch(function () {
        window.clearTimeout(timer);
        self.hideTyping();
        self.setPending(false);
        self.fail(text, "Couldn't reach the assistant. Check your connection and try again.");
      });
  };

  // ----------------------------------------------------- a person's messages

  /**
   * Asks, now and then, whether a person at the store has written in this
   * chat. Only for a chat that exists, on a page that is being looked at.
   */
  Widget.prototype.watchStaff = function () {
    var self = this;
    document.addEventListener("visibilitychange", function () {
      // A page nobody is looking at holds no connection either.
      if (document.visibilityState === "hidden") self.deafen();
      else self.askStaff();
    });
    this.askStaff();
  };

  /**
   * Listens for a person's messages instead of asking for them: one
   * connection to the app, held open, down which the app says only that
   * something was written (never what). The messages are then asked for
   * the way they always were, through the store's own address. `live` is
   * what an answer to that asking brings: where to listen, and a ticket
   * for this chat alone.
   *
   * The widget counts as listening only once it has heard the app's beat
   * on the connection, and only while the beats keep coming: something on
   * the way can hold such a connection back until it ends, and a widget
   * that took the open connection for proof would stop asking and never be
   * told. While it listens nothing is asked on a timer. Whenever it starts
   * to, the messages are asked for once: one may have been written while it
   * was not. If the connection cannot be had, goes quiet or ends for good,
   * the widget asks as before, and the next answer brings a new way to
   * listen; a page on which listening failed twice running asks from then on.
   */
  Widget.prototype.hearStaff = function (live) {
    var self = this;
    var chat = this.state.conversationId;
    if (!live || typeof live.url !== "string" || typeof live.ticket !== "string" || !chat) return;
    if (typeof window.EventSource !== "function") return;
    if ((this.staffEarsFailed || 0) >= 2) return;
    // Only over https, and only an address with nothing odd in it.
    if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9/_-]*$/.test(live.url)) return;
    if (!/^[A-Za-z0-9._-]{20,1000}$/.test(live.ticket)) return;
    if (this.staffEars && this.staffEarsFor === chat) return;
    this.deafen();
    if (document.visibilityState === "hidden" || this.host.isConnected === false) return;
    var ears;
    try {
      ears = new window.EventSource(live.url + "?t=" + encodeURIComponent(live.ticket));
    } catch (error) {
      return;
    }
    this.staffEars = ears;
    this.staffEarsFor = chat;
    this.staffHearing = false;
    // Nothing heard in time: put down, and asked as before.
    var quiet = function (wait) {
      window.clearTimeout(self.staffQuiet);
      self.staffQuiet = window.setTimeout(function () {
        if (self.staffEars !== ears) return;
        self.staffEarsFailed = (self.staffEarsFailed || 0) + 1;
        self.deafen();
        self.planStaff();
      }, wait);
    };
    quiet(STAFF_HEAR_MS.first);
    ears.addEventListener("beat", function () {
      if (self.staffEars !== ears) return;
      // A chat nobody joined that has gone quiet is not listened to any longer.
      if (!self.staffWait()) {
        self.deafen();
        return;
      }
      quiet(STAFF_HEAR_MS.quiet);
      self.staffEarsFailed = 0;
      if (self.staffHearing) return;
      self.staffHearing = true;
      self.askStaff();
    });
    ears.addEventListener("staff", function () {
      if (self.staffEars === ears) self.askStaff();
    });
    ears.onerror = function () {
      if (self.staffEars !== ears) return;
      self.staffHearing = false;
      // Closed for good (the ticket ran out, the app said no): asked as before. It counts as a
      // failure, so a connection that is refused each time is not opened again on every ask.
      if (ears.readyState === 2) {
        self.staffEarsFailed = (self.staffEarsFailed || 0) + 1;
        self.deafen();
      }
      self.planStaff();
    };
  };

  /** Stops listening. */
  Widget.prototype.deafen = function () {
    var ears = this.staffEars;
    window.clearTimeout(this.staffQuiet);
    this.staffQuiet = null;
    this.staffEars = null;
    this.staffEarsFor = null;
    this.staffHearing = false;
    if (ears) {
      try {
        ears.close();
      } catch (error) {
        // Already closed.
      }
    }
  };

  /** How long until the next ask; nought when there is nothing to ask for. */
  Widget.prototype.staffWait = function () {
    var open = this.isOpen();
    if (this.state.human) return open ? STAFF_ASK_MS.joinedOpen : STAFF_ASK_MS.joinedClosed;
    if (Date.now() - (this.state.updatedAt || 0) > STAFF_WATCH_MS) return 0;
    return open ? STAFF_ASK_MS.open : STAFF_ASK_MS.closed;
  };

  Widget.prototype.planStaff = function () {
    var self = this;
    window.clearTimeout(this.staffTimer);
    this.staffTimer = null;
    // A widget taken off the page asks for nothing more, and listens to nothing.
    if (this.host.isConnected === false || !this.state.conversationId) {
      this.deafen();
      return;
    }
    var wait = this.staffWait();
    // A chat nobody joined that has gone quiet is neither asked about nor listened to.
    if (!wait) {
      this.deafen();
      return;
    }
    // Listening: told when there is something, so nothing is asked.
    if (this.staffHearing) return;
    this.staffTimer = window.setTimeout(function () {
      self.askStaff();
    }, wait);
  };

  Widget.prototype.askStaff = function () {
    var self = this;
    window.clearTimeout(this.staffTimer);
    this.staffTimer = null;
    var chat = this.state.conversationId;
    if (!chat || this.host.isConnected === false) return;
    // Told of a message while an earlier ask is on its way: asked once more when that one is back,
    // or the message would wait for the next thing said on the connection.
    if (this.staffAsking) {
      this.staffAskAgain = true;
      return;
    }
    // Asked again when the page is looked at: see watchStaff.
    if (document.visibilityState === "hidden") return;
    this.staffAsking = true;
    this.staffAskAgain = false;
    window
      .fetch(this.config.messagesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          visitorId: this.state.visitorId,
          conversationId: chat,
          after: this.state.staffAfter || null,
        }),
      })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .catch(function () {
        return null;
      })
      .then(function (body) {
        self.staffAsking = false;
        // Nothing is taken for another chat than the one that was asked about.
        if (body && body.ok === true && self.state.conversationId === chat) {
          if (self.takeStaff(body)) self.saveState();
          self.hearStaff(body.live);
        }
        if (self.staffAskAgain) {
          self.askStaff();
          return;
        }
        self.planStaff();
      });
  };

  /**
   * Shows what a person at the store wrote, each message once, as replies
   * like any other. True when anything changed.
   */
  Widget.prototype.takeStaff = function (body) {
    var self = this;
    var shown = {};
    this.state.messages.forEach(function (message) {
      if (message && message.role === "staff" && message.id) shown[message.id] = true;
    });
    var fresh = (Array.isArray(body.messages) ? body.messages : []).filter(function (message) {
      return (
        message &&
        typeof message.id === "string" &&
        typeof message.text === "string" &&
        message.text.trim() &&
        !shown[message.id]
      );
    });
    var joins = !this.state.human && (body.human === true || fresh.length > 0);
    if (!joins && !fresh.length) return false;

    var first = null;
    // Kept only to ask sooner: nothing on the page says so.
    if (joins) this.state.human = true;
    fresh.forEach(function (message) {
      var entry = { role: "staff", text: message.text.slice(0, 4000), id: message.id };
      self.state.messages.push(entry);
      var row = self.renderMessage(entry);
      first = first || row;
      if (typeof message.at === "string" && message.at.length <= 40) self.state.staffAfter = message.at;
    });
    if (fresh.length && this.isOpen()) this.scrollToMessage(first);
    else if (fresh.length) this.markUnread(true);
    return true;
  };

  /** A dot on the chat's button while a person's message waits to be read. */
  Widget.prototype.markUnread = function (unread) {
    this.launcher.classList.toggle("sa-unread", unread);
    if (!this.isOpen()) {
      this.launcher.setAttribute(
        "aria-label",
        "Open chat: " + this.config.title + (unread ? " (new message)" : ""),
      );
    }
  };

  /** Shows an error with a retry button. The failed message stays visible. */
  Widget.prototype.fail = function (text, message) {
    var self = this;
    this.lastFailedMessage = text;
    var notice = this.appendNotice(message, "error");
    notice.classList.add("sa-retry-notice");
    var retry = el("button", "sa-retry", "Try again");
    retry.type = "button";
    retry.addEventListener("click", function () {
      if (self.pending || !self.lastFailedMessage) return;
      var again = self.lastFailedMessage;
      self.lastFailedMessage = null;
      self.removeRetry();
      self.request(again);
    });
    notice.appendChild(retry);
    this.scrollToEnd();
  };

  Widget.prototype.removeRetry = function () {
    var notices = this.messagesEl.querySelectorAll(".sa-retry-notice");
    for (var i = 0; i < notices.length; i += 1) {
      notices[i].parentNode.removeChild(notices[i]);
    }
  };

  // ------------------------------------------------------------------ cart

  /**
   * Runs the assistant's actions one after another, so the order summary
   * reads the cart only after every item before it has been added.
   */
  /** Takes the answer buttons off the screen. They are never saved. */
  Widget.prototype.dropChoices = function () {
    var shown = this.messagesEl.querySelectorAll(".sa-choices");
    for (var i = 0; i < shown.length; i += 1) shown[i].parentNode.removeChild(shown[i]);
  };

  /**
   * The answers to the assistant's question as buttons under its reply.
   * Pressing one sends it as the shopper's message; "Other" hands them the
   * text box instead. They go away as soon as the shopper answers either way.
   */
  Widget.prototype.showChoices = function (action) {
    var self = this;
    var seen = {};
    var options = (Array.isArray(action.options) ? action.options : [])
      .filter(function (option) {
        var text = typeof option === "string" ? option.trim() : "";
        if (!text || seen[text.toLowerCase()]) return false;
        seen[text.toLowerCase()] = true;
        return true;
      })
      .slice(0, 8);
    this.dropChoices();
    if (options.length < 2) return;

    var group = el("div", "sa-choices");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Answers to choose from");
    var typeInstead = function () {
      self.dropChoices();
      self.input.placeholder = "Type your answer…";
      self.input.focus();
    };

    // A handful of answers are buttons, one press each. More than that is a
    // list to choose from and send, so the chat is not filled with buttons.
    if (options.length > MAX_CHOICE_BUTTONS) {
      group.classList.add("sa-choices-list");
      var select = el("select", "sa-choice-select");
      select.setAttribute("aria-label", "Choose an answer");
      var prompt = el("option", null, "Choose an answer…");
      prompt.value = "";
      select.appendChild(prompt);
      options.forEach(function (option, index) {
        var entry = el("option", null, option.trim().slice(0, 60));
        entry.value = String(index);
        select.appendChild(entry);
      });
      if (action.other === true) {
        var own = el("option", null, "Other (type your own)");
        own.value = "other";
        select.appendChild(own);
      }
      var sendChoice = el("button", "sa-card-button sa-card-button-primary sa-choice-send", "Send");
      sendChoice.type = "button";
      sendChoice.disabled = true;
      select.addEventListener("change", function () {
        // Their own answer needs the text box, not this list.
        if (select.value === "other") return typeInstead();
        sendChoice.disabled = select.value === "";
        return undefined;
      });
      sendChoice.addEventListener("click", function () {
        var picked = options[Number(select.value)];
        if (self.pending || select.value === "" || !picked) return;
        self.send(picked.trim().slice(0, 60));
      });
      group.appendChild(select);
      group.appendChild(sendChoice);
      this.messagesEl.appendChild(group);
      this.scrollToEnd();
      return;
    }

    options.forEach(function (option) {
      var text = option.trim().slice(0, 60);
      var button = el("button", "sa-chip sa-choice", text);
      button.type = "button";
      button.addEventListener("click", function () {
        if (self.pending) return;
        self.send(text);
      });
      group.appendChild(button);
    });
    if (action.other === true) {
      var other = el("button", "sa-chip sa-choice sa-choice-other", "Other…");
      other.type = "button";
      other.setAttribute("aria-label", "Other: type your own answer");
      other.addEventListener("click", typeInstead);
      group.appendChild(other);
    }
    this.messagesEl.appendChild(group);
    this.scrollToEnd();
  };

  Widget.prototype.runActions = function (actions) {
    var self = this;
    return actions.reduce(function (chain, action) {
      return chain.then(function () {
        return self.runAction(action);
      });
    }, Promise.resolve());
  };

  /** Stores a non-chat entry (notice or order summary) and shows it. */
  Widget.prototype.pushEntry = function (entry) {
    this.state.messages.push(entry);
    this.saveState();
    this.renderMessage(entry);
    this.scrollToEnd();
  };

  Widget.prototype.runAction = function (action) {
    var self = this;
    if (!action) return Promise.resolve();
    if (action.type === "checkout") return this.showOrderSummary();

    if (action.type === "order") {
      var items = cleanOrderItems(action.items);
      if (!items.length) return Promise.resolve();
      // "Only these items": empty the cart first, then put in exactly these.
      var filled =
        action.replace === true
          ? this.clearCart().then(function (cleared) {
              if (!cleared) return { ok: false, message: "Your cart couldn't be updated. Please try again." };
              return self.addItems(
                items.map(function (item) {
                  return { id: Number(item.variantId), quantity: item.quantity };
                }),
              );
            })
          : this.ensureInCart(items, action.exact === true);
      return filled.then(function (result) {
        if (!result.ok) {
          self.pushEntry({ role: "notice", tone: "error", text: result.message });
          return null;
        }
        // These are the order; anything else in the cart waits to be ticked.
        return self.showOrderSummary(
          items.map(function (item) {
            return item.variantId;
          }),
        );
      });
    }

    if (action.type === "order_action") {
      this.showOrderAction(action);
      return Promise.resolve();
    }

    if (action.type === "choices") {
      this.showChoices(action);
      return Promise.resolve();
    }

    if (action.type === "clear_cart") {
      return this.clearCart().then(function (cleared) {
        self.pushEntry(
          cleared
            ? { role: "notice", text: "Your cart is empty now." }
            : { role: "notice", tone: "error", text: "Your cart couldn't be emptied. Please try again." },
        );
        if (cleared) self.dropOrderSummary();
      });
    }

    if (action.type === "remove_from_cart") {
      if (!/^\d+$/.test(String(action.variantId))) return Promise.resolve();
      return this.removeVariant(String(action.variantId)).then(function (removed) {
        self.pushEntry(
          removed
            ? { role: "notice", text: "Removed from your cart." }
            : { role: "notice", tone: "error", text: "That item isn't in your cart." },
        );
        // A summary on screen would now be wrong: show the cart as it is.
        if (removed && self.messagesEl.querySelector(".sa-order:not(.sa-order-form)")) {
          return self.showOrderSummary();
        }
        return null;
      });
    }

    if (action.type !== "add_to_cart") return Promise.resolve();
    if (!/^\d+$/.test(String(action.variantId))) return Promise.resolve();
    var quantity = Math.max(1, Math.min(MAX_ITEM_QUANTITY, parseInt(action.quantity, 10) || 1));

    return this.addToCart(action.variantId, quantity).then(function (result) {
      self.pushEntry(
        result.ok
          ? {
              role: "notice",
              text: "Added to your cart.",
              link: { label: "View cart", href: self.config.cartUrl },
            }
          : { role: "notice", tone: "error", text: result.message },
      );
    });
  };

  /** Reads the storefront cart. Resolves with null when it cannot be read. */
  Widget.prototype.fetchCart = function () {
    var self = this;
    var asked = now();
    this.cartAskedAt = asked;
    return window
      .fetch(this.config.cartUrl + ".js", {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "same-origin",
      })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (cart) {
        var read = cart && Array.isArray(cart.items) ? cart : null;
        if (read) self.noteCart(read, asked);
        return read;
      })
      .catch(function () {
        return null;
      });
  };

  /** Puts a number on the cart icon; none when the cart is empty. */
  Widget.prototype.setCartCount = function (count) {
    this.cartCount = count;
    this.cartCountEl.hidden = count < 1;
    this.cartCountEl.textContent = count > MAX_CART_COUNT ? MAX_CART_COUNT + "+" : String(count);
    this.cartButton.setAttribute(
      "aria-label",
      "Your cart: " + (count < 1 ? "empty" : count === 1 ? "1 item" : count + " items"),
    );
  };

  /**
   * Takes the cart icon's number from a cart Shopify has just given, read at
   * `asOf` on the page's clock. An answer older than the one already shown is
   * left alone: a slow read must not undo a change that came after it.
   */
  Widget.prototype.noteCart = function (cart, asOf) {
    if (asOf < this.cartSeenAt) return;
    this.cartSeenAt = asOf;
    this.cart = cart;
    this.setCartCount(cartItemCount(cart));
  };

  /** Asks the cart how many items it holds, for the cart icon. */
  Widget.prototype.refreshCartCount = function () {
    // Reading the cart is what sets the number: see fetchCart.
    return this.fetchCart();
  };

  /** The same, and a cart shown in the chat is drawn again if it has changed. */
  Widget.prototype.refreshCart = function () {
    var self = this;
    return this.loadCart().then(function (cart) {
      self.followCart(cart);
    });
  };

  /**
   * Reads the cart for the cart icon. Presses, and pointing at the icon
   * before a press, share one read instead of each making their own.
   */
  Widget.prototype.loadCart = function () {
    var self = this;
    if (!this.cartLoading) {
      var read = this.fetchCart().then(function (cart) {
        if (self.cartLoading === read) self.cartLoading = null;
        return cart;
      });
      this.cartLoading = read;
    }
    return this.cartLoading;
  };

  /**
   * The cart as last read, when nothing is known to have changed it since.
   * Null when it has to be read first.
   */
  Widget.prototype.knownCart = function () {
    return this.cart && this.cartSeenAt >= this.cartChangedAt ? this.cart : null;
  };

  /** The last thing in the chat, when it is the cart: its summary, or the line saying it is empty. */
  Widget.prototype.shownCart = function () {
    var last = this.state.messages[this.state.messages.length - 1];
    if (!last) return null;
    if (last.role === "order") return last;
    return last.role === "notice" && last.text === EMPTY_CART_TEXT ? last : null;
  };

  /**
   * Takes the cart off the screen and out of the saved chat, where it is the
   * last thing there. Changes still on their way to the cart are not undone.
   */
  Widget.prototype.closeCart = function () {
    var shown = this.shownCart();
    if (!shown) return;
    this.state.messages.pop();
    this.saveState();
    var drawn = this.messagesEl.querySelectorAll(
      shown.role === "order" ? ".sa-order:not(.sa-order-form)" : ".sa-notice",
    );
    for (var i = drawn.length - 1; i >= 0; i -= 1) {
      if (shown.role === "order") {
        drawn[i].parentNode.removeChild(drawn[i]);
      } else if (drawn[i].firstChild && drawn[i].firstChild.textContent === EMPTY_CART_TEXT) {
        drawn[i].parentNode.removeChild(drawn[i]);
        break;
      }
    }
  };

  /**
   * Draws the cart shown in the chat again when the cart no longer holds
   * what it says: the theme changed it, or it was shown from an earlier
   * read. Left alone while the shopper is changing it there themselves, and
   * once anything has been said after it.
   */
  Widget.prototype.followCart = function (cart) {
    // Not the newest answer: a change made since has been drawn already.
    if (!cart || this.cart !== cart || this.pending) return undefined;
    if (Object.keys(this.cartQueue).length || Object.keys(this.cartRemoving).length) return undefined;
    var shown = this.shownCart();
    if (!shown) return undefined;
    if (shown.role === "order" ? showsCart(shown, cart) : !cart.items.length) return undefined;
    if (shown.role !== "order") this.closeCart();
    return this.showOrderSummary(undefined, cart);
  };

  /** Shows on the cart icon, and in the chat, that the cart is being read. */
  Widget.prototype.setCartBusy = function (busy) {
    this.cartButton.classList.toggle("sa-busy", busy);
    if (busy) this.cartButton.setAttribute("aria-busy", "true");
    else this.cartButton.removeAttribute("aria-busy");
    if (this.cartBusyEl && this.cartBusyEl.parentNode) {
      this.cartBusyEl.parentNode.removeChild(this.cartBusyEl);
    }
    this.cartBusyEl = null;
    if (!busy) return;
    var row = el("div", "sa-row sa-row-assistant sa-cart-loading");
    var bubble = el("div", "sa-bubble sa-typing");
    bubble.setAttribute("role", "status");
    bubble.setAttribute("aria-label", "Loading your cart");
    for (var i = 0; i < 3; i += 1) bubble.appendChild(el("span", "sa-dot"));
    row.appendChild(bubble);
    this.messagesEl.appendChild(row);
    this.cartBusyEl = row;
    this.scrollToEnd();
  };

  /**
   * Keeps the cart icon's number right when something else on the page
   * changes the cart: the theme's own "Add to cart", its cart drawer. The
   * browser's record of the page's requests says when the cart was changed,
   * so nothing of the theme's is touched or wrapped.
   */
  Widget.prototype.watchCart = function () {
    var self = this;
    // A page the browser kept and shows again (the back button) is as it was.
    window.addEventListener("pageshow", function (event) {
      if (event.persisted) self.refreshCartCount();
    });
    if (typeof window.PerformanceObserver !== "function") return;
    try {
      var timer = null;
      new window.PerformanceObserver(function (list) {
        var changed = false;
        list.getEntries().forEach(function (entry) {
          if (!CART_CHANGE_URL.test(String(entry.name))) return;
          changed = true;
          self.cartChangedAt = Math.max(self.cartChangedAt, Number(entry.responseEnd) || 0);
        });
        if (!changed) return;
        window.clearTimeout(timer);
        timer = window.setTimeout(function () {
          // The widget's own changes have set the number already.
          if (self.cartChangedAt > self.cartSeenAt) self.refreshCart();
        }, CART_WATCH_DELAY_MS);
      }).observe({ type: "resource" });
    } catch (error) {
      // No record of requests here: the number is read when the chat is opened.
    }
  };

  /**
   * The cart icon was pressed. Shows what is in the cart, with the way to the
   * checkout, or says it is empty; pressed again, puts it away.
   *
   * The cart is shown at once from what the widget last read of it, and then
   * checked against the cart itself. Only when nothing has been read yet, or
   * something has changed the cart since, does the shopper wait for the
   * read, and is shown that they are waiting.
   *
   * Not while a reply is on its way, which may be about to show the cart.
   */
  Widget.prototype.showCart = function () {
    var self = this;
    if (this.pending) return Promise.resolve();
    var press = (this.cartPress += 1);
    // Pressed again while it was being read: never mind.
    if (this.cartBusyEl) {
      this.setCartBusy(false);
      return Promise.resolve();
    }
    if (this.shownCart()) {
      this.closeCart();
      return Promise.resolve();
    }

    var known = this.knownCart();
    if (known) {
      return this.showOrderSummary(undefined, known).then(function () {
        return self.loadCart().then(function (cart) {
          if (press === self.cartPress) return self.followCart(cart);
          return undefined;
        });
      });
    }

    this.setCartBusy(true);
    return this.loadCart().then(function (cart) {
      if (press !== self.cartPress) return undefined;
      self.setCartBusy(false);
      // A message sent meanwhile has the chat now.
      if (self.pending) return undefined;
      // A change that came back while this was being read is newer than it.
      return self.showOrderSummary(undefined, self.knownCart() || cart || undefined);
    });
  };

  /**
   * Makes sure the cart holds at least the quantity asked for of each item.
   * Only what is missing is added, so an order that is repeated, or that
   * names something the shopper already added, never doubles up. With
   * `exact`, a line holding more than was asked for comes down to it.
   */
  Widget.prototype.ensureInCart = function (items, exact) {
    var self = this;
    return this.fetchCart().then(function (cart) {
      var inCart = {};
      var keys = {};
      (cart ? cart.items : []).forEach(function (line) {
        var id = String(line.variant_id);
        inCart[id] = (inCart[id] || 0) + (parseInt(line.quantity, 10) || 0);
        (keys[id] = keys[id] || []).push(line.key);
      });

      var missing = [];
      var lower = [];
      items.forEach(function (item) {
        var have = inCart[item.variantId] || 0;
        if (have < item.quantity) {
          missing.push({ id: Number(item.variantId), quantity: item.quantity - have });
        } else if (
          exact &&
          have > item.quantity &&
          keys[item.variantId].length === 1 &&
          typeof keys[item.variantId][0] === "string"
        ) {
          lower.push({ key: keys[item.variantId][0], quantity: item.quantity });
        }
      });
      return Promise.resolve(missing.length ? self.addItems(missing) : { ok: true }).then(
        function (result) {
          if (!result.ok) return result;
          // One after another: each change answers with the whole cart.
          return lower
            .reduce(function (chain, change) {
              return chain.then(function () {
                return self.changeCartLine(change.key, change.quantity);
              });
            }, Promise.resolve())
            .then(function () {
              return { ok: true };
            });
        },
      );
    });
  };

  /**
   * Shows what is in the cart with the buttons to order it, or says it is
   * empty. `picked` lists the variants just asked for: they are ticked for
   * the order and the rest of the cart is listed unticked.
   */
  Widget.prototype.showOrderSummary = function (picked, known) {
    var self = this;
    // A change to the cart answers with the cart: no need to ask for it again.
    return (known ? Promise.resolve(known) : this.fetchCart()).then(function (cart) {
      if (!cart) {
        // The cart could not be read. The checkout link itself still works.
        self.pushEntry({
          role: "notice",
          text: "Ready when you are.",
          link: { label: "Go to checkout", href: self.config.checkoutUrl },
        });
        return;
      }
      // What was ticked in the summary on screen stays ticked in the new one.
      var before = null;
      self.state.messages.forEach(function (message) {
        if (message.role !== "order" || !Array.isArray(message.lines)) return;
        before = {};
        message.lines.forEach(function (line) {
          if (line && line.key) before[line.key] = line.on !== false;
        });
      });
      var chosen = null;
      if (Array.isArray(picked)) {
        chosen = {};
        picked.forEach(function (variantId) {
          chosen[String(variantId)] = true;
        });
      }
      // One summary at a time: an older one would show a cart that has changed.
      self.dropOrderSummary();

      // A line the shopper has removed stays gone while the cart is being told.
      var waitingToGo = Object.keys(self.cartRemoving).length > 0;
      if (waitingToGo) {
        cart = {
          currency: cart.currency,
          items: cart.items.filter(function (item) {
            return !self.cartRemoving[item.key];
          }),
          total_price: cart.items.reduce(function (sum, item) {
            var amount = item.final_line_price !== undefined ? item.final_line_price : item.line_price;
            return self.cartRemoving[item.key] ? sum : sum + (Number(amount) || 0);
          }, 0),
        };
      }
      if (!cart.items.length) {
        // Said already, when the last line was removed.
        if (!waitingToGo) self.pushEntry({ role: "notice", text: EMPTY_CART_TEXT });
        return;
      }
      var summary = orderSummary(cart, chosen, before);
      // A quantity the shopper has just set, and the cart has not heard yet,
      // is what they see: it is on its way.
      summary.lines.forEach(function (line) {
        var job = self.cartQueue[line.key];
        if (!job || job.target === line.quantity) return;
        if (typeof line.total === "number") {
          var each = line.total / line.quantity;
          if (typeof summary.subtotal === "number") summary.subtotal += each * (job.target - line.quantity);
          line.total = each * job.target;
        }
        line.quantity = job.target;
      });
      self.pushEntry(summary);
    });
  };

  /** True while an order summary is in the chat. */
  Widget.prototype.hasOrderSummary = function () {
    return this.state.messages.some(function (message) {
      return message.role === "order";
    });
  };

  /**
   * The cart lines ticked for the order, by line key. Null when the order is
   * the whole cart: nothing is unticked, or there is nothing to tick.
   */
  Widget.prototype.tickedLines = function () {
    var ticked = null;
    this.state.messages.forEach(function (message) {
      if (message.role !== "order" || !Array.isArray(message.lines)) return;
      var keys = {};
      var some = false;
      message.lines.forEach(function (line) {
        if (!line || !line.key) return;
        if (line.on === false) some = true;
        else keys[line.key] = true;
      });
      ticked = some ? keys : null;
    });
    return ticked;
  };

  /**
   * Takes the order summary off the screen and out of the saved chat: it
   * describes a cart that has changed. An open address form goes with it.
   */
  Widget.prototype.dropOrderSummary = function () {
    this.closeOrderForm();
    this.state.messages = this.state.messages.filter(function (message) {
      return message.role !== "order";
    });
    this.saveState();
    var stale = this.messagesEl.querySelectorAll(".sa-order");
    for (var i = 0; i < stale.length; i += 1) stale[i].parentNode.removeChild(stale[i]);
  };

  /**
   * Sets one cart line's quantity; none given takes the line out. Resolves
   * with the cart as Shopify now has it, or with `refused` when Shopify said
   * no to the change itself (there is not that much in stock, for one).
   */
  Widget.prototype.changeCartLine = function (key, quantity) {
    var self = this;
    return window
      .fetch(this.config.cartUrl + "/change.js", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ id: key, quantity: quantity > 0 ? quantity : 0 }),
      })
      .then(function (response) {
        if (!response.ok) return { cart: null, refused: response.status === 422 };
        return response.json().then(function (cart) {
          var read = cart && Array.isArray(cart.items) ? cart : null;
          if (read) {
            self.noteCart(read, now());
            document.dispatchEvent(new CustomEvent("shopi-assist:cart-updated", { detail: read }));
          }
          return { cart: read, refused: false };
        });
      })
      .catch(function () {
        return { cart: null, refused: false };
      });
  };

  /**
   * Takes one line out of the storefront cart. The summary has already been
   * drawn without it, so this only tells the cart, one removal after
   * another, and puts the line back with a note if the cart will not let go
   * of it. `wasLast` means the summary already says the cart is empty.
   */
  Widget.prototype.removeFromCart = function (key, wasLast) {
    var self = this;
    delete this.cartQueue[key];
    this.cartRemoving[key] = true;
    this.cartWork = this.cartWork.then(function () {
      return self.changeCartLine(key).then(function (result) {
        delete self.cartRemoving[key];
        if (result.cart) {
          // Nothing new to show: the summary was right already.
          if (wasLast && !result.cart.items.length) return undefined;
          // Put away by the shopper meanwhile: it stays away.
          if (!wasLast && !self.hasOrderSummary()) return undefined;
          return self.showOrderSummary(undefined, result.cart);
        }
        // Still in the cart. Take back "your cart is empty" if that was said.
        self.state.messages = self.state.messages.filter(function (message) {
          return !(message.role === "notice" && message.text === EMPTY_CART_TEXT);
        });
        self.renderAll();
        return self.showOrderSummary().then(function () {
          self.pushEntry({
            role: "notice",
            tone: "error",
            text: "That item couldn't be removed. Your order is as shown above.",
          });
        });
      });
    });
    return this.cartWork;
  };

  /**
   * Notes the quantity the shopper wants for a line and tells the cart a
   * moment later. Presses that follow quickly replace the quantity instead of
   * each making a request, so tapping + four times is one change to the cart.
   */
  Widget.prototype.queueCartQuantity = function (key, quantity) {
    var self = this;
    var job = this.cartQueue[key] || (this.cartQueue[key] = { target: quantity, timer: null, sending: false });
    job.target = quantity;
    window.clearTimeout(job.timer);
    job.timer = window.setTimeout(function () {
      self.sendCartQuantity(key);
    }, CART_CHANGE_DELAY_MS);
  };

  /**
   * Tells the cart the quantity waiting for a line, then shows the cart's
   * answer. When Shopify refuses because it does not have that many, the
   * most it does have is found by asking for one fewer until it agrees, and
   * remembered, so + stops there without asking again.
   */
  Widget.prototype.sendCartQuantity = function (key) {
    var self = this;
    var job = this.cartQueue[key];
    // One at a time for a line: the request on its way looks again when it is back.
    if (!job || job.sending) return Promise.resolve();
    var sent = job.target;
    job.sending = true;
    return this.changeCartLine(key, sent).then(function (result) {
      job.sending = false;
      if (self.cartQueue[key] !== job) return undefined;
      // Pressed again meanwhile: that quantity is the one that counts.
      if (job.target !== sent) return self.sendCartQuantity(key);

      if (result.cart) {
        delete self.cartQueue[key];
        // One more than this was refused a moment ago: this is all there is.
        if (job.refused === sent + 1) self.cartLimits[key] = sent;
        // Put away by the shopper meanwhile: the cart was told, and that is all.
        if (!self.hasOrderSummary()) return undefined;
        return self.showOrderSummary(undefined, result.cart);
      }

      // Not set. See what the cart holds, to tell too many from anything else.
      return self.fetchCart().then(function (cart) {
        if (self.cartQueue[key] !== job) return undefined;
        var line = (cart ? cart.items : []).filter(function (item) {
          return item.key === key;
        })[0];
        var held = line ? Number(line.quantity) : 0;
        var tooMany = result.refused && held > 0 && sent > held;
        if (tooMany && sent - 1 > held && job.target === sent) {
          // Somewhere between what the cart holds and what was asked for.
          job.refused = sent;
          job.target = sent - 1;
          return self.sendCartQuantity(key);
        }
        delete self.cartQueue[key];
        if (tooMany) self.cartLimits[key] = held;
        return self.showOrderSummary(undefined, cart || undefined).then(function () {
          if (tooMany) return;
          self.pushEntry({
            role: "notice",
            tone: "error",
            text: "That quantity couldn't be set. Your order is as shown above.",
          });
        });
      });
    });
  };

  /** Takes every line with this variant out of the cart. Resolves false when there is none. */
  Widget.prototype.removeVariant = function (variantId) {
    var self = this;
    return this.fetchCart().then(function (cart) {
      var keys = (cart ? cart.items : [])
        .filter(function (line) {
          return String(line.variant_id) === variantId && typeof line.key === "string";
        })
        .map(function (line) {
          return line.key;
        });
      // One after another: each change gives the remaining lines new positions.
      return keys.reduce(function (chain, key) {
        return chain.then(function (removed) {
          return self.changeCartLine(key).then(function (result) {
            return removed || Boolean(result.cart);
          });
        });
      }, Promise.resolve(false));
    });
  };

  /** Adds one variant to the storefront cart. */
  Widget.prototype.addToCart = function (variantId, quantity) {
    return this.addItems([{ id: Number(variantId), quantity: quantity }]);
  };

  /** Adds items to the storefront cart through Shopify's Ajax Cart API. */
  Widget.prototype.addItems = function (items) {
    var self = this;
    return window
      .fetch(this.config.cartAddUrl + ".js", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ items: items }),
      })
      .then(function (response) {
        return response
          .json()
          .catch(function () {
            return null;
          })
          .then(function (body) {
            if (response.ok) {
              // Lets themes that listen for cart changes refresh their cart icon.
              document.dispatchEvent(new CustomEvent("shopi-assist:cart-updated", { detail: body }));
              // Shopify answers with what was added, not with the cart, so
              // the cart is asked for the number on the widget's own cart
              // icon; unless the order summary, drawn next, asks it anyway.
              var added = now();
              // Until then, what was read of the cart before is out of date.
              self.cartChangedAt = Math.max(self.cartChangedAt, added);
              window.setTimeout(function () {
                if (self.cartAskedAt < added) self.refreshCartCount();
              }, 0);
              return { ok: true };
            }
            return {
              ok: false,
              message:
                (body && (body.description || body.message)) ||
                "That item couldn't be added to your cart.",
            };
          });
      })
      .catch(function () {
        return { ok: false, message: "That item couldn't be added to your cart." };
      });
  };

  // ------------------------------------------------------- the address form

  // How the browser should treat each field of the address form. Which of
  // them an address gets, in what order and under what names, comes from the
  // app: it follows the country's address format and the store's settings.
  var FIELD_KINDS = {
    firstName: { autocomplete: "given-name" },
    lastName: { autocomplete: "family-name" },
    company: { autocomplete: "organization" },
    address1: { autocomplete: "address-line1" },
    address2: { autocomplete: "address-line2" },
    city: { autocomplete: "address-level2" },
    // A list where Shopify knows the country's states, free text elsewhere.
    province: { autocomplete: "address-level1" },
    zip: { autocomplete: "postal-code" },
    phone: { autocomplete: "tel", type: "tel" },
  };
  // The form for a country the app sent no layout for. The app still checks
  // what is sent against that country's rules.
  var DEFAULT_LAYOUT = [
    [
      { name: "firstName", label: "First name (optional)", required: false },
      { name: "lastName", label: "Last name", required: true },
    ],
    [{ name: "address1", label: "Address", required: true }],
    [{ name: "address2", label: "Apartment, suite, etc. (optional)", required: false }],
    [
      { name: "city", label: "City", required: true },
      { name: "province", label: "State / province", required: false },
      { name: "zip", label: "Postal code", required: false },
    ],
    [{ name: "phone", label: "Phone", required: true }],
  ];

  /** A layout as the app sent it, kept only if it is well formed. */
  function cleanLayout(rows) {
    if (!Array.isArray(rows)) return null;
    var seen = {};
    var layout = [];
    rows.slice(0, 12).forEach(function (row) {
      var fields = (Array.isArray(row) ? row : []).filter(function (entry) {
        if (
          !entry ||
          !Object.prototype.hasOwnProperty.call(FIELD_KINDS, entry.name) ||
          seen[entry.name]
        ) {
          return false;
        }
        if (typeof entry.label !== "string" || !entry.label) return false;
        seen[entry.name] = true;
        return true;
      });
      if (fields.length) {
        layout.push(
          fields.map(function (entry) {
            return { name: entry.name, label: entry.label.slice(0, 80), required: entry.required === true };
          }),
        );
      }
    });
    return layout.length ? layout : null;
  }
  // Made-up people at real, well-known addresses, offered only on development
  // stores. The phone numbers are from ranges reserved for fiction.
  var TEST_DETAILS = {
    US: { address1: "742 Evergreen Terrace", city: "Springfield", province: "IL", provinceName: "Illinois", zip: "62704", phone: "+1 202 555 0143" },
    CA: { address1: "151 O'Connor Street", city: "Ottawa", province: "ON", provinceName: "Ontario", zip: "K2P 2L8", phone: "+1 613 555 0143" },
    GB: { address1: "221B Baker Street", city: "London", province: "", provinceName: "England", zip: "NW1 6XE", phone: "+44 20 7946 0143" },
    AU: { address1: "42 Wallaby Way", city: "Sydney", province: "NSW", provinceName: "New South Wales", zip: "2000", phone: "+61 2 5550 0143" },
    PK: { address1: "12 Mall Road", city: "Lahore", province: "Punjab", provinceName: "Punjab", zip: "54000", phone: "+92 300 5550143" },
    IN: { address1: "12 MG Road", city: "Bengaluru", province: "KA", provinceName: "Karnataka", zip: "560001", phone: "+91 80 5550 0143" },
    AE: { address1: "12 Sheikh Zayed Road", city: "Dubai", province: "DU", provinceName: "Dubai", zip: "", phone: "+971 4 555 0143" },
  };

  /** "Côte d'Ivoire" and "cote divoire" are the same country. */
  function regionKey(name) {
    var text = String(name || "").toLowerCase();
    if (text.normalize) text = text.normalize("NFD").replace(/[̀-ͯ]/g, "");
    return text.replace(/[^a-z0-9]/g, "");
  }

  /**
   * The states or provinces of each country the store ships to. They come
   * from the list Shopify renders for theme address forms, which the Liquid
   * block puts on the page in a hidden <select>. That list is keyed by
   * country name, so it is indexed here by every name it gives. Empty when
   * the list is not on the page; the form then asks for the state as text.
   */
  function readRegions() {
    var regions = {};
    var source = document.getElementById("shopi-assist-regions");
    var options = source ? source.querySelectorAll("option") : [];
    for (var i = 0; i < options.length; i += 1) {
      var pairs = [];
      try {
        pairs = JSON.parse(options[i].getAttribute("data-provinces") || "[]");
      } catch (error) {
        pairs = [];
      }
      var list = (Array.isArray(pairs) ? pairs : [])
        .filter(function (pair) {
          return Array.isArray(pair) && typeof pair[0] === "string" && pair[0];
        })
        .slice(0, 300)
        .map(function (pair) {
          return { value: pair[0].slice(0, 60), label: String(pair[1] || pair[0]).slice(0, 60) };
        });
      if (!list.length) continue;
      regions[regionKey(options[i].value)] = list;
      regions[regionKey(options[i].textContent)] = list;
    }
    return regions;
  }

  /** The states of one country, or none when it has none or they are unknown. */
  function provincesOf(regions, country) {
    if (!country) return [];
    var names = [country.code, country.name];
    try {
      names.push(new Intl.DisplayNames(["en"], { type: "region" }).of(country.code));
    } catch (error) {
      // Older browsers: the names above are tried on their own.
    }
    for (var i = 0; i < names.length; i += 1) {
      var found = regions[regionKey(names[i])];
      if (found) return found;
    }
    return [];
  }

  /** Sends one step of an order to the app. Never rejects. */
  Widget.prototype.postOrder = function (payload) {
    return window
      .fetch(this.config.orderEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(payload),
      })
      .then(function (response) {
        return response
          .json()
          .catch(function () {
            return null;
          })
          .then(function (body) {
            return { ok: response.ok && body && body.ok === true, body: body || {} };
          });
      })
      .catch(function () {
        return { ok: false, body: {} };
      });
  };

  /** The countries the store sells to, each with its address form, as the app has them. */
  Widget.prototype.loadCountries = function () {
    var fallback = /^[A-Za-z]{2}$/.test(this.config.country)
      ? [{ code: this.config.country.toUpperCase(), name: this.config.country.toUpperCase() }]
      : [];
    var url =
      this.config.orderEndpoint + "?language=" + encodeURIComponent((this.config.locale || "").slice(0, 2));
    return window
      .fetch(url, { method: "GET", headers: { Accept: "application/json" }, credentials: "same-origin" })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (body) {
        var forms = body && Array.isArray(body.forms) ? body.forms : [];
        var countries = (body && Array.isArray(body.countries) ? body.countries : [])
          .filter(function (country) {
            return country && /^[A-Z]{2}$/.test(country.code) && typeof country.name === "string";
          })
          .map(function (country) {
            return { code: country.code, name: country.name, layout: cleanLayout(forms[country.form]) };
          });
        return countries.length ? countries : fallback;
      })
      .catch(function () {
        return fallback;
      });
  };

  Widget.prototype.closeOrderForm = function () {
    var state = this.orderForm;
    this.orderForm = null;
    if (state && state.el.parentNode) state.el.parentNode.removeChild(state.el);
  };

  /** Shows a message at the foot of the form; errors are announced. */
  Widget.prototype.setOrderStatus = function (text, isError) {
    var status = this.orderForm && this.orderForm.statusEl;
    if (!status) return;
    status.textContent = text || "";
    status.hidden = !text;
    status.className = "sa-order-status" + (isError ? " sa-order-status-error" : "");
    if (isError) status.setAttribute("role", "alert");
    else status.removeAttribute("role");
  };

  Widget.prototype.setOrderBusy = function (busy) {
    var state = this.orderForm;
    if (!state) return;
    state.busy = busy;
    var controls = state.el.querySelectorAll("button, input, select");
    for (var i = 0; i < controls.length; i += 1) controls[i].disabled = busy;
  };

  /** Draws the address form: who the order goes to and where. */
  Widget.prototype.renderOrderDetails = function () {
    var self = this;
    var state = this.orderForm;
    var form = state.el;
    form.textContent = "";
    state.inputs = {};
    var deliveryTitle = "New delivery address";

    if (!state.countries.length) {
      form.appendChild(el("h3", "sa-order-title", deliveryTitle));
      form.appendChild(
        el(
          "p",
          "sa-order-status sa-order-status-error",
          "The address can't be changed here right now. Please contact the store.",
        ),
      );
      return;
    }

    var country =
      state.countries.filter(function (entry) {
        return entry.code === state.values.countryCode;
      })[0] || state.countries[0];
    state.values.countryCode = country.code;
    var provinces = provincesOf(state.regions, country);
    var layout = country.layout || DEFAULT_LAYOUT;
    // What was typed into a field this country's form does not have is dropped.
    var shown = {};
    layout.forEach(function (row) {
      row.forEach(function (entry) {
        shown[entry.name] = true;
      });
    });
    Object.keys(FIELD_KINDS).forEach(function (name) {
      if (!shown[name]) delete state.values[name];
    });

    /** Keeps what has been typed, so the form can be drawn again. */
    var keepValues = function () {
      Object.keys(state.inputs).forEach(function (name) {
        state.values[name] = state.inputs[name].value.trim();
      });
    };

    if (this.testMode) {
      var fillTest = el("button", "sa-order-test", "Fill test details");
      fillTest.type = "button";
      fillTest.title = "Shown on development stores only";
      fillTest.addEventListener("click", function () {
        keepValues();
        var sample = TEST_DETAILS[state.values.countryCode] || {
          address1: "1 Test Street",
          city: "Test City",
          province: "",
          provinceName: "",
          zip: "",
          phone: "+1 202 555 0143",
        };
        // In a list of states the sample's state is picked by name.
        var listed = provincesOf(
          state.regions,
          state.countries.filter(function (entry) {
            return entry.code === state.values.countryCode;
          })[0],
        ).filter(function (province) {
          return regionKey(province.label) === regionKey(sample.provinceName);
        })[0];
        state.values = {
          countryCode: state.values.countryCode,
          firstName: "Test",
          lastName: "Buyer",
          company: "Test Company",
          phone: sample.phone,
          address1: sample.address1,
          address2: "",
          city: sample.city,
          province: listed ? listed.value : sample.province,
          zip: sample.zip,
        };
        state.errors = {};
        self.renderOrderDetails();
      });
      form.appendChild(fillTest);
    }

    // Each part of the form has a heading and its fields in a two-column grid.
    var fields = null;
    var section = function (title) {
      form.appendChild(el("h3", "sa-order-title", title));
      fields = el("div", "sa-fields");
      form.appendChild(fields);
    };

    var addField = function (spec, control) {
      var wrap = el("div", spec.half ? "sa-field sa-field-half" : "sa-field");
      var id = "sa-order-" + spec.name;
      var label = el("label", null, spec.label);
      label.htmlFor = id;
      control.id = id;
      control.name = spec.name;
      if (spec.autocomplete) control.autocomplete = spec.autocomplete;
      if (spec.required) control.required = true;
      wrap.appendChild(label);
      wrap.appendChild(control);
      var message = state.errors[spec.name];
      if (message) {
        var error = el("p", "sa-field-error", message);
        error.id = id + "-error";
        control.setAttribute("aria-invalid", "true");
        control.setAttribute("aria-describedby", error.id);
        wrap.appendChild(error);
      }
      state.inputs[spec.name] = control;
      fields.appendChild(wrap);
      return wrap;
    };

    // No email is asked for: the store already has the order's.
    section(deliveryTitle);
    var countries = el("select");
    state.countries.forEach(function (entry) {
      var option = el("option", null, entry.name);
      option.value = entry.code;
      option.selected = entry.code === country.code;
      countries.appendChild(option);
    });
    // Another country has another form: draw it again for that one.
    countries.addEventListener("change", function () {
      keepValues();
      state.values.province = "";
      state.errors = {};
      self.renderOrderDetails();
      state.inputs.countryCode.focus();
    });
    // One country to deliver to needs no choice.
    addField(
      { name: "countryCode", label: "Country/region", autocomplete: "country" },
      countries,
    ).hidden = state.countries.length === 1;

    layout.forEach(function (row) {
      row.forEach(function (entry, position) {
        var kind = FIELD_KINDS[entry.name];
        var spec = {
          name: entry.name,
          label: entry.label,
          autocomplete: kind.autocomplete,
          required: entry.required,
          // Two to a row; in a row of three the first has a row to itself.
          half: row.length > 1 && !(row.length % 2 === 1 && position === 0),
        };

        if (entry.name === "province" && provinces.length) {
          var states = el("select");
          var prompt = el("option", null, "Select…");
          prompt.value = "";
          states.appendChild(prompt);
          var chosen = regionKey(state.values.province);
          provinces.forEach(function (province) {
            var option = el("option", null, province.label);
            option.value = province.value;
            option.selected =
              Boolean(chosen) &&
              (regionKey(province.value) === chosen || regionKey(province.label) === chosen);
            states.appendChild(option);
          });
          addField(spec, states);
          return;
        }

        var input = el("input");
        input.type = kind.type || "text";
        input.value = state.values[entry.name] || "";
        addField(spec, input);
      });
    });

    state.statusEl = el("p", "sa-order-status");
    state.statusEl.hidden = true;
    form.appendChild(state.statusEl);

    var actions = el("div", "sa-order-actions");
    var review = el("button", "sa-card-button sa-card-button-primary sa-order-checkout", "Save address");
    review.type = "submit";
    var cancel = el("button", "sa-card-button", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", function () {
      self.closeOrderForm();
    });
    actions.appendChild(review);
    actions.appendChild(cancel);
    form.appendChild(actions);

    form.onsubmit = function (event) {
      event.preventDefault();
      if (state.busy) return;
      keepValues();
      state.errors = {};
      self.saveAddress();
    };

    var firstInvalid = form.querySelector('[aria-invalid="true"]');
    (firstInvalid || state.inputs.firstName || state.inputs.lastName || state.inputs.countryCode).focus();
    this.scrollToEnd();
  };

  // ------------------------------------------- changes to an existing order

  var ORDER_ACTION_KINDS = { cancel: true, cancel_request: true, address: true, edit: true, return: true };

  /** Takes any confirmation card off the screen. Cards are never saved. */
  Widget.prototype.dropActionCards = function () {
    var cards = this.messagesEl.querySelectorAll(".sa-action");
    for (var i = 0; i < cards.length; i += 1) cards[i].parentNode.removeChild(cards[i]);
  };

  /**
   * A card asking the shopper to confirm a change to their own order: cancel
   * it, change its items, or send it somewhere else. The assistant only
   * proposes; nothing happens to the order until the button here is pressed,
   * and then it is the store's server, not this page, that decides.
   */
  Widget.prototype.showOrderAction = function (action) {
    var self = this;
    if (
      !ORDER_ACTION_KINDS[action.kind] ||
      typeof action.token !== "string" ||
      typeof action.title !== "string"
    ) {
      return;
    }
    if (action.kind === "return") {
      this.showReturnForm(action);
      return;
    }
    // One at a time: an older card may describe an order that has since changed.
    this.dropActionCards();
    this.closeOrderForm();

    var card = el("section", "sa-action");
    card.setAttribute("aria-label", action.title.slice(0, 200));
    card.appendChild(el("h3", "sa-order-title", action.title.slice(0, 200)));

    var lines = (Array.isArray(action.lines) ? action.lines : []).filter(function (line) {
      return typeof line === "string";
    });
    if (lines.length) {
      var list = el("ul", "sa-order-lines");
      lines.slice(0, 20).forEach(function (line) {
        list.appendChild(el("li", "sa-order-line", line.slice(0, 200)));
      });
      card.appendChild(list);
    }
    if (typeof action.note === "string" && action.note) {
      card.appendChild(el("p", "sa-order-note", action.note.slice(0, 300)));
    }

    var status = el("p", "sa-order-status");
    status.hidden = true;
    card.appendChild(status);
    var say = function (text, isError) {
      status.textContent = text;
      status.hidden = !text;
      status.className = "sa-order-status" + (isError ? " sa-order-status-error" : "");
      if (isError) status.setAttribute("role", "alert");
      else status.removeAttribute("role");
    };

    var actions = el("div", "sa-order-actions");
    var confirm = el(
      "button",
      "sa-card-button sa-order-checkout " +
        (action.kind === "cancel" ? "sa-card-button-danger" : "sa-card-button-primary"),
      typeof action.confirmLabel === "string" ? action.confirmLabel.slice(0, 40) : "Confirm",
    );
    confirm.type = "button";
    var dismiss = el("button", "sa-card-button", action.kind === "cancel" ? "Keep my order" : "Not now");
    dismiss.type = "button";
    dismiss.addEventListener("click", function () {
      if (self.orderForm && self.orderForm.card === card) self.closeOrderForm();
      if (card.parentNode) card.parentNode.removeChild(card);
    });

    confirm.addEventListener("click", function () {
      if (action.kind === "address") {
        self.openAddressForm(action, card);
        return;
      }
      confirm.disabled = true;
      dismiss.disabled = true;
      say("One moment…", false);
      self.postOrder({ step: action.kind, token: action.token }).then(function (result) {
        if (result.ok && typeof result.body.message === "string") {
          if (card.parentNode) card.parentNode.removeChild(card);
          self.pushEntry({ role: "notice", tone: "success", text: result.body.message });
          // Cancelled to be sent somewhere else: the same items go into the
          // cart and the order summary is shown, for the new address to be
          // given, and delivery priced, at the checkout.
          var again = result.body.reorder;
          if (again && cleanOrderItems(again.items).length) {
            if (typeof again.note === "string" && again.note) {
              self.pushEntry({ role: "notice", text: again.note.slice(0, 300) });
            }
            return self.runAction({ type: "order", items: again.items });
          }
          return undefined;
        }
        var error = result.body.error || {};
        say(
          typeof error.message === "string"
            ? error.message
            : "We couldn't reach the store. Check your connection and try again.",
          true,
        );
        dismiss.disabled = false;
        // An expired or refused request will not succeed on a second press.
        confirm.disabled = error.code === "invalid_request" || error.code === "unavailable";
      });
    });

    actions.appendChild(confirm);
    actions.appendChild(dismiss);
    card.appendChild(actions);
    this.messagesEl.appendChild(card);
    this.scrollToEnd();
  };

  /**
   * The return form. It lists what on the shopper's order can be returned,
   * and the request is theirs to make: they tick the items, set how many of
   * each, pick a reason and press the button. Only then is anything sent,
   * with the signed grant, to the app, which reads the order again and sends
   * the store the request. The assistant picks none of it.
   */
  Widget.prototype.showReturnForm = function (action) {
    var self = this;
    var items = (Array.isArray(action.items) ? action.items : [])
      .filter(function (item) {
        return (
          item &&
          /^\d{1,20}$/.test(String(item.id)) &&
          typeof item.title === "string" &&
          parseInt(item.quantity, 10) > 0
        );
      })
      .slice(0, 30)
      .map(function (item) {
        return {
          id: String(item.id),
          title: item.title.slice(0, 200),
          most: Math.min(99, parseInt(item.quantity, 10)),
          on: false,
          quantity: 1,
        };
      });
    var reasons = (Array.isArray(action.reasons) ? action.reasons : [])
      .filter(function (reason) {
        return reason && /^[a-z_]{1,30}$/.test(String(reason.value)) && typeof reason.label === "string";
      })
      .slice(0, 12);
    if (!items.length || !reasons.length) return;
    // Nothing to choose between: the one item is the one to return.
    if (items.length === 1) items[0].on = true;

    // One at a time: an older card may describe an order that has since changed.
    this.dropActionCards();
    this.closeOrderForm();

    var card = el("form", "sa-action sa-return");
    card.noValidate = true;
    card.setAttribute("aria-label", action.title.slice(0, 200));
    card.appendChild(el("h3", "sa-order-title", action.title.slice(0, 200)));
    card.appendChild(
      el("p", "sa-order-note", items.length > 1 ? "Tick what you want to return." : "This is what can be returned."),
    );

    var status = el("p", "sa-order-status");
    status.hidden = true;
    var say = function (text, isError) {
      status.textContent = text;
      status.hidden = !text;
      status.className = "sa-order-status" + (isError ? " sa-order-status-error" : "");
      if (isError) status.setAttribute("role", "alert");
      else status.removeAttribute("role");
    };

    var list = el("ul", "sa-order-lines");
    items.forEach(function (item) {
      var row = el("li", "sa-order-line");
      var pick = el("label", "sa-return-pick");
      var tick = el("input", "sa-order-pick");
      tick.type = "checkbox";
      tick.checked = item.on;
      pick.appendChild(tick);
      pick.appendChild(el("span", "sa-order-item", item.title));
      row.appendChild(pick);
      // How many of it there are to return, said before it is ticked.
      var available = el("span", "sa-order-quantity", item.most + " available");
      if (item.most > 1) row.appendChild(available);

      // How many of it, where there is more than one to return.
      var edit = el("div", "sa-order-edit");
      var stepper = el("div", "sa-stepper sa-stepper-small");
      var less = el("button", "sa-stepper-button", "\u2212");
      less.type = "button";
      less.setAttribute("aria-label", "One less: " + item.title);
      var count = el("span", "sa-stepper-count", "1");
      count.setAttribute("aria-label", "How many to return: " + item.title);
      var more = el("button", "sa-stepper-button", "+");
      more.type = "button";
      more.setAttribute("aria-label", "One more: " + item.title);
      stepper.appendChild(less);
      stepper.appendChild(count);
      stepper.appendChild(more);
      edit.appendChild(stepper);
      edit.appendChild(el("span", "sa-order-limit", "of " + item.most));
      row.appendChild(edit);

      var show = function () {
        edit.hidden = !item.on || item.most < 2;
        // Once ticked, the stepper beside it says the same ("2 of 3").
        available.hidden = item.on;
        count.textContent = String(item.quantity);
        less.disabled = item.quantity <= 1;
        more.disabled = item.quantity >= item.most;
      };
      tick.addEventListener("change", function () {
        item.on = tick.checked;
        say("", false);
        show();
      });
      less.addEventListener("click", function () {
        item.quantity = Math.max(1, item.quantity - 1);
        show();
        // The button just pressed may have gone grey: keep the keyboard on the stepper.
        (less.disabled ? more : less).focus();
      });
      more.addEventListener("click", function () {
        item.quantity = Math.min(item.most, item.quantity + 1);
        show();
        (more.disabled ? less : more).focus();
      });
      show();
      list.appendChild(row);
    });
    card.appendChild(list);

    var fields = el("div", "sa-fields");
    var reasonField = el("div", "sa-field");
    var reasonLabel = el("label", null, "Reason for the return");
    var reason = el("select");
    reason.id = "sa-return-reason";
    reasonLabel.setAttribute("for", reason.id);
    var blank = el("option", null, "Choose a reason\u2026");
    blank.value = "";
    reason.appendChild(blank);
    reasons.forEach(function (entry) {
      var option = el("option", null, entry.label.slice(0, 60));
      option.value = String(entry.value);
      reason.appendChild(option);
    });
    reasonField.appendChild(reasonLabel);
    reasonField.appendChild(reason);
    fields.appendChild(reasonField);

    // Their own words: asked for only when no listed reason fits.
    var noteField = el("div", "sa-field");
    var noteLabel = el("label", null, "Tell us more");
    var note = el("input");
    note.type = "text";
    note.id = "sa-return-note";
    note.maxLength = 300;
    note.setAttribute("autocomplete", "off");
    noteLabel.setAttribute("for", note.id);
    noteField.appendChild(noteLabel);
    noteField.appendChild(note);
    noteField.hidden = true;
    fields.appendChild(noteField);
    reason.addEventListener("change", function () {
      noteField.hidden = reason.value !== "other";
      say("", false);
      if (!noteField.hidden) note.focus();
    });
    card.appendChild(fields);

    if (typeof action.note === "string" && action.note) {
      card.appendChild(el("p", "sa-order-note", action.note.slice(0, 300)));
    }
    card.appendChild(status);

    var actions = el("div", "sa-order-actions");
    var send = el(
      "button",
      "sa-card-button sa-order-checkout sa-card-button-primary",
      typeof action.confirmLabel === "string" ? action.confirmLabel.slice(0, 40) : "Request return",
    );
    send.type = "submit";
    var dismiss = el("button", "sa-card-button", "Not now");
    dismiss.type = "button";
    dismiss.addEventListener("click", function () {
      if (card.parentNode) card.parentNode.removeChild(card);
    });
    actions.appendChild(send);
    actions.appendChild(dismiss);
    card.appendChild(actions);

    card.addEventListener("submit", function (event) {
      event.preventDefault();
      if (send.disabled) return;
      var wanted = items
        .filter(function (item) {
          return item.on;
        })
        .map(function (item) {
          return { id: item.id, quantity: item.quantity };
        });
      var words = note.value.trim();
      // Said in words, where the shopper is looking, instead of a greyed button.
      if (!wanted.length) return say("Tick at least one item to return.", true);
      if (!reason.value) {
        say("Choose a reason for the return.", true);
        return reason.focus();
      }
      if (reason.value === "other" && words.length < 3) {
        say("Tell us the reason in a few words.", true);
        return note.focus();
      }

      send.disabled = true;
      dismiss.disabled = true;
      say("One moment\u2026", false);
      var payload = { step: "return", token: action.token, items: wanted, reason: reason.value };
      if (reason.value === "other") payload.note = words;
      return self.postOrder(payload).then(function (result) {
        if (result.ok && typeof result.body.message === "string") {
          if (card.parentNode) card.parentNode.removeChild(card);
          self.pushEntry({ role: "notice", tone: "success", text: result.body.message });
          return;
        }
        var error = result.body.error || {};
        say(
          typeof error.message === "string"
            ? error.message
            : "We couldn't reach the store. Check your connection and try again.",
          true,
        );
        dismiss.disabled = false;
        // An expired form, or one whose order has changed, will not go through on a second press.
        send.disabled = error.code === "invalid_request" || error.code === "unavailable";
      });
    });

    this.messagesEl.appendChild(card);
    this.scrollToEnd();
    var first = card.querySelector("input, select");
    if (first && this.isOpen()) first.focus();
  };

  /** Opens the address form for an order whose delivery address may change. */
  Widget.prototype.openAddressForm = function (action, card) {
    var self = this;
    if (this.orderForm && this.orderForm.card === card) {
      var first = this.orderForm.el.querySelector("input, select");
      if (first) first.focus();
      return Promise.resolve();
    }
    this.closeOrderForm();

    var form = el("form", "sa-order sa-order-form");
    form.noValidate = true;
    form.setAttribute("aria-label", "New delivery address");
    var locked = /^[A-Z]{2}$/.test(action.countryCode || "") ? action.countryCode : "";
    var state = {
      el: form,
      token: action.token,
      card: card,
      values: { countryCode: locked },
      inputs: {},
      errors: {},
      busy: false,
      regions: readRegions(),
    };
    this.orderForm = state;
    this.messagesEl.appendChild(form);

    return this.loadCountries().then(function (countries) {
      if (self.orderForm !== state) return;
      // The address may change, the country may not: offer only that one.
      var same = countries.filter(function (country) {
        return country.code === locked;
      });
      if (!same.length && locked) {
        var name = locked;
        try {
          name = new Intl.DisplayNames([self.config.locale || "en"], { type: "region" }).of(locked) || locked;
        } catch (error) {
          name = locked;
        }
        same = [{ code: locked, name: name }];
      }
      state.countries = same.length ? same : countries;
      self.renderOrderDetails();
    });
  };

  /** Sends the new address for the order the form was opened for. */
  Widget.prototype.saveAddress = function () {
    var self = this;
    var state = this.orderForm;
    var values = state.values;
    this.setOrderBusy(true);
    this.setOrderStatus("Saving your new address…");

    return this.postOrder({
      step: "address",
      token: state.token,
      contact: {
        firstName: values.firstName || "",
        lastName: values.lastName || "",
        phone: values.phone || "",
        email: "",
      },
      address: {
        company: values.company || "",
        address1: values.address1 || "",
        address2: values.address2 || "",
        city: values.city || "",
        province: values.province || "",
        zip: values.zip || "",
        countryCode: values.countryCode,
      },
    }).then(function (result) {
      if (self.orderForm !== state) return;
      self.setOrderBusy(false);
      if (result.ok && typeof result.body.message === "string") {
        self.closeOrderForm();
        if (state.card && state.card.parentNode) state.card.parentNode.removeChild(state.card);
        self.pushEntry({ role: "notice", tone: "success", text: result.body.message });
        return;
      }
      self.showOrderError(result.body);
    });
  };

  /** Puts a refused step back in front of the shopper with the reason. */
  Widget.prototype.showOrderError = function (body) {
    var state = this.orderForm;
    var error = (body && body.error) || {};
    var message =
      typeof error.message === "string"
        ? error.message
        : "We couldn't reach the store. Check your connection and try again.";

    if (error.fields && typeof error.fields === "object") {
      state.errors = {};
      Object.keys(error.fields).forEach(function (name) {
        if (typeof error.fields[name] === "string") state.errors[name] = error.fields[name];
      });
      this.renderOrderDetails();
    }
    this.setOrderStatus(message, true);
    this.scrollToEnd();
  };

  /** Empties the storefront cart. Resolves true when Shopify agreed. */
  Widget.prototype.clearCart = function () {
    var self = this;
    return window
      .fetch(this.config.cartUrl + "/clear.js", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: "{}",
      })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (cart) {
        if (cart) {
          if (Array.isArray(cart.items)) self.noteCart(cart, now());
          document.dispatchEvent(new CustomEvent("shopi-assist:cart-updated", { detail: cart }));
        }
        return Boolean(cart);
      })
      .catch(function () {
        return false;
      });
  };

  // ------------------------------------------------------------------ boot

  function mount(host) {
    if (!host || host.getAttribute("data-shopi-assist-mounted") === "true") return null;
    host.setAttribute("data-shopi-assist-mounted", "true");
    var widget = new Widget(host);
    widget.mount();
    return widget;
  }

  function boot() {
    mount(document.getElementById("shopi-assist-root"));
  }

  window.ShopiAssist = { mount: mount };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
