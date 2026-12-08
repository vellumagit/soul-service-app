// Spend counter at the top of Settings: what the Recall notetaker has cost
// this month and last. Async server component — render it inside <Suspense>
// so a slow Recall call never holds up the rest of the page.
import { getNotetakerSpend, type NotetakerSpend, type SpendTotals } from "@/lib/notetaker-spend";
import { RECALL_RATES } from "@/lib/recall-usage";

const money = (n: number) => `$${n.toFixed(2)}`;
function duration(sec: number): string {
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <section className="border border-ink-200 rounded-md bg-white p-5 mb-5">
      <div className="mb-3">
        <h2 className="text-sm font-semibold text-ink-900">Notetaker spending</h2>
        <p className="text-xs text-ink-500 mt-0.5 leading-relaxed">
          What the meeting notetaker (Recall.ai) has cost you. An estimate, refreshed every hour.
        </p>
      </div>
      {children}
    </section>
  );
}

function Month({ label, t, current }: { label: string; t: SpendTotals; current: boolean }) {
  return (
    <div className="flex-1 min-w-[180px]">
      <div className="text-xs text-ink-500">{current ? `${label} so far` : label}</div>
      <div
        className={`font-semibold tracking-tight tabular-nums ${
          current ? "text-2xl text-ink-900" : "text-lg text-ink-700"
        }`}
      >
        {money(t.cost)}
      </div>
      <div className="text-xs text-ink-500 mt-0.5">
        {t.bots === 0
          ? "No notetaker used"
          : `${duration(t.billedSec)} of notetaker time · ${plural(t.recorded, "session", "sessions")} recorded`}
      </div>
    </div>
  );
}

export function NotetakerSpendSkeleton() {
  return (
    <Shell>
      <div className="h-14 rounded bg-ink-50 animate-pulse" aria-label="Loading notetaker spending" />
    </Shell>
  );
}

export async function NotetakerSpendCard({
  accountId,
  timeZone,
  recallEnabled,
}: {
  accountId: string;
  timeZone: string | null;
  recallEnabled: boolean;
}) {
  let spend;
  try {
    spend = await getNotetakerSpend(accountId, timeZone);
  } catch (err) {
    console.error("[notetaker spend] couldn't load:", err);
    return (
      <Shell>
        <p className="text-xs text-ink-500">
          Couldn&rsquo;t load notetaker spending right now. It will try again the next time you open Settings.
        </p>
      </Shell>
    );
  }
  // Recall not set up on this deployment, or the notetaker is off and has
  // nothing to report: nothing worth a card.
  if (!spend) return null;
  if (!recallEnabled && spend.thisMonth.bots === 0 && spend.lastMonth.bots === 0) return null;
  return <NotetakerSpendView spend={spend} />;
}

/** The card's body, given the numbers. Kept apart from the Recall fetch. */
export function NotetakerSpendView({ spend }: { spend: NotetakerSpend }) {
  const { thisMonth, lastMonth } = spend;
  return (
    <Shell>
      <div className="flex flex-wrap gap-x-8 gap-y-4">
        <Month label={thisMonth.label} t={thisMonth} current />
        <Month label={lastMonth.label} t={lastMonth} current={false} />
      </div>

      {thisMonth.notAdmitted > 0 && (
        <p className="mt-3 text-xs rounded p-2 border leading-relaxed bg-amber-50 border-amber-200 text-amber-800">
          {duration(thisMonth.notAdmittedSec)} of this month&rsquo;s time (about{" "}
          {money(thisMonth.notAdmittedCost)}) was the notetaker waiting in the Meet lobby without being let in,{" "}
          {plural(thisMonth.notAdmitted, "time", "times")}. Clicking <strong>Admit</strong> when it knocks
          means you get notes for that money.
        </p>
      )}

      <div className="mt-4 pt-4 border-t border-ink-100 text-[11px] text-ink-500 leading-relaxed">
        <strong className="text-ink-700">How it&rsquo;s counted:</strong> Recall charges{" "}
        {money(RECALL_RATES.botPerHour)} for every hour the notetaker is in your call, including time
        waiting in the lobby, plus {money(RECALL_RATES.transcriptPerHour)} per hour for the transcript.
        A notetaker you cancel before it joins costs nothing. The real bill can differ by a few cents.
      </div>
    </Shell>
  );
}
