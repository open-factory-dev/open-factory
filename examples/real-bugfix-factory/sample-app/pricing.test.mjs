import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateOrderTotal } from "./pricing.mjs";

test("calculates total for single-quantity items without coupon", () => {
  const total = calculateOrderTotal([
    { price: 10, quantity: 1 },
    { price: 25, quantity: 1 },
  ]);
  assert.equal(total, 35);
});
