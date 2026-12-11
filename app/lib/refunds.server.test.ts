import { describe, it, expect, vi, beforeEach } from "vitest";
import * as schema from "~/db/schema";
import { RefundStatus } from "~/db/schema";
import { createTestDb, seedBaseData } from "~/test/setup";

let testDb: ReturnType<typeof createTestDb>;

vi.mock("~/db", () => ({
  get db() {
    return testDb;
  },
}));

import { getRefundEligibility, requestRefund } from "./refunds.server";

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
