import { describe, it, expect, vi, beforeEach } from "vitest";
import * as schema from "~/db/schema";
import { createTestDb, seedBaseData } from "~/test/setup";

let testDb: ReturnType<typeof createTestDb>;

vi.mock("~/db", () => ({
  get db() {
    return testDb;
  },
}));

import { claimSeatCode } from "./seat-codes.server";
import {
  approveRefund,
  declineRefund,
  listRefunds,
  requestRefund,
  withdrawRefund,
} from "./refunds.server";

const PURCHASED_AT = new Date(2026, 2, 1, 12, 0);
const REQUESTED_AT = new Date(2026, 2, 3, 12, 0);
const RESOLVED_AT = new Date(2026, 2, 4, 12, 0);

let buyerId: number;
let teammateId: number;
let adminId: number;
let courseId: number;
let purchaseId: number;

function createUser(email: string, role = schema.UserRole.Student) {
  return testDb
    .insert(schema.users)
    .values({ name: email, email, role })
    .returning()
    .get().id;
}

beforeEach(() => {
  testDb = createTestDb();
  const base = seedBaseData(testDb);
  buyerId = base.user.id;
  courseId = base.course.id;
  teammateId = createUser("teammate@example.com");
  adminId = createUser("admin@example.com", schema.UserRole.Admin);

  purchaseId = testDb
    .insert(schema.purchases)
    .values({
      userId: buyerId,
      courseId,
      amountPaid: 20000,
      createdAt: PURCHASED_AT.toISOString(),
    })
    .returning()
    .get().id;

  const team = testDb.insert(schema.teams).values({}).returning().get();
  for (const code of ["SEAT-1", "SEAT-2"]) {
    testDb
      .insert(schema.coupons)
      .values({ teamId: team.id, courseId, code, purchaseId })
      .run();
  }
});

function requestTeamRefund() {
  const result = requestRefund(
    buyerId,
    courseId,
    "The team moved on.",
    REQUESTED_AT
  );
  if (!result.ok) throw new Error(`setup failed: ${result.reason}`);
  return result.refund;
}

// A claimed seat rules out a refund request, so requestRefund can't set up a
// pending request beside one. Insert the request directly to check that
// approval leaves claimed seats alone.
function requestTeamRefundAnyway() {
  return testDb
    .insert(schema.refunds)
    .values({
      purchaseId,
      reason: "The team moved on.",
      requestedAt: REQUESTED_AT.toISOString(),
    })
    .returning()
    .get();
}

describe("claimSeatCode", () => {
  it("enrolls a teammate who claims an unclaimed seat code", () => {
    expect(claimSeatCode("SEAT-1", teammateId, "")).toMatchObject({
      ok: true,
      enrollment: { userId: teammateId, courseId },
    });
    expect(claimSeatCode("SEAT-1", buyerId, "")).toEqual({
      ok: false,
      error: "Coupon has already been redeemed",
    });
  });

  it("refuses while the purchase has a pending refund request", () => {
    requestTeamRefund();

    expect(claimSeatCode("SEAT-1", teammateId, "")).toEqual({
      ok: false,
      error: "This licence is under review.",
    });
  });

  it("refuses a seat code cancelled by an approved refund, leaving claimed seats alone", () => {
    claimSeatCode("SEAT-1", teammateId, "");
    const refund = requestTeamRefundAnyway();

    const approval = approveRefund(refund.id, adminId, RESOLVED_AT);

    expect(approval).toMatchObject({ ok: true, seatCodesCancelled: 1 });
    expect(claimSeatCode("SEAT-2", teammateId, "")).toEqual({
      ok: false,
      error: "This seat code is no longer valid: its licence was refunded.",
    });
    expect(claimSeatCode("SEAT-1", buyerId, "")).toEqual({
      ok: false,
      error: "Coupon has already been redeemed",
    });
  });

  it("cancels every unclaimed seat code when the request is approved", () => {
    const refund = requestTeamRefund();

    expect(approveRefund(refund.id, adminId, RESOLVED_AT)).toMatchObject({
      ok: true,
      seatCodesCancelled: 2,
    });
    for (const code of ["SEAT-1", "SEAT-2"]) {
      expect(claimSeatCode(code, teammateId, "")).toEqual({
        ok: false,
        error: "This seat code is no longer valid: its licence was refunded.",
      });
    }
  });

  it("lets a learner whose own enrollment was revoked claim a seat", () => {
    testDb
      .insert(schema.enrollments)
      .values({ userId: teammateId, courseId, revokedAt: RESOLVED_AT.toISOString() })
      .run();

    expect(claimSeatCode("SEAT-1", teammateId, "")).toMatchObject({ ok: true });
  });

  it("lets seat codes be claimed again after the request is declined", () => {
    const refund = requestTeamRefund();
    declineRefund(refund.id, adminId, "Outside policy.", RESOLVED_AT);

    expect(claimSeatCode("SEAT-1", teammateId, "")).toMatchObject({ ok: true });
  });

  it("shows the admin queue that a request is for a team purchase, with its seat count", () => {
    requestTeamRefund();
    const soloPurchase = testDb
      .insert(schema.purchases)
      .values({
        userId: teammateId,
        courseId,
        amountPaid: 4000,
        createdAt: PURCHASED_AT.toISOString(),
      })
      .returning()
      .get();
    testDb
      .insert(schema.refunds)
      .values({
        purchaseId: soloPurchase.id,
        reason: "Solo.",
        requestedAt: RESOLVED_AT.toISOString(),
      })
      .run();

    expect(listRefunds(schema.RefundStatus.Requested)).toMatchObject([
      { learnerEmail: "test@example.com", teamPurchase: true, seatCount: 2 },
      { learnerEmail: "teammate@example.com", teamPurchase: false, seatCount: 0 },
    ]);
  });

  it("lets seat codes be claimed again after the request is withdrawn", () => {
    const refund = requestTeamRefund();
    withdrawRefund(refund.id, buyerId, RESOLVED_AT);

    expect(claimSeatCode("SEAT-1", teammateId, "")).toMatchObject({ ok: true });
  });
});
