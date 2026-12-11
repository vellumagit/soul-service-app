/**
 * GET /api/billing/card-saved?session_id=…
 *
 * Stripe's return from the card setup page. Makes the card her default for
 * the monthly app-costs bill and pays anything still outstanding with it.
 * completeCardSetup checks the setup session belongs to her own customer, so
 * a forged session_id can't attach someone else's card.
 */
import { NextResponse } from "next/server";
import { requireSession } from "@/lib/session-cookies";
import { completeCardSetup, usageBillingEnabledFor } from "@/lib/usage-billing";
import { reportError } from "@/lib/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const back = `${url.origin}/settings?tab=practice`;
  const { accountId } = await requireSession();
  const sessionId = url.searchParams.get("session_id");
  if (!sessionId || !usageBillingEnabledFor(accountId)) return NextResponse.redirect(back);
  try {
    await completeCardSetup(accountId, sessionId);
    return NextResponse.redirect(`${back}&billing=card_saved`);
  } catch (err) {
    await reportError(err, { where: "billing-card-saved", accountId });
    return NextResponse.redirect(`${back}&billing=error`);
  }
}
