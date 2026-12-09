-- The corner of the page the chat sits in is no longer a setting. It follows
-- the language of the page the shopper is reading, so there is nothing to store.
ALTER TABLE "ShopSettings" DROP COLUMN "widgetPosition";
