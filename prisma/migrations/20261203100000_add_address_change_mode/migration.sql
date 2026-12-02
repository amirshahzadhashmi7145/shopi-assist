-- What happens when a shopper changes an order's delivery address in the
-- chat: the address is changed on the order ("direct", as before), or the
-- order is cancelled so they can order again with the new address
-- ("reorder"), for a store whose delivery charge depends on the address.
ALTER TABLE "ShopSettings" ADD COLUMN "addressChangeMode" TEXT NOT NULL DEFAULT 'direct';
