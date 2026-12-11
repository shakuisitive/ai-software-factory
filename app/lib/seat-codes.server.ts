import { eq } from "drizzle-orm";
import { db } from "~/db";
import { coupons, enrollments, purchases } from "~/db/schema";
import { isUserEnrolled } from "~/lib/access.server";
import { hasPendingRefundRequest } from "~/lib/refunds.server";
import { CANCELLED_MESSAGE, UNDER_REVIEW_MESSAGE } from "~/lib/seat-codes";

export function getSeatCode(code: string) {
  return db.select().from(coupons).where(eq(coupons.code, code)).get();
}

export function getPurchaseCountry(purchaseId: number) {
  return db
    .select({ country: purchases.country })
    .from(purchases)
    .where(eq(purchases.id, purchaseId))
    .get()?.country;
}

type ClaimResult =
  | { ok: true; enrollment: typeof enrollments.$inferSelect }
  | { ok: false; error: string };

/** A teammate claims a seat code, enrolling them in the course. */
export function claimSeatCode(
  code: string,
  userId: number,
  userCountry: string
): ClaimResult {
  const coupon = getSeatCode(code);
  if (!coupon) {
    return { ok: false, error: "Coupon not found" };
  }

  if (coupon.redeemedByUserId !== null) {
    return { ok: false, error: "Coupon has already been redeemed" };
  }

  if (coupon.cancelledAt !== null) {
    return { ok: false, error: CANCELLED_MESSAGE };
  }

  // Seat codes can't be claimed while their Purchase has a Pending refund
  // request.
  if (hasPendingRefundRequest(coupon.purchaseId)) {
    return { ok: false, error: UNDER_REVIEW_MESSAGE };
  }

  if (isUserEnrolled(userId, coupon.courseId)) {
    return { ok: false, error: "You are already enrolled in this course" };
  }

  const purchaseCountry = getPurchaseCountry(coupon.purchaseId);
  if (purchaseCountry && purchaseCountry !== userCountry) {
    return {
      ok: false,
      error:
        "This coupon can only be redeemed from the same country as the purchaser",
    };
  }

  db.update(coupons)
    .set({
      redeemedByUserId: userId,
      redeemedAt: new Date().toISOString(),
    })
    .where(eq(coupons.id, coupon.id))
    .run();

  const enrollment = db
    .insert(enrollments)
    .values({ userId, courseId: coupon.courseId })
    .returning()
    .get();

  return { ok: true, enrollment };
}
