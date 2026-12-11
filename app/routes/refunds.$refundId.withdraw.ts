import { data } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/refunds.$refundId.withdraw";
import { requireUserId } from "~/lib/access.server";
import { parseParams } from "~/lib/validation";
import {
  withdrawRefund,
  type RefundWithdrawalRefusal,
} from "~/lib/refunds.server";

const withdrawParamsSchema = z.object({
  refundId: z.coerce.number().int().positive(),
});

const refusals: Record<
  RefundWithdrawalRefusal,
  { message: string; status: number }
> = {
  not_found: { message: "Refund request not found.", status: 404 },
  // Someone else's request looks the same as one that doesn't exist.
  not_owner: { message: "Refund request not found.", status: 404 },
  not_pending: {
    message: "This refund request has already been dealt with.",
    status: 409,
  },
  final: {
    message: "This is your final refund request, so it can't be withdrawn.",
    status: 403,
  },
};

function refuse(reason: RefundWithdrawalRefusal): never {
  const { message, status } = refusals[reason];
  throw data(message, { status });
}

/**
 * The learner withdraws their first Pending refund request. The course
 * unlocks straight away; the page that posted here revalidates to show it.
 */
export async function action({ params, request }: Route.ActionArgs) {
  const userId = await requireUserId(request);
  const { refundId } = parseParams(params, withdrawParamsSchema);

  const result = withdrawRefund(refundId, userId, new Date());
  if (!result.ok) refuse(result.reason);

  return { withdrawn: true };
}
