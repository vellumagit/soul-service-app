// Recall.ai usage → cost. Shared by the Settings spend card
// (notetaker-spend.ts) and scripts/recall-spend.ts so both apply the same
// billing rules. No "server-only" import: the script runs it under tsx.
//
// Billing rules (docs.recall.ai/docs/calculating-usage, checked 2026-12-07):
//   - a bot is billed per second from `joining_call` until its terminal
//     event — waiting-room time included;
//   - bots that end `fatal` are not billed;
//   - scheduled bots that never start cost nothing.
// Recall's own /billing/usage/ endpoint gives the authoritative total, but
// only for the whole workspace (which other apps share) and with no dollar
// figure — so per-account numbers are derived from each bot's status
// timestamps and are estimates.
import { recallGet } from "./recall";

/** Pay-as-you-go rates, USD per hour. Override if the plan differs. */
export const RECALL_RATES = {
  botPerHour: Number(process.env.RECALL_RATE_BOT_PER_HR ?? 0.5),
  transcriptPerHour: Number(process.env.RECALL_RATE_TRANSCRIPT_PER_HR ?? 0.15),
};

export type RecallBot = {
  id: string;
  join_at: string | null;
  metadata?: Record<string, unknown>;
  status_changes?: Array<{ code: string; sub_code?: string | null; created_at: string }>;
  recordings?: Array<{
    id: string;
    started_at?: string | null;
    completed_at?: string | null;
  }>;
};

/** Every bot whose join_at falls in [from, to). `metadata` filters on the
 *  metadata we attach at creation, e.g. { accountId }. */
export async function listRecallBots(opts: {
  from: Date;
  to: Date;
  metadata?: Record<string, string>;
}): Promise<RecallBot[]> {
  const { from, to, metadata } = opts;
  const day = (d: Date) => d.toISOString().slice(0, 10);
  // join_at filters are day-granular; pad a day and trim exactly below.
  const q = new URLSearchParams({
    join_at_after: day(new Date(from.getTime() - 86400000)),
    join_at_before: day(new Date(to.getTime() + 86400000)),
  });
  for (const [k, v] of Object.entries(metadata ?? {})) q.set(`metadata__${k}`, v);

  const out: RecallBot[] = [];
  let next: string | null = `/bot/?${q}`;
  for (let page = 0; next && page < 50; page++) {
    const res: { next: string | null; results: RecallBot[] } = await recallGet(next);
    out.push(...res.results);
    next = res.next;
  }
  return out.filter((b) => {
    const t = botTime(b).getTime();
    return t >= from.getTime() && t < to.getTime();
  });
}

/** When a bot "happened": its join_at, or for an ad-hoc bot with none, its
 *  first status change. */
export function botTime(b: RecallBot): Date {
  const at = b.join_at ?? b.status_changes?.[0]?.created_at;
  return at ? new Date(at) : new Date(0);
}

export type BotOutcome =
  | "recorded"
  | "waiting_room" // knocked, never admitted
  | "no_recording" // got in but recorded nothing
  | "never_started"
  | "fatal"
  | "running";

export type BotUsage = {
  billedSec: number;
  recordedSec: number;
  outcome: BotOutcome;
  /** Recall's sub_code on the last status — e.g. why it never started. */
  lastCode: string | null;
  endedReason: string | null;
};

const TERMINAL = new Set(["done", "fatal", "call_ended"]);
const secs = (a: string, b: string) => (new Date(b).getTime() - new Date(a).getTime()) / 1000;

export function analyseRecallBot(b: RecallBot): BotUsage {
  const changes = b.status_changes ?? [];
  const joining = changes.find((c) => c.code === "joining_call");
  const fatal = changes.some((c) => c.code === "fatal");
  const last = changes[changes.length - 1];
  const end =
    changes.find((c) => c.code === "done") ??
    [...changes].reverse().find((c) => TERMINAL.has(c.code));
  const endedReason =
    [...changes].reverse().find((c) => c.code === "call_ended")?.sub_code ?? null;

  const billedSec = joining && end && !fatal ? Math.max(0, secs(joining.created_at, end.created_at)) : 0;
  let recordedSec = 0;
  for (const r of b.recordings ?? []) {
    if (r.started_at && r.completed_at) recordedSec += Math.max(0, secs(r.started_at, r.completed_at));
  }

  let outcome: BotOutcome;
  if (!joining) outcome = "never_started";
  else if (fatal) outcome = "fatal";
  else if (!end) outcome = "running";
  else if (changes.some((c) => c.code === "in_call_recording")) outcome = "recorded";
  else if (changes.some((c) => c.code === "in_waiting_room")) outcome = "waiting_room";
  else outcome = "no_recording";

  return { billedSec, recordedSec, outcome, lastCode: last?.code ?? null, endedReason };
}

/** Estimated USD for some bot time and recorded audio (one transcript pass). */
export function estimateCost(billedSec: number, recordedSec: number): number {
  return (
    (billedSec / 3600) * RECALL_RATES.botPerHour +
    (recordedSec / 3600) * RECALL_RATES.transcriptPerHour
  );
}

/** Recall's authoritative billed bot seconds for the WHOLE workspace. Limited
 *  to 5 calls/min by Recall. */
export async function workspaceBilledSeconds(from?: Date, to?: Date): Promise<number> {
  const q = new URLSearchParams();
  if (from) q.set("start", from.toISOString());
  if (to) q.set("end", to.toISOString());
  const qs = q.toString();
  const r = await recallGet<{ bot_total: number }>(`/billing/usage/${qs ? `?${qs}` : ""}`);
  return r.bot_total ?? 0;
}
