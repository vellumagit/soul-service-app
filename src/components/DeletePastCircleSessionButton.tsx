"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { deletePastGroupSession } from "@/lib/group-actions";
import { notify } from "./FlashNotifier";

export function DeletePastCircleSessionButton({
  sessionId,
  scheduledAtLabel,
}: {
  sessionId: string;
  scheduledAtLabel: string;
}) {
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  function onClick() {
    if (
      !confirm(
        `Delete the past Circle session on ${scheduledAtLabel}? It will be removed from this Circle and, if synced, Google Calendar. Sessions with any sign-up history are kept. This can't be undone.`
      )
    ) {
      return;
    }
    startTransition(async () => {
      try {
        const result = await deletePastGroupSession(sessionId);
        if (!result.ok) {
          notify({
            kind: "warning",
            title: "Session not deleted",
            body: result.error,
            ttlMs: 8000,
          });
          return;
        }
        notify({
          kind: "success",
          title: "Past session deleted",
          body: "It was removed from this Circle and, if synced, Google Calendar.",
          ttlMs: 5000,
        });
        router.refresh();
      } catch (error) {
        notify({
          kind: "warning",
          title: "Couldn't delete the session",
          body: error instanceof Error ? error.message : "Try again.",
        });
      }
    });
  }

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={pending}
      aria-busy={pending}
      className="px-2.5 py-1 text-[11px] font-medium rounded-md border border-rose-200 bg-rose-50 text-rose-800 hover:border-rose-300 hover:bg-rose-100 disabled:opacity-50 transition-colors"
    >
      {pending ? "Deleting…" : "Delete session"}
    </button>
  );
}
