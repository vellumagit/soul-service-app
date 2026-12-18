import {
  pgTable,
  uuid,
  text,
  varchar,
  integer,
  timestamp,
  date,
  pgEnum,
  boolean,
  index,
  uniqueIndex,
  jsonb,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";

// ─────────────────────────────────────────────────────────────────────────────
// Enums
// ─────────────────────────────────────────────────────────────────────────────

export const sessionStatusEnum = pgEnum("session_status", [
  "scheduled",
  "completed",
  "cancelled",
  "no_show",
]);

export const clientStatusEnum = pgEnum("client_status", [
  "active",
  "new",
  "dormant",
  "archived",
]);

export const paymentMethodEnum = pgEnum("payment_method", [
  "venmo",
  "zelle",
  "etransfer",
  "cash",
  "paypal",
  "stripe",
  "other",
  // A completed session she gave for free (a gift, a comp, a first-one's-on-me).
  // Stored with paid=false + amount 0, and excluded from every "unpaid" nag and
  // total — the same way gifted Circle seats work.
  "gifted",
]);

export const attachmentKindEnum = pgEnum("attachment_kind", [
  "note",
  "intake",
  "consent",
  "recording",
  "photo",
  "other",
]);

export const communicationKindEnum = pgEnum("communication_kind", [
  "email_sent",
  "email_received",
  "call_logged",
  "sms_sent",
  "note",
]);

export const taskSourceEnum = pgEnum("task_source", [
  "manual",
  "rule",
]);

export const seriesFrequencyEnum = pgEnum("series_frequency", [
  "weekly",      // every 7 days
  "biweekly",    // every 14 days
  "monthly",     // every month on the same day-of-month
]);

// ─────────────────────────────────────────────────────────────────────────────
// accounts — one row per signed-in user. Every user-data row carries an
// accountId so the test account and the production account never see each
// other's data. Auth is just "type your email" — see lib/session.ts.
// ─────────────────────────────────────────────────────────────────────────────

export const accounts = pgTable("accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  name: text("name"), // display name — defaults to "Practitioner"
  // Optional practitioner sign-in password (scrypt hash; null = not set yet,
  // falls back to the email-link flow). See src/lib/password.ts.
  passwordHash: text("password_hash"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────────────────────
// clients — the central entity
// ─────────────────────────────────────────────────────────────────────────────

export const clients = pgTable(
  "clients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    fullName: text("full_name").notNull(),
    avatarUrl: text("avatar_url"),

    pronouns: varchar("pronouns", { length: 32 }),
    dob: date("dob"),

    email: text("email"),
    phone: varchar("phone", { length: 32 }),
    city: text("city"),
    timezone: varchar("timezone", { length: 64 }),

    // Free-text fields the practitioner edits in the profile form
    aboutClient: text("about_client"), // anything she wants to remember about who they are
    workingOn: text("working_on"), // short phrase shown in directory
    intakeNotes: text("intake_notes"), // single freeform intake field
    howTheyFoundMe: text("how_they_found_me"),

    // ISO 639-1 code: "en" | "ru" | "uk". Null = fall back to UI language.
    // Used to filter email templates and (later) localize generated invoices.
    preferredLanguage: text("preferred_language"),

    // Free-form tags — practitioner picks her own vocabulary
    tags: text("tags").array().default([]).notNull(),

    // Sensitivity flags shown at the top of the file. Things to handle gently
    // — practitioner's free-form descriptions, never shared with the client.
    sensitivities: text("sensitivities").array().default([]).notNull(),

    // Practitioner-only private notes — never exported, never shown to the client.
    privateNotes: text("private_notes"),

    primarySessionType: text("primary_session_type"), // free-form (the practitioner's own label)

    emergencyName: text("emergency_name"),
    emergencyPhone: varchar("emergency_phone", { length: 32 }),

    status: clientStatusEnum("status").default("active").notNull(),

    // Network — light contact-book layer on top of the client folder.
    // `isLead` is true while she's noted them but they haven't had a first
    // session yet. Auto-flips to false the moment a session is scheduled
    // for them (see scheduleSession action). She can also flip it back
    // manually if she wants to demote someone from client back to network.
    // `metOn` is the date she first met them (often earlier than the first
    // session; optional). `metViaClientId` is an optional FK to another
    // client — for tracking "Sarah referred them" as a structured link.
    // The pre-existing `howTheyFoundMe` free-text field is reused as the
    // source description ("Olga's birthday party", "Insight Timer DM").
    isLead: boolean("is_lead").default(false).notNull(),
    metOn: date("met_on"),
    metViaClientId: uuid("met_via_client_id"),

    // Client portal — per-client opt-in. Practitioner flips it ON in
    // EditClientDialog and clicks "Send portal invite" to email the magic
    // link. Default OFF so existing clients don't accidentally get access
    // until the practitioner consciously enables it for each one.
    portalEnabled: boolean("portal_enabled").default(false).notNull(),
    // Every session for this client records as gifted (no charge) — a
    // pro-bono, family or trade arrangement. She never marks them paid.
    freeSessions: boolean("free_sessions").default(false).notNull(),
    // Kinds of automated email this person should NOT get — see
    // src/lib/email-prefs.ts. Empty = everything on; "all" = nothing automated.
    emailOptOuts: text("email_opt_outs").array().default([]).notNull(),
    lastPortalVisitAt: timestamp("last_portal_visit_at"),

    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("clients_account_idx").on(t.accountId),
    nameIdx: index("clients_name_idx").on(t.fullName),
    statusIdx: index("clients_status_idx").on(t.status),
    leadIdx: index("clients_lead_idx").on(t.accountId, t.isLead),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// sessions — every scheduled or past session for a client.
// Payment lives on the session row itself (no separate invoice entity).
// ─────────────────────────────────────────────────────────────────────────────

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),

    type: text("type").notNull().default("Session"), // free-form — practitioner renames to fit her own modality
    status: sessionStatusEnum("status").default("scheduled").notNull(),

    scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
    durationMinutes: integer("duration_minutes").notNull().default(60),

    // IANA timezone captured from the practitioner's browser at schedule time
    // (e.g. "America/Toronto"). scheduledAt is a true instant; this records the
    // wall-clock zone she MEANT when booking, so reminder/confirmation emails
    // (rendered server-side in UTC) can show the right local time even when she
    // travels. Null on legacy rows → callers fall back to the practice zone.
    timezone: text("timezone"),

    // Optional context
    intention: text("intention"), // client's stated intention, in their own words
    arrivedAs: text("arrived_as"), // how they showed up (free text)
    leftAs: text("left_as"), // how they left (free text)
    // 1–10 "how they're feeling", set on the session card. Lifts the dot on
    // the Journey arc so it shows change over time. Null = not rated.
    feelingRating: integer("feeling_rating"),
    // A short note pinned to this session's dot on the Journey arc — edited
    // from the arc's click card or the session card. Practitioner-only.
    arcNote: text("arc_note"),
    notes: text("notes"), // practitioner's session notes

    // The Closing — a quiet ritual the app offers after a session is marked
    // complete. Three optional prompts, separate from notes so the timeline
    // and arc views can read them cheaply. closingCompletedAt is set when
    // she finishes (saved OR explicitly skipped) so the UI stops nagging.
    closingLanded: text("closing_landed"),
    closingRemember: text("closing_remember"),
    closingNeverForget: text("closing_never_forget"),
    closingCompletedAt: timestamp("closing_completed_at"),

    // Milestone — she can pin a session as a named anchor moment ("first
    // breakthrough", "she said it out loud"). Null label = not a milestone.
    // milestoneAt records when she pinned it (which can differ from the
    // session's scheduledAt if she comes back later to mark a past session).
    milestoneLabel: text("milestone_label"),
    milestoneAt: timestamp("milestone_at"),

    meetUrl: text("meet_url"),
    googleEventId: text("google_event_id"),
    // When set, this session is a live OCCURRENCE of a Google *recurring* event
    // (one calendar event for the whole series, instead of one event per
    // session — which spammed a "new event" notification per occurrence). While
    // this is set, `googleEventId` stays NULL and the standard per-session
    // Google sync is skipped; the occurrence is addressed as an instance of
    // this recurring event (reschedule/cancel one), and cancelling the whole
    // series deletes this event once. Null = a standalone session.
    googleRecurringEventId: text("google_recurring_event_id"),

    // "online" (default — a Google Meet / Zoom link, remote notetaker bot) or
    // "in_person". In-person sessions skip Meet generation + the Recall bot;
    // she records in the room with the in-app "Record session" button, which
    // feeds the SAME transcript/aiSummary/aiSummaryTldr fields below.
    locationType: text("location_type").default("online").notNull(),

    // Recurring-series linkage. Null = standalone session. When set, this
    // session was generated as part of a series — useful for "session 3 of 12"
    // labels and for bulk operations (e.g. cancel all future).
    seriesId: uuid("series_id"),
    occurrenceIndex: integer("occurrence_index"), // 1-based

    // Payment lives here (Venmo/Zelle/cash style — no separate invoice entity)
    paid: boolean("paid").default(false).notNull(),
    paymentMethod: paymentMethodEnum("payment_method"),
    paymentAmountCents: integer("payment_amount_cents"),
    paidAt: date("paid_at"),
    paymentNote: text("payment_note"), // optional — confirmation # or short note
    // Set only when the client paid by card from /portal/billing. The checkout
    // id lets us expire a stale link before minting a new one; the payment
    // intent is what a refund would be issued against. Both stay NULL for the
    // manual lanes (Venmo / cash / e-transfer), which remain the default.
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    // A SECOND card payment intent that arrived for a session already marked
    // paid (she'd settled the Venmo lane, or a duplicate checkout completed).
    // Its presence flags the row for review on /payments — the money sits in
    // Stripe and likely needs refunding. Null in the normal single-payment case.
    duplicateChargePaymentIntentId: text("duplicate_charge_payment_intent_id"),
    // Set when this session's card payment was FULLY refunded from Stripe (via
    // the charge.refunded webhook). The same event flips paid → false so revenue
    // totals self-correct; this stamp records it was a refund, not never-paid.
    refundedAt: timestamp("refunded_at"),

    // Generated invoice PDF (Vercel Blob URL). Auto-generated on completion if enabled.
    invoiceUrl: text("invoice_url"),
    invoiceNumber: text("invoice_number"),
    invoiceGeneratedAt: timestamp("invoice_generated_at"),

    // Reminder bookkeeping — set when the hourly cron sends a reminder so we
    // never double-send. Cleared if the session is rescheduled (so a moved
    // session gets a fresh reminder for the new time).
    clientReminderSentAt: timestamp("client_reminder_sent_at"),
    practitionerReminderSentAt: timestamp("practitioner_reminder_sent_at"),
    // T-10 "walk in now" nudges — the prompt at the moment of action, distinct
    // from the hour-based heads-up above. Two stamps because the two halves
    // send independently and either can fail alone. Cleared on reschedule with
    // the rest of the reminder bookkeeping.
    walkInNudgeSentAt: timestamp("walk_in_nudge_sent_at"),
    clientWalkInNudgeSentAt: timestamp("client_walk_in_nudge_sent_at"),

    // Recall.ai auto-notes pipeline — a meeting bot we spawned joins the
    // Meet, records, transcribes, and webhooks the transcript back. We then
    // structure it via Claude and write into `notes`. recall_bot_id is the
    // Recall UUID for the bot tied to this session (null = no bot).
    // recall_bot_status mirrors the bot.status_change.code we receive
    // (joining_call, in_call_recording, done, fatal, etc.).
    // recall_transcript_received_at is set the moment the transcript.done
    // webhook fires AND we successfully wrote notes — drives the "✓
    // Auto-notes" chip and prevents re-running the pipeline twice.
    recallBotId: text("recall_bot_id"),
    recallBotStatus: text("recall_bot_status"),
    recallTranscriptReceivedAt: timestamp("recall_transcript_received_at"),

    // Notetaker output, kept as three distinct fields separate from `notes`
    // (which stays HER own writing):
    //   - transcript: the full verbatim, speaker-attributed meeting transcript
    //   - aiSummary: Claude's structured markdown summary ("the quick look-back")
    //   - aiSummaryTldr: a 2–3 sentence "at a glance" for the fastest glance
    transcript: text("transcript"),
    aiSummary: text("ai_summary"),
    aiSummaryTldr: text("ai_summary_tldr"),

    // Portal three-room expansion:
    //   - clientStatedIntention: what the CLIENT writes (from the portal)
    //     for themselves before a session. Separate from `intention`,
    //     which the practitioner writes. Both surface together in The
    //     Threshold so she walks in holding both.
    //   - clientVisibleNote: a short note the practitioner can choose to
    //     share with the client. Surfaces on the portal Today view
    //     ("Since your last session…") and on every Arc-tab row.
    clientStatedIntention: text("client_stated_intention"),
    clientVisibleNote: text("client_visible_note"),

    // Recap video hosted on Cloudflare Stream. video_id is the Cloudflare
    // UID; we generate signed playback URLs server-side per page render so
    // the iframe src expires every 24h even if the underlying URL is
    // captured.
    recapVideoId: text("recap_video_id"),
    recapVideoUploadedAt: timestamp("recap_video_uploaded_at"),
    recapVideoDurationSeconds: integer("recap_video_duration_seconds"),

    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("sessions_account_idx").on(t.accountId),
    clientIdx: index("sessions_client_idx").on(t.clientId),
    scheduledIdx: index("sessions_scheduled_idx").on(t.scheduledAt),
    statusIdx: index("sessions_status_idx").on(t.status),
    paidIdx: index("sessions_paid_idx").on(t.paid),
    recallBotIdx: index("sessions_recall_bot_idx").on(t.recallBotId),
    // Invoice numbers are unique per account. The atomic allocator in
    // invoices.tsx is what prevents duplicates; this index makes any remaining
    // slip fail loudly instead of persisting silently. Partial — only invoiced
    // rows carry a number, the rest are NULL and exempt.
    invoiceNumberIdx: uniqueIndex("sessions_invoice_number_per_account_idx")
      .on(t.accountId, t.invoiceNumber)
      .where(sql`${t.invoiceNumber} IS NOT NULL`),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// session_series — a recurring booking. Spawns N sessions when created.
// Editing or cancelling the series lets the practitioner act on all future
// occurrences in one shot.
// ─────────────────────────────────────────────────────────────────────────────

export const sessionSeries = pgTable(
  "session_series",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),

    type: text("type").notNull().default("Session"),
    frequency: seriesFrequencyEnum("frequency").notNull(),
    durationMinutes: integer("duration_minutes").notNull().default(60),

    // The first occurrence's full timestamp — defines time-of-day + day-of-week
    // pattern for the rest of the series.
    firstAt: timestamp("first_at", { withTimezone: true }).notNull(),

    // Total occurrences in the series ("session 3/12"). NOT how many rows exist:
    // rows are materialized lazily in a rolling window (recurring-sessions.ts).
    occurrenceCount: integer("occurrence_count").notNull(),

    // High-water mark: every occurrence index <= this has been HANDLED —
    // materialized, or deliberately skipped/deleted/purged. The top-up only
    // ever creates indices above it, so a row she deletes is never resurrected.
    // Legacy (bulk-created) series were backfilled to occurrenceCount.
    materializedThroughIndex: integer("materialized_through_index")
      .notNull()
      .default(0),

    // The ONE recurring Google event for the whole series + its shared Meet
    // link. Kept here (not only on session rows) because rows lose the id when
    // an occurrence is cancelled/detached and rows beyond the window don't
    // exist yet — this is the reliable handle for top-up inheritance and for
    // deleting the event when the series is cancelled.
    googleRecurringEventId: text("google_recurring_event_id"),
    meetUrl: text("meet_url"),

    // "online" (Meet + notetaker) or "in_person" (no Meet, no bot — she
    // records in the room). Inherited by rows the cron materializes later.
    // A single occurrence can still be flipped on its own card.
    locationType: text("location_type").default("online").notNull(),

    // firstAt is the instant of occurrence #anchorIndex. 1 at creation; "Edit
    // series" moves the anchor to the next occurrence so a new day/time/rhythm
    // applies from there on while every earlier occurrence keeps its date.
    anchorIndex: integer("anchor_index").default(1).notNull(),

    intention: text("intention"),

    // Cancelled (vs deleted) — we keep the row + past sessions but stop future ones.
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),

    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("session_series_account_idx").on(t.accountId),
    clientIdx: index("session_series_client_idx").on(t.clientId),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// time_off — a range she's away. Applying it cancels every session inside the
// range (one email per client) and blocks new bookings inside it.
// ─────────────────────────────────────────────────────────────────────────────

export const timeOff = pgTable(
  "time_off",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    /** Optional, shown to clients in the email ("family trip"). */
    note: text("note"),
    sessionsCancelled: integer("sessions_cancelled").default(0).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("time_off_account_idx").on(t.accountId, t.startsAt),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// attachments — files uploaded for a client (and optionally tied to a session)
// ─────────────────────────────────────────────────────────────────────────────

export const attachments = pgTable(
  "attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),

    name: text("name").notNull(),
    kind: attachmentKindEnum("kind").default("other").notNull(),
    url: text("url").notNull(), // Vercel Blob URL
    pathname: text("pathname"), // for deletion via Vercel Blob API
    sizeBytes: integer("size_bytes"),
    mimeType: varchar("mime_type", { length: 128 }),

    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    clientIdx: index("attachments_client_idx").on(t.clientId),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// important_people — the people who matter in a client's life
// (mom, partner, ex, kid, dog, boss). Helps the practitioner walk into a
// session with the bigger picture in mind, not just the client in isolation.
// ─────────────────────────────────────────────────────────────────────────────

export const importantPeople = pgTable(
  "important_people",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    relationship: text("relationship").notNull(), // free-form: mom, partner, ex, etc
    notes: text("notes"), // dynamic, current temperature, what they mean
    isAlive: boolean("is_alive").default(true).notNull(),
    position: integer("position").default(0).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    clientIdx: index("important_people_client_idx").on(t.clientId),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// themes — recurring patterns the practitioner notices across this client's
// sessions. Tag-cloud-style.
// ─────────────────────────────────────────────────────────────────────────────

export const themes = pgTable(
  "themes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    clientIdx: index("themes_client_idx").on(t.clientId),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// observations — running practitioner observations / hunches / hypotheses
// that build up over time as bullet notes.
// ─────────────────────────────────────────────────────────────────────────────

export const observations = pgTable(
  "observations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    clientIdx: index("observations_client_idx").on(t.clientId),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// goals — what the client is working on (tracked over time)
// ─────────────────────────────────────────────────────────────────────────────

export const goals = pgTable("goals", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: uuid("account_id")
    .notNull()
    .references(() => accounts.id, { onDelete: "cascade" }),
  clientId: uuid("client_id")
    .notNull()
    .references(() => clients.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  progress: integer("progress").notNull().default(0), // 0–100
  note: text("note"),
  archived: boolean("archived").default(false).notNull(),
  position: integer("position").default(0).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────────────────────
// Relations
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// tasks — to-dos. Optionally tied to a client.
// ─────────────────────────────────────────────────────────────────────────────

export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id").references(() => clients.id, {
      onDelete: "cascade",
    }),
    sessionId: uuid("session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),

    title: text("title").notNull(),
    body: text("body"),
    dueAt: timestamp("due_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),

    source: taskSourceEnum("source").default("manual").notNull(), // 'rule' = auto-created by automation

    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("tasks_account_idx").on(t.accountId),
    clientIdx: index("tasks_client_idx").on(t.clientId),
    dueIdx: index("tasks_due_idx").on(t.dueAt),
    completedIdx: index("tasks_completed_idx").on(t.completedAt),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// communications — every email sent / call logged / SMS recorded
// (mailto-based composing means we log "I clicked send" rather than confirming delivery)
// ─────────────────────────────────────────────────────────────────────────────

export const communications = pgTable(
  "communications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    kind: communicationKindEnum("kind").notNull(),
    subject: text("subject"),
    body: text("body"),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    templateId: uuid("template_id"), // soft ref — if it was sent from a template
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("communications_account_idx").on(t.accountId),
    clientIdx: index("communications_client_idx").on(t.clientId),
    occurredIdx: index("communications_occurred_idx").on(t.occurredAt),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// email_templates — reusable email/message templates
// Body supports {{client.firstName}}, {{client.fullName}}, {{session.date}}, etc.
// ─────────────────────────────────────────────────────────────────────────────

export const emailTemplates = pgTable("email_templates", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: uuid("account_id")
    .notNull()
    .references(() => accounts.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  subject: text("subject").notNull(),
  body: text("body").notNull(),
  // ISO 639-1 code identifying which language this template is written in.
  // EmailComposer filters templates by the recipient client's preferredLanguage.
  language: text("language").default("en").notNull(),
  archived: boolean("archived").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────────────────────
// note_templates — reusable note structures (insert into session/client notes)
// ─────────────────────────────────────────────────────────────────────────────

export const noteTemplates = pgTable("note_templates", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: uuid("account_id")
    .notNull()
    .references(() => accounts.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  body: text("body").notNull(),
  archived: boolean("archived").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────────────────────
// practitioner_settings — single row holding biz info + automation toggles
// ─────────────────────────────────────────────────────────────────────────────

export const practitionerSettings = pgTable("practitioner_settings", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: uuid("account_id")
    .notNull()
    .unique()
    .references(() => accounts.id, { onDelete: "cascade" }),

  businessName: text("business_name"),
  practitionerName: text("practitioner_name"), // how the practitioner signs emails / appears on invoices
  // ISO 639-1: "en" | "ru" | "uk". Default UI language for the practitioner.
  uiLanguage: text("ui_language").default("en").notNull(),
  businessEmail: text("business_email"),
  businessPhone: text("business_phone"),
  businessAddress: text("business_address"),
  websiteUrl: text("website_url"),

  // Landing page copy — public-facing content the practitioner edits from
  // /settings. All optional; the landing page falls back to sensible
  // defaults if any are NULL so it stays presentable on day one before
  // she's written anything.
  // LEGACY (pre-bilingual landing): these four are no longer rendered on the
  // storefront. Superseded by landingCopyOverrides below. Kept only so old rows
  // aren't destroyed; nothing reads or writes them.
  landingTagline: text("landing_tagline"),
  landingAbout: text("landing_about"),
  landingHowItWorks: text("landing_how_it_works"),
  landingWhatToExpect: text("landing_what_to_expect"),
  /** Per-language storefront copy overrides: { en: {key: text}, uk: {...} }.
   *  Blank/absent key → falls back to the hand-written landing-copy dictionary.
   *  See src/lib/landing-overrides.ts for the editable field registry. */
  landingCopyOverrides: jsonb("landing_copy_overrides").$type<
    Record<string, Record<string, string>>
  >(),

  // Availability config — drives smart scheduling in ScheduleSessionDialog
  // (conflict warnings against her Google Calendar) and the public
  // "available windows" hint on the storefront inquiry form. workingHours
  // is a free-shape JSON keyed by 3-letter weekday → {from, to} HH:MM.
  // Missing/null day = not working that day. sabbathDays is the legacy
  // toggle and still works as an override.
  workingHours: jsonb("working_hours"),
  bufferMinutes: integer("buffer_minutes").default(15).notNull(),
  defaultSessionMinutes: integer("default_session_minutes")
    .default(60)
    .notNull(),
  showAvailabilityPublicly: boolean("show_availability_publicly")
    .default(false)
    .notNull(),

  // Default rate (used when generating invoices if no amount is set)
  defaultRateCents: integer("default_rate_cents").default(13500).notNull(),
  defaultCurrency: varchar("default_currency", { length: 8 })
    .default("USD")
    .notNull(),

  // Payment instructions printed on invoices (e.g. "Venmo @yourhandle / Zelle you@example.com")
  paymentInstructions: text("payment_instructions"),
  invoiceFooter: text("invoice_footer"), // single closing line — e.g. "Thank you. — Your name"
  invoicePrefix: text("invoice_prefix").default("INV").notNull(),
  nextInvoiceNumber: integer("next_invoice_number").default(1001).notNull(),

  // Automation toggles
  autoInvoiceOnComplete: boolean("auto_invoice_on_complete")
    .default(true)
    .notNull(),
  autoFollowupTaskDays: integer("auto_followup_task_days").default(2), // null = disabled
  autoFollowupTaskTitle: text("auto_followup_task_title").default(
    "Send aftercare email"
  ),
  // When true, AI-generated notes are saved straight to the session instead
  // of waiting for the practitioner to click "Insert into notes". Lets her
  // run a transcript and walk away.
  autoUploadAiNotes: boolean("auto_upload_ai_notes").default(false).notNull(),

  // DORMANT (kept only to avoid a destructive migration). This used to make
  // accepting an inbox lead auto-enable portal access and email a sign-in link.
  // That was removed: accepting now never emails anyone, and portal access is
  // always a deliberate, manual step (the "Give them their own space" button on
  // a profile) — a network contact must never be auto-onboarded. Nothing reads
  // this column anymore.
  autoPortalInviteOnAccept: boolean("auto_portal_invite_on_accept")
    .default(true)
    .notNull(),

  // Standing meeting room link reused for every Circle (group session). Set
  // once here; the welcome email + reminders use it for all circles unless a
  // specific session has its own meet_url. e.g. a recurring Zoom/Meet room.
  circleRoomUrl: text("circle_room_url"),

  // Master switch for public Circle sign-ups. OFF (default) → the storefront
  // hides the "Upcoming Circles" section and the public /circles/[id] page
  // shows a "reach out to join" message instead of the sign-up form, so the
  // storefront is info + pricing + contact only. Flip ON when payment +
  // emails are ready to take live sign-ups.
  circleSignupsOpen: boolean("circle_signups_open").default(false).notNull(),

  // Portrait photo shown in the landing "About / Who I am" section. When
  // set, the image renders in the portrait frame; blank → the soft gradient
  // placeholder. Any image URL (a file in /public → "/svitlana.jpg", or any
  // hosted URL). Editable from Settings → Landing page.
  landingPortraitUrl: text("landing_portrait_url"),

  // The lead magnet featured on the landing page's "Free resource" section
  // (the `freebie` slug). NULL → the section shows nothing and is skipped. Set
  // from the Lead magnets page ("Feature on landing page"); one at a time, so
  // featuring another simply overwrites this. The section still only renders
  // when the referenced magnet is published + not archived.
  featuredLeadMagnetId: uuid("featured_lead_magnet_id"),

  // Her brand marks, uploaded from Settings → Branding (Vercel Blob URLs, or
  // any hosted image if she pastes a link).
  //   logoUrl    — shown in the workspace sidebar and as the storefront /
  //                public-page wordmark. NULL → the "Soul Service" /
  //                "Svitlana" text wordmark, exactly as before.
  //   faviconUrl — the browser-tab icon, wired through the root layout's
  //                generateMetadata so a change goes live without a deploy.
  logoUrl: text("logo_url"),
  faviconUrl: text("favicon_url"),

  // Session reminder windows. The hourly cron at /api/cron/reminders looks
  // for sessions ~N hours out where the relevant `*_reminder_sent_at` is
  // still null, sends an email via Resend, then marks the timestamp.
  // 0 = disabled for that audience.
  clientReminderHours: integer("client_reminder_hours").default(24).notNull(),
  practitionerReminderHours: integer("practitioner_reminder_hours")
    .default(1)
    .notNull(),

  // Sabbath days — lowercase ISO weekday names she's marked off.
  // ("monday", "tuesday", ..., "sunday"). Empty by default; the app
  // never assumes she rests on any particular day. When set, calendar
  // views render those columns differently and scheduling shows a soft
  // reminder. Reminders that would fire on a sabbath day get skipped.
  sabbathDays: text("sabbath_days")
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),

  // Recall.ai meeting-bot auto-notes pipeline. Off by default until she's
  // read the consent copy and turned it on; bot name kept neutral so the
  // client sees something like "Notetaker" rather than a tool name.
  // `recallAutoAdd` controls whether every new session with a Meet URL gets
  // a bot automatically vs requiring her to use the per-session manual
  // "Add bot now" button.
  recallEnabled: boolean("recall_enabled").default(false).notNull(),
  recallBotName: text("recall_bot_name").default("Notetaker"),
  recallAutoAdd: boolean("recall_auto_add").default(true).notNull(),

  // Google Calendar OAuth (one practitioner per app — single connected account).
  // Refresh tokens are long-lived; access tokens auto-refresh in google-calendar.ts.
  googleAccessToken: text("google_access_token"),
  googleRefreshToken: text("google_refresh_token"),
  googleTokenExpiresAt: timestamp("google_token_expires_at"),
  googleCalendarEmail: text("google_calendar_email"), // the connected Google account
  googleConnectedAt: timestamp("google_connected_at"),
  // Last error the Calendar sync hit for this account. Updated by
  // syncSessionToGoogle on every failure, cleared on the next success.
  // Surfaced on /status so she (and we) can see why sync is failing without
  // having to dig through Vercel logs. Includes the raw message from Google
  // — "Google Calendar API has not been used in project N", "invalid_grant",
  // scope errors, etc.
  googleLastError: text("google_last_error"),
  googleLastErrorAt: timestamp("google_last_error_at"),

  // The practice's home IANA timezone (e.g. "America/Toronto"). The anchor for
  // formatting reminder/confirmation emails and the fallback when a session or
  // client has no zone of its own. Auto-seeded from the first booking's browser
  // zone if unset; editable in Settings.
  timezone: text("timezone"),

  // ── Stripe Connect (Standard + OAuth) ──────────────────────────────────
  // Her OWN connected Stripe account. Circle card payments are charged
  // directly on it (she is merchant of record; funds are 100% hers). The
  // platform key + STRIPE_CONNECT_CLIENT_ID live in env — here we store only
  // her account id + capability flags, refreshed from Stripe on connect and
  // via the account.updated webhook. See src/lib/stripe-connect.ts.
  stripeAccountId: text("stripe_account_id"),
  stripeAccountType: text("stripe_account_type"),
  stripeChargesEnabled: boolean("stripe_charges_enabled")
    .default(false)
    .notNull(),
  stripePayoutsEnabled: boolean("stripe_payouts_enabled")
    .default(false)
    .notNull(),
  stripeDetailsSubmitted: boolean("stripe_details_submitted")
    .default(false)
    .notNull(),
  stripeConnectedAt: timestamp("stripe_connected_at", { withTimezone: true }),
  stripeDisconnectedAt: timestamp("stripe_disconnected_at", {
    withTimezone: true,
  }),

  // ── Usage billing (she pays the app's running costs) ────────────────────
  // Her customer on the PLATFORM Stripe account — separate from her own
  // connected account above. billingCardLabel is the saved card for display
  // ("Visa •••• 4242"); null = no card, so bills go out as pay links.
  // See src/lib/usage-billing.ts.
  billingCustomerId: text("billing_customer_id"),
  billingCardLabel: text("billing_card_label"),

  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// One-time CSRF state for the Stripe Connect OAuth handshake. Issued by
// /api/integrations/stripe/connect, consumed (single-use, 10-min TTL) by the
// /callback. Rows are deleted on consume; expired rows are ignored.
export const stripeOauthStates = pgTable("stripe_oauth_states", {
  state: text("state").primaryKey(),
  accountId: uuid("account_id")
    .notNull()
    .references(() => accounts.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

export const clientsRelations = relations(clients, ({ many }) => ({
  sessions: many(sessions),
  attachments: many(attachments),
  goals: many(goals),
  tasks: many(tasks),
  communications: many(communications),
  importantPeople: many(importantPeople),
  themes: many(themes),
  observations: many(observations),
}));

export const sessionsRelations = relations(sessions, ({ one, many }) => ({
  client: one(clients, {
    fields: [sessions.clientId],
    references: [clients.id],
  }),
  attachments: many(attachments),
}));

export const attachmentsRelations = relations(attachments, ({ one }) => ({
  client: one(clients, {
    fields: [attachments.clientId],
    references: [clients.id],
  }),
  session: one(sessions, {
    fields: [attachments.sessionId],
    references: [sessions.id],
  }),
}));

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// LEAD CAPTURE — external forms (lead magnets, embed widgets, Make.com
// scenarios) POST to /api/leads/intake with a per-form Bearer token. Each
// submission lands in lead_submissions; she triages on /network/inbox.
// Forms can optionally forward to an outbound webhook_url so Brian can wire
// nurture downstream via Make.com — Soul Service is the source of truth +
// triage UI, not the email sender.
// ─────────────────────────────────────────────────────────────────────────────

export const leadForms = pgTable(
  "lead_forms",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    // SHA-256 hex of the cleartext token. Cleartext is shown once at create
    // (or rotate) and never persisted. token_prefix is the first 8 chars of
    // the cleartext so the UI can render "lf_AbCd1234…" without needing it.
    tokenHash: text("token_hash").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    autoAccept: boolean("auto_accept").default(false).notNull(),
    defaultIntent: text("default_intent"),
    webhookUrl: text("webhook_url"),
    submissionCount: integer("submission_count").default(0).notNull(),
    lastSubmissionAt: timestamp("last_submission_at"),
    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("lead_forms_account_idx").on(t.accountId),
    tokenIdx: index("lead_forms_token_hash_idx").on(t.tokenHash),
  })
);

export const leadSubmissions = pgTable(
  "lead_submissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    formId: uuid("form_id")
      .notNull()
      .references(() => leadForms.id, { onDelete: "cascade" }),
    name: text("name"),
    email: text("email"),
    phone: text("phone"),
    /** Free-shape JSON for whatever else the form sent. */
    fields: jsonb("fields").default({}).notNull(),
    sourceIp: text("source_ip"),
    userAgent: text("user_agent"),
    referer: text("referer"),
    /** pending | accepted | rejected | duplicate */
    status: text("status").default("pending").notNull(),
    promotedClientId: uuid("promoted_client_id").references(() => clients.id, {
      onDelete: "set null",
    }),
    reviewedAt: timestamp("reviewed_at"),
    reviewedAction: text("reviewed_action"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("lead_submissions_account_idx").on(t.accountId),
    formIdx: index("lead_submissions_form_idx").on(t.formId),
    statusIdx: index("lead_submissions_status_idx").on(
      t.accountId,
      t.status
    ),
    emailDedupIdx: index("lead_submissions_email_dedup_idx").on(
      t.formId,
      t.email
    ),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// Client portal — magic-link-authenticated surface where her clients see
// their upcoming sessions, request a reschedule, and view what they owe.
// Auth tables mirror lead-token hashing: cleartext only in the emailed URL
// or browser cookie; SHA-256 hex stored. See drizzle/0017_client_portal.sql
// for the full rationale.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// user_magic_links — practitioner sign-in via email magic link.
// Mirrors clientPortalTokens but keyed by email rather than client_id.
// ─────────────────────────────────────────────────────────────────────────────

export const userMagicLinks = pgTable(
  "user_magic_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    /** SHA-256 hex of the cleartext URL token. Single-use, 30-min expiry. */
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at").notNull(),
    consumedAt: timestamp("consumed_at"),
    requestedIp: text("requested_ip"),
    requestedUserAgent: text("requested_user_agent"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    hashIdx: index("user_magic_links_hash_idx").on(t.tokenHash),
    emailIdx: index("user_magic_links_email_idx").on(t.email),
  })
);

export const clientPortalTokens = pgTable(
  "client_portal_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    /** SHA-256 hex of the cleartext URL token. Single-use, 30-min expiry. */
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at").notNull(),
    consumedAt: timestamp("consumed_at"),
    requestedIp: text("requested_ip"),
    requestedUserAgent: text("requested_user_agent"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    hashIdx: index("client_portal_tokens_hash_idx").on(t.tokenHash),
    clientIdx: index("client_portal_tokens_client_idx").on(t.clientId),
  })
);

export const clientPortalSessions = pgTable(
  "client_portal_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    /** SHA-256 hex of the cleartext cookie value. */
    cookieHash: text("cookie_hash").notNull().unique(),
    expiresAt: timestamp("expires_at").notNull(),
    lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
    createdIp: text("created_ip"),
    createdUserAgent: text("created_user_agent"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    cookieIdx: index("client_portal_sessions_cookie_idx").on(t.cookieHash),
    clientIdx: index("client_portal_sessions_client_idx").on(t.clientId),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// client_reflections — the journal room of the client portal.
// Free-form text entries the client writes between sessions, optionally
// attached to a specific past session. Practitioner sees recent ones on
// the client overview as pre-session context.
// ─────────────────────────────────────────────────────────────────────────────

export const clientReflections = pgTable(
  "client_reflections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    /** Optional — null means a standalone reflection ("just something
     *  I noticed this week"). When set, the reflection ties to a specific
     *  past session and surfaces on that session's Arc-tab row. */
    sessionId: uuid("session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    body: text("body").notNull(),
    /** When she marked it seen. NULL = unread, which is what drives the
     *  Today banner and the Requests section. Without a read marker those
     *  counts could never reach zero — a reflection has no "resolved"
     *  state of its own the way a reschedule request does. */
    readAt: timestamp("read_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("client_reflections_account_idx").on(t.accountId),
    clientIdx: index("client_reflections_client_idx").on(t.clientId),
    sessionIdx: index("client_reflections_session_idx").on(t.sessionId),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// client_booking_requests — client-initiated request for a NEW session.
// Distinct from reschedule_requests (which targets an existing session).
// Surfaces in Loose Ends → "Session requests" so the practitioner can
// reach out and confirm, then resolve.
// ─────────────────────────────────────────────────────────────────────────────

export const clientBookingRequests = pgTable(
  "client_booking_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    /** Free-text preferred times from the client. Optional. */
    preferredTimes: text("preferred_times"),
    /** Optional message accompanying the request. */
    reason: text("reason"),
    /** pending | acknowledged | resolved */
    status: text("status").default("pending").notNull(),
    reviewedAt: timestamp("reviewed_at"),
    reviewedNote: text("reviewed_note"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    accountStatusIdx: index("client_booking_requests_account_status_idx").on(
      t.accountId,
      t.status
    ),
    clientIdx: index("client_booking_requests_client_idx").on(t.clientId),
  })
);

export const rescheduleRequests = pgTable(
  "reschedule_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    /** Free-text reason from the client. Length-capped at the app layer. */
    reason: text("reason"),
    /** Optional preferred alternative times, as ISO strings in JSON array. */
    preferredTimes: jsonb("preferred_times"),
    /** pending | acknowledged | resolved */
    status: text("status").default("pending").notNull(),
    reviewedAt: timestamp("reviewed_at"),
    reviewedNote: text("reviewed_note"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    accountStatusIdx: index("reschedule_requests_account_status_idx").on(
      t.accountId,
      t.status
    ),
    clientIdx: index("reschedule_requests_client_idx").on(t.clientId),
    sessionIdx: index("reschedule_requests_session_idx").on(t.sessionId),
  })
);

export type Client = typeof clients.$inferSelect;
export type NewClient = typeof clients.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type Attachment = typeof attachments.$inferSelect;
export type ClientPortalToken = typeof clientPortalTokens.$inferSelect;
export type ClientPortalSession = typeof clientPortalSessions.$inferSelect;
export type RescheduleRequest = typeof rescheduleRequests.$inferSelect;
export type ClientReflection = typeof clientReflections.$inferSelect;
export type ClientBookingRequest = typeof clientBookingRequests.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// Groups — group/class infrastructure. The Circle is the original use case
// ($20 weekly women's group); the same shape works for workshops, classes,
// retreats. See drizzle/0023_groups.sql for the full rationale.
// ─────────────────────────────────────────────────────────────────────────────

export const groups = pgTable(
  "groups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    defaultCapacity: integer("default_capacity").default(20).notNull(),
    defaultDurationMinutes: integer("default_duration_minutes")
      .default(120)
      .notNull(),
    defaultPriceCents: integer("default_price_cents").default(2000).notNull(),
    defaultCurrency: varchar("default_currency", { length: 8 })
      .default("USD")
      .notNull(),
    paymentInstructions: text("payment_instructions"),
    published: boolean("published").default(true).notNull(),
    /** Language the Circle is held in ('en' | 'uk'). Lives on the GROUP so
     *  recurring sessions, storefront cards and the public signup page all
     *  inherit it — she picks once at creation and everything follows. */
    language: text("language").default("en").notNull(),

    // Recurring Circle. Weekly rhythms use `recurrence_weekday`; monthly
    // rhythms use `recurrence_day_of_month` (clamped to shorter months).
    // Both use `recurrence_time` ("HH:MM" 24h) in the practice timezone.
    // See src/lib/recurring-circles.ts.
    recurrenceEnabled: boolean("recurrence_enabled").default(false).notNull(),
    recurrenceFrequency: text("recurrence_frequency")
      .default("weekly")
      .notNull(),
    recurrenceWeekday: integer("recurrence_weekday"),
    recurrenceDayOfMonth: integer("recurrence_day_of_month"),
    recurrenceTime: text("recurrence_time"),
    recurrenceWeeksAhead: integer("recurrence_weeks_ahead")
      .default(4)
      .notNull(),

    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("groups_account_idx").on(t.accountId),
  })
);

export const groupSessions = pgTable(
  "group_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    groupId: uuid("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
    durationMinutes: integer("duration_minutes").default(120).notNull(),
    capacity: integer("capacity").default(20).notNull(),
    priceCents: integer("price_cents").default(2000).notNull(),
    /** Per-session theme — "grief", "boundaries", etc. */
    topic: text("topic"),
    /** scheduled | completed | cancelled */
    status: text("status").default("scheduled").notNull(),
    meetUrl: text("meet_url"),
    googleEventId: text("google_event_id"),
    notes: text("notes"),
    /** DELIBERATELY UNUSED — do not wire these up.
     *
     *  A migration added them in anticipation of a Circle notetaker; the
     *  feature was declined on 2026-09-22 ("no note taker needed in circle").
     *  Nothing reads or writes them, which makes the table look half-finished
     *  to anyone auditing the schema — it isn't. Recording a whole group is a
     *  different consent question than recording a 1-on-1, and the answer was
     *  no. See docs/backlog.md item J. The 1-on-1 notetaker on `sessions` is
     *  unrelated and very much alive. */
    recallBotId: text("recall_bot_id"),
    recallBotStatus: text("recall_bot_status"),
    recallTranscriptReceivedAt: timestamp("recall_transcript_received_at"),
    /** Set when the "your Circle starts soon" email goes to the PRACTITIONER.
     *  One per occurrence (attendees are stamped individually), so she can't
     *  be double-emailed by repeat cron runs. */
    hostRemindedAt: timestamp("host_reminded_at"),
    /** T-10 "walk in now" nudge to the practitioner — the doorway prompt at
     *  the moment of action, distinct from the 1h heads-up. */
    walkInNudgeSentAt: timestamp("walk_in_nudge_sent_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    groupIdx: index("group_sessions_group_idx").on(t.groupId),
    accountScheduledIdx: index("group_sessions_account_scheduled_idx").on(
      t.accountId,
      t.scheduledAt
    ),
  })
);

export const groupAttendees = pgTable(
  "group_attendees",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    groupSessionId: uuid("group_session_id")
      .notNull()
      .references(() => groupSessions.id, { onDelete: "cascade" }),
    /** Optional — links to an existing client row when one exists. */
    clientId: uuid("client_id").references(() => clients.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    email: text("email").notNull(),
    phone: text("phone"),
    /** pending | confirmed | cancelled */
    status: text("status").default("pending").notNull(),
    paid: boolean("paid").default(false).notNull(),
    paidAt: timestamp("paid_at"),
    paymentMethod: text("payment_method"),
    // Set when the attendee asks to cancel + be refunded (via the "Can't make
    // it?" link in their email). Surfaces as a one-tap approval in Loose Ends.
    refundRequestedAt: timestamp("refund_requested_at"),
    // Set when a FULL refund is issued via Stripe. Frees the seat (status →
    // cancelled) and records that this paid seat was refunded.
    refundedAt: timestamp("refunded_at"),
    attended: boolean("attended"),
    practitionerNotes: text("practitioner_notes"),
    sourceIp: text("source_ip"),
    userAgent: text("user_agent"),
    // Stripe — set when the seat was reserved via card checkout. Null for
    // manual (Venmo/cash) sign-ups.
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    // A second, distinct card payment intent for a seat already paid — flags a
    // possible double charge for review. Null in the normal case.
    duplicateChargePaymentIntentId: text("duplicate_charge_payment_intent_id"),
    // Fulfillment + reminder idempotency stamps. Each is set once, then the
    // cron / webhook skips anyone already stamped.
    welcomeSentAt: timestamp("welcome_sent_at"),
    reminder24hSentAt: timestamp("reminder_24h_sent_at"),
    reminder1hSentAt: timestamp("reminder_1h_sent_at"),
    /** T-10 "we're starting, walk in →" nudge to this guest. Separate from the
     *  host's own T-10 stamp (which lives on group_sessions). */
    walkInNudgeSentAt: timestamp("walk_in_nudge_sent_at"),
    /** "Thank you + come again" email, sent once after the Circle ends. */
    postCircleSentAt: timestamp("post_circle_sent_at"),
    /** Day-2 "go deeper one-to-one" invitation — the Circle→session
     *  conversion email. Sent ~36h after a Circle ends, in the morning,
     *  capped to once per 30 days per email address. */
    deeperInviteSentAt: timestamp("deeper_invite_sent_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    sessionIdx: index("group_attendees_session_idx").on(t.groupSessionId),
    accountStatusIdx: index("group_attendees_account_status_idx").on(
      t.accountId,
      t.status
    ),
    emailPerSessionIdx: index("group_attendees_email_per_session_idx").on(
      t.groupSessionId,
      t.email
    ),
  })
);

// ─── Products (storefront video offerings) ──────────────────────────────
export const products = pgTable(
  "products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    priceCents: integer("price_cents").default(0).notNull(),
    currency: varchar("currency", { length: 8 }).default("USD").notNull(),
    videoId: text("video_id"),
    videoUploadedAt: timestamp("video_uploaded_at"),
    videoDurationSeconds: integer("video_duration_seconds"),
    paymentInstructions: text("payment_instructions"),
    published: boolean("published").default(false).notNull(),
    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("products_account_idx").on(t.accountId),
  })
);

export const productPurchases = pgTable(
  "product_purchases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    purchaserName: text("purchaser_name").notNull(),
    purchaserEmail: text("purchaser_email").notNull(),
    purchaserPhone: text("purchaser_phone"),
    /** pending | confirmed | refunded */
    status: text("status").default("pending").notNull(),
    paid: boolean("paid").default(false).notNull(),
    paidAt: timestamp("paid_at"),
    paymentMethod: text("payment_method"),
    accessToken: text("access_token").notNull(),
    confirmedAt: timestamp("confirmed_at"),
    practitionerNotes: text("practitioner_notes"),
    sourceIp: text("source_ip"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    productIdx: index("product_purchases_product_idx").on(t.productId),
    accountStatusIdx: index("product_purchases_account_status_idx").on(
      t.accountId,
      t.status
    ),
    emailIdx: index("product_purchases_email_idx").on(t.purchaserEmail),
  })
);

export type Product = typeof products.$inferSelect;
export type ProductPurchase = typeof productPurchases.$inferSelect;

export type Group = typeof groups.$inferSelect;
export type GroupSession = typeof groupSessions.$inferSelect;
export type GroupAttendee = typeof groupAttendees.$inferSelect;
export type Goal = typeof goals.$inferSelect;
export type ImportantPerson = typeof importantPeople.$inferSelect;
export type Theme = typeof themes.$inferSelect;
export type Observation = typeof observations.$inferSelect;
export type Task = typeof tasks.$inferSelect;
export type Communication = typeof communications.$inferSelect;
export type EmailTemplate = typeof emailTemplates.$inferSelect;
export type NoteTemplate = typeof noteTemplates.$inferSelect;
export type PractitionerSettings = typeof practitionerSettings.$inferSelect;
export type SessionSeries = typeof sessionSeries.$inferSelect;
export type NewSessionSeries = typeof sessionSeries.$inferInsert;
export type Account = typeof accounts.$inferSelect;
export type NewAccount = typeof accounts.$inferInsert;
export type LeadForm = typeof leadForms.$inferSelect;
export type NewLeadForm = typeof leadForms.$inferInsert;
export type LeadSubmission = typeof leadSubmissions.$inferSelect;
export type NewLeadSubmission = typeof leadSubmissions.$inferInsert;

// ─────────────────────────────────────────────────────────────────────────────
// landing_reviews — testimonials she adds herself, rendered in the storefront's
// "Voices" section (directly under "Ways to work together").
//
// One row is ONE review across BOTH languages: the photo and the position in
// the list are shared, only the words differ per language. That's deliberate —
// a review is the same human saying the same thing, so duplicating the row per
// language would let the two storefronts drift out of sync.
//
// Blank Ukrainian text falls back to the English at render time, so she can add
// a review in one language and translate it later without breaking the page.
// ─────────────────────────────────────────────────────────────────────────────
export const landingReviews = pgTable(
  "landing_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    quoteEn: text("quote_en").notNull().default(""),
    quoteUk: text("quote_uk").notNull().default(""),
    /** The "who said it" line — e.g. "M., Kyiv". Free text, not a client link:
     *  most reviews are published under an initial, and some come from people
     *  who were never clients in the app. */
    authorEn: text("author_en").notNull().default(""),
    authorUk: text("author_uk").notNull().default(""),
    photoUrl: text("photo_url"),
    /** Unpublished reviews stay in Settings but never render publicly — the
     *  way to park one without deleting it. */
    published: boolean("published").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("landing_reviews_account_idx").on(t.accountId),
  })
);

export type LandingReview = typeof landingReviews.$inferSelect;
export type NewLandingReview = typeof landingReviews.$inferInsert;

// ─────────────────────────────────────────────────────────────────────────────
// landing_offers — the "Ways to work together" ladder on the storefront.
//
// One row per offer, carrying BOTH languages, exactly like landingReviews.
// Position / lane / card style / link target are shared across languages;
// only the words differ. Price is per-language: "$150" is the same string in
// both, but "Free" and "Безкоштовно" are not.
//
// If an account has NO offers, the storefront falls back to the six built-in
// offers from the copy dictionary rather than rendering an empty ladder. This
// section is the commercial spine of the page — unlike reviews, it must never
// be able to vanish.
// ─────────────────────────────────────────────────────────────────────────────
export const landingOffers = pgTable(
  "landing_offers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),

    stepEn: text("step_en").notNull().default(""),
    stepUk: text("step_uk").notNull().default(""),
    titleEn: text("title_en").notNull().default(""),
    titleUk: text("title_uk").notNull().default(""),
    priceEn: text("price_en").notNull().default(""),
    priceUk: text("price_uk").notNull().default(""),
    priceSuffixEn: text("price_suffix_en").notNull().default(""),
    priceSuffixUk: text("price_suffix_uk").notNull().default(""),
    descriptionEn: text("description_en").notNull().default(""),
    descriptionUk: text("description_uk").notNull().default(""),
    ctaEn: text("cta_en").notNull().default(""),
    ctaUk: text("cta_uk").notNull().default(""),

    /** 'quiz' | 'circle' | 'contact' | 'custom'. 'circle' is resolved at
     *  render time to the soonest bookable Circle, so it can't be a URL. */
    linkKind: text("link_kind").notNull().default("contact"),
    customHref: text("custom_href"),

    /** The public page this offer is featured on ('womens-circle' |
     *  'private-sessions' | 'coaching'), or null for homepage-only. The page
     *  shows its live price; the homepage card links to it. */
    page: text("page"),

    /** Its shareable address: svit.live/offer/<slug> (and /uk/offer/<slug>).
     *  Unique per account. NULL only until the next save assigns one. */
    slug: text("slug"),

    /** 'plain' | 'free' | 'feature' — maps to the card classes. */
    variant: text("variant").notNull().default("plain"),
    /** Which row of the ladder it sits in. Nullable only for the brief window
     *  between the migration and its backfill; the app treats a null row as
     *  "first row". The old 'lane' column is retired — see migration 0051. */
    rowId: uuid("row_id").references(() => landingOfferRows.id, {
      onDelete: "restrict",
    }),

    published: boolean("published").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("landing_offers_account_idx").on(t.accountId),
    accountSlugIdx: uniqueIndex("landing_offers_account_slug_idx")
      .on(t.accountId, t.slug)
      .where(sql`${t.slug} IS NOT NULL`),
  })
);

export type LandingOffer = typeof landingOffers.$inferSelect;
export type NewLandingOffer = typeof landingOffers.$inferInsert;

// ─────────────────────────────────────────────────────────────────────────────
// landing_sections — her arrangement of the storefront's preset sections.
//
// The sections themselves are fixed (see src/lib/landing-sections.ts); this
// table only records order and visibility. A slug with no row falls back to its
// built-in position and shows, so adding a section in a future release doesn't
// need a backfill to appear.
//
// The WORDS live in practitioner_settings.landingCopyOverrides, keyed per
// language. Deliberately separate: order changes are one small write, copy
// changes are a merge into a JSON blob.
// ─────────────────────────────────────────────────────────────────────────────
export const landingSections = pgTable(
  "landing_sections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    visible: boolean("visible").notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountSlugIdx: uniqueIndex("landing_sections_account_slug_idx").on(
      t.accountId,
      t.slug
    ),
  })
);

export type LandingSectionRow = typeof landingSections.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// landing_offer_rows — the rows of the "Ways to work together" ladder.
//
// Was two hardcoded lanes; now she creates as many as she likes ("Events",
// "Workshops", …) and orders them. The heading is optional and per-language:
// blank renders a bare row of cards, which is how the original two looked.
// ─────────────────────────────────────────────────────────────────────────────
export const landingOfferRows = pgTable(
  "landing_offer_rows",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    titleEn: text("title_en").notNull().default(""),
    titleUk: text("title_uk").notNull().default(""),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("landing_offer_rows_account_idx").on(t.accountId),
  })
);

export type LandingOfferRow = typeof landingOfferRows.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// lead_magnets — free, email-gated resources she creates to grow her list:
// a PDF, an image, or a pasted video link. The public page is /free/<slug>;
// a visitor enters name + email, the asset is delivered instantly by email, and
// the opt-in is written as a lead_submission so it lands in /network/inbox and
// can be promoted to a client — a lead magnet makes leads. Optional follow-up
// emails ("the flow") live in `followups` and are sent later by the reminders
// cron. Bilingual like the rest of the storefront: every visitor-facing string
// has an _en and _uk value, and a blank one falls back to the other language.
// ─────────────────────────────────────────────────────────────────────────────
export type LeadMagnetFollowup = {
  /** Hours after opt-in to send this email. */
  delayHours: number;
  subjectEn: string;
  subjectUk: string;
  bodyEn: string;
  bodyUk: string;
  /** Optional call-to-action button at the end of the email. Bilingual label +
   *  a single shared link. Blank label or blank href → no button rendered.
   *  Optional so existing stored followups (which lack these keys) stay valid. */
  ctaLabelEn?: string;
  ctaLabelUk?: string;
  ctaHref?: string;
};

export const leadMagnets = pgTable(
  "lead_magnets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),

    /** URL slug — the public page is /free/<slug>. Unique per account. */
    slug: text("slug").notNull(),

    // Visitor-facing copy (bilingual; a blank value falls back at render time).
    titleEn: text("title_en").notNull().default(""),
    titleUk: text("title_uk").notNull().default(""),
    subtitleEn: text("subtitle_en").notNull().default(""),
    subtitleUk: text("subtitle_uk").notNull().default(""),
    descriptionEn: text("description_en").notNull().default(""),
    descriptionUk: text("description_uk").notNull().default(""),
    buttonEn: text("button_en").notNull().default(""),
    buttonUk: text("button_uk").notNull().default(""),

    // The gated asset. assetKind is 'pdf' | 'image' | 'video_link' (plain text
    // rather than a pg enum so new kinds don't need a type migration).
    assetKind: text("asset_kind").notNull().default("pdf"),
    /** Blob URL for pdf/image; the external URL for video_link. */
    assetUrl: text("asset_url"),
    /** Original filename / display name for the download. */
    assetName: text("asset_name"),
    // Delivery button label (bilingual), e.g. "Download the workbook".
    assetLabelEn: text("asset_label_en").notNull().default(""),
    assetLabelUk: text("asset_label_uk").notNull().default(""),

    // Optional next-step CTA shown after opt-in (bilingual). Blank → hidden.
    ctaLabelEn: text("cta_label_en").notNull().default(""),
    ctaLabelUk: text("cta_label_uk").notNull().default(""),
    ctaHref: text("cta_href"),

    /**
     * Follow-up "flow": ordered emails sent after the opt-in, each shaped like
     * LeadMagnetFollowup. Empty array = deliver-only. Sent by the reminders cron.
     */
    followups: jsonb("followups")
      .$type<LeadMagnetFollowup[]>()
      .notNull()
      .default([]),
    /** When the flow first became non-empty. The nurture cron only sends
     *  follow-ups to opt-ins captured at/after this, so adding a flow never
     *  retroactively emails people who signed up before it existed. */
    followupsSetAt: timestamp("followups_set_at"),

    published: boolean("published").notNull().default(false),
    /** Denormalized opt-in counter, like leadForms.submissionCount. */
    optinCount: integer("optin_count").notNull().default(0),
    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountIdx: index("lead_magnets_account_idx").on(t.accountId),
    slugIdx: uniqueIndex("lead_magnets_account_slug_idx").on(
      t.accountId,
      t.slug
    ),
  })
);

export type LeadMagnet = typeof leadMagnets.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// usage_bills — one row per account per month of the app's running costs
// (Recall notetaker + Neon database) that the practitioner pays back.
//
// status: "creating" (claimed by a cron tick, Stripe call in flight) →
// "open" (invoice sent / charge pending) → "paid"; or "failed" (card
// declined — still payable via hosted_invoice_url), "void", or
// "carried_forward" (under the minimum; billed_in_period names the bill that
// picked it up). The unique (account, period) index stops double-billing.
// ─────────────────────────────────────────────────────────────────────────────
export const usageBills = pgTable(
  "usage_bills",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    /** "2026-11" */
    period: text("period").notNull(),
    notetakerCents: integer("notetaker_cents").notNull().default(0),
    databaseCents: integer("database_cents").notNull().default(0),
    carriedInCents: integer("carried_in_cents").notNull().default(0),
    totalCents: integer("total_cents").notNull().default(0),
    currency: text("currency").notNull().default("usd"),
    status: text("status").notNull(),
    billedInPeriod: text("billed_in_period"),
    stripeInvoiceId: text("stripe_invoice_id"),
    hostedInvoiceUrl: text("hosted_invoice_url"),
    error: text("error"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    accountPeriodIdx: uniqueIndex("usage_bills_account_period_idx").on(
      t.accountId,
      t.period
    ),
  })
);

export type UsageBill = typeof usageBills.$inferSelect;
