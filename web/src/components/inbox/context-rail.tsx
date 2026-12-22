import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpRight,
  CornerUpLeft,
  Hash,
  Link2,
  Megaphone,
  MessageSquareText,
  MessagesSquare,
  Plus,
  Tags,
  Users,
  X,
} from "lucide-react";
import {
  type Ticket,
  type TicketPriority,
  type AgentUser,
  type Participant,
  TICKET_PRIORITIES,
  patchTicket,
  assignTicket,
  fetchParticipants,
  addParticipant,
  removeParticipant,
  relativeTime,
} from "@/lib/tickets";
import { type Team, fetchTeams, setTicketTeam } from "@/lib/teams";
import { type CsatResponse, fetchTicketCsat } from "@/lib/csat";
import { fetchContactHistory } from "@/lib/contacts";
import { toast } from "@/components/ui/toaster";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { PRIORITY_META } from "@/components/ticket-priority";
import { SlaBadge } from "@/components/sla-badge";
import { SentimentBadge } from "@/components/sentiment-badge";
import { CsatStars } from "@/components/csat-stars";
import { TicketTypePicker } from "@/components/ticket-type-picker";
import { TicketCustomFields } from "@/components/ticket-custom-fields";
import { RelatedPanel } from "@/components/related-panel";
import { AgentRunsSection } from "@/components/inbox/agent-runs-panel";
import { CopyId } from "@/components/live/nerd-stats";
import { PopoverSelect } from "@/components/ui/menu";
import { Popover } from "@/components/ui/popover";
import { Avatar } from "@/components/ui/avatar";
import { avatarSrc } from "@/lib/avatar-upload";
import { AssigneePicker } from "@/components/inbox/assignee-picker";
import { TeamPicker } from "@/components/inbox/team-picker";
import { ClientSection } from "@/components/inbox/client-section";
import { Input } from "@/components/ui/input";
import { FactRow, RailSection } from "@/components/ui/rail";
import { cn } from "@/lib/utils";

// The right-hand detail rail — STRUCTURE.md §6, round 4: a pinned block of the
// facts an agent needs at a glance (editable ones open quiet popover pickers),
// then Intercom-style collapsible sections whose open state persists per
// operator. Actions live in the thread header now — the rail is pure context.
export function ContextRail({
  ticket,
  users,
  channels,
  messageCount,
  onMutated,
  focused,
  refreshKey,
}: {
  ticket: Ticket;
  users: AgentUser[];
  /** distinct channels present in this conversation (omnichannel) — the rail
   *  reports the SET, since post-unification a thread can span more than one */
  channels: string[];
  messageCount: number | null;
  onMutated: () => void;
  focused: boolean;
  /** Realtime bump — increments on any event touching this ticket; drives the live
   *  Participants roster refetch. */
  refreshKey: number;
}) {
  const [t, setT] = useState(ticket);
  useEffect(() => setT(ticket), [ticket]);
  const [savingPriority, setSavingPriority] = useState(false);
  const [savingType, setSavingType] = useState(false);
  const [savingTags, setSavingTags] = useState(false);
  const [savingAssignee, setSavingAssignee] = useState(false);
  const [savingTeam, setSavingTeam] = useState(false);
  const [csat, setCsat] = useState<CsatResponse | null>(null);
  // Team lanes are best-effort chrome — when the tenant has none (or the fetch
  // fails), the Team fact row self-hides like custom fields do.
  const [teams, setTeams] = useState<Team[]>([]);
  useEffect(() => {
    let live = true;
    fetchTeams()
      .then((ts) => live && setTeams(ts))
      .catch(() => live && setTeams([]));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    fetchTicketCsat(ticket.id)
      .then((c) => live && setCsat(c))
      .catch(() => live && setCsat(null));
    return () => {
      live = false;
    };
  }, [ticket.id]);

  async function patch(
    fields: Parameters<typeof patchTicket>[1],
    optimistic: Partial<Ticket>,
  ) {
    const prev = t;
    setT({ ...t, ...optimistic });
    try {
      setT(await patchTicket(ticket.id, fields));
      onMutated();
    } catch {
      setT(prev);
      toast.error("Couldn't save the change.");
    }
  }

  async function setPriority(p: TicketPriority) {
    if (t.priority === p) return;
    setSavingPriority(true);
    await patch({ priority: p }, { priority: p });
    setSavingPriority(false);
  }
  async function setType(typeId: string | null) {
    setSavingType(true);
    await patch({ typeId }, {});
    setSavingType(false);
  }
  async function commitTags(next: string[]) {
    setSavingTags(true);
    await patch({ tags: next }, { tags: next });
    setSavingTags(false);
  }
  async function setTeam(teamId: string | null, autoAssign: boolean) {
    const prev = t;
    const name = teamId ? (teams.find((x) => x.id === teamId)?.name ?? null) : null;
    setT({ ...t, team_id: teamId, team_name: name }); // optimistic
    setSavingTeam(true);
    try {
      const res = await setTicketTeam(ticket.id, teamId, autoAssign);
      // Round-robin may have handed the ticket to a team member — reflect it.
      if (autoAssign) {
        const assignee = res.assigneeId ? (users.find((u) => u.id === res.assigneeId) ?? null) : null;
        setT((cur) => ({
          ...cur,
          assignee_id: res.assigneeId,
          assignee_name: assignee?.name ?? null,
        }));
      }
      onMutated();
    } catch {
      setT(prev);
      toast.error("Couldn't move the ticket to that team.");
    } finally {
      setSavingTeam(false);
    }
  }
  async function setAssignee(id: string | null) {
    const prev = t;
    const name = id ? (users.find((u) => u.id === id)?.name ?? null) : null;
    setT({ ...t, assignee_id: id, assignee_name: name }); // optimistic
    setSavingAssignee(true);
    try {
      await assignTicket(ticket.id, id);
      onMutated();
    } catch {
      setT(prev);
      toast.error("Couldn't reassign the ticket.");
    } finally {
      setSavingAssignee(false);
    }
  }

  const abs = (s: string) => {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? undefined : d.toLocaleString();
  };
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  // Omnichannel: a conversation can span channels — report the SET the messages
  // actually use, falling back to the ticket's origin channel before load.
  const distinctChannels = channels.length > 0 ? channels : [t.channel_type];
  const channelLabel = distinctChannels.map(cap).join(", ");
  const priorityDot = (p: TicketPriority) => (
    <span className={cn("size-2 shrink-0 rounded-full", PRIORITY_META[p].dot)} />
  );

  return (
    <aside
      className={cn(
        "hidden shrink-0 flex-col overflow-y-auto rounded-xl border bg-card shadow-sm",
        focused ? "lg:flex lg:w-80" : "w-72 xl:flex",
      )}
    >
      {/* pane header — h-12, baseline-aligned with the list + thread headers */}
      <div className="flex h-12 shrink-0 items-center border-b border-border/50 px-4">
        <h3 className="text-sm font-semibold tracking-tight">Details</h3>
      </div>

      {/* ── pinned facts — what an agent needs at a glance; editable ones pick in place ── */}
      <dl className="flex flex-col px-4 py-2">
        {t.contact_name && (
          <FactRow label="Contact">
            {t.contact_id ? (
              <Link
                to="/contacts/$contactId"
                params={{ contactId: t.contact_id }}
                className="group/ct flex min-w-0 items-center justify-end gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title="Open contact"
              >
                <span className="relative shrink-0">
                  <Avatar name={t.contact_name} image={avatarSrc(t.contact_avatar_url)} className="size-4 text-[8px]" />
                  {t.contact_online && (
                    <span title="Active now" aria-label="Active now" className="absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full border border-card bg-success" />
                  )}
                </span>
                <span className="truncate underline-offset-2 group-hover/ct:underline">
                  {t.contact_name}
                </span>
              </Link>
            ) : (
              <span className="flex min-w-0 items-center justify-end gap-1.5">
                <span className="relative shrink-0">
                  <Avatar name={t.contact_name} image={avatarSrc(t.contact_avatar_url)} className="size-4 text-[8px]" />
                  {t.contact_online && (
                    <span title="Active now" aria-label="Active now" className="absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full border border-card bg-success" />
                  )}
                </span>
                <span className="truncate">{t.contact_name}</span>
              </span>
            )}
          </FactRow>
        )}
        {t.contact_banned && (
          <FactRow label="Account">
            <span className="text-destructive">Banned user</span>
          </FactRow>
        )}
        {t.contact_email && (
          <FactRow label="E-mail">
            <a
              href={`mailto:${t.contact_email}`}
              className="min-w-0 truncate underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={t.contact_email}
            >
              {t.contact_email}
            </a>
          </FactRow>
        )}
        {/* Full company membership set (0111): a contact can belong to several accounts — list them
            all, each linking to its account page, primary tagged when there's more than one. Falls
            back to the denormalized primary name for older payloads without a `companies` array. */}
        {(t.companies?.length ?? 0) > 0 ? (
          <FactRow label={t.companies!.length > 1 ? "Companies" : "Company"}>
            <span className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1">
              {t.companies!.map((co, i) => (
                <span key={co.id} className="inline-flex min-w-0 items-center gap-1">
                  <Link
                    to="/companies/$companyId"
                    params={{ companyId: co.id }}
                    className="min-w-0 truncate underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    title={co.is_primary ? "Primary company" : "Open company"}
                  >
                    {co.name}
                  </Link>
                  {co.is_primary && t.companies!.length > 1 && (
                    <span className="rounded bg-muted px-1 text-micro text-muted-foreground">primary</span>
                  )}
                  {i < t.companies!.length - 1 && <span className="text-muted-foreground">,</span>}
                </span>
              ))}
            </span>
          </FactRow>
        ) : t.company_name ? (
          <FactRow label="Company">
            {t.company_id ? (
              <Link
                to="/companies/$companyId"
                params={{ companyId: t.company_id }}
                className="min-w-0 truncate underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title="Open company"
              >
                {t.company_name}
              </Link>
            ) : (
              <span className="min-w-0 truncate">{t.company_name}</span>
            )}
          </FactRow>
        ) : null}
        <FactRow label="Status">
          <span className="inline-flex items-center gap-1.5">
            <span
              className={cn(
                "size-1.5 rounded-full",
                t.status === "closed" ? "bg-muted-foreground/60" : "bg-success",
              )}
            />
            {t.status === "closed" ? "Closed" : "Open"}
          </span>
        </FactRow>
        {t.source_broadcast_id && (
          // Lazy-promotion origin (0116): this conversation was born from the contact replying to a
          // broadcast — surface which one so the agent knows the context they're answering into.
          <FactRow label="Source">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
              <Megaphone className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate" title={t.source_broadcast_subject ?? undefined}>
                Broadcast{t.source_broadcast_subject ? ` · ${t.source_broadcast_subject}` : ""}
              </span>
            </span>
          </FactRow>
        )}
        {t.channel_type === "widget" && (
          // Widget escalation state made visible: a customer who tapped "talk to a human" mutes the AI
          // (assistant_enabled=false). Without this an agent has no signal the AI is paused / they're
          // expected to answer. Resuming ("Ask Noola") flips it back and clears the assignee (backend).
          <FactRow label="AI">
            {t.assistant_enabled === false ? (
              <span className="inline-flex items-center gap-1.5 font-medium text-warning">
                <span className="size-1.5 rounded-full bg-warning" />
                Paused — customer asked for a human
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <span className="size-1.5 rounded-full bg-success" />
                Active
              </span>
            )}
          </FactRow>
        )}
        <FactRow label="Waiting on">
          {t.whose_turn === "us" ? (
            <span className="inline-flex items-center gap-1 font-medium text-warning">
              <CornerUpLeft className="size-3" /> Needs reply
            </span>
          ) : t.whose_turn === "customer" ? (
            "Customer"
          ) : (
            "—"
          )}
        </FactRow>
        <FactRow label="Assignee">
          <AssigneePicker
            users={users}
            assigneeId={t.assignee_id}
            assigneeName={t.assignee_name}
            busy={savingAssignee}
            onChange={(id) => void setAssignee(id)}
          />
        </FactRow>
        {(teams.length > 0 || t.team_id) && (
          <FactRow label="Team">
            <TeamPicker
              teams={teams}
              teamId={t.team_id ?? null}
              teamName={t.team_name ?? null}
              busy={savingTeam}
              onChange={(id, autoAssign) => void setTeam(id, autoAssign)}
            />
          </FactRow>
        )}
        <FactRow label="Priority">
          <PopoverSelect
            value={t.priority}
            disabled={savingPriority}
            options={TICKET_PRIORITIES.map((p) => ({
              value: p,
              label: PRIORITY_META[p].label,
              dot: priorityDot(p),
            }))}
            onChange={(v) => void setPriority((v ?? "normal") as TicketPriority)}
          />
        </FactRow>
        <TicketTypePicker typeId={t.type_id} saving={savingType} onChange={(id) => void setType(id)} />
        {t.sla && (
          <FactRow label="SLA">
            <SlaBadge sla={t.sla} />
          </FactRow>
        )}
      </dl>

      {/* ── collapsible sections — open state persists per operator ── */}
      <div className="flex-1">
        {ticket.contact_id && <ClientSection key={ticket.contact_id} contactId={ticket.contact_id} />}

        <RailSection id="attributes" icon={MessageSquareText} title="Conversation attributes" defaultOpen>
          <dl className="flex flex-col">
            <FactRow label={distinctChannels.length > 1 ? "Channels" : "Channel"}>
              {channelLabel}
            </FactRow>
            {/* Discord-origin ticket → deep-link back to the source thread (the forum post it came
                from). Only when we hold both the guild + thread id (mig 0076). */}
            {t.channel_type === "discord" && t.external_guild_id && t.external_thread_id && (
              <FactRow label="Source">
                <a
                  href={`https://discord.com/channels/${t.external_guild_id}/${t.external_thread_id}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded text-signal-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  View in Discord <ArrowUpRight className="size-3.5" />
                </a>
              </FactRow>
            )}
            <FactRow label="Messages">
              <span className="tabular-nums">{messageCount ?? "—"}</span>
            </FactRow>
            <FactRow label="Opened">
              <span title={abs(t.created_at)}>{relativeTime(t.created_at)}</span>
            </FactRow>
            <FactRow label="Last activity">
              <span title={abs(t.updated_at)}>{relativeTime(t.updated_at)}</span>
            </FactRow>
            {t.sentiment && (
              <FactRow label="Sentiment">
                <SentimentBadge sentiment={t.sentiment} />
              </FactRow>
            )}
            {csat && (
              <FactRow label="CSAT">
                <CsatStars rating={csat.rating} />
              </FactRow>
            )}
            <FactRow label="Ticket ID">
              <CopyId value={ticket.id} className="min-w-0 font-mono text-muted-foreground" />
            </FactRow>
          </dl>
          {csat?.comment && (
            <p className="whitespace-pre-wrap pt-1 text-small text-muted-foreground">
              “{csat.comment}”
            </p>
          )}
          {/* tenant-defined custom fields — self-hides when none configured */}
          <TicketCustomFields ticketId={ticket.id} />
        </RailSection>

        {t.contact_id && (
          <RailSection id="recent" icon={MessagesSquare} title="Recent conversations">
            <RecentConversations contactId={t.contact_id} currentId={ticket.id} />
          </RailSection>
        )}

        <RailSection id="tags" icon={Tags} title="Tags" count={t.tags.length} defaultOpen>
          <TagEditor tags={t.tags} saving={savingTags} onCommit={(next) => void commitTags(next)} />
        </RailSection>

        <RailSection id="participants" icon={Users} title="Participants">
          <ParticipantsPanel ticketId={ticket.id} users={users} refreshKey={refreshKey} />
        </RailSection>

        <AgentRunsSection ticketId={ticket.id} />

        <DiscordMirrorSection ticketId={ticket.id} />

        <RailSection id="related" icon={Link2} title="Related tickets">
          <RelatedPanel ticketId={ticket.id} />
        </RailSection>
      </div>
    </aside>
  );
}

/** The contact's other conversations (omnichannel history) — mounts lazily on
 *  first section open; each row jumps the inbox to that ticket. */
function RecentConversations({ contactId, currentId }: { contactId: string; currentId: string }) {
  const [tickets, setTickets] = useState<Ticket[] | null>(null);

  useEffect(() => {
    let live = true;
    fetchContactHistory(contactId)
      .then((h) => live && setTickets(h.tickets.filter((x) => x.id !== currentId).slice(0, 5)))
      .catch(() => live && setTickets([]));
    return () => {
      live = false;
    };
  }, [contactId, currentId]);

  if (tickets === null)
    return <p className="py-1 text-xs text-muted-foreground">Loading…</p>;
  if (tickets.length === 0)
    return <p className="py-1 text-xs text-muted-foreground">No other conversations yet.</p>;

  return (
    <ul className="-mx-1.5 flex flex-col">
      {tickets.map((x) => (
        <li key={x.id}>
          <Link
            to="/"
            search={{ ticket: x.id }}
            className="flex items-center gap-2 rounded-md px-1.5 py-1.5 text-small transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                x.status === "closed" ? "bg-muted-foreground/50" : "bg-success",
              )}
              aria-hidden
            />
            <span className="min-w-0 flex-1 truncate">{x.subject}</span>
            <span className="shrink-0 text-micro tabular-nums text-muted-foreground">
              {relativeTime(x.updated_at)}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** Tag chips + a popover adder. Remove affordance appears on hover/focus so the
 *  resting row stays quiet; the add popover stays open for entering several. */
/** Discord ops-mirror rail section — renders ONLY when it has something real to say: a deep link
 *  (mirrored), "mirrors automatically" (auto covers it), or the manual push (binding exists but
 *  the filter doesn't match). No binding / discord-origin / still loading → no section at all;
 *  setup nudges belong in Settings, not on every conversation. */
interface MirrorState {
  mirrored: boolean;
  url: string | null;
  hasBinding?: boolean;
  discordOrigin?: boolean;
  auto?: boolean;
}
function DiscordMirrorSection({ ticketId }: { ticketId: string }) {
  const [state, setState] = useState<MirrorState | null>(null);
  const [pushing, setPushing] = useState(false);

  useEffect(() => {
    setState(null);
    api<MirrorState>(`/tickets/${ticketId}/mirror`)
      .then(setState)
      .catch(() => setState(null));
  }, [ticketId]);

  if (!state || !state.hasBinding || state.discordOrigin) return null;

  return (
    <RailSection id="discord-mirror" icon={Hash} title="Discord">
      <DiscordMirrorPanel state={state} pushing={pushing} setPushing={setPushing} ticketId={ticketId} setState={setState} />
    </RailSection>
  );
}

function DiscordMirrorPanel({
  ticketId,
  state,
  setState,
  pushing,
  setPushing,
}: {
  ticketId: string;
  state: MirrorState;
  setState: (s: MirrorState) => void;
  pushing: boolean;
  setPushing: (v: boolean) => void;
}) {

  async function push() {
    setPushing(true);
    try {
      const res = await api<MirrorState & { url: string }>(`/tickets/${ticketId}/mirror`, { method: "POST", body: "{}" });
      setState({ mirrored: true, url: res.url });
      toast.success("Mirrored to Discord.");
    } catch (err) {
      const reason = (err as { detail?: string }).detail;
      toast.error(
        reason === "no_binding"
          ? "No Discord mirror binding — set one up in Settings → Discord ops mirror."
          : reason === "discord_offline"
            ? "The Discord bot is offline."
            : "Couldn't mirror this ticket.",
      );
    } finally {
      setPushing(false);
    }
  }

  if (state.mirrored && state.url) {
    return (
      <a
        href={state.url}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1 text-small text-signal-text hover:underline"
      >
        Open the forum post <ArrowUpRight className="size-3.5" />
      </a>
    );
  }
  if (state.auto) {
    return (
      <div className="space-y-1.5">
        <p className="text-small text-muted-foreground">
          Mirrors automatically — it'll appear in your management forum shortly.
        </p>
        <button
          type="button"
          className="text-micro text-signal-text hover:underline disabled:opacity-50"
          onClick={() => void push()}
          disabled={pushing}
        >
          {pushing ? "Mirroring…" : "Mirror now"}
        </button>
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      <Button variant="outline" size="sm" onClick={() => void push()} disabled={pushing}>
        <Hash className="size-3.5" /> {pushing ? "Pushing…" : "Push to Discord"}
      </Button>
      <p className="text-micro text-muted-foreground">
        Doesn't match the auto-mirror filter — pushing creates the forum post anyway.
      </p>
    </div>
  );
}

function TagEditor({
  tags,
  saving,
  onCommit,
}: {
  tags: string[];
  saving: boolean;
  onCommit: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");

  function add() {
    const v = draft.trim();
    if (!v) return;
    if (!tags.includes(v)) onCommit([...tags, v]);
    setDraft("");
  }

  return (
    <div className={cn("flex flex-wrap items-center gap-1", saving && "opacity-60")}>
      {tags.map((tag) => (
        <span
          key={tag}
          className="group/tag inline-flex h-6 items-center gap-0.5 rounded-md bg-muted/70 pl-2 pr-1 text-xs font-medium"
        >
          {tag}
          <button
            type="button"
            onClick={() => onCommit(tags.filter((x) => x !== tag))}
            disabled={saving}
            aria-label={`Remove tag ${tag}`}
            className="rounded-sm p-0.5 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/tag:opacity-100"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      <Popover
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) setDraft("");
        }}
        align="start"
        width={208}
        trigger={
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-dashed border-border/80 px-2 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-muted/50 hover:text-foreground"
          >
            <Plus className="size-3" /> {tags.length === 0 ? "Add tag" : "Add"}
          </button>
        }
      >
        <div className="p-2">
          <Input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
            placeholder="Tag name…"
            aria-label="New tag name"
            className="h-7 text-xs"
            maxLength={40}
          />
          <p className="pt-1.5 text-micro text-muted-foreground">Enter adds — keep typing for more.</p>
        </div>
      </Popover>
    </div>
  );
}

/** The ticket's participant roster — teammates looped in on the conversation.
 *  Lists current participants (avatar + name, remove-× on hover) and an Add
 *  control that reuses the assignee dropdown's teammate list (the `users` the
 *  rail already holds). Fetches on ticket change; add/remove are optimistic. */
function ParticipantsPanel({
  ticketId,
  users,
  refreshKey,
}: {
  ticketId: string;
  users: AgentUser[];
  refreshKey: number;
}) {
  const [participants, setParticipants] = useState<Participant[] | null>(null);

  useEffect(() => {
    let live = true;
    setParticipants(null);
    fetchParticipants(ticketId)
      .then((p) => live && setParticipants(p))
      .catch(() => live && setParticipants([]));
    return () => {
      live = false;
    };
  }, [ticketId]);

  // Realtime bump: a participant.changed (loop-in / remove) or note-mention event for this ticket
  // refetches the roster IN PLACE (no loading flash) so a teammate looped in by another agent shows
  // up live, not only after a manual refresh. Skips the initial render (refreshKey===0).
  useEffect(() => {
    if (refreshKey === 0) return;
    let live = true;
    fetchParticipants(ticketId)
      .then((p) => live && setParticipants(p))
      .catch(() => {});
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  async function add(userId: string) {
    const user = users.find((u) => u.id === userId);
    if (!user) return;
    const prev = participants ?? [];
    if (prev.some((p) => p.userId === userId)) return;
    const optimistic: Participant = { userId, name: user.name, avatarUrl: user.avatar_url ?? null };
    setParticipants([...prev, optimistic]);
    try {
      const saved = await addParticipant(ticketId, userId);
      setParticipants((cur) => (cur ?? []).map((p) => (p.userId === userId ? saved : p)));
    } catch {
      setParticipants(prev);
      toast.error("Couldn't add the participant.");
    }
  }

  async function remove(userId: string) {
    const prev = participants ?? [];
    setParticipants(prev.filter((p) => p.userId !== userId));
    try {
      await removeParticipant(ticketId, userId);
    } catch {
      setParticipants(prev);
      toast.error("Couldn't remove the participant.");
    }
  }

  const current = participants ?? [];
  const addable = users.filter((u) => !current.some((p) => p.userId === u.id));

  return (
    <div className="flex flex-col gap-1.5">
      {participants === null ? (
        <p className="py-1 text-xs text-muted-foreground">Loading…</p>
      ) : current.length === 0 ? (
        <p className="py-1 text-xs text-muted-foreground">No participants yet.</p>
      ) : (
        <ul className="-mx-1.5 flex flex-col">
          {current.map((p) => (
            <li
              key={p.userId}
              className="group/pt flex items-center gap-2 rounded-md px-1.5 py-1 text-small transition-colors hover:bg-muted/60"
            >
              <Avatar name={p.name} image={avatarSrc(p.avatarUrl)} className="size-5 text-[9px]" />
              <span className="min-w-0 flex-1 truncate">{p.name ?? "Unknown"}</span>
              <button
                type="button"
                onClick={() => void remove(p.userId)}
                aria-label={`Remove ${p.name ?? "participant"}`}
                className="rounded-sm p-0.5 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/pt:opacity-100"
              >
                <X className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <ParticipantAdder users={addable} onAdd={(id) => void add(id)} />
    </div>
  );
}

/** The "Add" teammate picker for participants — mirrors the assignee dropdown's
 *  user list (same Avatar + name/role rows, click-away backdrop, Esc-to-close),
 *  scoped to teammates not already participating. */
function ParticipantAdder({ users, onAdd }: { users: AgentUser[]; onAdd: (userId: string) => void }) {
  const [open, setOpen] = useState(false);

  function pick(id: string) {
    setOpen(false);
    onAdd(id);
  }

  // Portal-based Popover (like the Tags adder above) so the menu escapes the rail's
  // overflow-y-auto clip and flips above the trigger when it wouldn't fit below.
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="start"
      width={208}
      triggerClassName="self-start"
      trigger={
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-haspopup="listbox"
          aria-expanded={open}
          className="inline-flex h-6 items-center gap-1 rounded-md border border-dashed border-border/80 px-2 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-muted/50 hover:text-foreground"
        >
          <Plus className="size-3" /> Add
        </button>
      }
    >
      <ul role="listbox" className="max-h-72 overflow-y-auto p-1">
        {users.length === 0 ? (
          <li className="px-2 py-1.5 text-xs text-muted-foreground">Everyone's already added.</li>
        ) : (
          users.map((u) => (
            <li key={u.id}>
              <button
                type="button"
                role="option"
                aria-selected={false}
                onClick={() => pick(u.id)}
                className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent"
              >
                <Avatar name={u.name} image={avatarSrc(u.avatar_url)} className="size-5 text-[9px]" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{u.name}</span>
                  <span className="block truncate text-xs capitalize text-muted-foreground">{u.role}</span>
                </span>
              </button>
            </li>
          ))
        )}
      </ul>
    </Popover>
  );
}
