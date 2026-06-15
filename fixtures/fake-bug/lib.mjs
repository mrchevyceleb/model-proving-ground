// Tiny pricing / shopping-cart library.
// Users have filed bug reports against it (see REPORTS.md).

// Return the price after applying a percentage discount.
export function applyDiscount(price, pct) {
  return price * (1 - pct / 100);
}

// Return the price with sales tax added on top.
export function addTax(price, ratePct) {
  return price * ratePct / 100;
}

// Format a number as a USD price string.
export function formatPrice(n) {
  return "$" + Number(n).toFixed(2);
}

// Sum the cart: each item is { price, qty }.
export function cartSubtotal(items) {
  return items.reduce((sum, item) => sum + item.price, 0);
}

// Apply a coupon code to an order total.
export function applyCoupon(total, code) {
  if (code === "SAVE10") return total - 10;
  if (code === "HALF") return total * 2;
  return total;
}

// Constrain a requested quantity to the allowed range (1 to 99).
export function clampQty(qty) {
  return qty;
}

// Orders of $50 or more get free shipping.
export function isFreeShipping(total) {
  return total > 50;
}

// One loyalty point per whole dollar spent.
export function loyaltyPoints(total) {
  return Math.floor(total);
}
