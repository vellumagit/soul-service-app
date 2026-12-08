"use client";

// Small chip that sits in the action row of every SessionCard, showing
// what the Recall.ai notetaker bot is doing for this session (and offering
// a manual "Add bot now" / "Cancel bot" affordance).
//
// State logic:
//   1. Transcript already received → "✓ Auto-notes" (sage chip, done).
//   2. Bot exists, status pending → live status chip (joining / in call /
//      done-but-no-transcript-yet). Includes a "Cancel bot" button.
//   3. No bot AND meet URL present AND session in future → "Add notetaker" button.
//   4. Anything else → nothing rendered (no Meet, past session, etc.).
//
// The "Add notetaker" button is the emergency / manual override path —
// useful when auto-add wasn't on at schedule time, or when the meeting
// got moved around outside Soul Service, or when an auto-added bot
// crashed and a fresh one is needed.

import { useState, useTransition } from "react";
import { addBotToSessionNow, cancelBotForSession } from "@/lib/actions";
import { canAddNotetaker } from "@/lib/recall-status";
import { notify } from "./FlashNotifier";

type Props = {
  sessionId: string;
  /** sessions.recall_bot_id — so the button asks whether the slot is free
   *  with the same rule the server uses, rather than inferring from status. */
  botId: string | null;
  status: string | null;
  hasMeetUrl: boolean;
  scheduledAt: Date;
  transcriptReceivedAt: Date | null;
  sessionStatus: "scheduled" | "completed" | "cancelled" | "no_show" | string;
};

export function RecallBotChip({
  sessionId,
  botId,
  status,
  hasMeetUrl,
  scheduledAt,
  transcriptReceivedAt,
  sessionStatus,
}: Props) {
  const [pending, startTransition] = useTransition();
  const [optimistic, setOptimistic] = useState<"adding" | "cancelling" | null>(
    null
  );

  // Can a NEW notetaker go to this session? The exact rule the server uses,
  // from the shared module — when the two disagreed, the button was hidden in
  // precisely the states where she most needed it (a bot that ended in
  // not_admitted or no_recording), and the action's "cancel it from the
  // dashboard" pointed at a Cancel this component wasn't rendering.
  const slotFree = canAddNotetaker(botId, status, transcriptReceivedAt);
  // …and is offering it any use? No Meet to join otherwise.
  const minutesPast = (Date.now() - scheduledAt.getTime()) / (60 * 1000);
  const canOfferAdd =
    slotFree && hasMeetUrl && sessionStatus !== "cancelled" && minutesPast <= 30;

  const addButton = (
    <button
      type="button"
      disabled={pending || optimistic === "adding"}
      onClick={() =>
        startTransition(async () => {
          setOptimistic("adding");
          const r = await addBotToSessionNow(sessionId);
          setOptimistic(null);
          if (!r.ok) {
            notify({
              kind: "warning",
              title: "Couldn't add notetaker",
              body: r.error,
            });
          } else {
            notify({
              kind: "success",
              title: "Notetaker is joining",
              body: "The bot is on its way into the call.",
              ttlMs: 3000,
            });
          }
        })
      }
      className="text-xs text-plum-700 hover:underline font-medium inline-flex items-center gap-1 disabled:opacity-50"
      title="Spawn a Recall.ai notetaker bot to join this Meet now"
    >
      <svg
        className="w-3 h-3"
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
        strokeWidth={2}
      >
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
      </svg>
      {optimistic === "adding" ? "Adding…" : "Add notetaker"}
    </button>
  );

  // 1. Transcript came in — the magical happy-path. Still offer a fresh
  // notetaker if the session is live: she may have moved to another device
  // and carried on, which is exactly how this dead end was found.
  if (transcriptReceivedAt) {
    const doneChip = (
      <span
        className="chip border bg-sage-50 text-sage-700"
        style={{ borderColor: "var(--color-sage-100)" }}
        title="The notetaker bot's transcript was structured into the session notes."
      >
        ✓ Auto-notes
      </span>
    );
    if (!canOfferAdd) return doneChip;
    return (
      <span className="flex items-center gap-1.5">
        {doneChip}
        {addButton}
      </span>
    );
  }

  // 2. A bot is attached (or queued for the cron to send ~40 min before the
  // session) — show its status + offer cancel. "cancelled" means she called
  // it off herself: no bot, and the sweep won't add one — fall through to
  // the manual "Add notetaker" button so she can change her mind.
  if (status && status !== "cancelled") {
    const label = labelForStatus(status);
    return (
      <span className="flex items-center gap-1.5">
        <span
          className="chip border bg-plum-50 text-plum-700"
          style={{ borderColor: "var(--color-plum-100)" }}
          title={
            status === "pending_auto"
              ? "A notetaker will be sent to this Meet about 40 minutes before the session starts."
              : status === "in_waiting_room"
                ? "The notetaker is in the Meet lobby. Click Admit in Meet — it gives up after 10 minutes."
                : status === "not_admitted"
                  ? "The notetaker waited in the Meet lobby and was never admitted, so nothing was recorded. Next time click Admit when it knocks."
                  : status === "no_recording"
                    ? "The call ended without anything to transcribe."
                    : `Recall bot status: ${status}`
          }
        >
          {label}
        </span>
        {/* Cancel while the bot is still live — that's the way to free the
            slot. Once it's finished for good there is nothing to cancel, and
            the way forward is a fresh one, so the Add button takes its place
            below rather than leaving the row with no control at all. */}
        {!slotFree && (
          <button
            type="button"
            disabled={pending || optimistic === "cancelling"}
            onClick={() =>
              startTransition(async () => {
                setOptimistic("cancelling");
                const r = await cancelBotForSession(sessionId);
                setOptimistic(null);
                if (!r.ok) {
                  notify({
                    kind: "warning",
                    title: "Couldn't cancel bot",
                    body: r.error,
                  });
                } else {
                  notify({
                    kind: "success",
                    title: "Bot cancelled",
                    ttlMs: 2500,
                  });
                }
              })
            }
            className="text-[11px] text-ink-400 hover:text-amber-700 disabled:opacity-50"
            title={
              status === "pending_auto"
                ? "Don't send a notetaker to this session"
                : "Stop the bot before it joins (or pull it out of the call if it's already in)"
            }
          >
            cancel
          </button>
        )}
        {/* The bot is finished and nothing more is coming from it — she can
            send another. This is what was missing: the status showed, the
            cancel was hidden, and there was no third option. */}
        {canOfferAdd && addButton}
      </span>
    );
  }

  // 3. No bot attached at all (or one that was cancelled) → offer to add.
  // Also covers in-progress / about-to-start sessions where auto-add could
  // not run. The guards now live in canOfferAdd, shared with the branches
  // above so every path agrees about when a notetaker is worth offering.
  if (!canOfferAdd) return null;
  return addButton;
}

// Map Recall's bot.status_change codes to friendly labels. New codes Recall
// might add in the future fall through to the raw code.
function labelForStatus(code: string): string {
  switch (code) {
    case "pending_auto":
      return "Notetaker queued";
    case "scheduled":
      return "Bot scheduled";
    case "ready":
      return "Bot ready";
    case "joining_call":
      return "Bot joining…";
    case "in_waiting_room":
      return "Knocking — admit it in Meet";
    case "not_admitted":
      return "Not let in — no recording";
    case "no_recording":
      return "Ended — nothing recorded";
    case "in_call_not_recording":
      return "Bot in call";
    case "in_call_recording":
      return "Bot recording";
    case "recording_permission_denied":
      return "Recording blocked";
    case "call_ended":
    case "done":
      return "Notes incoming…";
    case "transcribing":
      return "Transcribing…";
    case "fatal":
      return "Bot failed";
    default:
      return `Bot: ${code}`;
  }
}
