-- Two switches under "Order status" are gone: every store with order status on
-- gives the basics for an order number alone, and knows a signed-in customer's
-- own orders.
ALTER TABLE "ShopSettings" DROP COLUMN "orderLookupByNumber";
ALTER TABLE "ShopSettings" DROP COLUMN "recogniseCustomers";
