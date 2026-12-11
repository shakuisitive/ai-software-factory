import { describe, it, expect, vi, beforeEach } from "vitest";
import * as schema from "~/db/schema";
import { RefundStatus } from "~/db/schema";
import { createTestDb, seedBaseData } from "~/test/setup";

let testDb: ReturnType<typeof createTestDb>;
let instructorId: number;

vi.mock("~/db", () => ({
  get db() {
    return testDb;
  },
}));

// The session is the boundary: the real access check then finds the seeded
// instructor in the test database.
vi.mock("~/lib/session", () => ({
  getCurrentUserId: async () => instructorId,
}));

import { loader } from "./instructor.analytics";

let courseId: number;
let learnerId: number;

const DAY = 86_400_000;
const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY).toISOString();

beforeEach(() => {
  testDb = createTestDb();
  const base = seedBaseData(testDb);
  instructorId = base.instructor.id;
  courseId = base.course.id;
  learnerId = base.user.id;
});

function addLearner(name: string) {
  return testDb
    .insert(schema.users)
    .values({
      name,
      email: `${name.toLowerCase()}@example.com`,
      role: schema.UserRole.Student,
    })
    .returning()
    .get().id;
}

function buy(
  userId: number,
  amountPaid: number,
  createdAt = daysAgo(2),
  country: string | null = null
) {
  const purchase = testDb
    .insert(schema.purchases)
    .values({ userId, courseId, amountPaid, createdAt, country })
    .returning()
    .get();
  testDb
    .insert(schema.enrollments)
    .values({ userId, courseId, enrolledAt: createdAt })
    .run();
  return purchase;
}

function refund(
  purchaseId: number,
  status: RefundStatus,
  amountRefunded: number | null
) {
  testDb
    .insert(schema.refunds)
    .values({
      purchaseId,
      status,
      reason: "Not for me.",
      amountRefunded,
      resolvedAt: status === RefundStatus.Requested ? null : daysAgo(1),
    })
    .run();
}

async function load(search = "") {
  const url = new URL(`http://localhost/instructor/analytics${search}`);
  return loader({
    request: new Request(url),
    url,
    params: {},
    context: {},
  } as unknown as Parameters<typeof loader>[0]);
}

describe("instructor analytics revenue", () => {
  it("takes approved refunds off the summary, and the fee only on what is left", async () => {
    const refunded = buy(learnerId, 10000);
    refund(refunded.id, RefundStatus.Approved, 10000);
    buy(addLearner("Kept"), 5000);

    const { summary } = await load();

    expect(summary).toEqual({
      grossCents: 15000,
      refundedCents: 10000,
      revenueCents: 5000,
      feeCents: 1000,
      netCents: 4000,
      purchaseCount: 2,
    });
  });

  it("ignores refund requests that were never approved", async () => {
    const pending = buy(learnerId, 4000);
    refund(pending.id, RefundStatus.Requested, null);
    const declined = buy(addLearner("Declined"), 4000);
    refund(declined.id, RefundStatus.Declined, null);
    const withdrawn = buy(addLearner("Withdrawn"), 4000);
    refund(withdrawn.id, RefundStatus.Withdrawn, null);

    const { summary } = await load();

    expect(summary.refundedCents).toBe(0);
    expect(summary.revenueCents).toBe(12000);
  });

  it("takes a refund off the month the purchase was made, not the month it was approved", async () => {
    const purchasedAt = daysAgo(100);
    const refunded = buy(learnerId, 6000, purchasedAt);
    refund(refunded.id, RefundStatus.Approved, 6000);
    buy(addLearner("Kept"), 3000, purchasedAt);
    buy(addLearner("Recent"), 1000, daysAgo(1));

    const { series } = await load("?range=all");
    const month = (iso: string) =>
      series.points.find((point) => point.bucket === iso.slice(0, 7));

    expect(month(purchasedAt)).toMatchObject({
      revenueCents: 3000,
      netCents: 2400,
    });
    expect(month(daysAgo(1))).toMatchObject({
      revenueCents: 1000,
      netCents: 800,
    });
  });

  it("takes approved refunds off the course table", async () => {
    const refunded = buy(learnerId, 8000);
    refund(refunded.id, RefundStatus.Approved, 8000);
    buy(addLearner("Kept"), 2000);

    const { courses } = await load();

    expect(courses).toEqual([
      expect.objectContaining({
        courseId,
        grossCents: 10000,
        refundedCents: 8000,
        revenueCents: 2000,
        feeCents: 400,
        netCents: 1600,
        purchaseCount: 2,
      }),
    ]);
  });

  it("takes approved refunds off revenue per student and buyer spend", async () => {
    const partlyRefunded = buy(learnerId, 4000);
    refund(partlyRefunded.id, RefundStatus.Approved, 3000);
    const keptId = addLearner("Kept");
    buy(keptId, 2000);

    const { audience, buyers } = await load();

    expect(audience.revenuePerStudentCents).toBe(1500);
    // The kept $20 now outranks the $40 that was mostly refunded.
    expect(buyers).toMatchObject([
      { userId: keptId, spendCents: 2000 },
      { userId: learnerId, spendCents: 1000 },
    ]);
  });

  it("takes an approved refund off a team purchase's seat holders", async () => {
    const managerId = addLearner("Manager");
    const team = testDb
      .insert(schema.purchases)
      .values({
        userId: managerId,
        courseId,
        amountPaid: 6000,
        createdAt: daysAgo(2),
      })
      .returning()
      .get();
    const teamId = testDb.insert(schema.teams).values({}).returning().get().id;
    for (const [index, holder] of [learnerId, addLearner("Seat")].entries()) {
      testDb
        .insert(schema.coupons)
        .values({
          code: `SEAT-${index}`,
          teamId,
          courseId,
          purchaseId: team.id,
          redeemedByUserId: holder,
        })
        .run();
      testDb
        .insert(schema.enrollments)
        .values({ userId: holder, courseId, enrolledAt: daysAgo(1) })
        .run();
    }
    refund(team.id, RefundStatus.Approved, 2000);

    const { audience } = await load();

    expect(audience.revenuePerStudentCents).toBe(2000);
  });

  it("takes approved refunds off the country it was bought from", async () => {
    const refunded = buy(learnerId, 6000, daysAgo(2), "US");
    refund(refunded.id, RefundStatus.Approved, 6000);
    buy(addLearner("Kept"), 1000, daysAgo(2), "US");
    buy(addLearner("Indian"), 3000, daysAgo(2), "IN");

    const { countries } = await load(`?tab=course&course=${courseId}`);

    expect(countries).toMatchObject({ revenueCents: 4000, netCents: 3200 });
    // India now out-earns the US, so it leads and holds the larger share.
    expect(countries?.rows).toMatchObject([
      { country: "IN", revenueCents: 3000, netCents: 2400, sharePercent: 75 },
      { country: "US", revenueCents: 1000, netCents: 800, sharePercent: 25 },
    ]);
  });
});
