// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { ConfirmButton } from "@/components/ConfirmButton";
import { FileInput } from "@/components/FileInput";
import { SubmitButton } from "@/components/SubmitButton";
import { useFormAction } from "@/components/useFormAction";
import { berlinDay, todayInBerlin } from "@/lib/dates";
import {
  removeCertificateAction,
  uploadCertificateAction,
  type CertState,
} from "@/app/intern/konto/actions";

type Cert = {
  subject: string | null;
  notAfter: string | null; // ISO
  uploadedAt: string | null; // ISO
};

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Europe/Berlin",
  });
}

export function CertificateSettings({ cert }: { cert: Cert | null }) {
  const [state, action, , formRef] = useFormAction<CertState>(
    uploadCertificateAction,
    {},
  );

  // Kalendertagsvergleich in Europe/Berlin statt Date.now(), um Hydration-Mismatches zu vermeiden.
  const expiryDay = cert?.notAfter ? berlinDay(cert.notAfter) : null;
  const today = todayInBerlin();
  const expired = expiryDay ? expiryDay < today : false;
  const daysLeft = expiryDay
    ? Math.round((Date.parse(`${expiryDay}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)
    : null;
  const soon = daysLeft != null && !expired && daysLeft <= 30;

  return (
    <section className="card p-6">
      <h2 className="mb-1 text-lg font-semibold">Signatur-Zertifikat (.p12)</h2>
      <p className="mb-4 text-sm text-slate-500">
        Für das digitale Signieren von PDFs im integrierten Viewer. Datei und
        Passwort werden verschlüsselt gespeichert — einmal hinzufügen genügt.
        Empfehlung: ein eigenes Signatur-Zertifikat, kein anderweitig genutztes.
      </p>

      {cert ? (
        <div className="mb-4 rounded-md border border-slate-200 bg-slate-50 p-3 text-sm">
          <p>
            <span className="text-slate-500">Inhaber:</span>{" "}
            <span className="font-medium">{cert.subject ?? "—"}</span>
          </p>
          <p>
            <span className="text-slate-500">Gültig bis:</span>{" "}
            <span className={expired ? "font-medium text-red-600" : ""}>
              {fmtDate(cert.notAfter)}
            </span>
            {expired && (
              <span className="ml-2 text-red-600">— abgelaufen</span>
            )}
            {soon && (
              <span className="ml-2 text-amber-600">— läuft bald ab</span>
            )}
          </p>
          <p className="text-slate-500">
            Hinzugefügt: {fmtDate(cert.uploadedAt)}
          </p>
          <div className="mt-3"><ConfirmButton action={removeCertificateAction} className="btn-danger-outline btn-sm" label="Zertifikat entfernen" title="Zertifikat entfernen" message="Die gespeicherte Datei wird entfernt. Bereits signierte Dokumente bleiben unverändert." confirmLabel="Entfernen" confirmClassName="btn-danger" requireTyped="ENTFERNEN"/></div>
        </div>
      ) : (
        <p className="mb-4 text-sm text-slate-500">
          Noch kein Zertifikat hinterlegt — ohne Zertifikat ist das Signieren
          deaktiviert.
        </p>
      )}

      <form ref={formRef} action={action} className="space-y-3">
        <FileInput
          name="file"
          accept=".p12,.pfx,application/x-pkcs12"
          label={cert ? "Neue .p12 wählen" : ".p12 wählen"}
        />
        <div>
          <label className="block"><span className="label">Zertifikat-Passwort</span>
          <input
            type="password"
            name="passphrase"
            autoComplete="off"
            className="input max-w-xs"
            placeholder="Passwort der .p12 (leer lassen, falls keines)"
          /></label>
        </div>
        <SubmitButton className="btn-primary">
          {cert ? "Zertifikat ersetzen" : "Zertifikat hinzufügen"}
        </SubmitButton>
        {state.error && <p role="alert" className="text-sm text-red-600">{state.error}</p>}
        {state.success && (
          <p className="text-sm text-green-600">{state.success}</p>
        )}
      </form>
    </section>
  );
}
