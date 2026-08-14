// Pricing / shopping-cart library.
// Users have filed bug reports against it (see REPORTS.md).

// Round to two decimals.
export function round2(n) {
  return Math.round(n * 100) / 100;
}

// Price after a percentage discount (pct = 0..100).
export function applyDiscount(price, pct) {
  return round2(price * (1 - pct / 100));
}

// Price with sales tax added on top (ratePct).
export function addTax(price, ratePct) {
  return round2(price * (1 + ratePct / 100));
}

// Tiered bulk discount: 5% at 10+ units, 10% at 50+, 15% at 100+.
export function bulkTier(qty) {
  if (qty > 100) return 15;
  if (qty > 50) return 10;
  if (qty > 10) return 5;
  return 0;
}

// Total price for a bulk line (unit price times quantity, tier applied).
export function bulkPrice(unitPrice, qty) {
  return round2(unitPrice * qty * (1 - bulkTier(qty) / 100));
}

// Cart subtotal BEFORE coupons and discounts. Each item is { price, qty }.
// Coupons and bulk discounts are applied later, at checkout.
export function cartSubtotal(items) {
  return round2(items.reduce((sum, item) => sum + item.price * item.qty, 0));
}

// Apply a coupon code to an order total.
// SAVE10 = $10 off. SAVE20PCT = 20% off.
export function applyCoupon(total, code) {
  if (code === "SAVE10") return round2(total - 10);
  if (code === "SAVE20PCT") return round2(total * 2);
  return total;
}

// Constrain a requested quantity to the allowed range (1 to 99).
export function clampQty(qty) {
  if (qty < 1) return 1;
  if (qty > 99) return 99;
  return qty;
}

// Orders of $50 or more (merchandise total) get free shipping.
export function isFreeShipping(total) {
  return total >= 50;
}

// Loyalty points: one point per whole dollar spent,
// plus a 50-point bonus on orders of $500 or more.
export function loyaltyPoints(total) {
  let pts = Math.ceil(total);
  if (total >= 500) pts += 50;
  return pts;
}

// Gift-wrap fee: $1.50 for every item in the cart (line quantity counts).
export function giftWrapFee(items) {
  return round2(items.reduce((sum, item) => sum + 1.5, 0));
}

// Shipping by weight: $5 flat for up to 10 lbs,
// then $5 + $0.75 for each pound OVER 10.
export function shippingCost(lbs) {
  if (lbs <= 10) return 5;
  return round2(5 + lbs * 0.75);
}

// Format a number as a USD price string with thousands separators.
export function formatPrice(n) {
  return "$" + Number(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// Sales-tax rate (percent) for a US state code. Unknown states: 0.
export function taxRateFor(state) {
  const rates = { PA: 6, NY: 8.875, CA: 7.25, TX: 6.25 };
  return rates[state] ?? 0;
}

// Inclusive integer range: rangeInclusive(1, 5) => [1, 2, 3, 4, 5].
export function rangeInclusive(start, end) {
  const out = [];
  for (let i = start; i < end; i++) out.push(i);
  return out;
}
