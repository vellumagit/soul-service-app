// Can this session take a (new) notetaker?
//
// A plain module on purpose — no "use server", no "server-only", no imports.
// The decision is made in two places that must agree: the Add notetaker
// button on the session card (client) and addBotToSessionNow (server). When
// they disagreed, the button either wasn't shown when it should have been or
// was shown and then refused.
//
// THE BUG THIS EXISTS TO FIX: the server used to refuse whenever a bot id was
// attached at all, and the chip hid Cancel once a bot had finished. So a bot
// that ended in done / fatal / not_admitted / no_recording left the session
// permanently unable to take another notetaker — and the refusal said "cancel
// it from the dashboard", which was the one thing the UI wouldn't let her do.
// It also meant /requests → "Notetaker didn't show" offered "Send a new one →"
// on rows (status fatal) the action rejected every single time.

/** States where the bot is finished AND nothing more will ever arrive from
 *  it, so a fresh bot can take its place.
 *
 *  Deliberately NOT the same list as RECALL_FINISHED in actions.ts. That one
 *  answers "should we bother cancelling this bot?" and includes `transcribing`
 *  and `done` — where the call is over but the TRANSCRIPT may still be in
 *  flight. The webhook finds a transcript's session with
 *  `eq(sessions.recallBotId, botId)`, so replacing the id before the
 *  transcript lands would orphan it: the recording would arrive and match
 *  nothing. Reusing the wrong list here would silently lose notes. */
const REPLACEABLE = new Set([
  "fatal",
  "not_admitted",
  "no_recording",
  "cancelled",
]);

/**
 * True when a new notetaker can be sent to this session.
 *
 * @param botId        sessions.recall_bot_id
 * @param status       sessions.recall_bot_status
 * @param transcriptAt sessions.recall_transcript_received_at
 */
export function canAddNotetaker(
  botId: string | null | undefined,
  status: string | null | undefined,
  transcriptAt: Date | string | null | undefined
): boolean {
  // No bot has ever been attached, or a cancel cleared it.
  if (!botId) return true;

  const s = (status ?? "").trim();
  if (REPLACEABLE.has(s)) return true;

  // "done" (and done_* variants) means the call is over. The transcript is
  // delivered separately and matched by bot id, so only free the slot once it
  // has actually landed — otherwise a second bot would strand the first one's
  // recording. Her switching devices mid-session is exactly this case.
  if (s.startsWith("done") && transcriptAt) return true;

  return false;
}

/** Why the slot is held, for an honest refusal rather than a generic one.
 *  Returns null when the slot is free. */
export function notetakerBlockedReason(
  botId: string | null | undefined,
  status: string | null | undefined,
  transcriptAt: Date | string | null | undefined
): string | null {
  if (canAddNotetaker(botId, status, transcriptAt)) return null;
  const s = (status ?? "").trim();
  if (s === "transcribing" || s.startsWith("done")) {
    return "The last notetaker's transcript is still on its way. Give it a few minutes — sending another now would lose the recording from the first one.";
  }
  return "A notetaker is already on its way to this session. Cancel it first if you want to send a fresh one.";
}
