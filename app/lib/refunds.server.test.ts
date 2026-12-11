import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "~/db/schema";
import { RefundStatus } from "~/db/schema";
import { createTestDb, seedBaseData } from "~/test/setup";

let testDb: ReturnType<typeof createTestDb>;

vi.mock("~/db", () => ({
  get db() {
    return testDb;
  },
}));

import {
  approveRefund,
  countPendingRefunds,
  declineRefund,
  findPendingRefundRequest,
  listRefunds,
  withdrawRefund,
  getRefundEligibility,
  requestRefund,
} from "./refunds.server";

// Local-time dates: the 14-day window is counted in the server's calendar days.
const PURCHASED_AT = new Date(2026, 2, 1, 23, 0);

function at(year: number, monthIndex: number, day: number, hour = 12) {
  return new Date(year, monthIndex, day, hour, 0);
}

let learnerId: number;
let courseId: number;
let moduleId: number;
let lessonIds: number[];

beforeEach(() => {
  testDb = createTestDb();
  const base = seedBaseData(testDb);
  learnerId = base.user.id;
  courseId = base.course.id;

  moduleId = testDb
    .insert(schema.modules)
    .values({ courseId, title: "Module 1", position: 1 })
    .returning()
    .get().id;

  lessonIds = [1, 2].map(
    (position) =>
      testDb
        .insert(schema.lessons)
        .values({ moduleId, title: `Lesson ${position}`, position })
        .returning()
        .get().id
  );
});

function buyCourse(amountPaid = 4000) {
  return testDb
    .insert(schema.purchases)
    .values({
      userId: learnerId,
      courseId,
      amountPaid,
      createdAt: PURCHASED_AT.toISOString(),
    })
    .returning()
    .get();
}

function watch(lessonId: number, positionSeconds: number) {
  testDb
    .insert(schema.videoWatchEvents)
    .values({
      userId: learnerId,
      lessonId,
      eventType: "progress",
      positionSeconds,
    })
    .run();
}

describe("requestRefund", () => {
  it("creates a pending refund request for the learner's purchase", () => {
    const purchase = buyCourse(4000);

    const result = requestRefund(
      learnerId,
      courseId,
      "Not what I expected.",
      at(2026, 2, 5)
    );

    expect(result).toMatchObject({
      ok: true,
      refund: {
        purchaseId: purchase.id,
        status: RefundStatus.Requested,
        reason: "Not what I expected.",
      },
      amount: 4000,
    });
    expect(getRefundEligibility(learnerId, courseId, at(2026, 2, 5))).toEqual({
      eligible: false,
      reason: "pending",
    });
  });

  it("refuses a learner who has not bought the course", () => {
    expect(
      requestRefund(learnerId, courseId, "Never bought it.", at(2026, 2, 5))
    ).toEqual({ ok: false, reason: "not_bought" });
  });

  it("refuses while a refund request is already pending", () => {
    buyCourse();
    requestRefund(learnerId, courseId, "First request.", at(2026, 2, 5));

    expect(
      requestRefund(learnerId, courseId, "Second request.", at(2026, 2, 6))
    ).toEqual({ ok: false, reason: "pending" });
  });
});

describe("getRefundEligibility", () => {
  it("allows a request on the last calendar day of the 14-day window", () => {
    // Bought at 23:00 on 1 March: the whole of 15 March still counts.
    buyCourse(4000);

    expect(
      getRefundEligibility(learnerId, courseId, at(2026, 2, 15, 23))
    ).toMatchObject({ eligible: true, amount: 4000, lastDayInWindow: "2026-03-15" });
  });

  it("refuses the day after the window closes", () => {
    buyCourse();

    expect(
      getRefundEligibility(learnerId, courseId, at(2026, 2, 16, 0))
    ).toEqual({ eligible: false, reason: "window_closed" });
  });
});

describe("watch-time limit", () => {
  it("allows a learner who has watched just under 2 hours", () => {
    buyCourse();
    // Only the furthest point reached in each lesson counts.
    watch(lessonIds[0], 1800);
    watch(lessonIds[0], 3600);
    watch(lessonIds[1], 3599);

    expect(
      getRefundEligibility(learnerId, courseId, at(2026, 2, 5))
    ).toMatchObject({ eligible: true });
  });

  it("refuses a learner who has watched exactly 2 hours", () => {
    buyCourse();
    watch(lessonIds[0], 3600);
    watch(lessonIds[1], 3600);

    expect(getRefundEligibility(learnerId, courseId, at(2026, 2, 5))).toEqual({
      eligible: false,
      reason: "watched_too_much",
    });
  });
});

describe("team seats", () => {
  function issueSeat(purchaseId: number, code: string) {
    const team = testDb.insert(schema.teams).values({}).returning().get();
    return testDb
      .insert(schema.coupons)
      .values({ teamId: team.id, courseId, code, purchaseId })
      .returning()
      .get();
  }

  it("refuses a purchase whose team seat has been claimed", () => {
    const purchase = buyCourse(20000);
    issueSeat(purchase.id, "SEAT-1");
    testDb
      .update(schema.coupons)
      .set({
        redeemedByUserId: learnerId,
        redeemedAt: at(2026, 2, 2).toISOString(),
      })
      .run();

    expect(
      requestRefund(learnerId, courseId, "My team moved on.", at(2026, 2, 5))
    ).toEqual({ ok: false, reason: "claimed_seat" });
  });

  it("allows a team purchase whose seats are all unclaimed", () => {
    const purchase = buyCourse(20000);
    issueSeat(purchase.id, "SEAT-1");

    expect(
      getRefundEligibility(learnerId, courseId, at(2026, 2, 5))
    ).toMatchObject({ eligible: true, amount: 20000 });
  });
});

describe("lesson-completion limit", () => {
  function complete(lessonId: number) {
    testDb
      .insert(schema.lessonProgress)
      .values({
        userId: learnerId,
        lessonId,
        status: schema.LessonProgressStatus.Completed,
        completedAt: at(2026, 2, 3).toISOString(),
      })
      .run();
  }

  it("allows a learner who has completed under half the lessons", () => {
    buyCourse();
    testDb
      .insert(schema.lessons)
      .values({ moduleId, title: "Lesson 3", position: 3 })
      .run();
    complete(lessonIds[0]);

    expect(
      getRefundEligibility(learnerId, courseId, at(2026, 2, 5))
    ).toMatchObject({ eligible: true });
  });

  it("refuses a learner who has completed half the lessons", () => {
    buyCourse();
    complete(lessonIds[0]);

    expect(
      requestRefund(learnerId, courseId, "Finished half of it.", at(2026, 2, 5))
    ).toEqual({ ok: false, reason: "completed_too_much" });
  });
});

function createAdmin() {
  return testDb
    .insert(schema.users)
    .values({
      name: "Admin",
      email: "admin@example.com",
      role: schema.UserRole.Admin,
    })
    .returning()
    .get().id;
}

function enroll() {
  testDb
    .insert(schema.enrollments)
    .values({ userId: learnerId, courseId })
    .run();
}

function pendingRequest(amountPaid = 4000) {
  buyCourse(amountPaid);
  enroll();
  const result = requestRefund(
    learnerId,
    courseId,
    "Not what I expected.",
    at(2026, 2, 5)
  );
  if (!result.ok) throw new Error(`setup failed: ${result.reason}`);
  return result.refund;
}

describe("approveRefund", () => {
  let adminId: number;

  beforeEach(() => {
    adminId = createAdmin();
  });

  it("approves a pending request, records who and when, and refunds what was paid", () => {
    const refund = pendingRequest(1450);

    const result = approveRefund(refund.id, adminId, at(2026, 2, 6));

    expect(result).toMatchObject({
      ok: true,
      refund: {
        id: refund.id,
        status: RefundStatus.Approved,
        amountRefunded: 1450,
        resolvedByUserId: adminId,
        resolvedAt: at(2026, 2, 6).toISOString(),
      },
      learner: { email: "test@example.com" },
      course: { title: "Test Course" },
    });
  });

  it("revokes the learner's enrollment instead of deleting it", () => {
    const refund = pendingRequest();

    approveRefund(refund.id, adminId, at(2026, 2, 6));

    const enrollment = testDb.select().from(schema.enrollments).get();
    expect(enrollment?.revokedAt).toBe(at(2026, 2, 6).toISOString());
  });

  it("reports a request that is no longer pending", () => {
    const refund = pendingRequest();
    approveRefund(refund.id, adminId, at(2026, 2, 6));

    expect(approveRefund(refund.id, adminId, at(2026, 2, 7))).toEqual({
      ok: false,
      reason: "not_pending",
    });
  });

  it("refuses students and instructors, even on their own course", () => {
    const refund = pendingRequest();
    const instructorId = testDb
      .select()
      .from(schema.courses)
      .get()?.instructorId;
    if (instructorId === undefined) throw new Error("no instructor");

    for (const userId of [learnerId, instructorId]) {
      expect(approveRefund(refund.id, userId, at(2026, 2, 6))).toEqual({
        ok: false,
        reason: "not_admin",
      });
    }
    expect(
      getRefundEligibility(learnerId, courseId, at(2026, 2, 6))
    ).toEqual({ eligible: false, reason: "pending" });
  });
});

describe("declineRefund", () => {
  let adminId: number;

  beforeEach(() => {
    adminId = createAdmin();
  });

  it("declines a pending request, recording the decline reason, who and when", () => {
    const refund = pendingRequest();

    const result = declineRefund(
      refund.id,
      adminId,
      "You have finished most of the course.",
      at(2026, 2, 6)
    );

    expect(result).toMatchObject({
      ok: true,
      refund: {
        id: refund.id,
        status: RefundStatus.Declined,
        declineReason: "You have finished most of the course.",
        amountRefunded: null,
        resolvedByUserId: adminId,
        resolvedAt: at(2026, 2, 6).toISOString(),
      },
      learner: { email: "test@example.com" },
      course: { title: "Test Course" },
    });
    const enrollment = testDb.select().from(schema.enrollments).get();
    expect(enrollment?.revokedAt).toBeNull();
  });

  it("refuses a decline without a decline reason and leaves the request pending", () => {
    const refund = pendingRequest();

    for (const declineReason of ["", "   "]) {
      expect(
        declineRefund(refund.id, adminId, declineReason, at(2026, 2, 6))
      ).toEqual({ ok: false, reason: "missing_decline_reason" });
    }
    expect(
      getRefundEligibility(learnerId, courseId, at(2026, 2, 6))
    ).toEqual({ eligible: false, reason: "pending" });
  });

  it("is final: that purchase can never get another refund request", () => {
    const refund = pendingRequest();
    declineRefund(refund.id, adminId, "Too late, sorry.", at(2026, 2, 6));

    expect(
      getRefundEligibility(learnerId, courseId, at(2026, 2, 7))
    ).toEqual({ eligible: false, reason: "declined" });
    expect(
      requestRefund(learnerId, courseId, "Please reconsider.", at(2026, 2, 7))
    ).toEqual({ ok: false, reason: "declined" });
  });

  it("reports a request that is no longer pending", () => {
    const refund = pendingRequest();
    approveRefund(refund.id, adminId, at(2026, 2, 6));

    expect(
      declineRefund(refund.id, adminId, "Too late, sorry.", at(2026, 2, 7))
    ).toEqual({ ok: false, reason: "not_pending" });
  });
});

describe("withdrawRefund", () => {
  it("withdraws the learner's first pending request, which ends the pending state", () => {
    const refund = pendingRequest();

    const result = withdrawRefund(refund.id, learnerId, at(2026, 2, 6));

    expect(result).toMatchObject({
      ok: true,
      refund: { id: refund.id, status: RefundStatus.Withdrawn },
    });
    expect(findPendingRefundRequest(learnerId, courseId)).toBeNull();
  });

  it("refuses a learner withdrawing someone else's request", () => {
    const refund = pendingRequest();
    const otherId = testDb
      .insert(schema.users)
      .values({
        name: "Other",
        email: "other@example.com",
        role: schema.UserRole.Student,
      })
      .returning()
      .get().id;

    expect(withdrawRefund(refund.id, otherId, at(2026, 2, 6))).toEqual({
      ok: false,
      reason: "not_owner",
    });
    expect(findPendingRefundRequest(learnerId, courseId)).toMatchObject({
      id: refund.id,
    });
  });

  it("lets the learner request again, and marks the second request final", () => {
    const first = pendingRequest();
    withdrawRefund(first.id, learnerId, at(2026, 2, 6));

    expect(
      getRefundEligibility(learnerId, courseId, at(2026, 2, 7))
    ).toMatchObject({ eligible: true, final: true });

    const second = requestRefund(
      learnerId,
      courseId,
      "Changed my mind again.",
      at(2026, 2, 7)
    );
    expect(second).toMatchObject({ ok: true, final: true });
    expect(findPendingRefundRequest(learnerId, courseId)).toMatchObject({
      canWithdraw: false,
    });
  });

  it("refuses withdrawing a final request, and a third request", () => {
    const first = pendingRequest();
    withdrawRefund(first.id, learnerId, at(2026, 2, 6));
    const second = requestRefund(learnerId, courseId, "Again.", at(2026, 2, 7));
    if (!second.ok) throw new Error(`setup failed: ${second.reason}`);

    expect(withdrawRefund(second.refund.id, learnerId, at(2026, 2, 8))).toEqual(
      { ok: false, reason: "final" }
    );
    expect(findPendingRefundRequest(learnerId, courseId)).not.toBeNull();

    // Even if the final request were somehow gone, a third is never allowed.
    testDb
      .update(schema.refunds)
      .set({ status: RefundStatus.Withdrawn })
      .where(eq(schema.refunds.id, second.refund.id))
      .run();
    expect(
      requestRefund(learnerId, courseId, "Third time.", at(2026, 2, 8))
    ).toEqual({ ok: false, reason: "requests_used" });
  });

  it("offers a first request as not final, and its pending request as withdrawable", () => {
    buyCourse();
    expect(
      getRefundEligibility(learnerId, courseId, at(2026, 2, 5))
    ).toMatchObject({ eligible: true, final: false });

    requestRefund(learnerId, courseId, "Not for me.", at(2026, 2, 5));
    expect(findPendingRefundRequest(learnerId, courseId)).toMatchObject({
      canWithdraw: true,
    });
  });

  it("refuses a request an admin has already resolved", () => {
    const adminId = createAdmin();
    const refund = pendingRequest();
    approveRefund(refund.id, adminId, at(2026, 2, 6));

    expect(withdrawRefund(refund.id, learnerId, at(2026, 2, 6))).toEqual({
      ok: false,
      reason: "not_pending",
    });
  });

  it("refuses a request that was declined or already withdrawn", () => {
    const adminId = createAdmin();
    const declined = pendingRequest();
    declineRefund(declined.id, adminId, "Outside policy.", at(2026, 2, 6));
    expect(withdrawRefund(declined.id, learnerId, at(2026, 2, 7))).toEqual({
      ok: false,
      reason: "not_pending",
    });

    testDb.delete(schema.refunds).run();
    const withdrawn = requestRefund(learnerId, courseId, "Hmm.", at(2026, 2, 7));
    if (!withdrawn.ok) throw new Error(`setup failed: ${withdrawn.reason}`);
    withdrawRefund(withdrawn.refund.id, learnerId, at(2026, 2, 7));
    expect(
      withdrawRefund(withdrawn.refund.id, learnerId, at(2026, 2, 8))
    ).toEqual({ ok: false, reason: "not_pending" });
  });

  it("reports a resolved final request as no longer pending, not as final", () => {
    const adminId = createAdmin();
    const first = pendingRequest();
    withdrawRefund(first.id, learnerId, at(2026, 2, 6));
    const second = requestRefund(learnerId, courseId, "Again.", at(2026, 2, 7));
    if (!second.ok) throw new Error(`setup failed: ${second.reason}`);
    approveRefund(second.refund.id, adminId, at(2026, 2, 8));

    expect(
      withdrawRefund(second.refund.id, learnerId, at(2026, 2, 8))
    ).toEqual({ ok: false, reason: "not_pending" });
  });

  it("tells an admin resolving after the withdrawal that it is no longer pending", () => {
    const adminId = createAdmin();
    const refund = pendingRequest();
    withdrawRefund(refund.id, learnerId, at(2026, 2, 6));

    expect(approveRefund(refund.id, adminId, at(2026, 2, 6))).toEqual({
      ok: false,
      reason: "not_pending",
    });
    expect(
      declineRefund(refund.id, adminId, "Too late.", at(2026, 2, 6))
    ).toEqual({ ok: false, reason: "not_pending" });
  });
});

describe("refund queue", () => {
  function otherLearnerRequest(email: string, requestedAt: Date) {
    const otherId = testDb
      .insert(schema.users)
      .values({ name: email, email, role: schema.UserRole.Student })
      .returning()
      .get().id;
    const purchase = testDb
      .insert(schema.purchases)
      .values({
        userId: otherId,
        courseId,
        amountPaid: 2500,
        createdAt: PURCHASED_AT.toISOString(),
      })
      .returning()
      .get();
    return testDb
      .insert(schema.refunds)
      .values({
        purchaseId: purchase.id,
        reason: `From ${email}`,
        requestedAt: requestedAt.toISOString(),
      })
      .returning()
      .get();
  }

  it("filters by status, listing resolved requests most recently resolved first, with their outcome", () => {
    const adminId = createAdmin();
    otherLearnerRequest("pending@example.com", at(2026, 2, 2));
    const approved = otherLearnerRequest("approved@example.com", at(2026, 2, 2));
    const firstDeclined = otherLearnerRequest("first@example.com", at(2026, 2, 3));
    const lastDeclined = otherLearnerRequest("last@example.com", at(2026, 2, 2));
    approveRefund(approved.id, adminId, at(2026, 2, 6));
    declineRefund(firstDeclined.id, adminId, "Outside policy.", at(2026, 2, 7));
    declineRefund(lastDeclined.id, adminId, "Course completed.", at(2026, 2, 8));

    const declined = listRefunds(RefundStatus.Declined);
    expect(declined.map((row) => row.learnerEmail)).toEqual([
      "last@example.com",
      "first@example.com",
    ]);
    expect(declined[0]).toMatchObject({
      status: RefundStatus.Declined,
      declineReason: "Course completed.",
      resolvedAt: at(2026, 2, 8).toISOString(),
      resolverName: "Admin",
      amountRefunded: null,
    });

    expect(listRefunds(RefundStatus.Approved)).toMatchObject([
      {
        learnerEmail: "approved@example.com",
        status: RefundStatus.Approved,
        amountRefunded: 2500,
        resolverName: "Admin",
      },
    ]);
    expect(
      listRefunds(RefundStatus.Requested).map((row) => row.learnerEmail)
    ).toEqual(["pending@example.com"]);
  });

  it("lists pending refund requests oldest first, with what an admin needs to decide", () => {
    buyCourse(4000);
    watch(lessonIds[0], 1800);
    watch(lessonIds[1], 3600);
    requestRefund(learnerId, courseId, "Not what I expected.", at(2026, 2, 5));
    otherLearnerRequest("early@example.com", at(2026, 2, 3));

    const queue = listRefunds(RefundStatus.Requested);

    expect(queue.map((row) => row.learnerEmail)).toEqual([
      "early@example.com",
      "test@example.com",
    ]);
    expect(queue[1]).toMatchObject({
      learnerName: "Test User",
      learnerEmail: "test@example.com",
      courseTitle: "Test Course",
      reason: "Not what I expected.",
      requestedAt: at(2026, 2, 5).toISOString(),
      daysSincePurchase: 4,
      hoursWatched: 1.5,
      refundedAmount: 4000,
    });
  });

  it("shows whether each request is the first or the second (final), and lists withdrawn ones", () => {
    const first = pendingRequest();
    withdrawRefund(first.id, learnerId, at(2026, 2, 6));
    requestRefund(learnerId, courseId, "Again.", at(2026, 2, 7));
    otherLearnerRequest("early@example.com", at(2026, 2, 3));

    expect(listRefunds(RefundStatus.Requested)).toMatchObject([
      { learnerEmail: "early@example.com", requestNumber: 1, final: false },
      { learnerEmail: "test@example.com", requestNumber: 2, final: true },
    ]);
    expect(listRefunds(RefundStatus.Withdrawn)).toMatchObject([
      {
        id: first.id,
        status: RefundStatus.Withdrawn,
        requestNumber: 1,
        resolvedAt: at(2026, 2, 6).toISOString(),
      },
    ]);
  });

  it("leaves resolved requests out of the queue and the pending count", () => {
    const resolved = otherLearnerRequest("done@example.com", at(2026, 2, 2));
    testDb
      .update(schema.refunds)
      .set({ status: RefundStatus.Approved })
      .where(eq(schema.refunds.id, resolved.id))
      .run();
    otherLearnerRequest("a@example.com", at(2026, 2, 3));
    otherLearnerRequest("b@example.com", at(2026, 2, 4));

    expect(listRefunds(RefundStatus.Requested).map((row) => row.learnerEmail)).toEqual([
      "a@example.com",
      "b@example.com",
    ]);
    expect(countPendingRefunds()).toBe(2);
  });

  it("counts nothing when no request is pending", () => {
    expect(countPendingRefunds()).toBe(0);
  });
});
