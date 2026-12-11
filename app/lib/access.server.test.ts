import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "~/db/schema";
import { createTestDb, seedBaseData } from "~/test/setup";

let testDb: ReturnType<typeof createTestDb>;
let signedInUserId: number | null = null;

vi.mock("~/db", () => ({
  get db() {
    return testDb;
  },
}));

vi.mock("~/lib/session", () => ({
  getCurrentUserId: vi.fn(async () => signedInUserId),
}));

vi.mock("~/lib/country.server", () => ({
  resolveCountry: vi.fn(async () => null),
}));

import { getAccess } from "./access.server";

const request = new Request("http://localhost:3000");

let learnerId: number;
let instructorId: number;
let courseId: number;

beforeEach(() => {
  testDb = createTestDb();
  const base = seedBaseData(testDb);
  learnerId = base.user.id;
  instructorId = base.instructor.id;
  courseId = base.course.id;
  signedInUserId = learnerId;
});

function enroll(revokedAt: string | null = null) {
  testDb
    .insert(schema.enrollments)
    .values({ userId: learnerId, courseId, revokedAt })
    .run();
  return testDb
    .insert(schema.purchases)
    .values({ userId: learnerId, courseId, amountPaid: 4000 })
    .returning()
    .get();
}

function askForRefund(purchaseId: number, status: schema.RefundStatus) {
  testDb
    .insert(schema.refunds)
    .values({ purchaseId, status, reason: "Not what I expected" })
    .run();
}

describe("getAccess", () => {
  it("lets an enrolled learner view the course content", async () => {
    enroll();

    expect(await getAccess(request, courseId)).toMatchObject({
      enrolled: true,
      canViewContent: true,
    });
  });

  it("treats a Revoked enrollment as no access", async () => {
    enroll(new Date(2026, 2, 6).toISOString());

    expect(await getAccess(request, courseId)).toMatchObject({
      enrolled: false,
      canViewContent: false,
    });
  });

  it("leaves the course's own instructor able to view content", async () => {
    signedInUserId = instructorId;

    expect(await getAccess(request, courseId)).toMatchObject({
      isStaff: true,
      canViewContent: true,
    });
  });

  it("locks the course for a learner with a Pending refund request", async () => {
    const purchase = enroll();
    askForRefund(purchase.id, schema.RefundStatus.Requested);

    expect(await getAccess(request, courseId)).toMatchObject({
      enrolled: true,
      lockReason: "refund_pending",
      canViewContent: false,
    });
  });

  it("exposes the pending request so the lock message can offer to withdraw it", async () => {
    const purchase = enroll();
    askForRefund(purchase.id, schema.RefundStatus.Requested);

    expect(await getAccess(request, courseId)).toMatchObject({
      lockReason: "refund_pending",
      pendingRefund: { canWithdraw: true },
    });
  });

  it("unlocks the course once the refund request is withdrawn", async () => {
    const purchase = enroll();
    askForRefund(purchase.id, schema.RefundStatus.Withdrawn);

    expect(await getAccess(request, courseId)).toMatchObject({
      enrolled: true,
      lockReason: null,
      pendingRefund: null,
      canViewContent: true,
    });
  });

  it("unlocks the course once the refund request is declined", async () => {
    const purchase = enroll();
    askForRefund(purchase.id, schema.RefundStatus.Declined);

    expect(await getAccess(request, courseId)).toMatchObject({
      enrolled: true,
      lockReason: null,
      canViewContent: true,
    });
  });

  it("leaves the owning instructor able to view content while a learner's refund is pending", async () => {
    const purchase = enroll();
    askForRefund(purchase.id, schema.RefundStatus.Requested);
    signedInUserId = instructorId;

    expect(await getAccess(request, courseId)).toMatchObject({
      isOwningInstructor: true,
      lockReason: null,
      canViewContent: true,
    });
  });

  it("does not lock an admin out over their own Pending refund request", async () => {
    testDb
      .update(schema.users)
      .set({ role: schema.UserRole.Admin })
      .where(eq(schema.users.id, learnerId))
      .run();
    const purchase = enroll();
    askForRefund(purchase.id, schema.RefundStatus.Requested);

    expect(await getAccess(request, courseId)).toMatchObject({
      isStaff: true,
      lockReason: null,
      canViewContent: true,
    });
  });
});
