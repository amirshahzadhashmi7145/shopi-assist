-- The chat a return request was sent from, so the merchant can go from the
-- request to what was said. Null for a request noted before this was added.
-- Not a foreign key: a chat is deleted after the shop's retention period,
-- and the request stays listed without it.
ALTER TABLE "ChatReturn" ADD COLUMN "conversationId" TEXT;
