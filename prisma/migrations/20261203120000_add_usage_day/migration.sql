-- What a shop's assistant used on one day (UTC), and what that cost in
-- millionths of a US dollar at the prices in force when it was used.
-- Counts and money only: nothing of what was said.
CREATE TABLE "UsageDay" (
    "shop" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "replies" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "cachedInputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "costMicros" INTEGER NOT NULL DEFAULT 0,

    PRIMARY KEY ("shop", "day")
);
