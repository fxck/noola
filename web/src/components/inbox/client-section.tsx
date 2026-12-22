import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { CreditCard } from "lucide-react";
import { formatSpend } from "@/lib/companies";
import { type ContactClient, bannedClients, fetchContact, syncedClients } from "@/lib/contacts";
import { relativeTime } from "@/lib/tickets";
import { BalanceText, PaymentStatusText } from "@/components/customers/payment-facts";
import { FactRow, RailSection } from "@/components/ui/rail";

/** The live and banned clients of a ticket's contact, with what they pay. Renders nothing without one, and when the contact can't be loaded.
 *  The caller has to key it by the contact, so that switching tickets never shows the previous contact's clients. */
export function ClientSection({ contactId }: { contactId: string }) {
  const [clients, setClients] = useState<ContactClient[]>([]);
  useEffect(() => {
    let live = true;
    fetchContact(contactId)
      .then((c) => live && setClients([...syncedClients(c), ...bannedClients(c)]))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [contactId]);

  if (clients.length === 0) return null;
  return (
    <RailSection
      id="client"
      icon={CreditCard}
      title={clients.length > 1 ? "Clients" : "Client"}
      count={clients.length > 1 ? clients.length : undefined}
      defaultOpen
    >
      {clients.length === 1 ? <ClientFacts client={clients[0]} /> : clients.map((c) => <ClientSummary key={c.id} client={c} />)}
    </RailSection>
  );
}

function ClientHeading({ client }: { client: ContactClient }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 text-small">
      <Link
        to="/companies/$companyId"
        params={{ companyId: client.id }}
        title="Open company"
        className="min-w-0 truncate font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {client.name}
      </Link>
      {client.account.status === "banned" ? (
        <span className="shrink-0 text-destructive">Banned</span>
      ) : (
        <PaymentStatusText status={client.account.payment_status} flagLapsed className="shrink-0" />
      )}
    </div>
  );
}

function ClientFacts({ client }: { client: ContactClient }) {
  const { billing, currency, avg_monthly_spend: spend, project_count: projects } = client.account;
  return (
    <>
      <ClientHeading client={client} />
      <dl className="flex flex-col">
        {spend != null && (
          <FactRow label="Spend / month">
            <span className="tabular-nums">{formatSpend(spend, currency)}</span>
          </FactRow>
        )}
        {billing?.credit != null && (
          <FactRow label="Credit">
            <BalanceText amount={billing.credit} currency={currency} />
          </FactRow>
        )}
        {billing?.promo_credit != null && (
          <FactRow label="Promo credit">
            <BalanceText amount={billing.promo_credit} currency={currency} />
          </FactRow>
        )}
        {billing?.last_top_up_at && (
          <FactRow label="Last top-up">
            <span title={new Date(billing.last_top_up_at).toLocaleString()}>{relativeTime(billing.last_top_up_at)}</span>
          </FactRow>
        )}
        {billing?.auto_top_up != null && <FactRow label="Auto top-up">{billing.auto_top_up ? "On" : "Off"}</FactRow>}
        <FactRow label="Projects">
          <span className="tabular-nums">{projects.toLocaleString()}</span>
        </FactRow>
      </dl>
    </>
  );
}

function ClientSummary({ client }: { client: ContactClient }) {
  const { billing, currency, avg_monthly_spend: spend, project_count: projects } = client.account;
  const facts: ReactNode[] = [];
  if (spend != null) facts.push(`${formatSpend(spend, currency)} / month`);
  if (billing?.credit != null) facts.push(<>credit <BalanceText amount={billing.credit} currency={currency} /></>);
  if (billing?.promo_credit != null) facts.push(<>promo credit <BalanceText amount={billing.promo_credit} currency={currency} /></>);
  if (billing?.last_top_up_at) facts.push(`last top-up ${relativeTime(billing.last_top_up_at)}`);
  if (billing?.auto_top_up != null) facts.push(`auto top-up ${billing.auto_top_up ? "on" : "off"}`);
  facts.push(`${projects.toLocaleString()} ${projects === 1 ? "project" : "projects"}`);
  return (
    <div className="pb-1.5">
      <ClientHeading client={client} />
      <p className="text-xs leading-relaxed text-muted-foreground">
        {facts.map((fact, i) => (
          <Fragment key={i}>
            <span className="whitespace-nowrap">{fact}{i < facts.length - 1 && " ·"}</span>{" "}
          </Fragment>
        ))}
      </p>
    </div>
  );
}
