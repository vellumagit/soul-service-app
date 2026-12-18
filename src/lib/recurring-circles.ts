import "server-only";

/**
 * Recurring Circles. When a group has `recurrenceEnabled`, this keeps the next
 * weeks or months filled at the configured day + time (interpreted in the
 * practice timezone), so the storefront always has an open seat.
 *
 * Runs BOTH immediately when she saves the rhythm (scoped to one group) and
 * hourly from the reminders cron (all groups) to top the window up as time
 * passes. Idempotent + deduped by calendar day in the practice tz, so it never
 * double-books and is safe to run repeatedly.
 */

import { and, eq, gte, isNull, lt, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  groups,
  groupSessions,
  groupAttendees,
  practitionerSettings,
} from "@/db/schema";
import {
  resolveTimeZone,
  zonedWallTimeToUtc,
  zonedYearMonthDay,
} from "./timezone";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}
function dateKey(year: number, month0: number, day: number): string {
  return `${year}-${pad2(month0 + 1)}-${pad2(day)}`;
}

type RecurringGroup = {
  id: string;
  accountId: string;
  recurrenceFrequency: string;
  recurrenceWeekday: number | null;
  recurrenceDayOfMonth: number | null;
  recurrenceTime: string | null;
  recurrenceWeeksAhead: number;
  defaultCapacity: number;
  defaultDurationMinutes: number;
  defaultPriceCents: number;
};

async function ensureForGroup(
  group: RecurringGroup,
  tz: string,
  now: Date
): Promise<number> {
  const frequency = group.recurrenceFrequency === "monthly" ? "monthly" : "weekly";
  const weekday = group.recurrenceWeekday;
  const dayOfMonth = group.recurrenceDayOfMonth;
  const time = group.recurrenceTime;
  if (
    (frequency === "weekly" &&
      (weekday == null || weekday < 0 || weekday > 6)) ||
    (frequency === "monthly" &&
      (dayOfMonth == null || dayOfMonth < 1 || dayOfMonth > 31)) ||
    !time
  ) {
    return 0;
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return 0;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return 0;

  const weeksAhead = Math.min(Math.max(group.recurrenceWeeksAhead ?? 4, 1), 12);

  // Existing sessions from ~now forward → dedupe keys (tz day), so we never
  // double-book. We include CANCELLED sessions on purpose: if she cancelled a
  // recurring occurrence, that date is intentionally handled ("skip this
  // one") and must NOT be regenerated on the next top-up. To move it, she
  // cancels it (stays skipped) and schedules a one-off on the new day.
  const existing = await db
    .select({
      scheduledAt: groupSessions.scheduledAt,
      status: groupSessions.status,
    })
    .from(groupSessions)
    .where(
      and(
        eq(groupSessions.groupId, group.id),
        gte(
          groupSessions.scheduledAt,
          new Date(now.getTime() - 25 * 60 * 60 * 1000)
        )
      )
    );
  const taken = new Set<string>();
  for (const s of existing) {
    const ymd = zonedYearMonthDay(new Date(s.scheduledAt), tz);
    taken.add(dateKey(ymd.year, ymd.month0, ymd.day));
  }

  // Build candidates in calendar time so recurrence stays anchored to the
  // chosen weekday or month date across timezone and DST changes.
  const today = zonedYearMonthDay(now, tz);
  const candidateDates: { year: number; month0: number; day: number }[] = [];
  if (frequency === "monthly") {
    const monthlyDay = dayOfMonth;
    if (monthlyDay == null) return 0;
    const monthsAhead = 4;
    for (let offset = 0; offset <= monthsAhead; offset++) {
      const month = new Date(Date.UTC(today.year, today.month0 + offset, 1));
      const year = month.getUTCFullYear();
      const month0 = month.getUTCMonth();
      const lastDay = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
      candidateDates.push({
        year,
        month0,
        day: Math.min(monthlyDay, lastDay),
      });
    }
  } else {
    const base = Date.UTC(today.year, today.month0, today.day);
    for (let i = 0; i <= weeksAhead * 7; i++) {
      const d = new Date(base + i * 24 * 60 * 60 * 1000);
      if (d.getUTCDay() === weekday) {
        candidateDates.push({
          year: d.getUTCFullYear(),
          month0: d.getUTCMonth(),
          day: d.getUTCDate(),
        });
      }
    }
  }

  let created = 0;
  for (const candidate of candidateDates) {
    const { year, month0, day } = candidate;
    const key = dateKey(year, month0, day);
    if (taken.has(key)) continue;

    const instant = zonedWallTimeToUtc(year, month0, day, hour, minute, tz);
    if (instant.getTime() <= now.getTime()) continue; // don't create past slots

    const [made] = await db
      .insert(groupSessions)
      .values({
        accountId: group.accountId,
        groupId: group.id,
        scheduledAt: instant,
        durationMinutes: group.defaultDurationMinutes,
        capacity: group.defaultCapacity,
        priceCents: group.defaultPriceCents,
      })
      .returning({ id: groupSessions.id });
    // Auto-generated Circles need to reach her calendar too — otherwise only
    // the ones she books by hand would show up there.
    if (made) {
      try {
        const { syncCircleToGoogle } = await import("./circle-google");
        await syncCircleToGoogle(made.id);
      } catch (err) {
        console.error("[circle] google sync on recurrence failed:", err);
      }
    }
    taken.add(key);
    created++;
  }
  return created;
}

/**
 * Delete cancelled Circle sessions that nobody ever joined.
 *
 * A cancelled session with zero attendees carries no history — but they pile up
 * invisibly (14 had stacked on a single slot before this existed), burying the
 * sessions that matter. Two hard guards:
 *   - only `cancelled` rows, never a scheduled one
 *   - only rows with NO attendee record at all, so anything with a real person
 *     (or a payment) is untouchable
 * A day of grace on `updatedAt` means an accidental cancel is still recoverable
 * the same day.
 */
export async function pruneEmptyCancelledCircleSessions(): Promise<number> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const doomed = await db
    .select({ id: groupSessions.id })
    .from(groupSessions)
    .where(
      and(
        eq(groupSessions.status, "cancelled"),
        lt(groupSessions.updatedAt, cutoff),
        // PAST occurrences only. A FUTURE cancelled session is a deliberate
        // "skip this date" marker that ensureForGroup counts as taken —
        // deleting it would let the recurrence top-up resurrect the very
        // Circle she cancelled (Google event and all) on the next tick.
        lt(groupSessions.scheduledAt, new Date()),
        sql`NOT EXISTS (
          SELECT 1 FROM ${groupAttendees}
          WHERE ${groupAttendees.groupSessionId} = ${groupSessions.id}
        )`
      )
    );
  if (doomed.length === 0) return 0;
  await db.delete(groupSessions).where(
    inArray(
      groupSessions.id,
      doomed.map((d) => d.id)
    )
  );
  return doomed.length;
}

export async function ensureRecurringCircleSessions(opts?: {
  groupId?: string;
  accountId?: string;
}): Promise<{ groups: number; created: number }> {
  const conds = [
    eq(groups.recurrenceEnabled, true),
    eq(groups.published, true),
    isNull(groups.archivedAt),
  ];
  if (opts?.groupId) conds.push(eq(groups.id, opts.groupId));
  if (opts?.accountId) conds.push(eq(groups.accountId, opts.accountId));

  const rows = await db
    .select({
      id: groups.id,
      accountId: groups.accountId,
      recurrenceFrequency: groups.recurrenceFrequency,
      recurrenceWeekday: groups.recurrenceWeekday,
      recurrenceDayOfMonth: groups.recurrenceDayOfMonth,
      recurrenceTime: groups.recurrenceTime,
      recurrenceWeeksAhead: groups.recurrenceWeeksAhead,
      defaultCapacity: groups.defaultCapacity,
      defaultDurationMinutes: groups.defaultDurationMinutes,
      defaultPriceCents: groups.defaultPriceCents,
      practiceTz: practitionerSettings.timezone,
    })
    .from(groups)
    .leftJoin(
      practitionerSettings,
      eq(practitionerSettings.accountId, groups.accountId)
    )
    .where(and(...conds));

  const now = new Date();
  let created = 0;
  for (const g of rows) {
    const tz = resolveTimeZone(g.practiceTz);
    try {
      created += await ensureForGroup(g, tz, now);
    } catch (err) {
      console.error("[recurring-circles] ensureForGroup failed", g.id, err);
    }
  }
  return { groups: rows.length, created };
}
