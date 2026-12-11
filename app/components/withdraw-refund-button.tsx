import { useEffect } from "react";
import { useFetcher } from "react-router";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";

/**
 * Withdraws the learner's first Pending refund request. The course unlocks
 * straight away, and the page this sits on reloads its data to show it.
 */
export function WithdrawRefundButton({
  refundId,
  className,
}: {
  refundId: number;
  className?: string;
}) {
  // A refusal is thrown by the action and shown by the page's error boundary.
  const fetcher = useFetcher<{ withdrawn: boolean }>();
  const isSubmitting = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.withdrawn) {
      toast.success("Refund request withdrawn. The course is unlocked.");
    }
  }, [fetcher.state, fetcher.data]);

  return (
    <fetcher.Form
      method="post"
      action={`/refunds/${refundId}/withdraw`}
      className={className}
    >
      <Button type="submit" variant="outline" size="sm" disabled={isSubmitting}>
        {isSubmitting ? "Withdrawing..." : "Withdraw refund request"}
      </Button>
    </fetcher.Form>
  );
}
