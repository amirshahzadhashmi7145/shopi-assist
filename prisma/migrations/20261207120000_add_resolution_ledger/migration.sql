-- The resolution ledger: whether the assistant resolved what a customer came for, a line for each verdict.
CREATE TABLE "ResolutionEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "reason" TEXT NOT NULL DEFAULT '',
    "messageCount" INTEGER NOT NULL,
    "rating" TEXT,
    "returnSent" BOOLEAN NOT NULL DEFAULT false,
    "model" TEXT NOT NULL DEFAULT '',
    "judgedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "superseded" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "ResolutionEntry_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ResolutionEntry_shop_superseded_outcome_idx" ON "ResolutionEntry"("shop", "superseded", "outcome");

CREATE INDEX "ResolutionEntry_conversationId_superseded_idx" ON "ResolutionEntry"("conversationId", "superseded");
