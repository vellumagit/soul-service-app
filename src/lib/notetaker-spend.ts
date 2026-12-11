// What the Recall notetaker has cost this practitioner — this month and last,
// for the spend card at the top of Settings.
//
// Only THIS account's bots: every bot the app creates carries
// metadata.accountId, and Recall filters on it. (The Recall workspace is
// shared with other apps, so its own usage total would overstate her spend.)
//
// Cached for an hour per account: the card renders on every Settings visit,
// and Recall rate-limits bot listing to 60 calls/min.
import "server-only";
import { unstable_cache } from "next/cache";
import { recallConfigured } from "./recall";
import { analyseRecallBot, botTime, estimateCost, listRecallBots } from "./recall-usage";
import { resolveTimeZone, zonedWallTimeToUtc, zonedYearMonthDay } from "./timezone";

export type SpendTotals = {
  /** Bots that actually started (and so could be billed). */
  bots: number;
  /** Bots that recorded something. */
  recorded: number;
  billedSec: number;
  recordedSec: number;
  cost: number;
};

export type NotetakerSpend = {
  thisMonth: SpendTotals & { label: string };
  lastMonth: SpendTotals & { label: string };
  fetchedAt: string;
};

const empty = (): SpendTotals => ({
  bots: 0,
  recorded: 0,
  billedSec: 0,
  recordedSec: 0,
  cost: 0,
});

function monthLabel(year: number, month0: number): string {
  return new Date(Date.UTC(year, month0, 15)).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
}

async function computeSpend(accountId: string, timeZone: string): Promise<NotetakerSpend> {
  const now = new Date();
  const { year, month0 } = zonedYearMonthDay(now, timeZone);
  const prevYear = month0 === 0 ? year - 1 : year;
  const prevMonth0 = month0 === 0 ? 11 : month0 - 1;
  const thisStart = zonedWallTimeToUtc(year, month0, 1, 0, 0, timeZone);
  const lastStart = zonedWallTimeToUtc(prevYear, prevMonth0, 1, 0, 0, timeZone);

  const bots = await listRecallBots({
    from: lastStart,
    to: new Date(now.getTime() + 60 * 1000),
    metadata: { accountId },
  });

  const thisMonth = empty();
  const lastMonth = empty();
  for (const b of bots) {
    const u = analyseRecallBot(b);
    if (u.outcome === "never_started") continue;
    const t = botTime(b) >= thisStart ? thisMonth : lastMonth;
    t.bots++;
    t.billedSec += u.billedSec;
    t.recordedSec += u.recordedSec;
    if (u.outcome === "recorded") t.recorded++;
  }
  for (const t of [thisMonth, lastMonth]) {
    t.cost = estimateCost(t.billedSec, t.recordedSec);
  }

  return {
    thisMonth: { ...thisMonth, label: monthLabel(year, month0) },
    lastMonth: { ...lastMonth, label: monthLabel(prevYear, prevMonth0) },
    fetchedAt: now.toISOString(),
  };
}

/** One whole month's notetaker totals, uncached — for the monthly bill.
 *  `month0` is 0-based; the month runs midnight-to-midnight in `timeZone`. */
export async function notetakerTotalsForMonth(
  accountId: string,
  timeZone: string | null,
  year: number,
  month0: number
): Promise<SpendTotals> {
  const tz = resolveTimeZone(timeZone);
  const from = zonedWallTimeToUtc(year, month0, 1, 0, 0, tz);
  const to = zonedWallTimeToUtc(month0 === 11 ? year + 1 : year, (month0 + 1) % 12, 1, 0, 0, tz);
  const bots = await listRecallBots({ from, to, metadata: { accountId } });
  const t = empty();
  for (const b of bots) {
    const u = analyseRecallBot(b);
    if (u.outcome === "never_started") continue;
    t.bots++;
    t.billedSec += u.billedSec;
    t.recordedSec += u.recordedSec;
    if (u.outcome === "recorded") t.recorded++;
  }
  t.cost = estimateCost(t.billedSec, t.recordedSec);
  return t;
}

const cachedSpend = unstable_cache(
  // monthKey is unused in the body; it's in the arguments so the cache key
  // changes the moment a new month starts.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async (accountId: string, timeZone: string, _monthKey: string) =>
    computeSpend(accountId, timeZone),
  ["notetaker-spend-v2"],
  { revalidate: 3600 }
);

/** null when Recall isn't set up on this deployment. Throws if Recall can't
 *  be reached — the card shows a quiet "couldn't load" for that. */
export async function getNotetakerSpend(
  accountId: string,
  timeZone: string | null
): Promise<NotetakerSpend | null> {
  if (!recallConfigured()) return null;
  const tz = resolveTimeZone(timeZone);
  const { year, month0 } = zonedYearMonthDay(new Date(), tz);
  return cachedSpend(accountId, tz, `${year}-${month0 + 1}`);
}
