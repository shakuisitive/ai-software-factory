import { describe, it, expect, vi, beforeEach } from "vitest";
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
  testDb
    .insert(schema.purchases)
    .values({ userId: learnerId, courseId, amountPaid: 4000 })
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
});
