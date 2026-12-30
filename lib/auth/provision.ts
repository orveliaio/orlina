// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { and, eq, isNull, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { env } from "@/lib/env";
import { fetchPicture, type Claims } from "@/lib/oidc";
import { deleteAvatarFile, processAndSaveAvatar } from "@/lib/avatar";

type Result =
  | { ok: true; userId: number; sessionVersion: number }
  | { ok: false; error: string };

/**
 * Just-in-time-Provisioning: SSO-Identität auf lokales Konto abbilden.
 * Verknüpfung zuerst per stabiler `sub`, sonst per Benutzername (Bestandskonten),
 * sonst neu anlegen. Name & Profilbild werden aus den Claims synchronisiert.
 * `fullProfile`: Die Claims stammen vom UserInfo-Endpoint. Nur dann bedeutet ein fehlendes Bild, dass
 * es im SSO entfernt wurde; im ID-Token lassen es viele Provider einfach weg.
 */
export async function provisionUser(claims: Claims, { fullProfile = false } = {}): Promise<Result> {
  const sub = claims.sub;
  const username = (claims.preferred_username || "").trim() || sub;
  const name = (claims.name || "").trim() || username;
  const email = (claims.email || "").trim() || null;

  // 1) per sub
  let [user] = await db.select().from(users).where(eq(users.sub, sub)).limit(1);

  // 2) per Benutzername verknüpfen (Bestandskonto adoptieren)
  if (!user) {
    const [byName] = await db
      .select()
      .from(users)
      .where(eq(users.username, username))
      .limit(1);
    if (byName) {
      if (byName.sub && byName.sub !== sub) {
        // Bestandskonto gehört bereits zu einer ANDEREN SSO-Identität →
        // keine Übernahme (Defense-in-Depth gegen Username-Wiederverwendung).
        return { ok: false, error: "username_conflict" };
      }
      // Atomar adoptieren: nur, wenn sub noch NULL ist (oder bereits unser sub).
      // So kann ein paralleler Callback mit ANDEREM sub das adoptierte sub nicht
      // überschreiben (Compare-and-Swap statt „prüfen, dann per ID schreiben").
      [user] = await db
        .update(users)
        .set({ sub })
        .where(
          and(eq(users.id, byName.id), or(isNull(users.sub), eq(users.sub, sub))),
        )
        .returning();
      // Rennen verloren (anderer Callback hat zuerst adoptiert) → frisch lesen
      // und gegen ein fremdes sub absichern.
      if (!user) {
        [user] = await db
          .select()
          .from(users)
          .where(eq(users.id, byName.id))
          .limit(1);
        if (user?.sub && user.sub !== sub) {
          return { ok: false, error: "username_conflict" };
        }
      }
    }
  }

  // Das Systemkonto (Eigentümer der Haushaltsjahre) meldet sich nie an.
  if (user?.isSystem) return { ok: false, error: "username_conflict" };

  // 3) neu anlegen
  if (!user) {
    const role = username === env.ADMIN_USER ? "admin" : "user";
    [user] = await db
      .insert(users)
      .values({ username, sub, name, email, role, isActive: true })
      .onConflictDoNothing()
      .returning();
    // Parallel-Login (z.B. zwei Tabs gleichzeitig): ein zeitgleicher Request hat
    // das Konto bereits angelegt → die Unique-Constraint (sub/username) greift,
    // onConflictDoNothing liefert nichts zurück. Dann erneut lesen statt mit
    // einem 500 zu scheitern.
    if (!user) {
      [user] = await db.select().from(users).where(eq(users.sub, sub)).limit(1);
    }
    if (!user) {
      const [byName] = await db
        .select()
        .from(users)
        .where(eq(users.username, username))
        .limit(1);
      if (byName) {
        if (byName.isSystem || (byName.sub && byName.sub !== sub)) {
          return { ok: false, error: "username_conflict" };
        }
        [user] = await db
          .update(users)
          .set({ sub })
          .where(and(eq(users.id, byName.id), or(isNull(users.sub), eq(users.sub, sub))))
          .returning();
        if (!user) {
          [user] = await db.select().from(users).where(eq(users.id, byName.id)).limit(1);
          if (user?.isSystem || (user?.sub && user.sub !== sub)) {
            return { ok: false, error: "username_conflict" };
          }
        }
      }
    }
    if (!user) return { ok: false, error: "provision_failed" };
  }

  if (user.isSystem || user.sub !== sub) return { ok: false, error: "username_conflict" };

  // App-seitiger Kill-Switch
  if (!user.isActive) return { ok: false, error: "inactive" };

  const patch: Partial<typeof users.$inferInsert> = {};
  if (name !== user.name) patch.name = name;
  if (email && email !== user.email) patch.email = email;
  // Admin-Beförderung NUR bei Erst-Anlage (oben beim Insert) — NICHT bei jedem
  // Login. Sonst wäre ein bewusstes Herabstufen des ADMIN_USER wirkungslos
  // (Spec: „wird beim ERSTEN Login automatisch Admin").

  // Profilbild aus dem SSO übernehmen (Datei-I/O vor DB-Update; alte Datei erst nach Commit entfernen).
  let newAvatarPath: string | null = null;
  let clearAvatar = false;
  if (claims.picture) {
    const buf = await fetchPicture(claims.picture);
    if (buf) {
      try {
        newAvatarPath = await processAndSaveAvatar(user.id, buf);
        patch.avatarPath = newAvatarPath;
      } catch {
        /* Bildverarbeitung fehlgeschlagen — ignorieren */
      }
    }
  } else if (fullProfile && user.avatarPath) {
    clearAvatar = true;
    patch.avatarPath = null;
  }

  if (Object.keys(patch).length) {
    let supersededAvatar: string | null = null;
    try {
      await db.transaction(async (tx) => {
        if (newAvatarPath || clearAvatar) {
          const [locked] = await tx
            .select({ avatarPath: users.avatarPath })
            .from(users)
            .where(eq(users.id, user.id))
            .for("update");
          supersededAvatar = locked?.avatarPath ?? null;
        }
        await tx.update(users).set(patch).where(eq(users.id, user.id));
      });
    } catch (err) {
      if (newAvatarPath) await deleteAvatarFile(newAvatarPath).catch(() => {});
      throw err;
    }
    if (supersededAvatar && supersededAvatar !== newAvatarPath) {
      await deleteAvatarFile(supersededAvatar).catch(() => {});
    }
  }
  return { ok: true, userId: user.id, sessionVersion: user.sessionVersion };
}
