// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { callAction } from "@/components/callAction";
import { resyncProfileAction } from "@/app/intern/konto/actions";

export function ResyncProfileButton() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <button
        type="button"
        className="btn-secondary max-sm:w-full"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setMsg(null);
            const r = await callAction(() => resyncProfileAction());
            if ("ok" in r && r.ok) {
              setMsg({ ok: true, text: "Profil aus dem SSO aktualisiert." });
              router.refresh();
            } else {
              setMsg({ ok: false, text: r.error ?? "Fehler." });
            }
          })
        }
      >
        {pending ? "Aktualisiere …" : "Profil aus SSO aktualisieren"}
      </button>
      {msg && (
        <span
          role={msg.ok ? "status" : "alert"}
          className={`text-sm ${msg.ok ? "text-green-600" : "text-red-600"}`}
        >
          {msg.text}
        </span>
      )}
    </div>
  );
}
