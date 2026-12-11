-- Monthly usage billing: the practitioner pays for the paid services the app
-- runs for her (Recall notetaker + Neon database). See src/lib/usage-billing.ts.
--
-- usage_bills: one row per account per month. Under the minimum the month is
-- "carried_forward" and its amount rides on the next bill (billed_in_period).
-- The unique index is the guard that stops two cron ticks billing a month
-- twice.
CREATE TABLE IF NOT EXISTS "usage_bills" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "account_id" uuid NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE,
  "period" text NOT NULL,
  "notetaker_cents" integer NOT NULL DEFAULT 0,
  "database_cents" integer NOT NULL DEFAULT 0,
  "carried_in_cents" integer NOT NULL DEFAULT 0,
  "total_cents" integer NOT NULL DEFAULT 0,
  "currency" text NOT NULL DEFAULT 'usd',
  "status" text NOT NULL,
  "billed_in_period" text,
  "stripe_invoice_id" text,
  "hosted_invoice_url" text,
  "error" text,
  "paid_at" timestamp with time zone,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "usage_bills_account_period_idx"
  ON "usage_bills" ("account_id", "period");
--> statement-breakpoint
-- Her customer record on the PLATFORM Stripe account (not her own connected
-- account — that one is for money clients pay her), and the saved card's label
-- for display ("Visa •••• 4242"). NULL label = no card saved.
ALTER TABLE "practitioner_settings" ADD COLUMN IF NOT EXISTS "billing_customer_id" text;
--> statement-breakpoint
ALTER TABLE "practitioner_settings" ADD COLUMN IF NOT EXISTS "billing_card_label" text;
