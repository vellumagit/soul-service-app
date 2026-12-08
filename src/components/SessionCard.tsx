"use client";

import { useEffect, useState, useTransition } from "react";
import {
  updateSession,
  cancelSession,
  cancelSessionSeries,
  deleteSession,
  markSessionUnpaid,
  markSessionFree,
  setSessionLocation,
  restoreSession,
  markNoShow,
} from "@/lib/actions";
import { FixDateDialog } from "./FixDateDialog";
import { MoveSessionDialog } from "./MoveSessionDialog";
import type { NoteTemplate, Session } from "@/db/schema";
import {
  fullDate,
  shortTime,
  zoneAbbrev,
  paymentMethodLabel,
  money,
} from "@/lib/format";
import { useTimeZone } from "./TimeZoneProvider";
import { Field, inputCls } from "./Form";
import { ConfirmButton } from "./ConfirmButton";
import { MarkPaidDialog } from "./MarkPaidDialog";
import { NotesEditor, MarkdownRender } from "./NotesEditor";
import { GenerateInvoiceButton } from "./GenerateInvoiceButton";
import { GenerateNotesDialog } from "./GenerateNotesDialog";
import { GenerateNotesFromAudioDialog } from "./GenerateNotesFromAudioDialog";
import { RecallBotChip } from "./RecallBotChip";
import { RescheduleDialog } from "./RescheduleDialog";
import { rethrowIfRedirect } from "@/lib/redirect-error";
import { notify } from "./FlashNotifier";
import { describeSaveError } from "@/lib/save-error";
import { PushToGoogleButton } from "./PushToGoogleButton";
import { ClosingRitualDialog } from "./ClosingRitualDialog";
import { ShareNoteBlock } from "./ShareNoteBlock";
import { WalkInButton } from "./WalkInButton";
import { RecordSessionDialog } from "./RecordSessionDialog";
import { MeetLinkEditor } from "./MeetLinkEditor";
import { EditSeriesDialog } from "./EditSeriesDialog";
import { useSubmitOnce } from "@/lib/useSubmitOnce";
import { FeelingRatingField } from "./FeelingRatingField";
import { SummarizeTranscriptButton } from "./SummarizeTranscriptButton";

const STATUS_CHIP: Record<string, string> = {
  scheduled: "bg-plum-100 text-plum-700",
  completed: "bg-green-50 text-green-700",
  cancelled: "bg-ink-100 text-ink-500",
  no_show: "bg-amber-50 text-amber-700",
};

function statusLabel(status: string): string {
  return status === "no_show" ? "NO-SHOW" : status.toUpperCase();
}

export function SessionCard({
  session,
  clientName,
  noteTemplates = [],
  autoUploadAiNotes = false,
  clientPortalEnabled = false,
  defaultRateCents = null,
  defaultOpen,
}: {
  session: Session;
  /** Used to address her by name in the Closing Ritual prompts. Optional —
   *  if omitted (legacy callers) we fall back to "this person." */
  clientName?: string;
  noteTemplates?: NoteTemplate[];
  /** When true, the AI-notes dialog auto-closes after a successful generation
   *  instead of showing the "Done — close to review" confirmation step. */
  autoUploadAiNotes?: boolean;
  /** Drives the "they don't have a portal yet" hint on the shared note. */
  clientPortalEnabled?: boolean;
  /** Her Settings rate, pre-filled into Mark paid when the session has no
   *  amount of its own. */
  defaultRateCents?: number | null;
  /** Whether this card starts expanded. The parent decides — historically
   *  EVERY scheduled session auto-expanded, which mounted hundreds of forms
   *  at once on a client with a long booked-ahead recurring series and froze
   *  the page. Now SessionsLog opens only the soonest scheduled card and
   *  leaves the rest collapsed. Undefined falls back to the old rule so any
   *  future caller still gets sensible behavior. */
  defaultOpen?: boolean;
}) {
  const submitOnce = useSubmitOnce();
  const [open, setOpen] = useState(
    defaultOpen ?? session.status === "scheduled"
  );
  // A deep link (#sessionId) arrives after mount — open when asked.
  useEffect(() => {
    if (defaultOpen) setOpen(true);
  }, [defaultOpen]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The Closing Ritual modal. Opens automatically when she marks a session
  // complete for the first time (closingCompletedAt is null), and on-demand
  // via the "Reflect on this session" link for already-completed sessions.
  const [closingOpen, setClosingOpen] = useState(false);
  // Dirty = the form has unsaved typing. Flipped true on any onInput,
  // back to false when the action returns or the user collapses with confirm.
  // Two guard rails:
  //   1. window beforeunload — covers closing the tab, navigating away,
  //      reloading. Browser shows its native "Leave site?" prompt.
  //   2. clicking the card header to collapse asks for confirmation, since
  //      collapsing unmounts the form and loses everything she typed.
  const [dirty, setDirty] = useState(false);
  // Render this session's time in HER practice timezone, not the viewer's
  // browser zone — so it reads the same whether she's home in Edmonton or
  // Brian's looking at it from Brazil.
  const tz = useTimeZone();

  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  function tryCollapse() {
    if (dirty) {
      const ok = window.confirm(
        "You have unsaved changes in this session. Leave anyway?"
      );
      if (!ok) return;
    }
    setOpen(false);
    setDirty(false);
  }

  // "✓ Saved" beside the buttons — stays until she types again. The toast
  // alone lasts 2.5s and is easy to miss, which made a save that worked look
  // like a button that did nothing.
  const [justSaved, setJustSaved] = useState(false);

  const save = submitOnce(async (fd) => {
    const isMarkComplete = fd.get("markComplete") === "true";
    setError(null);
    try {
      const saved = await updateSession(fd);
      // Save succeeded — clear the dirty flag so collapsing /
      // navigating away no longer prompts.
      setDirty(false);
      setJustSaved(true);
      notify({
        kind: "success",
        title: isMarkComplete ? "Session marked complete" : "Session saved",
        ttlMs: 2500,
      });
      if (saved?.invoiceError) {
        notify({
          kind: "warning",
          title: "Invoice didn't generate",
          body: saved.invoiceError,
          ttlMs: 8000,
        });
      }
      // If she just marked it complete AND hasn't done the closing
      // ritual on this session yet, open the ritual modal. The
      // ritual is opt-in (Skip for now is a valid choice) — it
      // just appears, doesn't insist.
      if (isMarkComplete && !session.closingCompletedAt) {
        setClosingOpen(true);
      }
    } catch (err) {
      rethrowIfRedirect(err);
      const info = describeSaveError(err);
      setError(info.message);
      if (info.offline) {
        notify({
          kind: "warning",
          title: "You're offline",
          body: "Your typing is saved locally — try again once you're back online.",
          ttlMs: 10000,
        });
      }
    } finally {
      setSubmitting(false);
    }
  });

  const isScheduled = session.status === "scheduled";
  const isCompleted = session.status === "completed";
  const isCancelled = session.status === "cancelled";
  const isNoShow = session.status === "no_show";

  return (
    <div
      id={session.id}
      className="border border-ink-200 rounded-md overflow-hidden bg-white"
    >
      <button
        type="button"
        onClick={() => (open ? tryCollapse() : setOpen(true))}
        className="w-full flex items-center gap-3 px-4 py-3 hover:bg-ink-50 text-left"
      >
        <svg
          className={`w-3 h-3 text-ink-400 transition-transform shrink-0 ${
            open ? "rotate-90" : ""
          }`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          strokeWidth={2.5}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
        </svg>
        <div className="text-sm flex-1 min-w-0">
          <div className="font-medium text-ink-900">
            {fullDate(session.scheduledAt, tz)}{" "}
            <span className="text-ink-400 font-normal">·</span>{" "}
            <span className="text-ink-600 font-normal">
              {shortTime(session.scheduledAt, tz)}
            </span>{" "}
            <span className="text-ink-400 font-normal text-[11px] uppercase tracking-wide">
              {zoneAbbrev(session.scheduledAt, tz)}
            </span>
          </div>
          <div className="text-xs text-ink-500 mt-0.5 truncate">
            {session.type} · {session.durationMinutes}m
            {session.intention ? ` · "${session.intention}"` : ""}
          </div>
        </div>
        <span
          className={`chip ${
            STATUS_CHIP[session.status] ?? "bg-ink-100 text-ink-500"
          } shrink-0`}
        >
          {statusLabel(session.status)}
        </span>
        {isCompleted && (
          <span
            className={`chip shrink-0 ${
              session.paid
                ? "bg-green-50 text-green-700"
                : "bg-amber-50 text-amber-700"
            }`}
          >
            {session.paid ? "PAID" : "UNPAID"}
          </span>
        )}
        {/* Tiny "closed" mark — only when she's actually saved reflections,
            not when she's skipped. Lets her see at a glance which sessions
            she's sat with. */}
        {isCompleted &&
          session.closingCompletedAt &&
          (session.closingLanded ||
            session.closingRemember ||
            session.closingNeverForget) && (
            <span
              className="shrink-0 text-plum-500"
              title="You reflected on this session"
              aria-label="Closed"
            >
              <svg className="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 20 20">
                <path
                  fillRule="evenodd"
                  d="M9.243 3.03a1 1 0 011.514 0l1.92 2.22 2.94-.21a1 1 0 011.07 1.07l-.21 2.94 2.22 1.92a1 1 0 010 1.514l-2.22 1.92.21 2.94a1 1 0 01-1.07 1.07l-2.94-.21-1.92 2.22a1 1 0 01-1.514 0l-1.92-2.22-2.94.21a1 1 0 01-1.07-1.07l.21-2.94L1.3 11.77a1 1 0 010-1.514l2.22-1.92-.21-2.94a1 1 0 011.07-1.07l2.94.21 1.92-2.22z"
                  clipRule="evenodd"
                />
              </svg>
            </span>
          )}
      </button>

      {open && (
        <div className="border-t border-ink-100 px-4 py-4 bg-ink-50/40 space-y-4">
          <form
            action={save.action}
            onSubmit={(e) => {
              save.onSubmit(e);
              // "Saving…" has to be set HERE. Inside the action it's part of
              // React's transition and doesn't paint until the save is over —
              // so the button sat there looking like it had ignored the click.
              if (e.target === e.currentTarget && !e.defaultPrevented) {
                setSubmitting(true);
              }
            }}
            onInput={() => {
              if (!dirty) setDirty(true);
              if (justSaved) setJustSaved(false);
            }}
            className="space-y-4"
          >
            <input type="hidden" name="id" value={session.id} />
            <input type="hidden" name="clientId" value={session.clientId} />

            {error && (
              <div className="text-xs text-red-700 bg-red-50 border border-red-100 rounded p-2">
                {error}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Session type">
                <input
                  name="type"
                  defaultValue={session.type}
                  className={inputCls}
                />
              </Field>
              <Field label="What they wanted from it">
                <input
                  name="intention"
                  defaultValue={session.intention ?? ""}
                  className={inputCls}
                  placeholder="Their words if you have them"
                />
              </Field>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="How they arrived">
                <input
                  name="arrivedAs"
                  defaultValue={session.arrivedAs ?? ""}
                  className={inputCls}
                  placeholder="brief phrase"
                />
              </Field>
              <Field label="How they left">
                <input
                  name="leftAs"
                  defaultValue={session.leftAs ?? ""}
                  className={inputCls}
                  placeholder="brief phrase"
                />
              </Field>
            </div>

            <FeelingRatingField defaultValue={session.feelingRating ?? null} />

            <Field label="Note on the arc" hint="One line pinned to this session's dot on “Your work together”">
              <input
                name="arcNote"
                defaultValue={session.arcNote ?? ""}
                maxLength={140}
                className={inputCls}
                placeholder="e.g. first real breakthrough · started the new job"
              />
            </Field>

            {(session.aiSummaryTldr ||
              session.aiSummary ||
              session.transcript) && (
              <div className="rounded-lg border border-ink-100 bg-ink-50/50 p-3 space-y-3">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                  ✨ From the meeting
                </div>
                {session.transcript && !session.aiSummary && (
                  <SummarizeTranscriptButton sessionId={session.id} />
                )}
                {session.aiSummaryTldr && (
                  <div className="rounded-md border border-plum-100 bg-plum-50/70 p-2.5">
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-plum-700 mb-1">
                      At a glance
                    </div>
                    <p className="text-sm leading-relaxed text-ink-800">
                      {session.aiSummaryTldr}
                    </p>
                  </div>
                )}
                {session.aiSummary && (
                  <details open>
                    <summary className="cursor-pointer text-xs font-medium text-ink-700 select-none">
                      Session summary
                    </summary>
                    <div className="mt-2 text-sm text-ink-800">
                      <MarkdownRender body={session.aiSummary} />
                    </div>
                  </details>
                )}
                {session.transcript && (
                  <details>
                    <summary className="cursor-pointer text-xs font-medium text-ink-700 select-none">
                      📄 Full transcript{" "}
                      <span className="text-ink-400 font-normal">
                        ({session.transcript.split(/\s+/).filter(Boolean).length}{" "}
                        words)
                      </span>
                    </summary>
                    <pre className="mt-2 max-h-96 overflow-y-auto whitespace-pre-wrap rounded-md bg-white border border-ink-100 p-2.5 text-xs leading-relaxed text-ink-700 font-sans">
                      {session.transcript}
                    </pre>
                  </details>
                )}
              </div>
            )}

            <div>
              <div className="flex items-center justify-between mb-1 flex-wrap gap-y-1">
                <label className="block text-xs font-medium text-ink-700">
                  Session notes
                </label>
                <div className="flex items-center gap-3">
                  <GenerateNotesFromAudioDialog
                    sessionId={session.id}
                    noteTemplates={noteTemplates}
                    hasExistingNotes={
                      !!session.notes && session.notes.trim().length > 0
                    }
                    autoClose={autoUploadAiNotes}
                  />
                  <span className="text-ink-200 text-xs" aria-hidden="true">
                    ·
                  </span>
                  <GenerateNotesDialog
                    sessionId={session.id}
                    noteTemplates={noteTemplates}
                    hasExistingNotes={
                      !!session.notes && session.notes.trim().length > 0
                    }
                    autoClose={autoUploadAiNotes}
                  />
                </div>
              </div>
              <NotesEditor
                name="notes"
                defaultValue={session.notes ?? ""}
                draftKey={`session:${session.id}:notes`}
                templates={noteTemplates.map((t) => ({
                  id: t.id,
                  name: t.name,
                  body: t.body,
                }))}
                rows={8}
                placeholder="Anything you'd want to remember about this session — in your own words. You can also pick a template above, or paste a transcript and click 'AI: structure from transcript' to get a clean draft to edit."
              />
              <div className="text-[11px] text-ink-400 mt-1">
                Markdown supported. Pick a template, or generate a draft from a meeting transcript.
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              {dirty && !submitting && (
                <span className="text-[11px] text-amber-700 flex items-center gap-1 mr-auto">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                  Unsaved changes
                </span>
              )}
              {justSaved && !dirty && !submitting && (
                <span className="text-[11px] text-green-700 mr-auto" role="status">
                  ✓ Saved
                </span>
              )}
              {/* Only once it has started. Offered on future sessions, this
                  big green button read as "Save" — and marking a session
                  complete early silently cancels its reminders and the
                  client's join-link email. Wrapping up after the fact is
                  what "Did this happen?" is for. */}
              {isScheduled && new Date(session.scheduledAt).getTime() <= Date.now() && (
                <button
                  type="submit"
                  name="markComplete"
                  value="true"
                  disabled={submitting} aria-busy={submitting}
                  className="bg-green-600 hover:bg-green-700 text-white text-sm font-medium px-3 py-2 rounded-md disabled:opacity-60"
                >
                  {submitting ? "Saving…" : "Save & mark complete"}
                </button>
              )}
              <button
                type="submit"
                disabled={submitting} aria-busy={submitting}
                className="bg-ink-900 hover:bg-ink-800 text-white text-sm font-medium px-3 py-2 rounded-md disabled:opacity-60"
              >
                {submitting ? "Saving…" : "Save"}
              </button>
            </div>
          </form>

          {/* The Closing — appears for completed sessions. Either renders the
              saved reflections (with a quiet Edit link) or, if she hasn't
              done the ritual yet, offers a soft "Reflect on this session"
              entry point. Mirrors the same data the post-completion modal
              writes. */}
          {isCompleted && <ClosingSection session={session} onOpen={() => setClosingOpen(true)} />}

          {/* The one thing on this card the CLIENT reads. Writes
              client_visible_note, which the portal has always read and
              nothing has ever written. */}
          {isCompleted && (
            <ShareNoteBlock
              sessionId={session.id}
              clientFirstName={
                (clientName ?? "them").split(" ")[0] || "them"
              }
              initial={session.clientVisibleNote}
              portalEnabled={clientPortalEnabled}
            />
          )}

          {/* Payment row */}
          <div className="border-t border-ink-100 pt-3 flex items-center gap-3 text-sm flex-wrap">
            <div className="text-ink-500 text-xs">Payment</div>
            {session.paid ? (
              <>
                <span className="chip bg-green-50 text-green-700">PAID</span>
                <span className="text-ink-700 text-xs">
                  {paymentMethodLabel(session.paymentMethod)}
                  {session.paymentAmountCents
                    ? ` · ${money(session.paymentAmountCents)}`
                    : ""}
                  {session.paidAt ? ` · ${session.paidAt}` : ""}
                </span>
                <div className="flex-1" />
                <ConfirmButton
                  destructive={false}
                  label={
                    <span className="text-xs text-ink-500 hover:text-ink-900">
                      Undo
                    </span>
                  }
                  message="Mark this session as unpaid again?"
                  confirmLabel="Yes, mark unpaid"
                  onConfirm={() =>
                    markSessionUnpaid(session.id, session.clientId)
                  }
                />
              </>
            ) : session.paymentMethod === "gifted" ? (
              <>
                <span className="chip bg-ink-100 text-ink-600">FREE</span>
                <span className="text-ink-500 text-xs">No charge for this one</span>
                <div className="flex-1" />
                <ConfirmButton
                  destructive={false}
                  label={
                    <span className="text-xs text-ink-500 hover:text-ink-900">
                      Charge instead
                    </span>
                  }
                  message="Put this session back to unpaid so you can record a payment?"
                  confirmLabel="Yes, charge for it"
                  onConfirm={() => markSessionUnpaid(session.id, session.clientId)}
                />
              </>
            ) : (
              <>
                <span className="text-xs text-ink-500">Not yet recorded</span>
                <div className="flex-1" />
                <FreeButton sessionId={session.id} clientId={session.clientId} />
                <MarkPaidDialog
                  sessionId={session.id}
                  clientId={session.clientId}
                  defaultAmountCents={
                    session.paymentAmountCents ?? defaultRateCents
                  }
                />
              </>
            )}
          </div>

          {/* Invoice row — only for completed sessions */}
          {isCompleted && (
            <div className="border-t border-ink-100 pt-3 flex items-center gap-3 text-sm flex-wrap">
              <div className="text-ink-500 text-xs">Invoice</div>
              <GenerateInvoiceButton
                sessionId={session.id}
                clientId={session.clientId}
                hasInvoice={!!session.invoiceUrl}
                invoiceUrl={session.invoiceUrl}
              />
              {session.invoiceNumber && (
                <span className="font-mono text-[11px] text-ink-500">
                  {session.invoiceNumber}
                </span>
              )}
            </div>
          )}

          {/* CONTROL PANEL. Three bands, each with one rule, so the eye
              knows where to look on a phone:
                1. Do now — the actions she takes often, as equal buttons.
                2. This session — settings and status as label/value rows,
                   the same shape as the Payment row above.
                3. More — the rare and destructive actions, folded away
                   so a glance at the card never shows four ways to break it.
              Rows whose value renders nothing hide themselves (.ctl-row). */}
          <div className="border-t border-ink-100 pt-4 space-y-4">
            {isScheduled && session.seriesId && (
              <div className="flex items-center justify-between gap-3 text-[11px] text-ink-400">
                <span>Part of a recurring series</span>
                <EditSeriesDialog
                  seriesId={session.seriesId}
                  clientId={session.clientId}
                  triggerClassName="text-[11px] font-medium text-plum-700 hover:underline shrink-0"
                />
              </div>
            )}

            {/* 1. Do now */}
            {isScheduled ? (
              <div className="grid grid-cols-3 gap-2">
                <WalkInButton sessionId={session.id} className={ctlPrimary} />
                <RescheduleDialog
                  sessionId={session.id}
                  clientId={session.clientId}
                  currentScheduledAt={session.scheduledAt}
                  currentDurationMinutes={session.durationMinutes}
                  triggerClassName={ctlBtn}
                />
                <ConfirmButton
                  destructive={false}
                  className={ctlBtn}
                  label="No-show"
                  message="Mark this session as a no-show? It stays on the record (you can still mark it paid if you charge for no-shows), and any notetaker is called off. You can restore it later if plans change."
                  confirmLabel="Yes, no-show"
                  onConfirm={async () => {
                    const r = await markNoShow(session.id, session.clientId);
                    if (!r.ok) throw new Error(r.error);
                  }}
                />
              </div>
            ) : (
              // The reverse gear: a cancelled or no-show session can come
              // back; a completed one can be reopened; a held session's
              // recorded date can be corrected without emailing anyone.
              <div className="grid grid-cols-2 gap-2">
                {(isCancelled || isNoShow) && (
                  <ConfirmButton
                    destructive={false}
                    className={ctlPrimary}
                    label="Restore session"
                    message={
                      session.seriesId
                        ? "Put this session back on the calendar? It rejoins its recurring series, and if Google Calendar is connected the entry comes back."
                        : "Put this session back on the calendar as scheduled? If Google Calendar is connected, the entry is re-created."
                    }
                    option={{
                      label: "Email the client that it's back on",
                      defaultChecked: true,
                      hint: "Untick if they already know.",
                    }}
                    confirmLabel="Yes, restore it"
                    onConfirm={async (notifyClient) => {
                      const r = await restoreSession(session.id, session.clientId, {
                        notifyClient,
                      });
                      if (!r.ok) throw new Error(r.error);
                    }}
                  />
                )}
                {isCompleted && (
                  <ConfirmButton
                    destructive={false}
                    className={ctlBtn}
                    label="Not held yet — reopen"
                    message="Mark this session as not held yet? It goes back to scheduled. Notes, payment and the Closing stay exactly as they are."
                    confirmLabel="Yes, reopen"
                    onConfirm={async () => {
                      const r = await restoreSession(session.id, session.clientId, {
                        notifyClient: false,
                      });
                      if (!r.ok) throw new Error(r.error);
                    }}
                  />
                )}
                <FixDateDialog
                  sessionId={session.id}
                  clientId={session.clientId}
                  currentScheduledAt={session.scheduledAt}
                  currentDurationMinutes={session.durationMinutes}
                  triggerClassName={ctlBtn}
                />
              </div>
            )}

            {/* 2. This session */}
            <div className="rounded-lg border border-ink-100 bg-ink-50/40 px-3 divide-y divide-ink-100">
              {isScheduled && (
                <ControlRow label="Where">
                  <LocationToggle
                    sessionId={session.id}
                    clientId={session.clientId}
                    value={session.locationType === "in_person" ? "in_person" : "online"}
                  />
                </ControlRow>
              )}
              {session.locationType === "in_person" ? (
                // In-person: no Meet/bot — she records in the room. The
                // recorder feeds the same "From the meeting" panel as the
                // remote notetaker.
                <ControlRow label="Recording">
                  <RecordSessionDialog
                    sessionId={session.id}
                    hasExistingNotes={
                      !!session.notes && session.notes.trim().length > 0
                    }
                  />
                </ControlRow>
              ) : (
                <>
                  <ControlRow label="Meet link">
                    <MeetLinkEditor
                      sessionId={session.id}
                      meetUrl={session.meetUrl}
                    />
                  </ControlRow>
                  <ControlRow label="Google Calendar">
                    <PushToGoogleButton
                      sessionId={session.id}
                      hasGoogleEvent={!!session.googleEventId}
                    />
                  </ControlRow>
                  <ControlRow label="Notetaker">
                    <RecallBotChip
                      sessionId={session.id}
                      botId={session.recallBotId}
                      status={session.recallBotStatus}
                      hasMeetUrl={!!session.meetUrl}
                      scheduledAt={new Date(session.scheduledAt)}
                      transcriptReceivedAt={
                        session.recallTranscriptReceivedAt
                          ? new Date(session.recallTranscriptReceivedAt)
                          : null
                      }
                      sessionStatus={session.status}
                    />
                  </ControlRow>
                </>
              )}
            </div>

            {/* 3. More */}
            <details className="group">
              <summary className="cursor-pointer select-none list-none inline-flex items-center gap-1 text-xs text-ink-500 hover:text-ink-800 [&::-webkit-details-marker]:hidden">
                More options
                <svg
                  className="w-3.5 h-3.5 transition-transform group-open:rotate-180"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  strokeWidth={2}
                  aria-hidden="true"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                </svg>
              </summary>
              <div className="grid grid-cols-2 gap-2 pt-3">
                {isScheduled && (
                  <ConfirmButton
                    destructive={false}
                    className={ctlBtn}
                    label={session.seriesId ? "Cancel this one" : "Cancel session"}
                    message={
                      session.seriesId
                        ? "Cancel just this session? The rest of the recurring series stays on the calendar. If Google Calendar is connected, this event is removed."
                        : "Cancel this scheduled session? If Google Calendar is connected, the event will be deleted."
                    }
                    option={{
                      label: "Email the client that it's cancelled",
                      defaultChecked: true,
                      hint: "Untick for test bookings or when they already know — nothing is sent, not even by Google.",
                    }}
                    confirmLabel="Yes, cancel it"
                    onConfirm={(notifyClient) =>
                      cancelSession(session.id, session.clientId, {
                        notifyClient,
                      })
                    }
                  />
                )}
                <MoveSessionDialog
                  sessionId={session.id}
                  clientId={session.clientId}
                  upcoming={isScheduled && new Date(session.scheduledAt).getTime() > Date.now()}
                  inSeries={!!session.seriesId}
                  hasInvoice={!!session.invoiceUrl}
                  triggerClassName={ctlBtn}
                />
                {isScheduled && session.seriesId && (
                  <ConfirmButton
                    destructive={false}
                    className={ctlDanger}
                    label="Cancel whole series"
                    message="Cancel this and ALL future sessions in this recurring series? Past sessions are kept. Any Google Calendar events for the future sessions are removed."
                    option={{
                      label: "Email the client that the series is cancelled",
                      defaultChecked: true,
                      hint: "Untick for test or duplicate series — nothing is sent.",
                    }}
                    confirmLabel="Yes, cancel the series"
                    onConfirm={(notifyClient) =>
                      cancelSessionSeries(session.seriesId!, session.clientId, {
                        notifyClient,
                      })
                    }
                  />
                )}
                <ConfirmButton
                  className={ctlDanger}
                  label="Delete"
                  message="Delete this session permanently? This can't be undone."
                  confirmLabel="Yes, delete"
                  onConfirm={() => deleteSession(session.id, session.clientId)}
                />
              </div>
            </details>
          </div>
        </div>
      )}

      {/* The Closing Ritual modal — opens automatically when she marks the
          session complete for the first time, and on-demand via the "Reflect"
          link inside the closing section. */}
      <ClosingRitualDialog
        open={closingOpen}
        onClose={() => setClosingOpen(false)}
        sessionId={session.id}
        clientName={clientName ?? "this person"}
        initial={{
          landed: session.closingLanded ?? "",
          remember: session.closingRemember ?? "",
          neverForget: session.closingNeverForget ?? "",
          milestoneLabel: session.milestoneLabel ?? "",
        }}
      />
    </div>
  );
}
// Control-panel button recipe: every action in the card's bottom band is the
// same height and fills its grid cell, so a phone shows a tidy panel rather
// than a ragged row of links. Three weights: the one primary, the quiet
// default, and the outlined-red destructive.
const ctlBtn =
  "min-h-10 py-1.5 w-full inline-flex items-center justify-center gap-1 rounded-md border border-ink-200 bg-white px-2 text-sm font-medium text-ink-800 hover:bg-ink-50 hover:border-ink-300 disabled:opacity-60 text-center leading-tight";
const ctlPrimary =
  "min-h-10 py-1.5 w-full inline-flex items-center justify-center gap-1 rounded-md border border-plum-700 bg-plum-700 px-2 text-sm font-medium text-white hover:bg-plum-600 disabled:opacity-60 text-center leading-tight";
const ctlDanger =
  "min-h-10 py-1.5 w-full inline-flex items-center justify-center gap-1 rounded-md border border-red-200 bg-white px-2 text-sm font-medium text-red-700 hover:bg-red-50 hover:border-red-300 disabled:opacity-60 text-center leading-tight";

// One label/value row of the "This session" band. Hides itself (via the
// .ctl-row rule in globals.css) when the value renders nothing — e.g. the
// notetaker chip on a session too old to join.
function ControlRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="ctl-row flex items-center justify-between gap-3 flex-wrap py-2.5">
      <span className="text-xs text-ink-500 shrink-0">{label}</span>
      <span className="ctl-val flex items-center justify-end gap-2 flex-wrap text-sm">
        {children}
      </span>
    </div>
  );
}


// Online ⇄ In person for ONE session. Same rules as booking: in person means no
// Meet link and no notetaker bot (she records in the room); online restores the
// link + bot eligibility. Optimistic label; the server confirms.
function LocationToggle({
  sessionId,
  clientId,
  value,
}: {
  sessionId: string;
  clientId: string;
  value: "online" | "in_person";
}) {
  const [pending, start] = useTransition();
  const [current, setCurrent] = useState(value);
  useEffect(() => setCurrent(value), [value]);
  const opts = [
    { key: "online", label: "Online" },
    { key: "in_person", label: "In person" },
  ] as const;
  return (
    <span
      className="inline-flex rounded-md border border-ink-200 overflow-hidden text-[11px]"
      title="Where this session happens. Switching one session to in person turns off its video link and notetaker — the rest of a series is unaffected."
      aria-busy={pending}
    >
      {opts.map((opt) => (
        <button
          key={opt.key}
          type="button"
          disabled={pending}
          onClick={() => {
            if (opt.key === current) return;
            const prev = current;
            setCurrent(opt.key);
            start(async () => {
              const r = await setSessionLocation(sessionId, clientId, opt.key);
              if (!r.ok) {
                setCurrent(prev);
                notify({ kind: "warning", title: "Couldn't change where it happens", body: r.error });
              }
            });
          }}
          className={`px-2.5 py-1 transition ${
            current === opt.key
              ? "bg-ink-900 text-white"
              : "bg-white text-ink-600 hover:bg-ink-50"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </span>
  );
}

// Read-only display + edit affordance for the saved Closing on completed
// sessions. Three flavors:
//   1. no closingCompletedAt → "Reflect on this session" invite (no content yet)
//   2. completed, all three fields empty → quiet "(skipped)" with re-open link
//   3. content present → render each filled field in serif italic, plum-tinted
function ClosingSection({
  session,
  onOpen,
}: {
  session: Session;
  onOpen: () => void;
}) {
  const closed = !!session.closingCompletedAt;
  const landed = session.closingLanded?.trim() ?? "";
  const remember = session.closingRemember?.trim() ?? "";
  const neverForget = session.closingNeverForget?.trim() ?? "";
  const milestone = session.milestoneLabel?.trim() ?? "";
  const hasContent = landed || remember || neverForget || milestone;

  // Case 1 — never closed, never reflected
  if (!closed) {
    return (
      <div className="border-t border-ink-100 pt-3">
        <button
          type="button"
          onClick={onOpen}
          className="text-xs serif-italic text-plum-700 hover:underline"
          style={{ fontWeight: 400 }}
        >
          Reflect on this session →
        </button>
      </div>
    );
  }

  // Case 2 — closed via Skip
  if (!hasContent) {
    return (
      <div className="border-t border-ink-100 pt-3 flex items-center gap-3 text-xs text-ink-400">
        <span className="italic">Closing skipped.</span>
        <button
          type="button"
          onClick={onOpen}
          className="text-plum-700 hover:underline"
        >
          Reflect now →
        </button>
      </div>
    );
  }

  // Case 3 — saved reflections to render
  return (
    <div className="border-t border-ink-100 pt-4">
      <div className="flex items-baseline justify-between mb-2">
        <div
          className="serif-italic text-sm text-plum-700"
          style={{ fontWeight: 400 }}
        >
          The Closing
        </div>
        <button
          type="button"
          onClick={onOpen}
          className="text-[11px] text-ink-500 hover:text-plum-700 hover:underline"
        >
          Edit
        </button>
      </div>
      {/* Milestone chip — sits above the closing reflections because pinning
          a name is the most "this mattered" act she can do in the ritual. */}
      {milestone && (
        <div className="mb-3">
          <span
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium"
            style={{
              background: "var(--color-honey-50)",
              color: "var(--color-honey-700)",
              border: "1px solid var(--color-honey-100)",
            }}
          >
            <span aria-hidden="true">◆</span>
            {milestone}
          </span>
        </div>
      )}
      <div className="space-y-3">
        {landed && (
          <ClosingLine label="What landed" body={landed} />
        )}
        {remember && (
          <ClosingLine label="What to remember" body={remember} />
        )}
        {neverForget && (
          <ClosingLine label="Never want to forget" body={neverForget} />
        )}
      </div>
    </div>
  );
}

function ClosingLine({ label, body }: { label: string; body: string }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-ink-400 font-semibold">
        {label}
      </div>
      <div className="text-sm text-ink-700 italic leading-relaxed mt-0.5 whitespace-pre-wrap">
        {body}
      </div>
    </div>
  );
}


// One tap to make a session free. Sits beside Mark paid so "this one's on
// me" no longer means opening the payment dialog first.
function FreeButton({ sessionId, clientId }: { sessionId: string; clientId: string }) {
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      disabled={pending}
      aria-busy={pending}
      onClick={() =>
        start(async () => {
          try {
            await markSessionFree(sessionId, clientId);
            notify({ kind: "success", title: "Marked free", body: "No charge — it won't show as owed.", ttlMs: 3000 });
          } catch (err) {
            notify({
              kind: "warning",
              title: "Couldn't mark it free",
              body: err instanceof Error ? err.message : "Try again.",
            });
          }
        })
      }
      className="inline-flex items-center min-h-8 px-2.5 rounded-md border border-ink-200 bg-white text-xs text-ink-600 font-medium hover:bg-ink-50 disabled:opacity-60"
      title="No charge for this session"
    >
      Free
    </button>
  );
}
