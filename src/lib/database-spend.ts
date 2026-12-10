// What the app's Neon database has cost — this month so far and last month —
// for the cost card at the top of Settings.
//
// The whole Neon project is this app's, and the app serves one practitioner,
// so the project's full cost is hers. Months are UTC calendar months, which is
// how Neon bills. Cached for an hour: Neon's usage data only refreshes about
// every 15 minutes, and its consumption API allows ~50 calls/min per account.
import "server-only";
import { unstable_cache } from "next/cache";
import { fetchNeonMonths, neonConfigured, utcMonthStarts, type NeonMonth } from "./neon-usage";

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

async function computeDatabaseSpend(): Promise<DatabaseSpend> {
  const now = new Date();
  const { thisMonth, lastMonth } = utcMonthStarts(now);
  const months = await fetchNeonMonths(lastMonth, now);
  const find = (d: Date) => months.find((m) => m.monthStart === d.toISOString()) ?? emptyMonth(d);
  return { thisMonth: find(thisMonth), lastMonth: find(lastMonth) };
}

const cachedDatabaseSpend = unstable_cache(
  // monthKey is unused in the body; it's in the arguments so the cache key
  // changes the moment a new month starts.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async (_monthKey: string) => computeDatabaseSpend(),
  ["database-spend-v1"],
  { revalidate: 3600 }
);

/** null when Neon usage isn't set up (no API key/org/project). Throws if
 *  Neon can't be reached — the card shows a quiet "couldn't load". */
export async function getDatabaseSpend(): Promise<DatabaseSpend | null> {
  if (!neonConfigured()) return null;
  const now = new Date();
  return cachedDatabaseSpend(`${now.getUTCFullYear()}-${now.getUTCMonth() + 1}`);
}
