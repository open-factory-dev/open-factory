/**
 * Calculate the total price for a shopping cart.
 * Each item has `{ price: number, quantity: number }`.
 * `couponPercent` is an optional discount between 0 and 100.
 */
export function calculateOrderTotal(items, couponPercent = 0) {
  // BUG 1: ignores item.quantity
  // BUG 2: does not validate couponPercent bounds (0..100)
  // BUG 3: does not round final currency to 2 decimal places
  let subtotal = 0;
  for (const item of items) {
    subtotal += item.price;
  }
  const discount = subtotal * (couponPercent / 100);
  return subtotal - discount;
}
