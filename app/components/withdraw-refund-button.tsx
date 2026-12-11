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
  const fetcher = useFetcher<{ ok: boolean; error?: string }>();
  const isSubmitting = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;
    if (fetcher.data.ok) {
      toast.success("Refund request withdrawn. The course is unlocked.");
    } else if (fetcher.data.error) {
      toast.error(fetcher.data.error);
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
