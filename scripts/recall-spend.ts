// Recall.ai spend report — read-only. Nothing here creates, changes or cancels
// a bot.
//
//   npx tsx scripts/recall-spend.ts                 # this month so far
//   npx tsx scripts/recall-spend.ts 2026-11         # one calendar month
//   npx tsx scripts/recall-spend.ts 2026-09-01 2026-12-01   # [from, to)
//
// Two sources:
//   1. GET /billing/usage/ — Recall's own billable bot seconds for the whole
//      workspace. Authoritative, but no dollar figure, no transcription, and
//      it includes other apps that share the workspace.
//   2. GET /bot/ — every bot in the range, so you can see WHERE the time went
//      and which app sent it.
//
// The billing rules and rates live in src/lib/recall-usage.ts, shared with
// the spend card at the top of Settings. Dollar figures are ESTIMATES; the
// invoice in the Recall dashboard (Billing → Invoices) is the real number.
// Override the rates with RECALL_RATE_BOT_PER_HR / RECALL_RATE_TRANSCRIPT_PER_HR.
import "./_load-env";
import { recallConfigured } from "../src/lib/recall";
import {
  RECALL_RATES,
  analyseRecallBot,
  botTime,
  estimateCost,
  listRecallBots,
  workspaceBilledSeconds,
  type BotUsage,
} from "../src/lib/recall-usage";

if (!recallConfigured()) {
  console.error("RECALL_API_KEY and RECALL_REGION must be set (in .env.local or the shell).");
  process.exit(1);
}

// ── Date range (UTC) ────────────────────────────────────────────────────────
function parseDay(s: string): Date {
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`Not a date: ${s}`);
  return d;
}
function resolveRange(args: string[]): { from: Date; to: Date; label: string } {
  const now = new Date();
  if (args.length === 0) {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    return { from, to, label: "this month so far" };
  }
  if (args.length === 1 && /^\d{4}-\d{2}$/.test(args[0])) {
    const [y, m] = args[0].split("-").map(Number);
    return { from: new Date(Date.UTC(y, m - 1, 1)), to: new Date(Date.UTC(y, m, 1)), label: args[0] };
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

function outcomeLabel(u: BotUsage): string {
  switch (u.outcome) {
    case "recorded":
      return "recorded";
    case "waiting_room":
      return "stuck in waiting room";
    case "never_started":
      return u.lastCode ? `never started (${u.lastCode})` : "never started";
    case "fatal":
      return "fatal (not billed)";
    case "running":
      return `still running (${u.lastCode})`;
    case "no_recording":
      return `ended without recording${u.endedReason ? ` (${u.endedReason})` : ""}`;
  }
}

// ── Report ──────────────────────────────────────────────────────────────────
async function main() {
  const { from, to, label } = resolveRange(process.argv.slice(2));
  console.log(`\nRecall.ai spend — ${label}  [${ymd(from)} → ${ymd(to)})  region ${process.env.RECALL_REGION}\n`);

  // billing/usage allows 5 calls/min — we make two.
  const rangeSec = await workspaceBilledSeconds(from, to);
  const allTimeSec = await workspaceBilledSeconds();

  const rows = (await listRecallBots({ from, to })).map((b) => ({
    b,
    a: analyseRecallBot(b),
    // Every bot this app creates carries metadata.sessionId (actions.ts,
    // recall-scheduler.ts). Untagged bots come from another app on the same
    // Recall workspace (e.g. motion-lite) and aren't this app's spend.
    owner: typeof b.metadata?.sessionId === "string" ? "soul-service-app" : "other (untagged)",
  }));
  const recordedSec = rows.reduce((s, r) => s + r.a.recordedSec, 0);
  const derivedBilledSec = rows.reduce((s, r) => s + r.a.billedSec, 0);
  const wastedSec = rows.filter((r) => r.a.outcome !== "recorded").reduce((s, r) => s + r.a.billedSec, 0);

  const botCost = estimateCost(rangeSec, 0);
  const transcriptCost = estimateCost(0, recordedSec);

  console.log("Billed by Recall (authoritative, /billing/usage — whole workspace)");
  console.log(`  bot time         ${fmtDur(rangeSec).padStart(9)}  ≈ ${money(botCost)}  @ ${money(RECALL_RATES.botPerHour)}/hr`);
  console.log(`  all-time         ${fmtDur(allTimeSec).padStart(9)}  ≈ ${money(estimateCost(allTimeSec, 0))}  (first 5h on PAYG are free)`);
  console.log("\nTranscription (estimate — Recall's usage API doesn't report it)");
  console.log(`  recorded audio   ${fmtDur(recordedSec).padStart(9)}  ≈ ${money(transcriptCost)} per transcript pass @ ${money(RECALL_RATES.transcriptPerHour)}/hr`);
  console.log(`\nEstimated total  ≈ ${money(botCost + transcriptCost)}   (whole Recall workspace — check against Billing → Invoices)`);

  const byOwner = new Map<string, { n: number; billed: number; recorded: number }>();
  for (const r of rows) {
    const e = byOwner.get(r.owner) ?? { n: 0, billed: 0, recorded: 0 };
    e.n++;
    e.billed += r.a.billedSec;
    e.recorded += r.a.recordedSec;
    byOwner.set(r.owner, e);
  }
  console.log("\nBy app (from per-bot timings)");
  for (const [owner, e] of [...byOwner].sort((x, y) => y[1].billed - x[1].billed)) {
    console.log(
      `  ${owner.padEnd(18)} ${String(e.n).padStart(3)} bots  ${fmtDur(e.billed).padStart(8)} billed  ${fmtDur(e.recorded).padStart(8)} recorded  ≈ ${money(estimateCost(e.billed, e.recorded))}`
    );
  }

  const byOutcome = new Map<string, { n: number; sec: number }>();
  for (const { a } of rows) {
    const k = outcomeLabel(a);
    const e = byOutcome.get(k) ?? { n: 0, sec: 0 };
    e.n++;
    e.sec += a.billedSec;
    byOutcome.set(k, e);
  }
  console.log(`\nBots in range: ${rows.length}`);
  for (const [k, v] of [...byOutcome].sort((x, y) => y[1].sec - x[1].sec)) {
    console.log(`  ${String(v.n).padStart(4)}  ${k.padEnd(42)} ${fmtDur(v.sec).padStart(8)}  ≈ ${money(estimateCost(v.sec, 0))}`);
  }
  if (wastedSec > 0) {
    console.log(`\n  Billed time that produced no recording: ${fmtDur(wastedSec)} ≈ ${money(estimateCost(wastedSec, 0))}`);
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
      const when = botTime(b).toISOString().slice(0, 16).replace("T", " ");
      const sid = typeof b.metadata?.sessionId === "string" ? b.metadata.sessionId : "— (other app)";
      console.log(
        `  ${when}  ${fmtDur(a.billedSec).padStart(7)} billed  ${fmtDur(a.recordedSec).padStart(7)} recorded  ${outcomeLabel(a).padEnd(26)} session ${sid}`
      );
    }
  }
  console.log(`\n  ${hrs(rangeSec).toFixed(2)} billed hours in range.\n`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  // exitCode, not exit(): exiting with a fetch still open trips a libuv
  // assertion on Windows.
  process.exitCode = 1;
});
