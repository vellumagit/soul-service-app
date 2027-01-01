// Vercel Cron entrypoint — runs every 10 minutes (schedule in `vercel.json`).
// Sends due session reminders AND drives the just-in-time notetaker sweep
// (recall-scheduler.ts). NOTE: the 10-minute cadence is load-bearing — the
// notetaker sweep's 60-minute window [now-15, now+45] tiles with overlap only
// at ~10-minute ticks. If this is ever slowed to hourly, widen that window or
// sessions can fall through the gaps.
//
// Vercel sends `Authorization: Bearer <CRON_SECRET>` on cron-triggered
// requests. Anyone else hitting this endpoint gets 401.
import { NextResponse } from "next/server";
import { processReminders } from "@/lib/reminders";
import { processLeadMagnetFollowups } from "@/lib/lead-magnet-nurture";
import {
  ensureRecurringCircleSessions,
  pruneEmptyCancelledCircleSessions,
} from "@/lib/recurring-circles";

export const dynamic = "force-dynamic";
// Reminders can take a few seconds across many accounts — give it room.
export const maxDuration = 60;

export async function GET(request: Request) {
  // Auth: must carry the cron secret. Reject everyone else.
  const auth = request.headers.get("authorization");
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    return NextResponse.json(
      { ok: false, error: "CRON_SECRET not configured" },
      { status: 500 }
    );
  }
  if (auth !== `Bearer ${expected}`) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const stats = await processReminders();

  // Just-in-time notetaker bots: send a Recall bot for every session starting
  // in the next ~45 min that has a Meet link, auto-add on, and no bot yet.
  // A few calls per tick instead of a 52-bot burst at series-creation time.
  // Best-effort; no-op when Recall isn't configured.
  // Each best-effort step logs and continues, but a total outage of one of
  // them must not look like a quiet day. Collect the failures and say so.
  const degraded: string[] = [];
  let recallBots = { due: 0, created: 0, failed: 0, errors: [] as string[] };
  try {
    const { scheduleDueRecallBots } = await import("@/lib/recall-scheduler");
    recallBots = await scheduleDueRecallBots();
  } catch (err) {
    console.error("[cron] recall bot sweep failed", err);
    degraded.push(`recallBots: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Mirror the truth about every unfinished bot (webhooks are not enough —
  // see syncRecallBotStatuses). Attaches transcripts the webhook missed.
  let recallPoll = { polled: 0, updated: 0, attached: 0, notAdmitted: 0, errors: [] as string[] };
  try {
    const { syncRecallBotStatuses } = await import("@/lib/recall-scheduler");
    recallPoll = await syncRecallBotStatuses();
  } catch (err) {
    console.error("[cron] recall status poll failed", err);
    degraded.push(`recallPoll: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Lead-magnet follow-up "flow" — nurture emails due since the last tick.
  // Cheap when nobody has set one up (early-returns after one small query), so
  // it rides every tick without adding Neon wake cost. Best-effort.
  let leadMagnetFollowups = { candidates: 0, sent: 0 };
  try {
    leadMagnetFollowups = await processLeadMagnetFollowups();
  } catch (err) {
    console.error("[cron] lead-magnet follow-ups failed", err);
    degraded.push(`leadMagnetFollowups: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Top up 1:1 recurring session series into their rolling window (mirrors
  // the Circle top-up, but every tick rather than daily: it's one tiny read on
  // session_series — finished series drop out via the high-water mark — and it
  // only writes when a new occurrence enters the 8-week horizon, so it's cheap
  // and immune to the daily guard's cron jitter). Best-effort.
  let recurringSessions = { series: 0, created: 0 };
  try {
    const { ensureSeriesSessions } = await import("@/lib/recurring-sessions");
    recurringSessions = await ensureSeriesSessions();
  } catch (err) {
    console.error("[cron] recurring sessions top-up failed", err);
    degraded.push(`recurringSessions: ${err instanceof Error ? err.message : String(err)}`);
  }


  // Top up recurring weekly Circles so the storefront always has the next few
  // weeks of open seats. Idempotent + deduped, so running hourly is safe.
  // The recurring-Circle top-up and the empty-cancelled prune are maintenance,
  // NOT time-sensitive like reminders — running them on every tick is just
  // redundant DB work (and write churn, which costs on usage-based billing).
  // Run them at most once a day, at the ~04:00 UTC tick. The minute guard
  // matters because the cron fires every 10 min, so hour-only would run this
  // six times during hour 4. Both are idempotent, so a skipped day (a delayed
  // or missed cron run) self-heals on the next daily pass.
  const nowUtc = new Date();
  const runDailyMaintenance =
    nowUtc.getUTCHours() === 4 && nowUtc.getUTCMinutes() < 10;
  let recurringCircles = { groups: 0, created: 0 };
  let prunedCircles = 0;
  if (runDailyMaintenance) {
    try {
      recurringCircles = await ensureRecurringCircleSessions();
    } catch (err) {
      console.error("[cron] recurring circles top-up failed", err);
      degraded.push(`recurringCircles: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      prunedCircles = await pruneEmptyCancelledCircleSessions();
    } catch (err) {
      console.error("[cron] empty-cancelled circle prune failed", err);
      degraded.push(`prunedCircles: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Monthly usage bill (notetaker + database) for the practitioner. Checked
  // once an hour so it goes out as soon as last month's figures are final; the
  // claim row makes it run once per month, and a failure retries next hour.
  // Bills still waiting on payment are read back from Stripe once a day.
  // No-op unless USAGE_BILLING_ACCOUNT_ID is set. Best-effort.
  let usageBilling: unknown = null;
  if (nowUtc.getUTCMinutes() < 10) {
    try {
      const { runMonthlyUsageBilling, syncOpenUsageBills } = await import("@/lib/usage-billing");
      const result = await runMonthlyUsageBilling(nowUtc);
      const synced = runDailyMaintenance ? await syncOpenUsageBills() : 0;
      usageBilling = { ...result, synced };
    } catch (err) {
      console.error("[cron] usage billing failed", err);
      degraded.push(`usageBilling: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return NextResponse.json({
    ok: degraded.length === 0,
    degraded,
    ...stats,
    recallBots,
    recallPoll,
    leadMagnetFollowups,
    recurringCircles,
    prunedCircles,
    recurringSessions,
    usageBilling,
  });
}
