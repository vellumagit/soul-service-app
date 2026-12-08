// Recall.ai spend report — read-only. Nothing here creates, changes or cancels
// a bot.
//
//   npx tsx scripts/recall-spend.ts                 # this month so far
//   npx tsx scripts/recall-spend.ts 2026-11         # one calendar month
//   npx tsx scripts/recall-spend.ts 2026-09-01 2026-12-01   # [from, to)
//
// Two sources:
//   1. GET /billing/usage/ — Recall's own billable bot seconds. Authoritative
//      for recording time, but it has no dollar figure and no transcription.
//   2. GET /bot/ — every bot whose join_at falls in the range, so you can see
//      WHERE the time went (per bot: how long it ran, how it ended).
//
// Dollar figures are ESTIMATES at Recall's published pay-as-you-go rates
// (checked 2026-12-07). The invoice in the Recall dashboard (Billing →
// Invoices) is the real number; override the rates if your plan differs:
//   RECALL_RATE_BOT_PER_HR=0.50  RECALL_RATE_TRANSCRIPT_PER_HR=0.15
//
// Billing rules this mirrors (docs.recall.ai/docs/calculating-usage):
//   - a bot is billed from `joining_call` until its terminal event, waiting
//     room included — a bot left knocking for 20 min costs 20 min;
//   - bots that end `fatal` are not billed;
//   - scheduled bots that never start cost nothing.
import "./_load-env";

const RATE_BOT = Number(process.env.RECALL_RATE_BOT_PER_HR ?? 0.5);
const RATE_TRANSCRIPT = Number(process.env.RECALL_RATE_TRANSCRIPT_PER_HR ?? 0.15);

const key = process.env.RECALL_API_KEY;
const region = process.env.RECALL_REGION;
if (!key || !region) {
  console.error("RECALL_API_KEY and RECALL_REGION must be set in .env.local");
  process.exit(1);
}
const BASE = `https://${region}.recall.ai/api/v1`;

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: { Authorization: `Token ${key}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`GET ${url} → ${res.status}: ${text.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

// ── Date range ──────────────────────────────────────────────────────────────
function utcMidnight(y: number, m: number, d = 1): Date {
  return new Date(Date.UTC(y, m, d));
}
function parseDay(s: string): Date {
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`Not a date: ${s}`);
  return d;
}
function resolveRange(args: string[]): { from: Date; to: Date; label: string } {
  const now = new Date();
  if (args.length === 0) {
    const from = utcMidnight(now.getUTCFullYear(), now.getUTCMonth());
    const to = utcMidnight(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return { from, to, label: "this month so far" };
  }
  if (args.length === 1 && /^\d{4}-\d{2}$/.test(args[0])) {
    const [y, m] = args[0].split("-").map(Number);
    return { from: utcMidnight(y, m - 1), to: utcMidnight(y, m), label: args[0] };
  }
  if (args.length === 2) {
    return { from: parseDay(args[0]), to: parseDay(args[1]), label: `${args[0]} → ${args[1]}` };
  }
  throw new Error("Usage: recall-spend.ts [YYYY-MM | FROM TO]  (dates YYYY-MM-DD, TO exclusive)");
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const hrs = (sec: number) => sec / 3600;
const money = (n: number) => `$${n.toFixed(2)}`;
const fmtDur = (sec: number) => {
  const m = Math.round(sec / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`;
};

// ── 1. Billing usage ────────────────────────────────────────────────────────
async function billedSeconds(from?: Date, to?: Date): Promise<number> {
  const q = new URLSearchParams();
  if (from) q.set("start", from.toISOString());
  if (to) q.set("end", to.toISOString());
  const qs = q.toString();
  const r = await get<{ bot_total: number }>(`${BASE}/billing/usage/${qs ? `?${qs}` : ""}`);
  return r.bot_total ?? 0;
}

// ── 2. Bots ─────────────────────────────────────────────────────────────────
type Bot = {
  id: string;
  join_at: string | null;
  metadata?: Record<string, unknown>;
  status_changes?: Array<{ code: string; sub_code?: string | null; created_at: string }>;
  recordings?: Array<{
    id: string;
    started_at?: string | null;
    completed_at?: string | null;
    media_shortcuts?: { transcript?: { id?: string } | null } | null;
  }>;
};
type Page = { next: string | null; results: Bot[] };

async function listBots(from: Date, to: Date): Promise<Bot[]> {
  const out: Bot[] = [];
  // join_at filters are day-granular; trim to the exact range afterwards.
  const q = new URLSearchParams({
    join_at_after: ymd(from),
    join_at_before: ymd(new Date(to.getTime() + 86400000)),
  });
  let url: string | null = `${BASE}/bot/?${q}`;
  while (url) {
    const page: Page = await get<Page>(url);
    out.push(...page.results);
    url = page.next;
    if (url) await new Promise((r) => setTimeout(r, 1100)); // 60/min limit
  }
  return out.filter((b) => {
    if (!b.join_at) return true;
    const t = new Date(b.join_at).getTime();
    return t >= from.getTime() && t < to.getTime();
  });
}

const TERMINAL = new Set(["done", "fatal", "call_ended"]);

function analyse(b: Bot) {
  const changes = b.status_changes ?? [];
  const joining = changes.find((c) => c.code === "joining_call");
  const fatal = changes.some((c) => c.code === "fatal");
  const last = changes[changes.length - 1];
  const end =
    changes.find((c) => c.code === "done") ??
    [...changes].reverse().find((c) => TERMINAL.has(c.code));
  const endedReason =
    [...changes].reverse().find((c) => c.code === "call_ended")?.sub_code ?? null;
  const waitingRoom = changes.some((c) => c.code === "in_waiting_room");
  const recorded = changes.some((c) => c.code === "in_call_recording");

  let billedSec = 0;
  if (joining && end && !fatal) {
    billedSec = (new Date(end.created_at).getTime() - new Date(joining.created_at).getTime()) / 1000;
  }
  let recordedSec = 0;
  for (const r of b.recordings ?? []) {
    if (r.started_at && r.completed_at) {
      recordedSec += (new Date(r.completed_at).getTime() - new Date(r.started_at).getTime()) / 1000;
    }
  }

  let outcome: string;
  if (!joining) outcome = last ? `never started (${last.code})` : "never started";
  else if (fatal) outcome = "fatal (not billed)";
  else if (!end) outcome = `still running (${last?.code})`;
  else if (recorded) outcome = "recorded";
  else if (waitingRoom) outcome = "stuck in waiting room";
  else outcome = `ended without recording${endedReason ? ` (${endedReason})` : ""}`;

  return {
    billedSec,
    recordedSec,
    outcome,
    // Every bot this app creates carries metadata.sessionId (actions.ts,
    // recall-scheduler.ts). The Recall workspace is shared — motion-lite sends
    // bots with no metadata — so an untagged bot is not this app's spend.
    owner: typeof b.metadata?.sessionId === "string" ? "soul-service-app" : "other (untagged)",
  };
}

// ── Report ──────────────────────────────────────────────────────────────────
async function main() {
  const { from, to, label } = resolveRange(process.argv.slice(2));
  console.log(`\nRecall.ai spend — ${label}  [${ymd(from)} → ${ymd(to)})  region ${region}\n`);

  // billing/usage allows 5 calls/min — we make two.
  const [rangeSec, allTimeSec] = [await billedSeconds(from, to), await billedSeconds()];

  const bots = await listBots(from, to);
  const rows = bots.map((b) => ({ b, a: analyse(b) }));

  const recordedSec = rows.reduce((s, r) => s + r.a.recordedSec, 0);
  const derivedBilledSec = rows.reduce((s, r) => s + r.a.billedSec, 0);
  const wastedSec = rows
    .filter((r) => r.a.outcome !== "recorded")
    .reduce((s, r) => s + r.a.billedSec, 0);

  const botCost = hrs(rangeSec) * RATE_BOT;
  const transcriptCost = hrs(recordedSec) * RATE_TRANSCRIPT;

  console.log("Billed by Recall (authoritative, /billing/usage)");
  console.log(`  bot time         ${fmtDur(rangeSec).padStart(9)}  ≈ ${money(botCost)}  @ ${money(RATE_BOT)}/hr`);
  console.log(`  all-time         ${fmtDur(allTimeSec).padStart(9)}  ≈ ${money(hrs(allTimeSec) * RATE_BOT)}  (first 5h on PAYG are free)`);
  console.log("\nTranscription (estimate — Recall's usage API doesn't report it)");
  console.log(`  recorded audio   ${fmtDur(recordedSec).padStart(9)}  ≈ ${money(transcriptCost)} per transcript pass @ ${money(RATE_TRANSCRIPT)}/hr`);
  console.log(`\nEstimated total  ≈ ${money(botCost + transcriptCost)}   (whole Recall workspace — check against Billing → Invoices)`);

  // Split by which app sent the bot. Per-bot timings are derived from status
  // timestamps, so they won't sum to the billed figure to the minute.
  const byOwner = new Map<string, { n: number; billed: number; recorded: number }>();
  for (const { a } of rows) {
    const e = byOwner.get(a.owner) ?? { n: 0, billed: 0, recorded: 0 };
    e.n++;
    e.billed += a.billedSec;
    e.recorded += a.recordedSec;
    byOwner.set(a.owner, e);
  }
  console.log("\nBy app (from per-bot timings)");
  for (const [owner, e] of [...byOwner].sort((x, y) => y[1].billed - x[1].billed)) {
    const cost = hrs(e.billed) * RATE_BOT + hrs(e.recorded) * RATE_TRANSCRIPT;
    console.log(
      `  ${owner.padEnd(18)} ${String(e.n).padStart(3)} bots  ${fmtDur(e.billed).padStart(8)} billed  ${fmtDur(e.recorded).padStart(8)} recorded  ≈ ${money(cost)}`
    );
  }

  const byOutcome = new Map<string, { n: number; sec: number }>();
  for (const { a } of rows) {
    const e = byOutcome.get(a.outcome) ?? { n: 0, sec: 0 };
    e.n++;
    e.sec += a.billedSec;
    byOutcome.set(a.outcome, e);
  }
  console.log(`\nBots in range: ${rows.length}`);
  for (const [k, v] of [...byOutcome].sort((x, y) => y[1].sec - x[1].sec)) {
    console.log(`  ${String(v.n).padStart(4)}  ${k.padEnd(42)} ${fmtDur(v.sec).padStart(8)}  ≈ ${money(hrs(v.sec) * RATE_BOT)}`);
  }
  if (wastedSec > 0) {
    console.log(`\n  Billed time that produced no recording: ${fmtDur(wastedSec)} ≈ ${money(hrs(wastedSec) * RATE_BOT)}`);
  }
  if (Math.abs(derivedBilledSec - rangeSec) > 600) {
    console.log(
      `\n  Note: per-bot timings add up to ${fmtDur(derivedBilledSec)} vs ${fmtDur(rangeSec)} billed.` +
        " Gaps are usually bots that straddle the range edges or are still running."
    );
  }

  const top = rows.filter((r) => r.a.billedSec > 0).sort((x, y) => y.a.billedSec - x.a.billedSec).slice(0, 15);
  if (top.length) {
    console.log("\nLongest-running bots");
    for (const { b, a } of top) {
      const when = b.join_at ? b.join_at.slice(0, 16).replace("T", " ") : "ad-hoc";
      const sid = typeof b.metadata?.sessionId === "string" ? b.metadata.sessionId : "— (other app)";
      console.log(
        `  ${when}  ${fmtDur(a.billedSec).padStart(7)} billed  ${fmtDur(a.recordedSec).padStart(7)} recorded  ${a.outcome.padEnd(26)} session ${sid}`
      );
    }
  }
  console.log("");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  // exitCode, not exit(): exiting with a fetch still open trips a libuv
  // assertion on Windows.
  process.exitCode = 1;
});
