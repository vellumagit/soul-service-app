// Monthly usage billing — the practitioner pays back what the app's paid
// services cost to run for her: the Recall notetaker and the Neon database.
//
// Money flow: she is a CUSTOMER of the platform Stripe account (the one whose
// key is STRIPE_SECRET_KEY). This is deliberately NOT her own connected
// account — that one holds what clients pay her, and a Standard connected
// account can't be debited by the platform anyway.
//
// Each month, as soon as last month's figures are final — a few hours after it
// ends, checked hourly by the cron (early on the 1st, her time):
//   1. work out last month's notetaker + database cost (same maths as the
//      Settings cost card);
//   2. under the minimum → record it as "carried_forward"; it rides on the
//      next bill instead of a tiny charge mostly eaten by Stripe's fee;
//   3. otherwise create a Stripe invoice with one line per service. With a
//      saved card it's charged automatically (Stripe emails the receipt if
//      receipts are on in the Stripe dashboard); without one, Stripe emails
//      her the invoice with a pay link, and the Settings card shows "Pay".
// Payment status is read back from Stripe (no webhook needed): daily, and
// whenever she opens Settings with a bill still open.
//
// Nothing happens unless USAGE_BILLING_ACCOUNT_ID names the account to bill
// (the whole Neon project's cost goes to that one account).
import "server-only";
import type Stripe from "stripe";
import { and, desc, eq, inArray, isNull, isNotNull, lt } from "drizzle-orm";
import { db } from "@/db";
import { accounts, practitionerSettings, usageBills, type UsageBill } from "@/db/schema";
import { getStripe, isStripeConfigured } from "./stripe";
import { recallConfigured } from "./recall";
import { neonConfigured, fetchNeonMonths } from "./neon-usage";
import { notetakerTotalsForMonth } from "./notetaker-spend";
import { resolveTimeZone, zonedWallTimeToUtc, zonedYearMonthDay } from "./timezone";
import { reportError } from "./observability";

/** Bills under this ride on the next month instead (Stripe's fee on a $2
 *  charge would be ~20% of it). Override with USAGE_BILLING_MIN_CENTS. */
export const MIN_BILL_CENTS = Number(process.env.USAGE_BILLING_MIN_CENTS ?? 500);
/** Recall and Neon both bill in USD, so the pass-through does too. */
export const BILLING_CURRENCY = (process.env.USAGE_BILLING_CURRENCY ?? "usd").toLowerCase();
/** Days to pay an emailed invoice (no saved card). */
const DAYS_UNTIL_DUE = 14;
/** Wait after a month ends before billing it. Neon's usage trails by up to
 *  about an hour; this also lets a late notetaker finish. */
const SETTLE_MS = 3 * 60 * 60 * 1000;

export function usageBillingAccountId(): string | null {
  return process.env.USAGE_BILLING_ACCOUNT_ID || null;
}

/** First month to bill, "YYYY-MM" (USAGE_BILLING_FIRST_PERIOD). Earlier
 *  months are never billed. Unset = bill from the previous month on. */
export function usageBillingFirstPeriod(): string | null {
  const v = process.env.USAGE_BILLING_FIRST_PERIOD?.trim();
  return v && /^\d{4}-\d{2}$/.test(v) ? v : null;
}

/** Billing is on for this account: Stripe set up + it's the billed account. */
export function usageBillingEnabledFor(accountId: string): boolean {
  return isStripeConfigured() && usageBillingAccountId() === accountId;
}

const monthName = (period: string) =>
  new Date(`${period}-15T00:00:00Z`).toLocaleString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

function periodOf(year: number, month0: number): string {
  return `${year}-${String(month0 + 1).padStart(2, "0")}`;
}

function fmtDuration(sec: number): string {
  const m = Math.round(sec / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Customer + card
// ─────────────────────────────────────────────────────────────────────────────

async function loadBillingRow(accountId: string) {
  const [row] = await db
    .select({
      email: accounts.email,
      name: accounts.name,
      businessEmail: practitionerSettings.businessEmail,
      timezone: practitionerSettings.timezone,
      customerId: practitionerSettings.billingCustomerId,
      cardLabel: practitionerSettings.billingCardLabel,
    })
    .from(accounts)
    .leftJoin(practitionerSettings, eq(practitionerSettings.accountId, accounts.id))
    .where(eq(accounts.id, accountId))
    .limit(1);
  if (!row) throw new Error(`No account ${accountId}`);
  return row;
}

/** Her customer id on the platform Stripe account, creating it once. */
export async function ensureBillingCustomer(accountId: string): Promise<string> {
  const row = await loadBillingRow(accountId);
  if (row.customerId) return row.customerId;
  const stripe = getStripe();
  const customer = await stripe.customers.create(
    {
      email: row.businessEmail?.trim() || row.email,
      name: row.name && row.name !== "Practitioner" ? row.name : undefined,
      description: "Soul Service app running costs",
      metadata: { accountId, purpose: "usage_billing" },
    },
    { idempotencyKey: `usage-billing-customer-${accountId}` }
  );
  await db
    .update(practitionerSettings)
    .set({ billingCustomerId: customer.id, updatedAt: new Date() })
    .where(eq(practitionerSettings.accountId, accountId));
  return customer.id;
}

/** Stripe-hosted page where she saves a card for automatic monthly payment. */
export async function createCardSetupSession(accountId: string, origin: string): Promise<string> {
  const customer = await ensureBillingCustomer(accountId);
  const session = await getStripe().checkout.sessions.create({
    mode: "setup",
    customer,
    currency: BILLING_CURRENCY,
    payment_method_types: ["card"],
    success_url: `${origin}/api/billing/card-saved?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/settings?tab=practice`,
    metadata: { accountId, purpose: "usage_billing_card" },
  });
  if (!session.url) throw new Error("Stripe returned no setup URL");
  return session.url;
}

/** Back from the setup page: make the new card her default, remember its
 *  label, and use it on any bill that is still waiting to be paid. */
export async function completeCardSetup(accountId: string, sessionId: string): Promise<void> {
  const stripe = getStripe();
  const row = await loadBillingRow(accountId);
  const session = await stripe.checkout.sessions.retrieve(sessionId, {
    expand: ["setup_intent.payment_method"],
  });
  // The session must belong to HER customer — never trust the query string.
  const sessionCustomer = typeof session.customer === "string" ? session.customer : session.customer?.id;
  if (!row.customerId || sessionCustomer !== row.customerId) {
    throw new Error("Card setup session does not belong to this account");
  }
  const intent = session.setup_intent as Stripe.SetupIntent | null;
  const pm = intent?.payment_method as Stripe.PaymentMethod | null;
  if (!intent || intent.status !== "succeeded" || !pm) {
    throw new Error("Card setup did not complete");
  }

  await stripe.customers.update(row.customerId, {
    invoice_settings: { default_payment_method: pm.id },
  });
  const brand = pm.card?.brand ? pm.card.brand[0].toUpperCase() + pm.card.brand.slice(1) : "Card";
  const label = pm.card?.last4 ? `${brand} •••• ${pm.card.last4}` : brand;
  await db
    .update(practitionerSettings)
    .set({ billingCardLabel: label, updatedAt: new Date() })
    .where(eq(practitionerSettings.accountId, accountId));

  // Settle anything outstanding with the card she just saved.
  const unpaid = await db
    .select()
    .from(usageBills)
    .where(
      and(
        eq(usageBills.accountId, accountId),
        inArray(usageBills.status, ["open", "failed"]),
        isNotNull(usageBills.stripeInvoiceId)
      )
    );
  for (const bill of unpaid) {
    try {
      await stripe.invoices.pay(bill.stripeInvoiceId!, { payment_method: pm.id });
    } catch (err) {
      console.warn("[usage billing] paying open bill with new card failed", bill.period, err);
    }
  }
  await syncOpenUsageBills(accountId);
}

// ─────────────────────────────────────────────────────────────────────────────
// The monthly bill
// ─────────────────────────────────────────────────────────────────────────────

export type MonthlyBillingResult =
  | { ran: false; reason: string }
  | { ran: true; period: string; status: string; totalCents: number };

/** Bill last month if it's due and not yet billed. Safe to call on every
 *  cron tick: the unique (account, period) row makes it run once. */
export async function runMonthlyUsageBilling(now: Date = new Date()): Promise<MonthlyBillingResult> {
  const accountId = usageBillingAccountId();
  if (!accountId || !isStripeConfigured()) return { ran: false, reason: "not configured" };

  const row = await loadBillingRow(accountId);
  const tz = resolveTimeZone(row.timezone);
  const today = zonedYearMonthDay(now, tz);
  // Bill as soon as last month is complete: it has to be over both for her
  // (the notetaker is counted in her timezone) and in UTC (how Neon counts),
  // plus time for Neon's figures to arrive. A missed run bills on the next.
  const monthStartHers = zonedWallTimeToUtc(today.year, today.month0, 1, 0, 0, tz).getTime();
  const monthStartUtc = Date.UTC(today.year, today.month0, 1);
  if (now.getTime() < Math.max(monthStartHers, monthStartUtc) + SETTLE_MS) {
    return { ran: false, reason: "last month's figures are still settling" };
  }
  const year = today.month0 === 0 ? today.year - 1 : today.year;
  const month0 = today.month0 === 0 ? 11 : today.month0 - 1;
  const period = periodOf(year, month0);
  // Never bill a month before billing was meant to start — otherwise turning
  // it on mid-month would immediately bill the whole previous month.
  const first = usageBillingFirstPeriod();
  if (first && period < first) return { ran: false, reason: `${period} is before USAGE_BILLING_FIRST_PERIOD ${first}` };

  // Claim the month. If a row already exists (billed, carried, or another
  // tick is mid-flight) there's nothing to do.
  const claimed = await db
    .insert(usageBills)
    .values({ accountId, period, status: "creating", currency: BILLING_CURRENCY })
    .onConflictDoNothing()
    .returning({ id: usageBills.id });
  if (claimed.length === 0) return { ran: false, reason: `${period} already handled` };
  const billId = claimed[0].id;

  let invoiceId: string | null = null;
  try {
    // ── What last month cost ──
    let notetakerCents = 0;
    let notetakerDetail = "";
    if (recallConfigured()) {
      const t = await notetakerTotalsForMonth(accountId, tz, year, month0);
      notetakerCents = Math.round(t.cost * 100);
      notetakerDetail = `${fmtDuration(t.billedSec)}, ${t.recorded} ${t.recorded === 1 ? "session" : "sessions"} recorded`;
    }
    let databaseCents = 0;
    let databaseDetail = "";
    if (neonConfigured()) {
      const monthStart = new Date(Date.UTC(year, month0, 1));
      const months = await fetchNeonMonths(monthStart, new Date(Date.UTC(year, month0 + 1, 1)));
      const m = months.find((x) => x.monthStart === monthStart.toISOString());
      if (m) {
        databaseCents = Math.round(m.cost * 100);
        databaseDetail = `${m.computeHours.toFixed(1)} compute hours`;
      }
    }

    // Earlier months that were too small to bill on their own.
    const carried = await db
      .select()
      .from(usageBills)
      .where(
        and(
          eq(usageBills.accountId, accountId),
          eq(usageBills.status, "carried_forward"),
          isNull(usageBills.billedInPeriod),
          lt(usageBills.period, period)
        )
      );
    const carriedInCents = carried.reduce((s, b) => s + b.totalCents, 0);
    const ownCents = notetakerCents + databaseCents;
    const totalCents = ownCents + carriedInCents;

    if (totalCents < MIN_BILL_CENTS) {
      // Too small to charge: fold the carried months into this one so the
      // next bill picks up a single row.
      if (carried.length > 0) {
        await db
          .update(usageBills)
          .set({ billedInPeriod: period, updatedAt: new Date() })
          .where(inArray(usageBills.id, carried.map((b) => b.id)));
      }
      await db
        .update(usageBills)
        .set({
          status: "carried_forward",
          notetakerCents,
          databaseCents,
          carriedInCents,
          totalCents,
          updatedAt: new Date(),
        })
        .where(eq(usageBills.id, billId));
      return { ran: true, period, status: "carried_forward", totalCents };
    }

    // ── The Stripe invoice ──
    const stripe = getStripe();
    const customer = await ensureBillingCustomer(accountId);
    const hasCard = Boolean(row.cardLabel);
    const label = monthName(period);
    const invoice = await stripe.invoices.create(
      {
        customer,
        currency: BILLING_CURRENCY,
        collection_method: hasCard ? "charge_automatically" : "send_invoice",
        ...(hasCard ? {} : { days_until_due: DAYS_UNTIL_DUE }),
        auto_advance: true,
        pending_invoice_items_behavior: "exclude",
        description: `Soul Service app running costs for ${label}. These are the services the app pays for on your behalf, at the providers' published rates.`,
        metadata: { accountId, period, purpose: "usage_billing" },
      },
      { idempotencyKey: `usage-invoice-${accountId}-${period}` }
    );
    invoiceId = invoice.id!;
    await db
      .update(usageBills)
      .set({ stripeInvoiceId: invoiceId, updatedAt: new Date() })
      .where(eq(usageBills.id, billId));

    const lines: { cents: number; description: string; key: string }[] = [
      {
        cents: notetakerCents,
        description: `Meeting notetaker (Recall.ai), ${label}${notetakerDetail ? `: ${notetakerDetail}` : ""}`,
        key: "notetaker",
      },
      {
        cents: databaseCents,
        description: `Database (Neon), ${label}${databaseDetail ? `: ${databaseDetail}` : ""}`,
        key: "database",
      },
      ...carried.map((b) => ({
        cents: b.totalCents,
        description: `Carried over from ${monthName(b.period)} (too small to bill on its own)`,
        key: `carried-${b.period}`,
      })),
    ];
    for (const line of lines) {
      if (line.cents <= 0) continue;
      await stripe.invoiceItems.create(
        {
          customer,
          invoice: invoiceId,
          amount: line.cents,
          currency: BILLING_CURRENCY,
          description: line.description,
        },
        { idempotencyKey: `usage-item-${accountId}-${period}-${line.key}` }
      );
    }

    const finalized = await stripe.invoices.finalizeInvoice(invoiceId, { auto_advance: true });
    let status = "open";
    let error: string | null = null;
    if (hasCard) {
      try {
        const paid = await stripe.invoices.pay(invoiceId);
        if (paid.status === "paid") status = "paid";
      } catch (err) {
        // Declined etc. The invoice stays open and payable by link; Stripe
        // keeps retrying the card on its own schedule.
        status = "failed";
        error = err instanceof Error ? err.message : String(err);
      }
    } else {
      await stripe.invoices.sendInvoice(invoiceId);
    }

    await db
      .update(usageBills)
      .set({
        status,
        notetakerCents,
        databaseCents,
        carriedInCents,
        totalCents,
        hostedInvoiceUrl: finalized.hosted_invoice_url ?? null,
        error,
        paidAt: status === "paid" ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(eq(usageBills.id, billId));
    if (carried.length > 0) {
      await db
        .update(usageBills)
        .set({ billedInPeriod: period, updatedAt: new Date() })
        .where(inArray(usageBills.id, carried.map((b) => b.id)));
    }
    return { ran: true, period, status, totalCents };
  } catch (err) {
    await reportError(err, { where: "usage-billing", accountId, period });
    if (!invoiceId) {
      // Nothing reached Stripe — release the claim so tomorrow's tick retries.
      await db.delete(usageBills).where(eq(usageBills.id, billId));
    } else {
      // An invoice exists; keep the row (so it can't be billed twice) and let
      // the status sync and the Stripe dashboard show where it got to.
      await db
        .update(usageBills)
        .set({
          status: "open",
          error: err instanceof Error ? err.message : String(err),
          updatedAt: new Date(),
        })
        .where(eq(usageBills.id, billId));
    }
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Status sync + listing
// ─────────────────────────────────────────────────────────────────────────────

/** Read every open bill's invoice back from Stripe and record the result. */
export async function syncOpenUsageBills(accountId?: string): Promise<number> {
  if (!isStripeConfigured()) return 0;
  const rows = await db
    .select()
    .from(usageBills)
    .where(
      and(
        inArray(usageBills.status, ["open", "failed"]),
        isNotNull(usageBills.stripeInvoiceId),
        accountId ? eq(usageBills.accountId, accountId) : undefined
      )
    );
  const stripe = getStripe();
  let changed = 0;
  for (const bill of rows) {
    try {
      const inv = await stripe.invoices.retrieve(bill.stripeInvoiceId!);
      let status = bill.status;
      if (inv.status === "paid") status = "paid";
      else if (inv.status === "void" || inv.status === "uncollectible") status = "void";
      const url = inv.hosted_invoice_url ?? bill.hostedInvoiceUrl;
      if (status !== bill.status || url !== bill.hostedInvoiceUrl) {
        const paidAtSec = inv.status_transitions?.paid_at;
        await db
          .update(usageBills)
          .set({
            status,
            hostedInvoiceUrl: url,
            paidAt: status === "paid" ? (paidAtSec ? new Date(paidAtSec * 1000) : new Date()) : bill.paidAt,
            error: status === "paid" ? null : bill.error,
            updatedAt: new Date(),
          })
          .where(eq(usageBills.id, bill.id));
        changed++;
      }
    } catch (err) {
      console.warn("[usage billing] status sync failed for", bill.period, err);
    }
  }
  return changed;
}

/** Her recent bills, newest first, for the Settings card. */
export async function listUsageBills(accountId: string, limit = 4): Promise<UsageBill[]> {
  return db
    .select()
    .from(usageBills)
    .where(and(eq(usageBills.accountId, accountId), inArray(usageBills.status, ["open", "failed", "paid", "carried_forward"])))
    .orderBy(desc(usageBills.period))
    .limit(limit);
}

export async function getBillingCardLabel(accountId: string): Promise<string | null> {
  const [row] = await db
    .select({ label: practitionerSettings.billingCardLabel })
    .from(practitionerSettings)
    .where(eq(practitionerSettings.accountId, accountId))
    .limit(1);
  return row?.label ?? null;
}
