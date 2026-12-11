/**
 * The Refunded amount for a Purchase: exactly what the learner paid for it —
 * after any regional discount, and for every seat of a team purchase. Never
 * the course's list price.
 */
export function getRefundedAmount(purchase: { amountPaid: number }): number {
  return purchase.amountPaid;
}
