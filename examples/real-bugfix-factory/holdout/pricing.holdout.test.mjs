import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateOrderTotal } from "../pricing.mjs";

test("multiplies each item price by quantity", () => {
  const total = calculateOrderTotal([
    { price: 12.5, quantity: 3 },
    { price: 5, quantity: 2 },
  ]);
  assert.equal(total, 47.5);
});

test("applies couponPercent and rounds to 2 decimal places", () => {
  const total = calculateOrderTotal([{ price: 19.99, quantity: 3 }], 15);
  assert.equal(total, 50.97);
});

test("throws RangeError when couponPercent is outside 0..100", () => {
  assert.throws(() => calculateOrderTotal([{ price: 10, quantity: 1 }], -5), RangeError);
  assert.throws(() => calculateOrderTotal([{ price: 10, quantity: 1 }], 150), RangeError);
});

test("returns 0 for an empty cart", () => {
  assert.equal(calculateOrderTotal([], 20), 0);
});
