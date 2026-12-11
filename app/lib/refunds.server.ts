import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "~/db";
import {
  coupons,
  lessons,
  modules,
  purchases,
  refunds,
  videoWatchEvents,
  RefundStatus,
} from "~/db/schema";
import { getRefundedAmount } from "~/lib/refunds";

export const REFUND_WINDOW_DAYS = 14;
export const REFUND_WATCH_LIMIT_SECONDS = 2 * 60 * 60;

export type RefundRefusal =
  | "not_bought"
  | "pending"
  | "claimed_seat"
  | "window_closed"
  | "watched_too_much";

type Purchase = typeof purchases.$inferSelect;

export type RefundEligibility =
  | {
      eligible: true;
      purchase: Purchase;
      amount: number;
      /** The last calendar day a request is accepted, as YYYY-MM-DD. */
      lastDayInWindow: string;
    }
  | { eligible: false; reason: RefundRefusal };

function getLatestPurchase(userId: number, courseId: number) {
  return db
    .select()
    .from(purchases)
    .where(and(eq(purchases.userId, userId), eq(purchases.courseId, courseId)))
    .orderBy(sql`${purchases.createdAt} desc`)
    .get();
}

function hasPendingRefundRequest(purchaseId: number) {
  const pending = db
    .select({ id: refunds.id })
    .from(refunds)
    .where(
      and(
        eq(refunds.purchaseId, purchaseId),
        eq(refunds.status, RefundStatus.Requested)
      )
    )
    .get();
  return pending !== undefined;
}

// A seat that came out of a team licence, and has been claimed, belongs to
// the team — the buyer cannot hand it back on their own.
function hasClaimedSeat(purchaseId: number) {
  const claimed = db
    .select({ id: coupons.id })
    .from(coupons)
    .where(
      and(eq(coupons.purchaseId, purchaseId), isNotNull(coupons.redeemedAt))
    )
    .get();
  return claimed !== undefined;
}

// How much of the course the learner has watched: the furthest point they
// reached in each lesson, added up.
function getSecondsWatched(userId: number, courseId: number) {
  const lessonIds = db
    .select({ id: lessons.id })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(eq(modules.courseId, courseId))
    .all()
    .map((row) => row.id);

  if (lessonIds.length === 0) return 0;

  const furthestPerLesson = db
    .select({
      furthest: sql<number>`max(${videoWatchEvents.positionSeconds})`,
    })
    .from(videoWatchEvents)
    .where(
      and(
        eq(videoWatchEvents.userId, userId),
        inArray(videoWatchEvents.lessonId, lessonIds)
      )
    )
    .groupBy(videoWatchEvents.lessonId)
    .all();

  return furthestPerLesson.reduce((total, row) => total + row.furthest, 0);
}

// The window is counted in whole calendar days, not hours — someone who buys
// at 23:00 still gets the whole of their fourteenth day.
function calendarDay(when: Date): string {
  const month = String(when.getMonth() + 1).padStart(2, "0");
  const day = String(when.getDate()).padStart(2, "0");
  return `${when.getFullYear()}-${month}-${day}`;
}

function lastDayOfWindow(purchasedAtIso: string): string {
  const deadline = new Date(purchasedAtIso);
  deadline.setDate(deadline.getDate() + REFUND_WINDOW_DAYS);
  return calendarDay(deadline);
}

/**
 * Whether this learner can send a Refund request for this course right now,
 * and if not, why not.
 */
export function getRefundEligibility(
  userId: number,
  courseId: number,
  now: Date
): RefundEligibility {
  const purchase = getLatestPurchase(userId, courseId);
  if (!purchase) return { eligible: false, reason: "not_bought" };

  if (hasPendingRefundRequest(purchase.id)) {
    return { eligible: false, reason: "pending" };
  }

  if (hasClaimedSeat(purchase.id)) {
    return { eligible: false, reason: "claimed_seat" };
  }

  const lastDayInWindow = lastDayOfWindow(purchase.createdAt);
  if (calendarDay(now) > lastDayInWindow) {
    return { eligible: false, reason: "window_closed" };
  }

  if (getSecondsWatched(userId, courseId) >= REFUND_WATCH_LIMIT_SECONDS) {
    return { eligible: false, reason: "watched_too_much" };
  }

  return {
    eligible: true,
    purchase,
    amount: getRefundedAmount(purchase),
    lastDayInWindow,
  };
}

/**
 * Sends a Refund request for the learner's purchase of this course, if the
 * refund rules allow it.
 */
export function requestRefund(
  userId: number,
  courseId: number,
  reason: string,
  now: Date
) {
  const eligibility = getRefundEligibility(userId, courseId, now);
  if (!eligibility.eligible) {
    return { ok: false as const, reason: eligibility.reason };
  }

  const refund = db
    .insert(refunds)
    .values({
      purchaseId: eligibility.purchase.id,
      status: RefundStatus.Requested,
      reason,
      requestedAt: now.toISOString(),
    })
    .returning()
    .get();

  return { ok: true as const, refund, amount: eligibility.amount };
}
