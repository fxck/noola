import { type PaymentStatus, PAYMENT_STATUS_LABEL, formatMoney } from "@/lib/companies";
import { cn } from "@/lib/utils";

/** Renders nothing when the status is unknown. `flagLapsed` colours a lapsed client, for a page or a rail about that one client. */
export function PaymentStatusText({ status, flagLapsed, className }: { status: PaymentStatus | null | undefined; flagLapsed?: boolean; className?: string }) {
  if (!status) return null;
  return (
    <span className={cn("whitespace-nowrap", status !== "paying" && "text-muted-foreground", status === "lapsed" && flagLapsed && "text-warning", className)}>
      {PAYMENT_STATUS_LABEL[status]}
    </span>
  );
}

/** A credit balance. A negative one is coloured, because the client owes money. */
export function BalanceText({ amount, currency }: { amount: number; currency: string | null }) {
  return <span className={cn("tabular-nums", amount < 0 && "text-warning")}>{formatMoney(amount, currency)}</span>;
}
