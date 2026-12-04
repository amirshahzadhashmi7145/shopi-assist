-- A return request a shopper sent from the chat, so the merchant can find
-- them in one place (the app's Returns page). Only which return it is:
-- its state, items and reason are read from Shopify when the page is opened.
CREATE TABLE "ChatReturn" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "returnId" TEXT NOT NULL,
    "returnName" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderName" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "ChatReturn_shop_returnId_key" ON "ChatReturn"("shop", "returnId");

-- CreateIndex
CREATE INDEX "ChatReturn_shop_createdAt_idx" ON "ChatReturn"("shop", "createdAt");
