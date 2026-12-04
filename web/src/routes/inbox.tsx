import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { getRouteApi, Link } from "@tanstack/react-router";
import { Search, Inbox as InboxIcon, ArrowDownWideNarrow, MessageCircle, CheckCheck } from "lucide-react";
import { useAuth } from "@/auth/auth";
import {
  type Ticket,
  type ViewKey,
  type AgentUser,
  type SpamKind,
  type TicketList,
  type TicketTotals,
  fetchTicketList,
  fetchTicketTotals,
  LIST_PAGE_SIZE,
  LIST_MAX_SIZE,
  fetchUsers,
  searchTickets,
  filterByView,
  viewCounts,
  fetchUnreadTicketIds,
  fetchUnreadCounts,
  spamKindOf,
  fetchTicket,
  markTicketRead,
  markAllTicketsRead,
  bulkTickets,
  formatCount,
} from "@/lib/tickets";
import { toast } from "@/components/ui/toaster";
import { type Team, fetchTeams } from "@/lib/teams";
import { useRealtime } from "@/lib/realtime-context";
import { useQueue } from "@/lib/queue-context";
import { useNerdMode } from "@/lib/nerd-mode";
import { InboxViewSwitch } from "@/components/inbox/view-switch";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { RowsSkeleton } from "@/components/ui/skeleton";
import { Menu, MenuItem } from "@/components/ui/menu";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { NoolaMark } from "@/components/noola-mark";
import { ViewsRail, ViewsChips, VIEWS } from "@/components/inbox/views-rail";
import { TicketRow } from "@/components/inbox/ticket-row";
import { ThreadPane } from "@/components/inbox/thread-pane";
import { cn } from "@/lib/utils";
import { isMac } from "@/lib/platform";

const EMPTY_COPY: Record<ViewKey, string> = {
  all: "No open tickets. When a customer writes in, it lands here.",
  needs_reply: "You're all caught up — nothing is waiting on a reply.",
  approval: "No AI drafts are waiting for approval.",
  unassigned: "Every open ticket has an owner.",
  my: "Nothing is assigned to you right now.",
  closed: "No closed tickets yet.",
  spam: "No spam. Conversations you or the AI mark as spam land here for review.",
  outbound: "Nothing outbound is awaiting a reply. Broadcasts and messages you start land here until the contact replies.",
};

const SHORTCUTS: [string[], string][] = [
  [["J", "K"], "Move between conversations"],
  [[isMac ? "↵" : "Enter"], "Open / mark read"],
  [["E"], "Close conversation"],
  [["[", "]"], "Switch view"],
];

function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex min-w-5 justify-center rounded border bg-muted px-1.5 py-0.5 font-sans text-micro font-medium leading-none text-muted-foreground">
      {children}
    </kbd>
  );
}

// Triage sort — the operator picks the order that matches how they're working:
// most-recent activity, longest-waiting, by priority, or by SLA urgency.
type SortKey = "recent" | "oldest" | "priority" | "sla";
const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: "recent", label: "Newest" },
  { key: "oldest", label: "Oldest waiting" },
  { key: "priority", label: "Priority" },
  { key: "sla", label: "SLA at-risk" },
];
const PRIORITY_RANK: Record<string, number> = { urgent: 3, high: 2, normal: 1, low: 0 };
function slaUrgency(t: Ticket): number {
  const s = t.sla;
  if (!s) return -1;
  const states = [s.firstResponse.state, s.resolution.state];
  if (states.includes("breached")) return 3;
  if (states.includes("at_risk")) return 2;
  return 1;
}
function sortTickets(rows: Ticket[], key: SortKey): Ticket[] {
  const out = [...rows];
  const recent = (a: Ticket, b: Ticket) =>
    new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
  switch (key) {
    case "oldest":
      out.sort((a, b) => new Date(a.updated_at).getTime() - new Date(b.updated_at).getTime());
      break;
    case "priority":
      out.sort(
        (a, b) => (PRIORITY_RANK[b.priority] ?? 0) - (PRIORITY_RANK[a.priority] ?? 0) || recent(a, b),
      );
      break;
    case "sla":
      out.sort((a, b) => slaUrgency(b) - slaUrgency(a) || recent(a, b));
      break;
    default:
      out.sort(recent);
  }
  return out;
}

const inboxRouteApi = getRouteApi("/");

export function InboxPage() {
  const { user } = useAuth();
  const { ticket: selectedId, view: viewParam, team: teamParam } = inboxRouteApi.useSearch();
  const navigate = inboxRouteApi.useNavigate();
  const { subscribe, resyncEpoch } = useRealtime();
  const { nerd } = useNerdMode();
  const [open, setOpen] = useState<Ticket[] | null>(null);
  const [closed, setClosed] = useState<Ticket[]>([]);
  const [spam, setSpam] = useState<Ticket[]>([]);
  const [outbound, setOutbound] = useState<Ticket[]>([]);
  const [totals, setTotals] = useState<TicketTotals | null>(null);
  // Lists whose last page came back short, so nothing more is loaded for them.
  const [exhausted, setExhausted] = useState<ReadonlySet<TicketList>>(() => new Set());
  const [moreLoading, setMoreLoading] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  // Counts the reloads that replaced the lists, so a page fetched before one is dropped.
  const listGenerationRef = useRef(0);
  const [users, setUsers] = useState<AgentUser[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  // The lane lives in the URL, not in component state: `/?view=closed`, `/?team=<id>`, alone or
  // alongside `?ticket=`. So a link carries WHERE you were as well as what you were reading, reload
  // and the browser's history keep it, and a deep-linked ticket can point the rail at its own lane
  // (below). The default Open lane is left OUT of the URL — it keeps links clean, and its absence is
  // what tells us no lane was chosen explicitly.
  const view: ViewKey = VIEWS.some((v) => v.key === viewParam) ? (viewParam as ViewKey) : "all";
  // Team lanes (Teams, Wave 2). A team acts as its own view: selecting one
  // shows that team's open tickets; picking a fixed view clears it (and vice
  // versa). Teams load once, best-effort — [] renders no Teams section at all.
  const [teams, setTeams] = useState<Team[]>([]);
  const teamId = teamParam ?? null;
  const setLane = (next: { view?: ViewKey; team?: string | null }, opts?: { replace?: boolean }) => {
    const v = next.view ?? "all";
    void navigate({
      search: (s) => ({
        ...s,
        view: next.team ? undefined : v === "all" ? undefined : v,
        team: next.team ?? undefined,
      }),
      // Picking a lane is a navigation: it goes on the history stack, so Back returns to the lane you
      // came from. Only the automatic writes replace (keyboard cycling, the deep-link lane sync) —
      // those would otherwise bury the real history under one entry per keystroke.
      replace: opts?.replace ?? false,
    });
  };
  const selectView = (v: ViewKey) => setLane({ view: v });
  const selectTeam = (id: string) => setLane({ team: id });
  // Per-agent unread set (open tickets with an unseen customer message). Fetched alongside the
  // lists; opening a ticket clears it optimistically and marks it read server-side.
  const [unreadIds, setUnreadIds] = useState<Set<string>>(() => new Set());
  const [unreadCounts, setUnreadCounts] = useState<Partial<Record<ViewKey, number>>>({});
  const [teamUnread, setTeamUnread] = useState<Record<string, number>>({});
  const unreadSeqRef = useRef(0);
  const unreadIdsRef = useRef(unreadIds);
  const spamRef = useRef(spam);
  const totalsSeqRef = useRef(0);
  // Best-effort, so a failed fetch keeps the previous numbers.
  function refreshTotals() {
    const seq = ++totalsSeqRef.current;
    void fetchTicketTotals()
      .then((r) => {
        if (seq === totalsSeqRef.current) setTotals(r);
      })
      .catch(() => {});
  }
  // Best-effort, so a failed fetch keeps the previous numbers.
  function refreshUnreadCounts() {
    const seq = ++unreadSeqRef.current;
    void fetchUnreadCounts()
      .then((r) => {
        if (seq !== unreadSeqRef.current) return;
        setUnreadCounts(r.counts);
        setTeamUnread(r.teams);
      })
      .catch(() => {});
  }
  // Selection is URL-tracked (`/?ticket=<id>`) so a conversation is shareable and
  // survives reload — the table and the inbox open the exact same thread surface.
  const select = (id: string | null, opts?: { read?: boolean }) => {
    // Peeking (auto-select, keyboard scan) passes read:false so the unread dot
    // survives until a real open (mouse click / Enter).
    const read = opts?.read ?? true;
    if (id && read) {
      // unreadIds holds only open tickets, so a spam ticket can be unread without being in it.
      const mayBeUnread = unreadIdsRef.current.has(id) || spamRef.current.some((t) => t.id === id);
      setUnreadIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      void markTicketRead(id).then(() => {
        if (mayBeUnread) refreshUnreadCounts();
      }, () => {});
    }
    void navigate({ search: (s) => ({ ...s, ticket: id ?? undefined }) });
  };
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<Ticket[] | null>(null); // null = not searching
  const [searching, setSearching] = useState(false);
  const [searchMs, setSearchMs] = useState<number | null>(null);
  const [rtSignal, setRtSignal] = useState(0); // bumped to refetch the open thread live
  const [pulseIds, setPulseIds] = useState<Set<string>>(() => new Set()); // tickets with fresh live activity

  async function load() {
    setLoading(true);
    setError(false);
    try {
      // A reload keeps as many rows as were loaded, so a scrolled list doesn't jump back to one page.
      const sizes = {
        all: reloadSize(open?.length ?? 0),
        closed: reloadSize(closed.length),
        spam: reloadSize(spam.length),
        outbound: reloadSize(outbound.length),
      };
      const [o, c, s, ob, u] = await Promise.all([
        fetchTicketList("all", { size: sizes.all }),
        fetchTicketList("closed", { size: sizes.closed }),
        fetchTicketList("spam", { size: sizes.spam }),
        fetchTicketList("outbound", { size: sizes.outbound }),
        fetchUsers(),
      ]);
      listGenerationRef.current++;
      setOpen(o);
      setClosed(c);
      setSpam(s);
      setOutbound(ob);
      setUsers(u);
      const got: Record<TicketList, number> = { all: o.length, closed: c.length, spam: s.length, outbound: ob.length };
      setExhausted(new Set((Object.keys(sizes) as TicketList[]).filter((l) => got[l] < sizes[l])));
      setMoreFailed(false);
      refreshTotals();
      // Unread set is best-effort — never fail the inbox load over it.
      void fetchUnreadTicketIds()
        .then((ids) => setUnreadIds(new Set(ids)))
        .catch(() => {});
      refreshUnreadCounts();
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // Teams are best-effort chrome — a failed fetch just hides the section.
    void fetchTeams()
      .then(setTeams)
      .catch(() => setTeams([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep refs fresh so the (tenant-stable) realtime subscription always calls
  // the latest load() and reads the currently-open ticket without re-subscribing.
  const loadRef = useRef(load);
  const selectedRef = useRef(selectedId);
  useEffect(() => {
    loadRef.current = load;
    unreadIdsRef.current = unreadIds;
    spamRef.current = spam;
    selectedRef.current = selectedId;
  });

  // Realtime: tap the app-wide event bus. A "new_event" (inbound message, an
  // agent's reply, a status change) refreshes the inbox with no manual poke; if
  // it touches the open ticket, bump the thread to refetch live.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribe((e) => {
      // Only ticket-bearing events touch the inbox (message/ticket/autoreply all carry a ticketId).
      // Entity events (contact/company/… — ticketId '') are for their own surfaces; ignore them here.
      if (!e.ticketId) return;
      if (timer) clearTimeout(timer); // coalesce bursts into one reload
      timer = setTimeout(() => void loadRef.current(), 250);
      if (e.ticketId === selectedRef.current) setRtSignal((n) => n + 1);
      // Flash a live pulse dot on the touched row, then let it fade after 2.5s.
      if (e.ticketId) {
        const id = e.ticketId;
        setPulseIds((prev) => new Set(prev).add(id));
        setTimeout(
          () =>
            setPulseIds((prev) => {
              if (!prev.has(id)) return prev;
              const next = new Set(prev);
              next.delete(id);
              return next;
            }),
          2500,
        );
      }
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [subscribe]);

  // Reconnect catch-up: the subscription above never saw events that fired while the socket was
  // down, so reload the lists (and bump the open thread) when the socket recovers.
  useEffect(() => {
    if (resyncEpoch > 0) {
      void loadRef.current();
      if (selectedRef.current) setRtSignal((n) => n + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resyncEpoch]);

  // Full-text search: debounce the box, then hit the server (subject + body,
  // tenant-scoped, across open+closed). Empty query drops back to the view list.
  // A per-run token discards out-of-order responses.
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    let live = true;
    const t = setTimeout(async () => {
      const startedAt = performance.now();
      try {
        const hits = await searchTickets(q);
        if (live) {
          setSearchResults(hits);
          setSearchMs(Math.round(performance.now() - startedAt));
        }
      } catch {
        if (live) setSearchResults([]);
      } finally {
        if (live) setSearching(false);
      }
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query]);

  const myId = user?.id ?? "";
  const { items: queueItems } = useQueue();
  const approvalIds = useMemo(() => new Set(queueItems.map((i) => i.ticket_id)), [queueItems]);
  // The server's totals cover rows past the loaded pages. Until they are fetched, the counts come from the loaded rows.
  const counts = useMemo(
    () => totals?.counts ?? viewCounts(open ?? [], closed, myId, approvalIds, spam, outbound),
    [totals, open, closed, spam, outbound, myId, approvalIds],
  );
  const searchMode = query.trim().length > 0;
  const [sort, setSort] = useState<SortKey>("recent");
  const [spamFilter, setSpamFilter] = useState<SpamKind | "all">("all");
  const spamKindCounts = useMemo(() => {
    if (totals) return totals.spamKinds;
    const out: Record<SpamKind, number> = { spam: 0, outreach: 0 };
    for (const t of spam) out[spamKindOf(t)]++;
    return out;
  }, [totals, spam]);
  const filteringSpam = !searchMode && !teamId && view === "spam" && spamFilter !== "all";
  // Open conversations per team lane. Until the totals are fetched, the counts come from the loaded rows.
  const teamCounts = useMemo(() => {
    if (totals) return totals.teams;
    const out: Record<string, number> = {};
    for (const t of open ?? []) if (t.team_id) out[t.team_id] = (out[t.team_id] ?? 0) + 1;
    return out;
  }, [totals, open]);
  const activeTeam = useMemo(
    () => (teamId ? (teams.find((t) => t.id === teamId) ?? null) : null),
    [teamId, teams],
  );
  const list = useMemo(() => {
    if (searchMode) return searchResults ?? [];
    if (activeTeam)
      return sortTickets((open ?? []).filter((t) => t.team_id === activeTeam.id), sort);
    const rows = filterByView(view, open ?? [], closed, myId, approvalIds, spam, outbound);
    return sortTickets(filteringSpam ? rows.filter((t) => spamKindOf(t) === spamFilter) : rows, sort);
  }, [searchMode, searchResults, activeTeam, view, open, closed, spam, outbound, myId, sort, filteringSpam, spamFilter]);

  // Every open lane, team lanes included, filters the open list, so it is the list to load more of.
  const pagedList: TicketList | null = searchMode
    ? null
    : !activeTeam && (view === "closed" || view === "spam" || view === "outbound")
      ? view
      : "all";
  const rowsOf = (l: TicketList): Ticket[] =>
    l === "closed" ? closed : l === "spam" ? spam : l === "outbound" ? outbound : (open ?? []);
  const laneTotal = !totals
    ? 0
    : activeTeam
      ? (totals.teams[activeTeam.id] ?? 0)
      : filteringSpam
        ? totals.spamKinds[spamFilter as SpamKind]
        : totals.counts[view];
  // The lane's own total stops a short lane from loading the whole open list. If the total is stale, a short page ends the loading.
  const hasMore = pagedList !== null && !exhausted.has(pagedList) && list.length < laneTotal;

  async function loadMore() {
    if (!pagedList || moreLoading || moreFailed) return;
    const l = pagedList;
    const rows = rowsOf(l);
    const last = rows[rows.length - 1];
    if (!last) return;
    const generation = listGenerationRef.current;
    setMoreLoading(true);
    try {
      const page = await fetchTicketList(l, { after: last });
      // If a reload replaced the lists meanwhile, this page could leave a gap.
      if (generation !== listGenerationRef.current) return;
      const append = (prev: Ticket[] | null) => {
        const seen = new Set((prev ?? []).map((t) => t.id));
        return [...(prev ?? []), ...page.filter((t) => !seen.has(t.id))];
      };
      if (l === "closed") setClosed(append);
      else if (l === "spam") setSpam(append);
      else if (l === "outbound") setOutbound(append);
      else setOpen(append);
      if (page.length < LIST_PAGE_SIZE) setExhausted((prev) => new Set(prev).add(l));
    } catch {
      setMoreFailed(true);
    } finally {
      setMoreLoading(false);
    }
  }

  const listed = useMemo(
    () => [...(open ?? []), ...closed, ...spam, ...outbound, ...(searchResults ?? [])].find((t) => t.id === selectedId) ?? null,
    [open, closed, spam, outbound, searchResults, selectedId],
  );
  // A linked conversation can be past the loaded pages of every list, so it is fetched by id.
  const [linkedTicket, setLinkedTicket] = useState<Ticket | null>(null);
  useEffect(() => {
    if (!selectedId || listed || open === null) return;
    if (linkedTicket?.id === selectedId) return;
    let live = true;
    void fetchTicket(selectedId)
      .then((t) => { if (live) setLinkedTicket(t); })
      .catch(() => { if (live) setLinkedTicket(null); });
    return () => { live = false; };
  }, [selectedId, listed, open, linkedTicket]);
  const selected = listed ?? (linkedTicket?.id === selectedId ? linkedTicket : null);

  // Which lane HOLDS a conversation. Membership first (exact — the Outbound lane isn't derivable
  // from the row), then the ticket's own state for one fetched by id. Null while we can't tell yet.
  const laneOf = (id: string): ViewKey | null => {
    if (spam.some((t) => t.id === id)) return "spam";
    if (closed.some((t) => t.id === id)) return "closed";
    if (outbound.some((t) => t.id === id)) return "outbound";
    if ((open ?? []).some((t) => t.id === id)) return "all";
    const t = linkedTicket?.id === id ? linkedTicket : null;
    if (!t) return null;
    if (t.spam_at) return "spam";
    return t.status === "closed" || t.status === "solved" ? "closed" : "all";
  };

  // Open a link to a conversation and the rail should show the lane it actually lives in — a closed
  // ticket shouldn't land on Open with its row nowhere in the list. Once per ticket id, and never
  // over a lane the URL already names (a shared ?ticket=…&view=… link, or the agent's own choice).
  const laneSyncedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedId || loading || open === null) return;
    if (laneSyncedRef.current === selectedId) return;
    if (viewParam || teamParam) { laneSyncedRef.current = selectedId; return; }
    const lane = laneOf(selectedId);
    if (!lane) return; // still resolving (a by-id fetch in flight) — try again when it lands
    laneSyncedRef.current = selectedId;
    if (lane !== "all") {
      void navigate({ search: (s) => ({ ...s, view: lane }), replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, loading, open, closed, spam, outbound, linkedTicket, viewParam, teamParam]);
  const activeView = VIEWS.find((v) => v.key === view)!;

  const [markingRead, setMarkingRead] = useState(false);
  const laneUnread = activeTeam ? (teamUnread[activeTeam.id] ?? 0) : (unreadCounts[view] ?? 0);
  // The lane count covers both kinds of spam, so a Spam or Outreach filter goes by its listed rows.
  const canMarkAllRead = (!filteringSpam && laneUnread > 0) || list.some((t) => unreadIds.has(t.id));
  async function markAllRead() {
    if (markingRead) return;
    setMarkingRead(true);
    const shown = new Set(list.map((t) => t.id));
    setUnreadIds((prev) => new Set([...prev].filter((id) => !shown.has(id))));
    // With a Spam or Outreach filter, the other kind stays unread, so the refresh below sets the count.
    if (activeTeam) setTeamUnread((prev) => ({ ...prev, [activeTeam.id]: 0 }));
    else if (!filteringSpam) setUnreadCounts((prev) => ({ ...prev, [view]: 0 }));
    try {
      await markAllTicketsRead(
        activeTeam
          ? { scope: "view", view: "all", teamId: activeTeam.id }
          : { scope: "view", view, ...(filteringSpam ? { spamKind: spamFilter } : {}) },
      );
    } catch {
      toast.error("Couldn't mark the conversations as read.");
    } finally {
      setMarkingRead(false);
      void fetchUnreadTicketIds()
        .then((ids) => setUnreadIds(new Set(ids)))
        .catch(() => {});
      refreshUnreadCounts();
    }
  }

  // Auto-select the top row on desktop after the first load so the reading pane is
  // productive on arrival — but WITHOUT marking it read (that waits for a real open).
  const autoSelectedRef = useRef(false);
  useEffect(() => {
    if (autoSelectedRef.current || loading || open === null) return;
    autoSelectedRef.current = true;
    if (selectedId) return;
    if (window.matchMedia("(min-width: 768px)").matches && list[0]) {
      select(list[0].id, { read: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, open]);

  // Keyboard-first triage. j/k or ↑/↓ move selection (peek — no mark-read), Enter
  // opens (marks read), e closes / r reopens, [ ] switch views. Bound once; live
  // state is read through a ref so we never re-bind or capture stale values.
  const kbd = useRef({ list, selectedId, view });
  useEffect(() => {
    kbd.current = { list, selectedId, view };
  });
  useEffect(() => {
    const cycleView = (dir: number) => {
      const i = VIEWS.findIndex((v) => v.key === kbd.current.view);
      // [ ] walk the fixed views — leaving any team lane. Through the URL, like every other switch.
      const next = VIEWS[(i + dir + VIEWS.length) % VIEWS.length].key;
      void navigate({
        search: (s) => ({ ...s, view: next === "all" ? undefined : next, team: undefined }),
        replace: true,
      });
    };
    const bulkThenReload = async (id: string, action: "close" | "reopen") => {
      try {
        await bulkTickets([id], action);
        await loadRef.current();
      } catch {
        /* a failed bulk op must not break keyboard flow */
      }
    };
    const scrollTo = (id: string) =>
      requestAnimationFrame(() =>
        document.querySelector(`[data-ticket-id="${id}"]`)?.scrollIntoView({ block: "nearest" }),
      );
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (
        el &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.tagName === "SELECT" ||
          el.isContentEditable)
      )
        return;
      const { list: rows, selectedId: sel, view: v } = kbd.current;
      if (!rows.length && e.key !== "[" && e.key !== "]") return;
      const idx = rows.findIndex((x) => x.id === sel);
      switch (e.key) {
        case "j":
        case "ArrowDown": {
          e.preventDefault();
          const n = rows[idx < 0 ? 0 : Math.min(idx + 1, rows.length - 1)];
          if (n) {
            select(n.id, { read: false });
            scrollTo(n.id);
          }
          break;
        }
        case "k":
        case "ArrowUp": {
          e.preventDefault();
          const p = rows[idx <= 0 ? 0 : idx - 1];
          if (p) {
            select(p.id, { read: false });
            scrollTo(p.id);
          }
          break;
        }
        case "Enter":
          if (sel) {
            e.preventDefault();
            select(sel, { read: true });
          }
          break;
        case "[":
          e.preventDefault();
          cycleView(-1);
          break;
        case "]":
          e.preventDefault();
          cycleView(1);
          break;
        case "e":
          if (sel && v !== "closed") {
            e.preventDefault();
            void bulkThenReload(sel, "close");
          }
          break;
        case "r":
          if (sel && v === "closed") {
            e.preventDefault();
            void bulkThenReload(sel, "reopen");
          }
          break;
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      {/* narrow screens: view chips replace the views column */}
      <ViewsChips
        view={view}
        counts={counts}
        unread={unreadCounts}
        onSelect={selectView}
        teams={teams}
        teamCounts={teamCounts}
        teamUnread={teamUnread}
        activeTeamId={activeTeam?.id ?? null}
        onSelectTeam={selectTeam}
      />

      {/* ── floating panels on the canvas: [inbox: views | list] | thread | rail ── */}
      <div className="flex min-h-0 flex-1 gap-2">
        {/* the ONE inbox panel — views and list share it, divided by a hairline */}
        <div
          className={cn(
            "min-h-0 w-full overflow-hidden rounded-xl border bg-card shadow-sm md:flex md:w-auto md:shrink-0",
            selectedId ? "hidden md:flex" : "flex",
          )}
        >
          <ViewsRail
            view={view}
            counts={counts}
            unread={unreadCounts}
            onSelect={selectView}
            teams={teams}
            teamCounts={teamCounts}
            teamUnread={teamUnread}
            activeTeamId={activeTeam?.id ?? null}
            onSelectTeam={selectTeam}
          />

          {/* list column — the conversation wins the width budget: narrows at
              xl (where the details rail appears), re-widens on huge screens */}
          <div className="flex min-h-0 w-full flex-col md:w-72 lg:w-80 xl:w-72 2xl:w-80">
          {/* pane header — the STRUCTURE.md h-12 contract */}
          <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border/60 px-3">
            <h1 className="text-sm font-semibold tracking-tight">
              {searchMode ? "Search" : (activeTeam?.name ?? activeView.label)}
            </h1>
            <span className="text-xs tabular-nums text-muted-foreground">
              {searching ? "…" : list.length}
              {nerd && searchMode && !searching && searchMs != null && (
                <span className="ml-1 font-mono text-micro text-muted-foreground/70">· {searchMs}ms</span>
              )}
            </span>
            <span className="ml-auto flex items-center gap-1">
              {!searchMode && (
                <button
                  type="button"
                  onClick={() => void markAllRead()}
                  disabled={markingRead || !canMarkAllRead}
                  title="Mark all as read"
                  aria-label="Mark all as read"
                  className="flex h-7 items-center rounded-md px-1.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                >
                  <CheckCheck className="size-3.5" />
                </button>
              )}
              {!searchMode && (
                <Menu
                  align="end"
                  width={176}
                  trigger={(menuOpen, toggle) => (
                    <button
                      type="button"
                      onClick={toggle}
                      aria-label="Sort conversations"
                      aria-expanded={menuOpen}
                      className={cn(
                        "flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground",
                        menuOpen && "bg-muted/60 text-foreground",
                      )}
                    >
                      <ArrowDownWideNarrow className="size-3.5" />
                      <span className="hidden lg:inline">
                        {SORT_OPTIONS.find((o) => o.key === sort)!.label}
                      </span>
                    </button>
                  )}
                >
                  {SORT_OPTIONS.map((o) => (
                    <MenuItem
                      key={o.key}
                      label={o.label}
                      selected={o.key === sort}
                      onSelect={() => setSort(o.key)}
                    />
                  ))}
                </Menu>
              )}
              <InboxViewSwitch current="conversation" />
            </span>
          </header>
          <div className="shrink-0 px-3 py-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search tickets…"
                className="h-8 border-none bg-muted/60 pl-8 shadow-none focus-visible:ring-1"
                aria-label="Search tickets"
              />
            </div>
          </div>
          {!searchMode && !activeTeam && view === "spam" && (
            <div className="shrink-0 px-3 pb-2">
              <SegmentedControl
                size="sm"
                aria-label="Filter spam"
                value={spamFilter}
                onValueChange={setSpamFilter}
                options={[
                  { value: "all", label: "All" },
                  { value: "spam", label: "Spam", badge: formatCount(spamKindCounts.spam) },
                  { value: "outreach", label: "Outreach", badge: formatCount(spamKindCounts.outreach) },
                ]}
              />
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading && open === null ? (
              <RowsSkeleton rows={8} />
            ) : error ? (
              <ErrorState
                title="Couldn't load the inbox"
                description="We couldn't reach the ticket service. Check your connection and try again."
                onRetry={() => void load()}
                retrying={loading}
              />
            ) : searchMode && searching && list.length === 0 ? (
              <div className="grid h-full place-items-center py-10">
                <Spinner />
              </div>
            ) : list.length === 0 && !hasMore ? (
              query.trim() ? (
                <EmptyState
                  icon={Search}
                  title="No matching tickets"
                  description={`Nothing matches “${query.trim()}”.`}
                />
              ) : (
                <EmptyState
                  icon={InboxIcon}
                  title="No conversations here"
                  description={
                    activeTeam
                      ? `Nothing open in ${activeTeam.name}'s lane right now.`
                      : filteringSpam
                        ? `No ${spamFilter} here.`
                        : EMPTY_COPY[view]
                  }
                  action={
                    // First-run path to the one channel that works with zero external creds:
                    // create a widget key, paste the embed, and the first ticket arrives.
                    !activeTeam && view === "all" ? (
                      <Link
                        to="/settings/messenger"
                        className="inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/60"
                      >
                        <MessageCircle className="size-3.5" /> Set up the messenger widget
                      </Link>
                    ) : undefined
                  }
                />
              )
            ) : (
              <ul>
                {list.map((t) => (
                  <li key={t.id} data-ticket-id={t.id}>
                    <TicketRow
                      ticket={t}
                      selected={t.id === selectedId}
                      onClick={() => select(t.id)}
                      nerd={nerd}
                      pulsing={pulseIds.has(t.id)}
                      unread={unreadIds.has(t.id)}
                    />
                  </li>
                ))}
                {hasMore &&
                  (moreFailed ? (
                    <li className="flex justify-center py-3">
                      <button
                        type="button"
                        onClick={() => setMoreFailed(false)}
                        className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                      >
                        Couldn't load more conversations. Try again
                      </button>
                    </li>
                  ) : (
                    <LoadMoreRow onVisible={() => void loadMore()} loading={moreLoading} />
                  ))}
              </ul>
            )}
          </div>
          </div>
        </div>

        {/* thread column */}
        <div className={cn("min-w-0 flex-1", selectedId ? "flex" : "hidden md:flex")}>
          {selected ? (
            <ThreadPane
              ticket={selected}
              users={users}
              refreshKey={rtSignal}
              onBack={() => select(null)}
              onMutated={() => void load()}
            />
          ) : (
            <div className="grid flex-1 place-items-center rounded-xl border bg-card p-8 shadow-sm">
              <div className="flex max-w-xs flex-col items-center gap-4 text-center">
                <NoolaMark className="opacity-40" />
                <p className="text-sm text-muted-foreground">
                  Select a conversation to read the full thread.
                </p>
                <dl className="hidden grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 text-left text-xs text-muted-foreground md:grid">
                  {SHORTCUTS.map(([keys, label]) => (
                    <Fragment key={label}>
                      <dt className="flex justify-end gap-1">
                        {keys.map((k) => (
                          <Kbd key={k}>{k}</Kbd>
                        ))}
                      </dt>
                      <dd>{label}</dd>
                    </Fragment>
                  ))}
                </dl>
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function reloadSize(loaded: number): number {
  return Math.min(Math.max(loaded, LIST_PAGE_SIZE), LIST_MAX_SIZE);
}

/** The row under a list that loads the next page once it scrolls into view. */
function LoadMoreRow({ onVisible, loading }: { onVisible: () => void; loading: boolean }) {
  const ref = useRef<HTMLLIElement>(null);
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;
  useEffect(() => {
    const el = ref.current;
    if (!el || loading) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) onVisibleRef.current();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [loading]);
  return (
    <li ref={ref} className="flex justify-center py-3" aria-busy={loading}>
      {loading && <Spinner />}
    </li>
  );
}
