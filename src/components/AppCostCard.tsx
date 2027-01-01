// Cost counter at the top of Settings: what the app's paid services have cost
// her this month and last — the Recall notetaker and the Neon database.
// Async server component — render it inside <Suspense> so a slow provider
// never holds up the rest of the page. Each service loads on its own, so one
// being down doesn't hide the other.
import { getNotetakerSpend, type NotetakerSpend, type SpendTotals } from "@/lib/notetaker-spend";
import { getDatabaseSpend, type DatabaseSpend } from "@/lib/database-spend";
import { RECALL_RATES } from "@/lib/recall-usage";
import { NEON_RATES, type NeonMonth } from "@/lib/neon-usage";
import {
  MIN_BILL_CENTS,
  getBillingCardLabel,
  listUsageBills,
  syncOpenUsageBills,
  usageBillingEnabledFor,
} from "@/lib/usage-billing";
import type { UsageBill } from "@/db/schema";

/** A service's numbers: loaded, failed to load, or not set up (null). */
type Loaded<T> = T | "error" | null;

const money = (n: number) => `$${n.toFixed(2)}`;
function duration(sec: number): string {
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const utcMonthName = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { month: "long", timeZone: "UTC" });

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <section className="border border-ink-200 rounded-md bg-white p-5 mb-5">
      <div className="mb-3">
        <h2 className="text-sm font-semibold text-ink-900">What the app costs you</h2>
        <p className="text-xs text-ink-500 mt-0.5 leading-relaxed">
          The services the app pays for on your behalf. An estimate, refreshed every hour.
        </p>
      </div>
      {children}
    </section>
  );
}

function Line({ name, cost, detail }: { name: string; cost: number | null; detail: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <div className="min-w-0">
        <span className="text-ink-700 font-medium">{name}</span>{" "}
        <span className="text-ink-500">{detail}</span>
      </div>
      <span className="tabular-nums text-ink-700 shrink-0">{cost === null ? "—" : money(cost)}</span>
    </div>
  );
}

function Month({
  label,
  current,
  notetaker,
  database,
}: {
  label: string;
  current: boolean;
  notetaker: Loaded<SpendTotals>;
  database: Loaded<NeonMonth>;
}) {
  const parts = [notetaker, database].filter((x): x is SpendTotals | NeonMonth => !!x && x !== "error");
  const total = parts.reduce((s, x) => s + x.cost, 0);
  const partial = notetaker === "error" || database === "error";
  return (
    <div className="flex-1 min-w-[220px]">
      <div className="text-xs text-ink-500">{current ? `${label} so far` : label}</div>
      <div
        className={`font-semibold tracking-tight tabular-nums ${
          current ? "text-2xl text-ink-900" : "text-lg text-ink-700"
        }`}
      >
        {money(total)}
        {partial && <span className="text-xs font-normal text-ink-500"> (partial)</span>}
      </div>
      <div className="mt-2 space-y-1">
        {notetaker === "error" ? (
          <Line name="Notetaker" cost={null} detail="couldn’t load" />
        ) : notetaker ? (
          <Line
            name="Notetaker"
            cost={notetaker.cost}
            detail={
              notetaker.bots === 0
                ? "not used"
                : `${duration(notetaker.billedSec)} · ${plural(notetaker.recorded, "session", "sessions")} recorded`
            }
          />
        ) : null}
        {database === "error" ? (
          <Line name="Database" cost={null} detail="couldn’t load" />
        ) : database ? (
          <Line
            name="Database"
            cost={database.cost}
            detail={`${database.computeHours.toFixed(1)} compute hours`}
          />
        ) : null}
      </div>
    </div>
  );
}

/** What the card shows about paying for it. null = billing not set up for
 *  this account (the card is then just the counter). */
export type BillingInfo = {
  cardLabel: string | null;
  bills: Pick<UsageBill, "period" | "totalCents" | "status" | "hostedInvoiceUrl">[];
  /** ?billing= flag after coming back from the card page. */
  flash: string | null;
} | null;

const periodLabel = (period: string) =>
  new Date(`${period}-15T00:00:00Z`).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

function BillStatus({ bill }: { bill: NonNullable<BillingInfo>["bills"][number] }) {
  const pay = bill.hostedInvoiceUrl ? (
    <a
      href={bill.hostedInvoiceUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="text-plum-700 font-medium hover:underline"
    >
      Pay now →
    </a>
  ) : null;
  switch (bill.status) {
    case "paid":
      return <span className="text-green-700">Paid</span>;
    case "carried_forward":
      return <span className="text-ink-500">Added to the next bill</span>;
    case "failed":
      return (
        <span className="text-amber-700">
          Card declined {pay && <>· {pay}</>}
        </span>
      );
    default:
      return <span className="text-ink-700">Due {pay && <>· {pay}</>}</span>;
  }
}

function Billing({ billing }: { billing: NonNullable<BillingInfo> }) {
  const min = money(MIN_BILL_CENTS / 100);
  return (
    <div className="mt-4 pt-4 border-t border-ink-100">
      <h3 className="text-xs font-semibold text-ink-900">Paying for it</h3>
      {billing.flash === "card_saved" && (
        <p className="mt-2 text-xs rounded p-2 border leading-relaxed bg-green-50 border-green-200 text-green-800">
          Card saved. Your monthly bill will be paid with it automatically.
        </p>
      )}
      {billing.flash === "error" && (
        <p className="mt-2 text-xs rounded p-2 border leading-relaxed bg-amber-50 border-amber-200 text-amber-800">
          The card setup didn&rsquo;t go through. Nothing was charged. Please try again.
        </p>
      )}
      <div className="mt-2 flex items-center gap-3 flex-wrap text-xs text-ink-600 leading-relaxed">
        <p className="flex-1 min-w-[240px]">
          {billing.cardLabel ? (
            <>
              Each month&rsquo;s total is paid automatically from your{" "}
              <strong className="text-ink-800">{billing.cardLabel}</strong> on the 1st of the next month. Stripe
              emails you a receipt.
            </>
          ) : (
            <>
              Each month&rsquo;s total is billed on the 1st of the next month. Save a card to have it paid
              automatically; otherwise you&rsquo;ll get an email from Stripe with a link to pay.
            </>
          )}{" "}
          Months under {min} are added to the next bill instead.
        </p>
        <a
          href="/api/billing/card-setup"
          className="shrink-0 text-xs font-medium rounded border border-ink-200 px-3 py-1.5 text-ink-800 hover:bg-ink-50"
        >
          {billing.cardLabel ? "Change card" : "Set up automatic payment"}
        </a>
      </div>
      {billing.bills.length > 0 && (
        <ul className="mt-3 divide-y divide-ink-100 text-xs">
          {billing.bills.map((b) => (
            <li key={b.period} className="flex items-baseline justify-between gap-3 py-1.5">
              <span className="text-ink-700">{periodLabel(b.period)}</span>
              <span className="flex items-baseline gap-3">
                <span className="tabular-nums text-ink-700">{money(b.totalCents / 100)}</span>
                <BillStatus bill={b} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function AppCostSkeleton() {
  return (
    <Shell>
      <div className="h-20 rounded bg-ink-50 animate-pulse" aria-label="Loading app costs" />
    </Shell>
  );
}

async function load<T>(what: string, fn: () => Promise<T | null>): Promise<Loaded<T>> {
  try {
    return await fn();
  } catch (err) {
    console.error(`[app costs] couldn't load ${what}:`, err);
    return "error";
  }
}

async function loadBilling(accountId: string, flash: string | null): Promise<BillingInfo> {
  if (!usageBillingEnabledFor(accountId)) return null;
  try {
    let bills = await listUsageBills(accountId);
    // A bill still waiting on payment: ask Stripe whether it has been paid
    // since (she may have just paid by link) before showing it as due.
    if (bills.some((b) => b.status === "open" || b.status === "failed")) {
      if ((await syncOpenUsageBills(accountId)) > 0) bills = await listUsageBills(accountId);
    }
    return { cardLabel: await getBillingCardLabel(accountId), bills, flash };
  } catch (err) {
    console.error("[app costs] couldn't load billing:", err);
    return null;
  }
}

export async function AppCostCard({
  accountId,
  timeZone,
  recallEnabled,
  billingFlash = null,
}: {
  accountId: string;
  timeZone: string | null;
  recallEnabled: boolean;
  billingFlash?: string | null;
}) {
  const [recallRaw, database, billing] = await Promise.all([
    load("notetaker", () => getNotetakerSpend(accountId, timeZone)),
    load("database", () => getDatabaseSpend(timeZone)),
    loadBilling(accountId, billingFlash),
  ]);
  // The notetaker is off and has nothing to report: leave its line out.
  const recall =
    recallRaw &&
    recallRaw !== "error" &&
    !recallEnabled &&
    recallRaw.thisMonth.bots === 0 &&
    recallRaw.lastMonth.bots === 0
      ? null
      : recallRaw;
  if (!recall && !database && !billing) return null;
  return <AppCostView recall={recall} database={database} billing={billing} />;
}

/** The card's body, given the numbers. Kept apart from the fetching. */
export function AppCostView({
  recall,
  database,
  billing = null,
}: {
  recall: Loaded<NotetakerSpend>;
  database: Loaded<DatabaseSpend>;
  billing?: BillingInfo;
}) {
  const r = recall && recall !== "error" ? recall : null;
  const d = database && database !== "error" ? database : null;
  const thisLabel = r?.thisMonth.label ?? (d ? utcMonthName(d.thisMonth.monthStart) : "This month");
  const lastLabel = r?.lastMonth.label ?? (d ? utcMonthName(d.lastMonth.monthStart) : "Last month");
  const pick = <T,>(x: Loaded<unknown>, v: T | undefined): Loaded<T> =>
    x === "error" ? "error" : (v ?? null);

  return (
    <Shell>
      <div className="flex flex-wrap gap-x-10 gap-y-5">
        <Month
          label={thisLabel}
          current
          notetaker={pick(recall, r?.thisMonth)}
          database={pick(database, d?.thisMonth)}
        />
        <Month
          label={lastLabel}
          current={false}
          notetaker={pick(recall, r?.lastMonth)}
          database={pick(database, d?.lastMonth)}
        />
      </div>

      {billing && <Billing billing={billing} />}

      <div className="mt-4 pt-4 border-t border-ink-100 text-[11px] text-ink-500 leading-relaxed space-y-1">
        <p>
          <strong className="text-ink-700">How it&rsquo;s counted:</strong>
        </p>
        {recall !== null && (
          <p>
            <strong className="text-ink-700">Notetaker</strong> (Recall.ai):{" "}
            {money(RECALL_RATES.botPerHour)} for every hour it is in your call, including time waiting
            in the lobby, plus {money(RECALL_RATES.transcriptPerHour)} per hour for the transcript. A
            notetaker you cancel before it joins costs nothing.
          </p>
        )}
        {database !== null && (
          <p>
            <strong className="text-ink-700">Database</strong> (Neon): {money(NEON_RATES.computePerCuHour)}{" "}
            per compute hour while it is awake (it sleeps when nothing is using the app), plus{" "}
            {money(NEON_RATES.storagePerGbMonth)} per GB of data stored per month.
          </p>
        )}
        <p>The real bills can differ by a few cents.</p>
      </div>
    </Shell>
  );
}
