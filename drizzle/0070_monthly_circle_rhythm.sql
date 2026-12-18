-- Circle automatic scheduling can be weekly or monthly. Existing rhythms stay
-- weekly when this migration lands.
ALTER TABLE "groups"
  ADD COLUMN IF NOT EXISTS "recurrence_frequency" text DEFAULT 'weekly' NOT NULL,
  ADD COLUMN IF NOT EXISTS "recurrence_day_of_month" integer;
