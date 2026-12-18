"use client";

// Destructive danger-zone action at the bottom of a Circle's page. The server
// action refuses to delete a Circle with any sign-up history (records are
// part of her books), so this is only destructive for empty/mistake
// Circles — still, it double-confirms.

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { deleteGroup } from "@/lib/group-actions";
import { notify } from "./FlashNotifier";

interface Props {
  groupId: string;
  groupName: string;
}

export function DeleteGroupButton({ groupId, groupName }: Props) {
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  function onClick() {
    if (
      !confirm(
        `Delete “${groupName}” entirely? Its sessions and any sign-ups go with it (people stay in your Network). This can't be undone.`
      )
    ) {
      return;
    }
    startTransition(async () => {
      const r = await deleteGroup(groupId);
      if (!r.ok) {
        notify({
          kind: "warning",
          title: "This Circle can't be deleted",
          body: r.error,
          ttlMs: 8000,
        });
        return;
      }
      notify({
        kind: "success",
        title: "Circle deleted",
        ttlMs: 2500,
      });
      router.push("/groups");
      router.refresh();
    });
  }

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={pending}
      aria-busy={pending}
      className="px-3 py-2 text-sm font-medium rounded-md border border-rose-200 bg-rose-50 text-rose-800 hover:border-rose-300 hover:bg-rose-100 disabled:opacity-50 transition-colors"
    >
      {pending ? "Deleting…" : "Delete this Circle"}
    </button>
  );
}
