import { useEffect } from "react";
import { useFetcher } from "react-router";
import { toast } from "sonner";
import { z } from "zod";
import type { Route } from "./+types/admin.refunds";
import { requireUserId } from "~/lib/access.server";
import { parseFormData } from "~/lib/validation";
import { UserRole, users } from "~/db/schema";
import { db } from "~/db";
import { eq } from "drizzle-orm";
import {
  approveRefund,
  listPendingRefunds,
  type RefundResolutionRefusal,
} from "~/lib/refunds.server";
import { formatPrice } from "~/lib/utils";
import { Card, CardContent } from "~/components/ui/card";
import { Button } from "~/components/ui/button";
import { AlertTriangle, ReceiptText } from "lucide-react";
import { data, isRouteErrorResponse, Link } from "react-router";

const adminRefundActionSchema = z.object({
  intent: z.literal("approve"),
  refundId: z.coerce.number().int(),
});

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

export function meta() {
  return [
    { title: "Refund Requests — Cadence" },
    { name: "description", content: "Review pending refund requests" },
  ];
}

export async function loader({ request }: Route.LoaderArgs) {
  await requireAdmin(request);
  return { refundRequests: listPendingRefunds() };
}

export async function action({ request }: Route.ActionArgs) {
  const admin = await requireAdmin(request);

  const formData = await request.formData();
  const parsed = parseFormData(formData, adminRefundActionSchema);

  if (!parsed.success) {
    throw data("Invalid refund action.", { status: 400 });
  }

  const result = approveRefund(parsed.data.refundId, admin.id, new Date());

  if (!result.ok) {
    const { message, status } = resolutionRefusals[result.reason];
    throw data(message, { status });
  }

  const email = buildRefundApprovedEmail({
    learnerName: result.learner.name,
    learnerEmail: result.learner.email,
    courseTitle: result.course.title,
    amount: result.amount,
  });

  console.log(
    `[email] to=${email.to} subject=${email.subject}\n${email.body}`
  );

  return { approved: true };
}

function formatHours(hours: number) {
  return `${hours.toFixed(1)} h`;
}

type RefundRequestRow = Route.ComponentProps["loaderData"]["refundRequests"][number];

function RefundRequestCard({ refundRequest }: { refundRequest: RefundRequestRow }) {
  const fetcher = useFetcher<typeof action>();
  const isApproving = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.approved) {
      toast.success(
        `Refund request approved for ${refundRequest.learnerName}.`
      );
    }
  }, [fetcher.state, fetcher.data, refundRequest.learnerName]);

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

        <dl className="mt-4 grid grid-cols-3 gap-4 text-sm">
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
        </dl>

        <fetcher.Form method="post" className="mt-4 flex justify-end">
          <input type="hidden" name="intent" value="approve" />
          <input type="hidden" name="refundId" value={refundRequest.id} />
          <Button type="submit" size="sm" disabled={isApproving}>
            {isApproving ? "Approving…" : "Approve"}
          </Button>
        </fetcher.Form>
      </CardContent>
    </Card>
  );
}

export default function AdminRefunds({ loaderData }: Route.ComponentProps) {
  const { refundRequests } = loaderData;

  return (
    <div className="mx-auto max-w-4xl p-6 lg:p-8">
      <nav className="mb-6 text-sm text-muted-foreground">
        <Link to="/" className="hover:text-foreground">
          Home
        </Link>
        <span className="mx-2">/</span>
        <span className="text-foreground">Refund Requests</span>
      </nav>

      <div className="mb-8">
        <h1 className="text-3xl font-bold">Refund Requests</h1>
        <p className="mt-1 text-muted-foreground">
          Pending refund requests, oldest first
        </p>
      </div>

      {refundRequests.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center">
            <ReceiptText className="mx-auto mb-3 size-8 text-muted-foreground/50" />
            <p className="text-muted-foreground">
              No pending refund requests.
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
