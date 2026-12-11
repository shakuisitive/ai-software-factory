import { describe, it, expect } from "vitest";
import { getRefundedAmount } from "./refunds";

describe("getRefundedAmount", () => {
  it("is the regional price a learner paid for a regional-price purchase", () => {
    // A $100 course bought from India at the tier-3 price.
    const purchase = { amountPaid: 4000, country: "IN" };

    expect(getRefundedAmount(purchase)).toBe(4000);
  });

  it("is the list price a learner paid for a list-price purchase", () => {
    const purchase = { amountPaid: 10000, country: "US" };

    expect(getRefundedAmount(purchase)).toBe(10000);
  });

  it("is the full amount paid for all seats of a team purchase", () => {
    // Five seats of a $100 course, one payment.
    const purchase = { amountPaid: 50000, country: "US" };

    expect(getRefundedAmount(purchase)).toBe(50000);
  });
});
