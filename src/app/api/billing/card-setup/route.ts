/**
 * GET /api/billing/card-setup
 *
 * Sends the signed-in practitioner to Stripe's hosted page to save a card for
 * the monthly app-costs bill. Stripe returns her to /api/billing/card-saved.
 * Only for the account that is actually billed (USAGE_BILLING_ACCOUNT_ID).
 */
import { NextResponse } from "next/server";
import { requireSession } from "@/lib/session-cookies";
import { createCardSetupSession, usageBillingEnabledFor } from "@/lib/usage-billing";
import { reportError } from "@/lib/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  // Same host she's on, so the session cookie is there when she comes back.
  const origin = new URL(request.url).origin;
  const { accountId } = await requireSession();
  if (!usageBillingEnabledFor(accountId)) {
    return NextResponse.redirect(`${origin}/settings?tab=practice`);
  }
  try {
    const url = await createCardSetupSession(accountId, origin);
    return NextResponse.redirect(url, 303);
  } catch (err) {
    await reportError(err, { where: "billing-card-setup", accountId });
    return NextResponse.redirect(`${origin}/settings?tab=practice&billing=error`);
  }
}
