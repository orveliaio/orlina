// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * SSRF-Schutz: erlaubt nur http(s) auf öffentlich erreichbare Hosts.
 * Blockt Loopback, private/Link-Local/CGNAT-Bereiche (inkl. Cloud-Metadata
 * 169.254.169.254), einlabelige Hostnamen (Docker-Service-Namen) sowie
 * IPv4-mapped IPv6 (z. B. ::ffff:127.0.0.1) und nicht-globale IPv6.
 *
 * `isPublicHost` prüft Hostnamen UND aufgelöste IPs und wird daher auch im
 * verbindungszeitlichen DNS-Lookup des Nextcloud-Clients wiederverwendet
 * (dort wird die IP zusätzlich gepinnt → echter Anti-Rebinding-Schutz).
 */

/** Parst eine IPv6-Adresse (inkl. `::` und eingebetteter IPv4) in 8 × 16-Bit-Gruppen. */
function parseIpv6(raw: string): number[] | null {
  if (!raw || raw.includes("%")) return null;
  let addr = raw;
  // Eingebettete punktierte IPv4 am Ende (z. B. ::ffff:127.0.0.1 oder 0:0:0:0:0:ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(":");
  const tail = lastColon >= 0 ? addr.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const pieces = part.split(":");
    const nums: number[] = [];
    for (const p of pieces) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      nums.push(parseInt(p, 16));
    }
    return nums;
  };
  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = [m[1], m[2], m[3], m[4]];
  // Führende Nullen (z. B. oktales 012.0.0.1 = 10.0.0.1) hier abweisen, damit sie in die WHATWG-Normalisierung laufen.
  if (parts.some((p) => p.length > 1 && p.startsWith("0"))) return null;
  const nums = parts.map(Number) as [number, number, number, number];
  if (nums.some((n) => n > 255)) return null;
  return nums;
}

function isPublicIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0 || a === 127) return false; // this-network / loopback
  if (a === 10) return false; // privat (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64/10
  if (a === 169 && b === 254) return false; // link-local / Metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // privat (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return false; // IETF protocol assignments 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return false; // TEST-NET-1 192.0.2.0/24
  if (a === 192 && b === 168) return false; // privat (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return false; // Benchmarking 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3 203.0.113.0/24
  if (a >= 224) return false; // multicast / reserviert / broadcast
  return true;
}

/** true = öffentlicher Host/IP; false = intern/privat/reserviert/einlabelig. */
export function isPublicHost(rawHost: string): boolean {
  // URL.hostname liefert IPv6 in Klammern ("[::1]"); FQDN-Punkt am Ende strippen,
  // damit "localhost." oder "db." den Check nicht umgehen.
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host || /[\s\u0000-\u001f\u007f]/.test(host)) return false;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) return false;

  if (host.includes(":")) {
    const groups = parseIpv6(host);
    if (!groups) return false;
    // IPv4-mapped IPv6 (::ffff:a.b.c.d) auf eingebettete IPv4 prüfen.
    const isMappedV4 =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff;
    if (isMappedV4) {
      return isPublicIpv4Octets([
        (groups[6] >> 8) & 255,
        groups[6] & 255,
        (groups[7] >> 8) & 255,
        groups[7] & 255,
      ]);
    }
    // Nur echtes Global-Unicast-IPv6 (2000::/3, d. h. erstes Hextet 0x2000..0x3fff) zulassen.
    if ((groups[0] & 0xe000) !== 0x2000) return false;
    // Spezielle / getunnelte Bereiche innerhalb 2000::/3 sperren:
    if (groups[0] === 0x2002) return false; // 6to4 (kann interne IPv4 einbetten)
    if (groups[0] === 0x2001 && groups[1] === 0x0000) return false; // Teredo
    if (groups[0] === 0x2001 && groups[1] === 0x0002 && groups[2] === 0x0000) return false; // Benchmarking
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false; // Dokumentation
    if (groups[0] === 0x3fff && (groups[1] & 0xf000) === 0x0000) return false; // Dokumentation RFC 9637
    return true;
  }

  // Einlabelige Hostnamen (Docker-Service-Namen „db", „sso", „app") blocken.
  if (!host.includes(".")) return false;

  const octets = parseIpv4Octets(host);
  if (octets) return isPublicIpv4Octets(octets);

  // Nicht-kanonische numerische IPv4-Formen (z. B. 0x7f.0.0.1, 010.0.0.1, 0177.0.0.1, 127.1)
  // pauschal ablehnen: Unterschiedliche Resolver (WHATWG, libc, musl) interpretieren
  // führende Nullen unterschiedlich (Oktal vs. Dezimal), und TLDs sind nie rein numerisch.
  if (host.split(".").every((label) => /^(?:0x[0-9a-f]+|\d+)$/i.test(label))) {
    return false;
  }

  return true;
}

/** Validiert eine komplette URL (Schema + Host). Kein DNS-Lookup. */
export function isSafeExternalUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  return isPublicHost(u.hostname);
}

/**
 * Darf ein gespeichertes Passwort ohne neue Eingabe weiterverwendet werden? Nur für denselben
 * Server: Sonst ließe es sich mit einer geänderten Adresse an einen fremden Host schicken.
 */
export function sameOrigin(next: string | null, stored: string | null | undefined): boolean {
  if (!next || !stored) return !next;
  try { return new URL(next).origin === new URL(stored).origin; } catch { return false; }
}

/** Lehnt Steuerzeichen, Query/Fragment, Backslashes und Pfadtraversierung (. / ..) in WebDAV-Ordnern ab. */
export function isSafeNextcloudFolder(folder: string): boolean {
  const f = folder.trim();
  if (!f || /[\u0000-\u001f\u007f\\?#]/.test(f)) return false;
  return !f.split("/").some((segment) => segment === "." || segment === "..");
}
