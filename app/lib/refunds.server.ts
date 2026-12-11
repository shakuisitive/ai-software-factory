import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "~/db";
import {
  coupons,
  courses,
  enrollments,
  lessonProgress,
  lessons,
  modules,
  purchases,
  refunds,
  users,
  videoWatchEvents,
  LessonProgressStatus,
  RefundStatus,
  UserRole,
} from "~/db/schema";
import { getRefundedAmount } from "~/lib/refunds";

export const REFUND_WINDOW_DAYS = 14;
const REFUND_WATCH_LIMIT_SECONDS = 2 * 60 * 60;
// Completing half the lessons or more also rules a refund out.
const REFUND_COMPLETION_LIMIT = 0.5;

export type RefundRefusal =
  | "not_bought"
  | "pending"
  | "claimed_seat"
  | "window_closed"
  | "completed_too_much"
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

function getCourseLessonIds(courseId: number): number[] {
  return db
    .select({ id: lessons.id })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(eq(modules.courseId, courseId))
    .all()
    .map((row) => row.id);
}

// The share of the course's lessons the learner has completed, from 0 to 1.
function getCompletedShare(userId: number, lessonIds: number[]) {
  if (lessonIds.length === 0) return 0;

  const result = db
    .select({ count: sql<number>`count(*)` })
    .from(lessonProgress)
    .where(
      and(
        eq(lessonProgress.userId, userId),
        eq(lessonProgress.status, LessonProgressStatus.Completed),
        inArray(lessonProgress.lessonId, lessonIds)
      )
    )
    .get();

  return (result?.count ?? 0) / lessonIds.length;
}

// How much of the course the learner has watched: the furthest point they
// reached in each lesson, added up.
function getSecondsWatched(userId: number, lessonIds: number[]) {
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

  const lessonIds = getCourseLessonIds(courseId);

  if (getCompletedShare(userId, lessonIds) >= REFUND_COMPLETION_LIMIT) {
    return { eligible: false, reason: "completed_too_much" };
  }

  if (getSecondsWatched(userId, lessonIds) >= REFUND_WATCH_LIMIT_SECONDS) {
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

export type RefundResolutionRefusal = "not_admin" | "not_found" | "not_pending";

function isAdmin(userId: number) {
  const user = db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  return user?.role === UserRole.Admin;
}

function refuseResolution(reason: RefundResolutionRefusal) {
  return { ok: false as const, reason };
}

/**
 * Approves a Pending refund request. In one transaction it records the
 * Refunded amount, who approved it and when, and turns the learner's
 * enrollment into a Revoked enrollment. Only admins may approve, and only
 * while the request is still pending — so two admins cannot both approve it.
 */
export function approveRefund(
  refundId: number,
  adminUserId: number,
  now: Date
) {
  if (!isAdmin(adminUserId)) return refuseResolution("not_admin");

  const found = db
    .select({ purchase: purchases, course: courses, learner: users })
    .from(refunds)
    .innerJoin(purchases, eq(refunds.purchaseId, purchases.id))
    .innerJoin(courses, eq(purchases.courseId, courses.id))
    .innerJoin(users, eq(purchases.userId, users.id))
    .where(eq(refunds.id, refundId))
    .get();

  if (!found) return refuseResolution("not_found");

  const { purchase, course, learner } = found;
  const resolvedAt = now.toISOString();

  const refund = db.transaction((tx) => {
    // Only a row that is still pending is updated: whoever gets here second
    // updates nothing and is told the request has moved on.
    const approved = tx
      .update(refunds)
      .set({
        status: RefundStatus.Approved,
        amountRefunded: getRefundedAmount(purchase),
        resolvedAt,
        resolvedByUserId: adminUserId,
      })
      .where(
        and(
          eq(refunds.id, refundId),
          eq(refunds.status, RefundStatus.Requested)
        )
      )
      .returning()
      .get();

    if (!approved) return undefined;

    tx.update(enrollments)
      .set({ revokedAt: resolvedAt })
      .where(
        and(
          eq(enrollments.userId, purchase.userId),
          eq(enrollments.courseId, purchase.courseId),
          isNull(enrollments.revokedAt)
        )
      )
      .run();

    return approved;
  });

  if (!refund) return refuseResolution("not_pending");

  return {
    ok: true as const,
    refund,
    amount: getRefundedAmount(purchase),
    learner,
    course,
  };
}

// Whole calendar days between two moments, in the server's local time — the
// same days the refund window is counted in.
function calendarDaysBetween(from: Date, to: Date) {
  const startOfDay = (when: Date) =>
    Date.UTC(when.getFullYear(), when.getMonth(), when.getDate());
  return Math.round((startOfDay(to) - startOfDay(from)) / 86_400_000);
}

/**
 * Every Pending refund request, oldest first, with what an admin needs to
 * decide on it.
 */
export function listPendingRefunds() {
  const rows = db
    .select({
      refund: refunds,
      purchase: purchases,
      learnerName: users.name,
      learnerEmail: users.email,
      courseTitle: courses.title,
      courseSlug: courses.slug,
    })
    .from(refunds)
    .innerJoin(purchases, eq(refunds.purchaseId, purchases.id))
    .innerJoin(courses, eq(purchases.courseId, courses.id))
    .innerJoin(users, eq(purchases.userId, users.id))
    .where(eq(refunds.status, RefundStatus.Requested))
    .orderBy(refunds.requestedAt, refunds.id)
    .all();

  return rows.map(({ refund, purchase, ...row }) => ({
    ...row,
    id: refund.id,
    reason: refund.reason,
    requestedAt: refund.requestedAt,
    daysSincePurchase: calendarDaysBetween(
      new Date(purchase.createdAt),
      new Date(refund.requestedAt)
    ),
    hoursWatched:
      getSecondsWatched(
        purchase.userId,
        getCourseLessonIds(purchase.courseId)
      ) / 3600,
    refundedAmount: getRefundedAmount(purchase),
  }));
}

/** How many Pending refund requests are waiting on an admin. */
export function countPendingRefunds(): number {
  const result = db
    .select({ count: sql<number>`count(*)` })
    .from(refunds)
    .where(eq(refunds.status, RefundStatus.Requested))
    .get();
  return result?.count ?? 0;
}
