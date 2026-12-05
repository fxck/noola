import { useEffect, useState } from "react";
import { Clock, Mail, MailCheck, MailOpen, MailX, Reply, type LucideIcon } from "lucide-react";
import { type MailReport, fetchMailReports, relativeTime } from "@/lib/tickets";
import { cn } from "@/lib/utils";

/** The ticket's mail reports, refetched on `refreshKey`. Storing a report emits a ticket event, which bumps it. */
export function useMailReports(ticketId: string, refreshKey: number): MailReport[] {
  const [loaded, setLoaded] = useState<{ ticketId: string; rows: MailReport[] } | null>(null);

  useEffect(() => {
    let live = true;
    fetchMailReports(ticketId)
      .then((rows) => live && setLoaded({ ticketId, rows }))
      .catch(() => live && setLoaded((prev) => (prev?.ticketId === ticketId ? prev : { ticketId, rows: [] })));
    return () => {
      live = false;
    };
  }, [ticketId, refreshKey]);

  return loaded?.ticketId === ticketId ? loaded.rows : [];
}

function describeReport(r: MailReport): { text: string; Icon: LucideIcon; tone: string } {
  const to = r.recipient ? ` to ${r.recipient}` : "";
  const who = r.recipient ?? "the recipient";
  const detail = r.detail ? `: ${r.detail}` : "";
  switch (r.kind) {
    case "delivered":
      return { text: `Delivered${to}`, Icon: MailCheck, tone: "" };
    case "delayed":
      return { text: `Delivery${to} delayed${detail}`, Icon: Clock, tone: "text-warning" };
    case "failed":
      return { text: `Delivery${to} failed${detail}`, Icon: MailX, tone: "text-destructive" };
    case "unknown":
      return { text: `Delivery report${to}${detail}`, Icon: Mail, tone: "" };
    case "read":
      return { text: `Read by ${who}`, Icon: MailOpen, tone: "" };
    case "auto_reply":
      return { text: `Automatic reply from ${who}${detail}`, Icon: Reply, tone: "" };
    default:
      return { text: "Mail report received", Icon: MailCheck, tone: "" };
  }
}

/** One automated email about the conversation, as a quiet line in the thread. */
export function MailReportLine({ report }: { report: MailReport }) {
  const { text, Icon, tone } = describeReport(report);
  const reporter = report.kind === "delivered" && report.reporter ? ` · reported by ${report.reporter}` : "";
  return (
    <li className="flex items-start gap-1.5 pl-10 text-micro text-muted-foreground">
      <Icon className={cn("mt-px size-3 shrink-0", tone || "text-muted-foreground/70")} aria-hidden />
      <span className="min-w-0 break-words">
        <span className={tone}>{text}</span>
        {reporter && <span className="text-muted-foreground/70">{reporter}</span>}
        <span className="text-muted-foreground/70" title={new Date(report.created_at).toLocaleString()}>
          {" "}· {relativeTime(report.created_at)}
        </span>
      </span>
    </li>
  );
}
