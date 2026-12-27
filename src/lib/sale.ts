export const start = Date.parse("2026-12-27T15:14:00-05:00");
export const end = Date.parse("2027-01-11T00:00:00-05:00");
export const onSale = (now = Date.now()) => now >= start && now < end;
export const savings = 500;
export const unitPrice = (amount: number, active: boolean) => (active ? amount - savings : amount);

export function saleDiscounts(cart: { quantity: number }[]) {
  return cart.map(({ quantity }, i) => ({
    uid: "sale-" + i,
    name: "$5 off each item",
    scope: "LINE_ITEM",
    type: "FIXED_AMOUNT",
    amount_money: { amount: savings * quantity, currency: "CAD" },
  }));
}

export function saleMatches(order: unknown, cart: { variationId: string; quantity: number }[]) {
  const lines = (
    order as {
      line_items?: {
        catalog_object_id?: string;
        quantity?: string;
        total_discount_money?: { amount: number; currency: string };
      }[];
    } | null
  )?.line_items;
  return cart.every(({ variationId, quantity }) => {
    const line = lines?.find((l) => l.catalog_object_id === variationId);
    return (
      line?.quantity === String(quantity) &&
      line.total_discount_money?.currency === "CAD" &&
      line.total_discount_money.amount === savings * quantity
    );
  });
}
