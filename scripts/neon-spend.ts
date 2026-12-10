// Neon spend report for this app's database project — read-only.
//
//   npx tsx scripts/neon-spend.ts        # last month + this month so far
//   npx tsx scripts/neon-spend.ts 6      # the last 6 months
//
// Needs NEON_API_KEY, NEON_ORG_ID and NEON_PROJECT_ID (in .env.local or set in
// the shell). Same numbers as the Settings cost card: src/lib/neon-usage.ts.
// Dollar figures are estimates at Launch rates; the invoice in the Neon
// console (Billing) is the real number.
import "./_load-env";
import { NEON_RATES, fetchNeonMonths, neonConfigured } from "../src/lib/neon-usage";

async function main() {
  if (!neonConfigured()) {
    console.error("Set NEON_API_KEY, NEON_ORG_ID and NEON_PROJECT_ID (in .env.local or the shell).");
    process.exitCode = 1;
    return;
  }
  const monthsBack = Math.max(1, Math.min(12, Number(process.argv[2] ?? 2)));
  const now = new Date();
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (monthsBack - 1), 1));
  const months = await fetchNeonMonths(from, now);

  console.log(`\nNeon spend — project ${process.env.NEON_PROJECT_ID} (UTC months, Launch rates)\n`);
  if (months.length === 0) console.log("  No usage reported for this range.");
  for (const m of months) {
    const label = new Date(m.monthStart).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
    console.log(`${label}${m.monthStart.slice(0, 7) === now.toISOString().slice(0, 7) ? " (so far)" : ""}`);
    console.log(`  compute         ${m.computeHours.toFixed(2).padStart(9)} CU-hours  ≈ $${(m.computeHours * NEON_RATES.computePerCuHour).toFixed(2)}`);
    console.log(`  storage         ${m.storageGbMonths.toFixed(4).padStart(9)} GB-months ≈ $${(m.storageGbMonths * NEON_RATES.storagePerGbMonth).toFixed(2)}`);
    console.log(`  instant restore ${m.instantRestoreGbMonths.toFixed(4).padStart(9)} GB-months ≈ $${(m.instantRestoreGbMonths * NEON_RATES.instantRestorePerGbMonth).toFixed(2)}`);
    if (m.snapshotGbMonths > 0) {
      console.log(`  snapshots       ${m.snapshotGbMonths.toFixed(4).padStart(9)} GB-months ≈ $${(m.snapshotGbMonths * NEON_RATES.snapshotPerGbMonth).toFixed(2)}`);
    }
    console.log(`  transfer        ${m.transferGb.toFixed(3).padStart(9)} GB        (first ${NEON_RATES.transferIncludedGb} GB included)`);
    console.log(`  total           ≈ $${m.cost.toFixed(2)}\n`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  // exitCode, not exit(): exiting with a fetch still open trips a libuv
  // assertion on Windows.
  process.exitCode = 1;
});
