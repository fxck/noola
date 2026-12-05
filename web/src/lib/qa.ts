import { api } from "@/lib/api";

// Conversation QA: each handled ticket is scored on resolution, tone and completeness into an overall band.
// Scoring runs when a ticket closes. The page can re-score one conversation or backfill the recent unscored ones.

export type QaBand = "excellent" | "good" | "fair" | "poor";

export interface QaScore {
  ticket_id: string;
  overall: number;
  resolution: number;
  tone: number;
  completeness: number;
  band: QaBand;
  rationale: string;
  model: string;
  scored_at: string;
  subject: string;
  status: string;
  assignee_name: string | null;
}

export interface QaSummary {
  scored: number;
  avgOverall: number | null;
  byBand: Record<QaBand, number>;
}

export const BAND_META: Record<QaBand, { label: string; dot: string; text: string }> = {
  excellent: { label: "Excellent", dot: "var(--success)", text: "text-success" },
  good: { label: "Good", dot: "var(--success)", text: "text-success" },
  fair: { label: "Fair", dot: "var(--warning)", text: "text-warning" },
  poor: { label: "Poor", dot: "var(--destructive)", text: "text-warning" },
};

export const BANDS: QaBand[] = ["excellent", "good", "fair", "poor"];

export type QaSort = "newest" | "oldest" | "lowest" | "highest";

export const QA_SORTS: { key: QaSort; label: string }[] = [
  { key: "newest", label: "Newest" },
  { key: "oldest", label: "Oldest" },
  { key: "lowest", label: "Lowest score" },
  { key: "highest", label: "Highest score" },
];

export interface QaFilters {
  band?: QaBand;
  /** A human agent's user id. */
  assignee?: string;
  sort?: QaSort;
}

/** One page of scored conversations, and the band counts for the assignee filter. */
export async function fetchQa(filters: QaFilters, offset = 0, limit?: number): Promise<{ scores: QaScore[]; hasMore: boolean; summary: QaSummary }> {
  const qs = new URLSearchParams();
  if (filters.band) qs.set("band", filters.band);
  if (filters.assignee) qs.set("assignee", filters.assignee);
  if (filters.sort) qs.set("sort", filters.sort);
  if (offset) qs.set("offset", String(offset));
  if (limit) qs.set("limit", String(limit));
  const q = qs.toString();
  return api<{ scores: QaScore[]; hasMore: boolean; summary: QaSummary }>(`/qa${q ? `?${q}` : ""}`);
}

export async function rescoreTicket(id: string): Promise<QaScore> {
  return (await api<{ score: QaScore }>(`/qa/tickets/${id}/score`, { method: "POST" })).score;
}

export async function backfillQa(limit = 50): Promise<number> {
  return (await api<{ scored: number }>("/qa/backfill", { method: "POST", body: JSON.stringify({ limit }) })).scored;
}

export interface QaAgentRow {
  agentId: string;
  agentName: string;
  scored: number;
  avgOverall: number;
  avgResolution: number;
  avgTone: number;
  avgCompleteness: number;
  byBand: Record<QaBand, number>;
}

export interface QaCsatCorrelation {
  pairs: number;
  avgQaWhenHappy: number | null;
  avgQaWhenUnhappy: number | null;
  avgCsatWhenHighQa: number | null;
  avgCsatWhenLowQa: number | null;
}

export async function fetchQaAgents(): Promise<QaAgentRow[]> {
  return (await api<{ agents: QaAgentRow[] }>("/qa/agents")).agents;
}

export async function fetchQaCorrelation(): Promise<QaCsatCorrelation> {
  return (await api<{ correlation: QaCsatCorrelation }>("/qa/csat-correlation")).correlation;
}
