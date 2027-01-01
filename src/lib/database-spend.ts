// What the app's Neon database has cost — this month so far and last month —
// for the cost card at the top of Settings.
//
// The whole Neon project is this app's, and the app serves one practitioner,
// so the project's full cost is hers. The figures are Neon's UTC calendar
// months (how Neon bills); WHICH month counts as "this month" follows her
// timezone, so they line up with the card's labels around a month end. Cached for an hour: Neon's usage data only refreshes about
// every 15 minutes, and its consumption API allows ~50 calls/min per account.
import "server-only";
import { unstable_cache } from "next/cache";
import { fetchNeonMonths, neonConfigured, utcMonthStarts, type NeonMonth } from "./neon-usage";
import { resolveTimeZone, zonedYearMonthDay } from "./timezone";

export type DatabaseSpend = { thisMonth: NeonMonth; lastMonth: NeonMonth };

const emptyMonth = (start: Date): NeonMonth => ({
  monthStart: start.toISOString(),
  computeHours: 0,
  storageGbMonths: 0,
  instantRestoreGbMonths: 0,
  snapshotGbMonths: 0,
  transferGb: 0,
  cost: 0,
});

async function computeDatabaseSpend(year: number, month0: number): Promise<DatabaseSpend> {
  const { thisMonth, lastMonth } = utcMonthStarts(new Date(Date.UTC(year, month0, 15)));
  const months = await fetchNeonMonths(lastMonth, new Date());
  const find = (d: Date) => months.find((m) => m.monthStart === d.toISOString()) ?? emptyMonth(d);
  return { thisMonth: find(thisMonth), lastMonth: find(lastMonth) };
}

const cachedDatabaseSpend = unstable_cache(
  // The month is in the arguments, so the cache key changes the moment a new
  // month starts.
  async (year: number, month0: number) => computeDatabaseSpend(year, month0),
  ["database-spend-v3"],
  { revalidate: 3600 }
);

/** null when Neon usage isn't set up (no API key/org/project). Throws if
 *  Neon can't be reached — the card shows a quiet "couldn't load". */
export async function getDatabaseSpend(timeZone: string | null): Promise<DatabaseSpend | null> {
  if (!neonConfigured()) return null;
  const { year, month0 } = zonedYearMonthDay(new Date(), resolveTimeZone(timeZone));
  return cachedDatabaseSpend(year, month0);
}
