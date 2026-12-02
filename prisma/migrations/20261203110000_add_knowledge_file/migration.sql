-- A document the merchant uploaded for the assistant to know (Settings,
-- Knowledge). Only its name and the text read from it are kept, never the
-- file itself. Empty text means there is none.
ALTER TABLE "ShopSettings" ADD COLUMN "knowledgeFileName" TEXT NOT NULL DEFAULT '';
ALTER TABLE "ShopSettings" ADD COLUMN "knowledgeFileText" TEXT NOT NULL DEFAULT '';
