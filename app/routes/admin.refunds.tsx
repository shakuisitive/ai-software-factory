import { useEffect, useState } from "react";
import { useFetcher } from "react-router";
import { toast } from "sonner";
import { z } from "zod";
import type { Route } from "./+types/admin.refunds";
import { requireUserId } from "~/lib/access.server";
import { parseFormData } from "~/lib/validation";
import { RefundStatus, UserRole, users } from "~/db/schema";
import { db } from "~/db";
import { eq } from "drizzle-orm";
import {
  approveRefund,
  declineRefund,
  listRefunds,
  REFUND_QUEUE_STATUSES,
  type RefundQueueStatus,
  type RefundResolutionRefusal,
} from "~/lib/refunds.server";
import { cn, formatPrice } from "~/lib/utils";
import { Card, CardContent } from "~/components/ui/card";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { AlertTriangle, ReceiptText } from "lucide-react";
import { data, isRouteErrorResponse, Link } from "react-router";

const MISSING_DECLINE_REASON =
  "Tell the learner why their refund request is declined.";

const adminRefundActionSchema = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal("approve"),
    refundId: z.coerce.number().int(),
  }),
  z.object({
    intent: z.literal("decline"),
    refundId: z.coerce.number().int(),
    declineReason: z
      .string()
      .trim()
      .min(1, MISSING_DECLINE_REASON)
      .max(1000, "Please keep the decline reason under 1000 characters."),
  }),
]);

const queueFilterSchema = z
  .enum(REFUND_QUEUE_STATUSES)
  .catch(RefundStatus.Requested);

const queueFilters: { status: RefundQueueStatus; label: string }[] = [
  { status: RefundStatus.Requested, label: "Pending" },
  { status: RefundStatus.Approved, label: "Approved" },
  { status: RefundStatus.Declined, label: "Declined" },
  { status: RefundStatus.Withdrawn, label: "Withdrawn" },
];

const emptyQueueMessages: Record<RefundQueueStatus, string> = {
  [RefundStatus.Requested]: "No pending refund requests.",
  [RefundStatus.Approved]: "No approved refunds yet.",
  [RefundStatus.Declined]: "No declined refunds yet.",
  [RefundStatus.Withdrawn]: "No withdrawn refund requests yet.",
};

const queueDescriptions: Record<RefundQueueStatus, string> = {
  [RefundStatus.Requested]: "Pending refund requests, oldest first",
  [RefundStatus.Approved]: "Approved refunds, most recently resolved first",
  [RefundStatus.Declined]: "Declined refunds, most recently resolved first",
  [RefundStatus.Withdrawn]:
    "Refund requests the learner withdrew, most recently withdrawn first",
};

async function requireAdmin(request: Request) {
  const userId = await requireUserId(request);
  const user = db.select().from(users).where(eq(users.id, userId)).get();

  if (!user || user.role !== UserRole.Admin) {
    throw data("Only admins can review refund requests.", { status: 403 });
  }

  return user;
}

const resolutionRefusals: Record<
  RefundResolutionRefusal,
  { message: string; status: number }
> = {
  not_admin: {
    message: "Only admins can review refund requests.",
    status: 403,
  },
  not_found: { message: "Refund request not found.", status: 404 },
  not_pending: {
    message:
      "This refund request is no longer pending. Someone else may have resolved it, or the learner withdrew it.",
    status: 409,
  },
  missing_decline_reason: {
    message: MISSING_DECLINE_REASON,
    status: 400,
  },
};

/**
 * The email the learner gets when their Refund request is approved. There is
 * no mail transport wired up yet, so the built message goes to the server log.
 */
function buildRefundApprovedEmail(input: {
  learnerName: string;
  learnerEmail: string;
  courseTitle: string;
  amount: number;
}) {
  return {
    to: input.learnerEmail,
    subject: `Refund approved — ${input.courseTitle}`,
    body: [
      `Hi ${input.learnerName},`,
      "",
      `Your refund request for "${input.courseTitle}" has been approved.`,
      `You will get back ${formatPrice(input.amount)}, the amount you paid.`,
      "",
      "Your access to the course has ended.",
      "",
      "— The Cadence team",
    ].join("\n"),
  };
}

/**
 * The email the learner gets when their Refund request is declined, with the
 * admin's Decline reason. Like the approval email, it goes to the server log.
 */
function buildRefundDeclinedEmail(input: {
  learnerName: string;
  learnerEmail: string;
  courseTitle: string;
  declineReason: string;
}) {
  return {
    to: input.learnerEmail,
    subject: `Refund declined — ${input.courseTitle}`,
    body: [
      `Hi ${input.learnerName},`,
      "",
      `Your refund request for "${input.courseTitle}" has been declined.`,
      "",
      "Our reason:",
      input.declineReason,
      "",
      "You keep your access to the course. This purchase cannot get another refund request.",
      "",
      "— The Cadence team",
    ].join("\n"),
  };
}

function logEmail(email: { to: string; subject: string; body: string }) {
  console.log(`[email] to=${email.to} subject=${email.subject}\n${email.body}`);
}

export function meta() {
  return [
    { title: "Refund Requests — Cadence" },
    { name: "description", content: "Review refund requests" },
  ];
}

export async function loader({ request }: Route.LoaderArgs) {
  await requireAdmin(request);
  const status = queueFilterSchema.parse(
    new URL(request.url).searchParams.get("status")
  );
  return { status, refundRequests: listRefunds(status) };
}

export async function action({ request }: Route.ActionArgs) {
  const admin = await requireAdmin(request);

  const formData = await request.formData();
  const parsed = parseFormData(formData, adminRefundActionSchema);

  if (!parsed.success) {
    return data({ errors: parsed.errors }, { status: 400 });
  }

  if (parsed.data.intent === "decline") {
    const result = declineRefund(
      parsed.data.refundId,
      admin.id,
      parsed.data.declineReason,
      new Date()
    );

    if (!result.ok) {
      const { message, status } = resolutionRefusals[result.reason];
      throw data(message, { status });
    }

    logEmail(
      buildRefundDeclinedEmail({
        learnerName: result.learner.name,
        learnerEmail: result.learner.email,
        courseTitle: result.course.title,
        declineReason: result.declineReason,
      })
    );

    return { resolved: RefundStatus.Declined };
  }

  const result = approveRefund(parsed.data.refundId, admin.id, new Date());

  if (!result.ok) {
    const { message, status } = resolutionRefusals[result.reason];
    throw data(message, { status });
  }

  logEmail(
    buildRefundApprovedEmail({
      learnerName: result.learner.name,
      learnerEmail: result.learner.email,
      courseTitle: result.course.title,
      amount: result.amount,
    })
  );

  return { resolved: RefundStatus.Approved };
}

// A purchase has at most two requests, so 1st and 2nd are all we need.
function ordinal(requestNumber: number) {
  return requestNumber === 1 ? "1st" : "2nd";
}

function formatHours(hours: number) {
  return `${hours.toFixed(1)} h`;
}

type RefundRequestRow =
  Route.ComponentProps["loaderData"]["refundRequests"][number];

type ActionData = {
  resolved?: RefundStatus;
  errors?: Record<string, string>;
};

function ResolveRefundRequest({
  refundRequest,
}: {
  refundRequest: RefundRequestRow;
}) {
  const fetcher = useFetcher<ActionData>();
  const [isDeclining, setIsDeclining] = useState(false);
  const isSubmitting = fetcher.state !== "idle";
  const submittingIntent = fetcher.formData?.get("intent");

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;

    const firstError = Object.values(fetcher.data.errors ?? {})[0];
    if (firstError) {
      toast.error(firstError);
    } else if (fetcher.data.resolved === RefundStatus.Approved) {
      toast.success(`Refund request approved for ${refundRequest.learnerName}.`);
    } else if (fetcher.data.resolved === RefundStatus.Declined) {
      toast.success(`Refund request declined for ${refundRequest.learnerName}.`);
    }
  }, [fetcher.state, fetcher.data, refundRequest.learnerName]);

  if (isDeclining) {
    return (
      <fetcher.Form method="post" className="mt-4 space-y-2">
        <input type="hidden" name="intent" value="decline" />
        <input type="hidden" name="refundId" value={refundRequest.id} />
        <label
          htmlFor={`decline-reason-${refundRequest.id}`}
          className="text-sm font-medium"
        >
          Decline reason
        </label>
        <Textarea
          id={`decline-reason-${refundRequest.id}`}
          name="declineReason"
          rows={3}
          required
          placeholder="The learner sees this in their email and on their settings page."
        />
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setIsDeclining(false)}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant="destructive"
            size="sm"
            disabled={isSubmitting}
          >
            {isSubmitting ? "Declining…" : "Decline refund"}
          </Button>
        </div>
      </fetcher.Form>
    );
  }

  return (
    <div className="mt-4 flex justify-end gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={isSubmitting}
        onClick={() => setIsDeclining(true)}
      >
        Decline
      </Button>
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="approve" />
        <input type="hidden" name="refundId" value={refundRequest.id} />
        <Button type="submit" size="sm" disabled={isSubmitting}>
          {submittingIntent === "approve" ? "Approving…" : "Approve"}
        </Button>
      </fetcher.Form>
    </div>
  );
}

function RefundOutcome({ refundRequest }: { refundRequest: RefundRequestRow }) {
  const resolvedOn = refundRequest.resolvedAt
    ? new Date(refundRequest.resolvedAt).toLocaleDateString()
    : null;
  const resolvedBy = refundRequest.resolverName ?? "an admin";

  if (refundRequest.status === RefundStatus.Approved) {
    return (
      <p className="mt-4 text-sm text-muted-foreground">
        Approved by {resolvedBy}
        {resolvedOn && ` on ${resolvedOn}`}
        {refundRequest.amountRefunded !== null &&
          ` · ${formatPrice(refundRequest.amountRefunded)} refunded`}
      </p>
    );
  }

  if (refundRequest.status === RefundStatus.Withdrawn) {
    return (
      <p className="mt-4 text-sm text-muted-foreground">
        Withdrawn by the learner
        {resolvedOn && ` on ${resolvedOn}`}
      </p>
    );
  }

  return (
    <div className="mt-4 text-sm">
      <p className="text-muted-foreground">
        Declined by {resolvedBy}
        {resolvedOn && ` on ${resolvedOn}`}
      </p>
      {refundRequest.declineReason && (
        <p className="mt-2 whitespace-pre-wrap">
          <span className="font-medium">Decline reason: </span>
          {refundRequest.declineReason}
        </p>
      )}
    </div>
  );
}

function RefundRequestCard({
  refundRequest,
}: {
  refundRequest: RefundRequestRow;
}) {
  return (
    <Card>
      <CardContent className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="font-medium">{refundRequest.learnerName}</div>
            <div className="text-sm text-muted-foreground">
              {refundRequest.learnerEmail}
            </div>
            <Link
              to={`/courses/${refundRequest.courseSlug}`}
              className="mt-1 inline-block text-sm hover:underline"
            >
              {refundRequest.courseTitle}
            </Link>
            {refundRequest.teamPurchase && (
              <div className="mt-1 text-sm text-muted-foreground">
                Team purchase · {refundRequest.seatCount}{" "}
                {refundRequest.seatCount === 1 ? "seat" : "seats"}
              </div>
            )}
          </div>
          <div className="text-right">
            <div className="text-lg font-semibold">
              {formatPrice(refundRequest.refundedAmount)}
            </div>
            <div className="text-xs text-muted-foreground">Refunded amount</div>
          </div>
        </div>

        <p className="mt-4 whitespace-pre-wrap rounded-md bg-muted/50 p-3 text-sm">
          {refundRequest.reason}
        </p>

        <dl className="mt-4 grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
          <div>
            <dt className="text-xs text-muted-foreground">Requested</dt>
            <dd>{new Date(refundRequest.requestedAt).toLocaleDateString()}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">
              Days since purchase
            </dt>
            <dd>{refundRequest.daysSincePurchase}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Hours watched</dt>
            <dd>{formatHours(refundRequest.hoursWatched)}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Request</dt>
            <dd>
              {refundRequest.final
                ? `${ordinal(refundRequest.requestNumber)} (final)`
                : ordinal(refundRequest.requestNumber)}
            </dd>
          </div>
        </dl>

        {refundRequest.status === RefundStatus.Requested ? (
          <ResolveRefundRequest refundRequest={refundRequest} />
        ) : (
          <RefundOutcome refundRequest={refundRequest} />
        )}
      </CardContent>
    </Card>
  );
}

export default function AdminRefunds({ loaderData }: Route.ComponentProps) {
  const { status, refundRequests } = loaderData;

  return (
    <div className="mx-auto max-w-4xl p-6 lg:p-8">
      <nav className="mb-6 text-sm text-muted-foreground">
        <Link to="/" className="hover:text-foreground">
          Home
        </Link>
        <span className="mx-2">/</span>
        <span className="text-foreground">Refund Requests</span>
      </nav>

      <div className="mb-6">
        <h1 className="text-3xl font-bold">Refund Requests</h1>
        <p className="mt-1 text-muted-foreground">
          {queueDescriptions[status]}
        </p>
      </div>

      <div className="mb-6 flex gap-2" role="tablist">
        {queueFilters.map((filter) => (
          <Link
            key={filter.status}
            to={
              filter.status === RefundStatus.Requested
                ? "/admin/refunds"
                : `/admin/refunds?status=${filter.status}`
            }
            role="tab"
            aria-selected={filter.status === status}
            className={cn(
              "rounded-full border px-3 py-1 text-sm",
              filter.status === status
                ? "border-foreground bg-foreground text-background"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {filter.label}
          </Link>
        ))}
      </div>

      {refundRequests.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center">
            <ReceiptText className="mx-auto mb-3 size-8 text-muted-foreground/50" />
            <p className="text-muted-foreground">
              {emptyQueueMessages[status]}
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {refundRequests.map((refundRequest) => (
            <RefundRequestCard
              key={refundRequest.id}
              refundRequest={refundRequest}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  let title = "Something went wrong";
  let message = "An unexpected error occurred while loading refund requests.";

  if (isRouteErrorResponse(error)) {
    if (error.status === 401) {
      title = "Sign in required";
    } else if (error.status === 403) {
      title = "Access denied";
    } else if (error.status === 409) {
      title = "Already resolved";
    } else {
      title = `Error ${error.status}`;
    }
    message = typeof error.data === "string" ? error.data : error.statusText;
  }

  return (
    <div className="flex min-h-[50vh] items-center justify-center p-6">
      <div className="text-center">
        <AlertTriangle className="mx-auto mb-4 size-12 text-muted-foreground" />
        <h1 className="mb-2 text-2xl font-bold">{title}</h1>
        <p className="mb-6 text-muted-foreground">{message}</p>
        <div className="flex items-center justify-center gap-3">
          <Link to="/admin/refunds">
            <Button variant="outline">Back to refund requests</Button>
          </Link>
          <Link to="/">
            <Button>Go Home</Button>
          </Link>
        </div>
      </div>
    </div>
  );
}
