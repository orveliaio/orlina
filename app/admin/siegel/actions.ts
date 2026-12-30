// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use server";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { MAX_CERT_PASSPHRASE_LENGTH } from "@/lib/cert";
import { generateSealCertificate, markSealCompromised, SealError, uploadSealCertificate } from "@/lib/seal";

type State = { error?: string; success?: string };
const done = (success: string): State => { revalidatePath("/admin/siegel"); revalidatePath("/antragssiegel"); return { success }; };
const fail = (error: unknown): State => ({ error: error instanceof SealError ? error.message : "Das Siegelzertifikat konnte nicht gespeichert werden." });

/** Siegelzertifikat erzeugen (Tippwort ERZEUGEN). Das bisherige gilt nur noch für alte Anträge. */
export async function generateSealAction(_previous: State, form: FormData): Promise<State> {
  const user = await requireAdmin();
  if (String(form.get("confirmation") ?? "").trim() !== "ERZEUGEN") return { error: "Bitte zur Bestätigung ERZEUGEN eingeben." };
  try { await generateSealCertificate(user, String(form.get("organization") ?? "")); return done("Neues Siegelzertifikat erzeugt und aktiviert."); }
  catch (error) { return fail(error); }
}

export async function uploadSealAction(_previous: State, form: FormData): Promise<State> {
  const user = await requireAdmin();
  const file = form.get("file");
  const passphrase = String(form.get("passphrase") ?? "");
  if (passphrase.length > MAX_CERT_PASSPHRASE_LENGTH) return { error: "Das Passwort ist zu lang." };
  if (!(file instanceof File) || !file.size) return { error: "Bitte eine .p12-Datei auswählen." };
  if (file.size > 1024 * 1024) return { error: "Bitte eine .p12-Datei bis 1 MB hochladen." };
  if (String(form.get("confirmation") ?? "").trim() !== "ERSETZEN") return { error: "Bitte zur Bestätigung ERSETZEN eingeben." };
  try { await uploadSealCertificate(user, Buffer.from(await file.arrayBuffer()), passphrase); return done("Siegelzertifikat hochgeladen und aktiviert."); }
  catch (error) { return fail(error); }
}

export async function compromiseSealAction(id: number, _previous: State, form: FormData): Promise<State> {
  const user = await requireAdmin();
  if (String(form.get("confirmation") ?? "").trim() !== "KOMPROMITTIERT") return { error: "Bitte zur Bestätigung KOMPROMITTIERT eingeben." };
  try { await markSealCompromised(user, id); return done("Zertifikat als kompromittiert markiert."); }
  catch (error) { return fail(error); }
}
