// Neon usage → cost for this app's database project. Shared by the Settings
// cost card (app-costs.ts) and scripts/neon-spend.ts. No "server-only"
// import: the script runs it under tsx.
//
// Source: GET /consumption_history/v2/projects (docs read 2026-12-10). It
// returns raw metrics only — no dollar figure and no invoice API — so cost is
// metrics × the Launch plan's published rates. Neon bills in UTC calendar
// months, so months here are UTC too. The API needs a paid plan (Free orgs
// get 403) and data lags about 15 minutes.
//
// Env (Vercel → Settings → Environment Variables, and .env.local to test):
//   NEON_API_KEY     — a Neon API key (Neon console → Account/Org settings → API keys)
//   NEON_ORG_ID      — the organization the project lives in ("org-…")
//   NEON_PROJECT_ID  — this app's project (Neon console → project → Settings)

const API = "https://console.neon.tech/api/v2";
const TIMEOUT_MS = 15_000;

/** Launch plan rates, USD (neon.com/pricing, checked 2026-12-10). */
export const NEON_RATES = {
  computePerCuHour: Number(process.env.NEON_RATE_CU_HOUR ?? 0.106),
  storagePerGbMonth: 0.35,
  instantRestorePerGbMonth: 0.2,
  snapshotPerGbMonth: 0.09,
  /** Public transfer: first 500 GB per project each month are included. */
  transferPerGb: 0.09,
  transferIncludedGb: 500,
};

const METRICS = [
  "compute_unit_seconds",
  "root_branch_bytes_month",
  "child_branch_bytes_month",
  "instant_restore_bytes_month",
  "snapshot_storage_bytes_month",
  "public_network_transfer_bytes",
] as const;
type Metric = (typeof METRICS)[number];

export function neonConfigured(): boolean {
  return Boolean(process.env.NEON_API_KEY && process.env.NEON_ORG_ID && process.env.NEON_PROJECT_ID);
}

export type NeonMonth = {
  /** First instant of the month, UTC. */
  monthStart: string;
  computeHours: number;
  storageGbMonths: number;
  instantRestoreGbMonths: number;
  snapshotGbMonths: number;
  transferGb: number;
  cost: number;
};

type ConsumptionResponse = {
  projects?: Array<{
    project_id: string;
    periods?: Array<{
      consumption?: Array<{
        timeframe_start: string;
        timeframe_end: string;
        metrics?: Array<{ metric_name: string; value: number }>;
      }>;
    }>;
  }>;
  pagination?: { cursor?: string | null };
};

export function neonCost(m: Omit<NeonMonth, "cost" | "monthStart">): number {
  const r = NEON_RATES;
  return (
    m.computeHours * r.computePerCuHour +
    m.storageGbMonths * r.storagePerGbMonth +
    m.instantRestoreGbMonths * r.instantRestorePerGbMonth +
    m.snapshotGbMonths * r.snapshotPerGbMonth +
    Math.max(0, m.transferGb - r.transferIncludedGb) * r.transferPerGb
  );
}

/** UTC month starts for the month containing `now` and the one before. */
export function utcMonthStarts(now: Date): { thisMonth: Date; lastMonth: Date } {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  return { thisMonth: new Date(Date.UTC(y, m, 1)), lastMonth: new Date(Date.UTC(y, m - 1, 1)) };
}

/** Usage and cost per UTC month, from the start of `from`'s month to now.
 *  Throws on a missing config, an API error, or an answer with nothing for
 *  this project — a wrong NEON_PROJECT_ID must never read as "$0". */
export async function fetchNeonMonths(from: Date, now: Date = new Date()): Promise<NeonMonth[]> {
  const key = process.env.NEON_API_KEY;
  const orgId = process.env.NEON_ORG_ID;
  const projectId = process.env.NEON_PROJECT_ID;
  if (!key || !orgId || !projectId) {
    throw new Error("NEON_API_KEY, NEON_ORG_ID and NEON_PROJECT_ID must all be set.");
  }

  // `to` must be the END of the current month. With monthly granularity Neon
  // only returns a month if the whole of it fits the range: ask up to "now"
  // and the month in progress is silently missing (seen live 2026-12-31).
  const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const q = new URLSearchParams({
    from: new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1)).toISOString(),
    to: monthEnd.toISOString(),
    granularity: "monthly",
    org_id: orgId,
    project_ids: projectId,
    metrics: METRICS.join(","),
  });
  const res = await fetch(`${API}/consumption_history/v2/projects?${q}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Neon consumption API failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const json = (await res.json()) as ConsumptionResponse;

  // Sum by month: a month can appear in more than one period (e.g. a plan
  // change mid-month), and metrics with a zero value may be left out.
  const byMonth = new Map<string, Record<Metric, number>>();
  for (const p of json.projects ?? []) {
    if (p.project_id !== projectId) continue;
    for (const period of p.periods ?? []) {
      for (const c of period.consumption ?? []) {
        const s = new Date(c.timeframe_start);
        const k = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), 1)).toISOString();
        const acc =
          byMonth.get(k) ??
          (Object.fromEntries(METRICS.map((mt) => [mt, 0])) as Record<Metric, number>);
        for (const mt of c.metrics ?? []) {
          if ((METRICS as readonly string[]).includes(mt.metric_name)) {
            acc[mt.metric_name as Metric] += Number(mt.value) || 0;
          }
        }
        byMonth.set(k, acc);
      }
    }
  }

  if (byMonth.size === 0) {
    const seen = (json.projects ?? []).map((p) => p.project_id).join(", ") || "none";
    throw new Error(
      `Neon returned no usage for project "${projectId}" (projects in the answer: ${seen}). ` +
        "Check NEON_PROJECT_ID: it is the ID on the project's page in the Neon console."
    );
  }

  return [...byMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([monthStart, v]) => {
      const usage = {
        computeHours: v.compute_unit_seconds / 3600,
        storageGbMonths: (v.root_branch_bytes_month + v.child_branch_bytes_month) / 1e9,
        instantRestoreGbMonths: v.instant_restore_bytes_month / 1e9,
        snapshotGbMonths: v.snapshot_storage_bytes_month / 1e9,
        transferGb: v.public_network_transfer_bytes / 1e9,
      };
      return { monthStart, ...usage, cost: neonCost(usage) };
    });
}
