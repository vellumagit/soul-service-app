"use client";

// Shown in the "From the meeting" panel when a session has a transcript but
// no summary — the AI step failed, or the notetaker was called off before it
// ran. One click writes the summary from the transcript already on file.

import { useState, useTransition } from "react";
import { summarizeStoredTranscript } from "@/lib/in-person-recording";
import { notify } from "./FlashNotifier";
import { describeSaveError } from "@/lib/save-error";

export function SummarizeTranscriptButton({ sessionId }: { sessionId: string }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="rounded-md border border-plum-100 bg-plum-50/70 p-2.5 flex items-center justify-between gap-3 flex-wrap">
      <div className="text-xs text-ink-700 leading-relaxed">
        The transcript is here, but the summary wasn&apos;t written.
        {error && <span className="block text-red-700 mt-0.5">{error}</span>}
      </div>
      <button
        type="button"
        disabled={pending}
        aria-busy={pending}
        onClick={() => {
          setError(null);
          start(async () => {
            try {
              const r = await summarizeStoredTranscript(sessionId);
              if (!r.ok) {
                setError(r.error);
                return;
              }
              notify({
                kind: "success",
                title: "Summary written",
                body: "It's in “From the meeting” on this session.",
                ttlMs: 4000,
              });
            } catch (err) {
              setError(describeSaveError(err).message);
            }
          });
        }}
        className="shrink-0 px-3 py-1.5 text-xs font-medium rounded-md bg-plum-700 text-white hover:bg-plum-600 disabled:opacity-60"
      >
        {pending ? "Writing… (about a minute)" : "Write the summary"}
      </button>
    </div>
  );
}
