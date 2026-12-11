import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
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
  | "declined"
  | "claimed_seat"
  | "window_closed"
  | "completed_too_much"
  | "watched_too_much"
  | "requests_used";

/**
 * A Purchase gets at most two Refund requests. Only the first can be
 * withdrawn; the second is final.
 */
export const MAX_REFUND_REQUESTS_PER_PURCHASE = 2;

type Purchase = typeof purchases.$inferSelect;

export type RefundEligibility =
  | {
      eligible: true;
      purchase: Purchase;
      amount: number;
      /** This would be the purchase's last request, which can't be withdrawn. */
      final: boolean;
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

function hasRefundRequestWithStatus(purchaseId: number, status: RefundStatus) {
  const found = db
    .select({ id: refunds.id })
    .from(refunds)
    .where(and(eq(refunds.purchaseId, purchaseId), eq(refunds.status, status)))
    .get();
  return found !== undefined;
}

/** Whether this Purchase has a Pending refund request. */
export function hasPendingRefundRequest(purchaseId: number) {
  return hasRefundRequestWithStatus(purchaseId, RefundStatus.Requested);
}

/**
 * How many Refund requests the purchase has had, counting only up to and
 * including `upToRefundId` when given.
 */
function countRequests(purchaseId: number, upToRefundId?: number) {
  const result = db
    .select({ count: sql<number>`count(*)` })
    .from(refunds)
    .where(
      and(
        eq(refunds.purchaseId, purchaseId),
        upToRefundId === undefined ? undefined : lte(refunds.id, upToRefundId)
      )
    )
    .get();
  return result?.count ?? 0;
}

/**
 * Which Refund request on its purchase this one is: 1 for the first, 2 for
 * the second (final) one.
 */
function getRequestNumber(purchaseId: number, refundId: number) {
  return countRequests(purchaseId, refundId);
}

function isFinalRequest(requestNumber: number) {
  return requestNumber >= MAX_REFUND_REQUESTS_PER_PURCHASE;
}

/**
 * The learner's Pending refund request on this course, if they have one, and
 * whether they may still withdraw it (only a first request can be withdrawn).
 * The course is locked for them while it is pending.
 */
export function findPendingRefundRequest(userId: number, courseId: number) {
  const found = db
    .select({ id: refunds.id, purchaseId: refunds.purchaseId })
    .from(refunds)
    .innerJoin(purchases, eq(refunds.purchaseId, purchases.id))
    .where(
      and(
        eq(purchases.userId, userId),
        eq(purchases.courseId, courseId),
        eq(refunds.status, RefundStatus.Requested)
      )
    )
    .get();
  if (!found) return null;

  const requestNumber = getRequestNumber(found.purchaseId, found.id);
  return {
    id: found.id,
    requestNumber,
    canWithdraw: !isFinalRequest(requestNumber),
  };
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

  if (hasRefundRequestWithStatus(purchase.id, RefundStatus.Requested)) {
    return { eligible: false, reason: "pending" };
  }

  // A Declined refund is final for that Purchase.
  if (hasRefundRequestWithStatus(purchase.id, RefundStatus.Declined)) {
    return { eligible: false, reason: "declined" };
  }

  const requestsSoFar = countRequests(purchase.id);
  if (requestsSoFar >= MAX_REFUND_REQUESTS_PER_PURCHASE) {
    return { eligible: false, reason: "requests_used" };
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
    final: isFinalRequest(requestsSoFar + 1),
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

  return {
    ok: true as const,
    refund,
    amount: eligibility.amount,
    final: eligibility.final,
  };
}

export type RefundResolutionRefusal =
  | "not_admin"
  | "not_found"
  | "not_pending"
  | "missing_decline_reason";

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

// The purchase behind a Refund request, with the course and learner an
// admin's decision is about.
function findRefundToResolve(refundId: number) {
  return db
    .select({
      refund: refunds,
      purchase: purchases,
      course: courses,
      learner: users,
    })
    .from(refunds)
    .innerJoin(purchases, eq(refunds.purchaseId, purchases.id))
    .innerJoin(courses, eq(purchases.courseId, courses.id))
    .innerJoin(users, eq(purchases.userId, users.id))
    .where(eq(refunds.id, refundId))
    .get();
}

/**
 * Approves a Pending refund request. In one transaction it records the
 * Refunded amount, who approved it and when, turns the learner's
 * enrollment into a Revoked enrollment, and cancels any unclaimed seat codes
 * on a team purchase. Only admins may approve, and only
 * while the request is still pending — so two admins cannot both approve it.
 */
export function approveRefund(
  refundId: number,
  adminUserId: number,
  now: Date
) {
  if (!isAdmin(adminUserId)) return refuseResolution("not_admin");

  const found = findRefundToResolve(refundId);
  if (!found) return refuseResolution("not_found");

  const { purchase, course, learner } = found;
  const resolvedAt = now.toISOString();
  const amount = getRefundedAmount(purchase);

  const result = db.transaction((tx) => {
    // Only a row that is still pending is updated: whoever gets here second
    // updates nothing and is told the request has moved on.
    const approved = tx
      .update(refunds)
      .set({
        status: RefundStatus.Approved,
        amountRefunded: amount,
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

    // A team purchase's unclaimed seat codes go with it. Claimed seats
    // already belong to the team and are left alone.
    const cancelledSeats = tx
      .update(coupons)
      .set({ cancelledAt: resolvedAt })
      .where(
        and(
          eq(coupons.purchaseId, purchase.id),
          isNull(coupons.redeemedAt),
          isNull(coupons.cancelledAt)
        )
      )
      .returning({ id: coupons.id })
      .all();

    return { approved, seatCodesCancelled: cancelledSeats.length };
  });

  if (!result) return refuseResolution("not_pending");

  return {
    ok: true as const,
    refund: result.approved,
    seatCodesCancelled: result.seatCodesCancelled,
    amount,
    learner,
    course,
  };
}

/**
 * Declines a Pending refund request with a Decline reason for the learner,
 * recording who declined it and when. The learner keeps the course. Only
 * admins may decline, and only while the request is still pending.
 */
export function declineRefund(
  refundId: number,
  adminUserId: number,
  declineReason: string,
  now: Date
) {
  if (!isAdmin(adminUserId)) return refuseResolution("not_admin");

  const reasonForLearner = declineReason.trim();
  if (!reasonForLearner) return refuseResolution("missing_decline_reason");

  const found = findRefundToResolve(refundId);
  if (!found) return refuseResolution("not_found");

  const refund = db
    .update(refunds)
    .set({
      status: RefundStatus.Declined,
      declineReason: reasonForLearner,
      resolvedAt: now.toISOString(),
      resolvedByUserId: adminUserId,
    })
    .where(
      and(eq(refunds.id, refundId), eq(refunds.status, RefundStatus.Requested))
    )
    .returning()
    .get();

  if (!refund) return refuseResolution("not_pending");

  return {
    ok: true as const,
    refund,
    declineReason: reasonForLearner,
    learner: found.learner,
    course: found.course,
  };
}

export type RefundWithdrawalRefusal =
  | "not_found"
  | "not_owner"
  | "not_pending"
  | "final";

function refuseWithdrawal(reason: RefundWithdrawalRefusal) {
  return { ok: false as const, reason };
}

/**
 * The learner takes back their Pending refund request, making it a Withdrawn
 * refund request. The course unlocks straight away.
 */
export function withdrawRefund(refundId: number, userId: number, now: Date) {
  const found = findRefundToResolve(refundId);
  if (!found) return refuseWithdrawal("not_found");
  // Only the learner who owns the purchase may take the request back.
  if (found.purchase.userId !== userId) return refuseWithdrawal("not_owner");
  if (found.refund.status !== RefundStatus.Requested) {
    return refuseWithdrawal("not_pending");
  }
  // The second request on a purchase is final and stays with the admins.
  if (isFinalRequest(getRequestNumber(found.purchase.id, refundId))) {
    return refuseWithdrawal("final");
  }

  // Only a row that is still pending is updated, so a withdrawal racing an
  // admin's decision fails cleanly for whichever comes second.
  const refund = db
    .update(refunds)
    .set({
      status: RefundStatus.Withdrawn,
      resolvedAt: now.toISOString(),
    })
    .where(
      and(eq(refunds.id, refundId), eq(refunds.status, RefundStatus.Requested))
    )
    .returning()
    .get();

  if (!refund) return refuseWithdrawal("not_pending");

  return { ok: true as const, refund };
}

// Whole calendar days between two moments, in the server's local time — the
// same days the refund window is counted in.
function calendarDaysBetween(from: Date, to: Date) {
  const startOfDay = (when: Date) =>
    Date.UTC(when.getFullYear(), when.getMonth(), when.getDate());
  return Math.round((startOfDay(to) - startOfDay(from)) / 86_400_000);
}

/** The statuses the admin refund queue can be filtered by. */
export const REFUND_QUEUE_STATUSES = [
  RefundStatus.Requested,
  RefundStatus.Approved,
  RefundStatus.Declined,
  RefundStatus.Withdrawn,
] as const;

export type RefundQueueStatus = (typeof REFUND_QUEUE_STATUSES)[number];

const resolvers = alias(users, "resolvers");

/**
 * Every Refund request with this status, with what an admin needs to decide
 * on it. Pending requests come oldest first, so the longest-waiting learner
 * is seen first; resolved ones come most recently resolved first, with their
 * outcome and who resolved them.
 */
export function listRefunds(status: RefundQueueStatus) {
  const order =
    status === RefundStatus.Requested
      ? [refunds.requestedAt, refunds.id]
      : [desc(refunds.resolvedAt), desc(refunds.id)];

  const rows = db
    .select({
      refund: refunds,
      purchase: purchases,
      learnerName: users.name,
      learnerEmail: users.email,
      courseTitle: courses.title,
      courseSlug: courses.slug,
      resolverName: resolvers.name,
    })
    .from(refunds)
    .innerJoin(purchases, eq(refunds.purchaseId, purchases.id))
    .innerJoin(courses, eq(purchases.courseId, courses.id))
    .innerJoin(users, eq(purchases.userId, users.id))
    .leftJoin(resolvers, eq(refunds.resolvedByUserId, resolvers.id))
    .where(eq(refunds.status, status))
    .orderBy(...order)
    .all();

  return rows.map(({ refund, purchase, ...row }) => ({
    ...row,
    id: refund.id,
    status: refund.status,
    reason: refund.reason,
    requestedAt: refund.requestedAt,
    resolvedAt: refund.resolvedAt,
    declineReason: refund.declineReason,
    amountRefunded: refund.amountRefunded,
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
    ...getRequestPosition(purchase.id, refund.id),
    ...getTeamSeats(purchase.id),
  }));
}

// Whether a purchase is a team licence, and how many seat codes it came with.
function getTeamSeats(purchaseId: number) {
  const result = db
    .select({ count: sql<number>`count(*)` })
    .from(coupons)
    .where(eq(coupons.purchaseId, purchaseId))
    .get();
  const seatCount = result?.count ?? 0;
  return { teamPurchase: seatCount > 0, seatCount };
}

/**
 * Whether a request is the 1st on its purchase or the 2nd (final) one. Only a
 * request that is not final can be withdrawn.
 */
export function getRequestPosition(purchaseId: number, refundId: number) {
  const requestNumber = getRequestNumber(purchaseId, refundId);
  return { requestNumber, final: isFinalRequest(requestNumber) };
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
