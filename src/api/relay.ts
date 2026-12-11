/**
 * Anbindung an den zentralen File-Relay (relay.bay-ram.de).
 *
 * Dateien laufen nicht mehr als Base64 durch den Chat, sondern als
 * kurzlebige Links:
 *  - relayAblegen() legt eine Datei im Relay ab und liefert den Link.
 *  - urlAbholen() holt eine Datei von einer URL (z. B. einem Relay-Link
 *    eines anderen MCP) mit SSRF-Schutz und Größenlimit.
 *
 * Vertrag: siehe README des file-relay, Abschnitt „Vertrag für die MCP-Server“.
 *
 * Umgebungsvariablen (werden bei jedem Aufruf gelesen):
 *  - RELAY_INTERN_URL   (Standard http://file-relay:8000)
 *  - RELAY_INTERN_TOKEN (bzw. RELAY_INTERN_TOKEN_FILE, das env-secrets.sh lädt)
 *  - RELAY_PUBLIC_HOST  (Standard relay.bay-ram.de)
 */
import * as dns from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";

export const RELAY_QUELLE = "paperless-mcp";
export const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 120_000;

export interface RelayAblage {
  upload_id: string;
  download_url: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  expires_in_seconds: number;
  max_downloads: number;
}

export interface RelayOptionen {
  /** 1–3, Standard des Relays wenn nicht gesetzt */
  maxDownloads?: number;
  /** Gültigkeit in Sekunden, Standard des Relays wenn nicht gesetzt */
  ttl?: number;
}

export interface AbgeholteDatei {
  data: Buffer;
  filename: string;
  contentType: string | null;
  size: number;
}

function relayInternUrl(): string {
  return (process.env.RELAY_INTERN_URL || "http://file-relay:8000").replace(/\/+$/, "");
}

function relayPublicHost(): string {
  return (process.env.RELAY_PUBLIC_HOST || "relay.bay-ram.de").toLowerCase();
}

/** Hinweis, wie man einen Relay-Link weitergibt (für Tool-Antworten). */
export const RELAY_LINK_HINWEIS =
  "Den Link dem Nutzer als klickbaren Link zeigen oder als `url` an ein anderes Tool " +
  "(z. B. Drucken, Nextcloud-Upload, post_document) weitergeben. Nicht selbst abrufen: " +
  "jeder Abruf zählt gegen max_downloads, und der Link verfällt nach expires_in_seconds.";

/**
 * Legt eine Datei im File-Relay ab und gibt dessen JSON-Antwort zurück.
 */
export async function relayAblegen(
  data: Buffer | Uint8Array,
  filename: string,
  contentType?: string | null,
  optionen: RelayOptionen = {}
): Promise<RelayAblage> {
  const token = process.env.RELAY_INTERN_TOKEN;
  if (!token) {
    throw new Error(
      "Datei-Links sind nicht eingerichtet: RELAY_INTERN_TOKEN fehlt " +
        "(im Container über RELAY_INTERN_TOKEN_FILE=/run/secrets/... setzen). " +
        "Ersatzweise download_document mit as_base64=true verwenden."
    );
  }

  const query = new URLSearchParams({ filename, quelle: RELAY_QUELLE });
  if (optionen.maxDownloads !== undefined) {
    query.set("max_downloads", String(optionen.maxDownloads));
  }
  if (optionen.ttl !== undefined) query.set("ttl", String(optionen.ttl));

  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (contentType) headers["Content-Type"] = contentType;

  const url = `${relayInternUrl()}/intern/ablegen?${query.toString()}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: data instanceof Buffer ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : data,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`File-Relay unter ${relayInternUrl()} nicht erreichbar: ${msg}`);
  }

  const text = await response.text();
  if (response.status !== 201 && response.status !== 200) {
    const gruende: Record<number, string> = {
      401: "Token für den File-Relay ist falsch (RELAY_INTERN_TOKEN prüfen)",
      413: "Datei ist für den File-Relay zu groß",
      415: "Dateityp wird vom File-Relay nicht angenommen",
      503: "File-Relay ist voll, bitte später erneut versuchen",
    };
    const grund = gruende[response.status] ?? `File-Relay antwortet mit HTTP ${response.status}`;
    throw new Error(`${grund}${text ? `: ${text.slice(0, 300)}` : ""}`);
  }
  try {
    return JSON.parse(text) as RelayAblage;
  } catch {
    throw new Error(`File-Relay lieferte keine gültige JSON-Antwort: ${text.slice(0, 300)}`);
  }
}

// ---------------------------------------------------------------------------
// URL abholen
// ---------------------------------------------------------------------------

const gesperrt = new net.BlockList();
for (const [netz, praefix] of [
  ["0.0.0.0", 8], // "dieses" Netz
  ["10.0.0.0", 8], // privat
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // Loopback
  ["169.254.0.0", 16], // Link-Local
  ["172.16.0.0", 12], // privat
  ["192.0.0.0", 24], // IETF
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.168.0.0", 16], // privat
  ["198.18.0.0", 15], // Benchmark
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // Multicast
  ["240.0.0.0", 4], // reserviert + Broadcast
] as const) {
  gesperrt.addSubnet(netz, praefix, "ipv4");
}
for (const [netz, praefix] of [
  ["::", 128], // unspezifiziert
  ["::1", 128], // Loopback
  ["64:ff9b::", 96], // NAT64 (bettet IPv4 ein)
  ["100::", 64], // Discard
  ["2001:db8::", 32], // Dokumentation
  ["fc00::", 7], // ULA
  ["fe80::", 10], // Link-Local
  ["fec0::", 10], // Site-Local (veraltet)
  ["ff00::", 8], // Multicast
] as const) {
  gesperrt.addSubnet(netz, praefix, "ipv6");
}

/** true, wenn die Adresse privat, Loopback, Link-Local, ULA o. Ä. ist. */
export function istInterneAdresse(adresse: string): boolean {
  let addr = adresse.replace(/^\[|\]$/g, "");
  // IPv4-mapped IPv6 (::ffff:10.0.0.1 bzw. ::ffff:a00:1) als IPv4 prüfen
  const mapped = /^::ffff:(.+)$/i.exec(addr);
  if (mapped) {
    const rest = mapped[1];
    if (net.isIPv4(rest)) {
      addr = rest;
    } else {
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
      if (hex) {
        const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16);
        addr = [24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".");
      }
    }
  }
  const typ = net.isIP(addr);
  if (typ === 4) return gesperrt.check(addr, "ipv4");
  if (typ === 6) return gesperrt.check(addr, "ipv6");
  return true; // keine gültige IP → sicherheitshalber ablehnen
}

/** DNS-Lookup, der interne Adressen ablehnt (gegen SSRF und DNS-Rebinding). */
export const sichererLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, adressen) => {
    if (err) return (callback as any)(err);
    const liste = adressen as dns.LookupAddress[];
    const intern = liste.find((a) => istInterneAdresse(a.address));
    if (intern || liste.length === 0) {
      const fehler = new Error(
        `Host ${hostname} löst auf eine interne Adresse auf (${intern?.address ?? "keine"}) – abgelehnt`
      ) as NodeJS.ErrnoException;
      fehler.code = "ERR_SSRF_BLOCKED";
      return (callback as any)(fehler);
    }
    if ((options as dns.LookupOptions)?.all) return (callback as any)(null, liste);
    return (callback as any)(null, liste[0].address, liste[0].family);
  });
};

/** Dateiname aus Content-Disposition (filename* vor filename). */
export function dateinameAusContentDisposition(cd: string | null | undefined): string | null {
  if (!cd) return null;
  const stern = /filename\*\s*=\s*([^;]+)/i.exec(cd);
  if (stern) {
    let wert = stern[1].trim().replace(/^"(.*)"$/, "$1");
    const m = /^([\w!#$%&+^`{}~-]*)'[^']*'(.*)$/.exec(wert);
    if (m) wert = m[2];
    try {
      const name = bereinigen(decodeURIComponent(wert));
      if (name) return name;
    } catch {
      /* fällt auf filename= zurück */
    }
  }
  const einfach = /(?:^|;)\s*filename\s*=\s*("((?:[^"\\]|\\.)*)"|[^;]*)/i.exec(cd);
  if (einfach) {
    const wert = einfach[2] !== undefined ? einfach[2].replace(/\\(.)/g, "$1") : einfach[1].trim();
    const name = bereinigen(wert);
    if (name) return name;
  }
  return null;
}

function bereinigen(name: string): string {
  // Nur den Basisnamen, keine Pfadteile, keine Steuerzeichen
  const basis = name.split(/[/\\]/).pop() ?? "";
  return basis.replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

function dateinameAusPfad(url: URL): string | null {
  const segment = url.pathname.split("/").filter(Boolean).pop();
  if (!segment) return null;
  try {
    return bereinigen(decodeURIComponent(segment)) || null;
  } catch {
    return bereinigen(segment) || null;
  }
}

/**
 * Prüft die URL nach den Relay-Regeln und gibt das tatsächliche Ziel zurück.
 * Relay-Links werden intern über RELAY_INTERN_URL geholt.
 */
export function zielBestimmen(roh: string): { ziel: URL; extern: boolean } {
  let url: URL;
  try {
    url = new URL(roh);
  } catch {
    throw new Error(`Ungültige URL: ${roh}`);
  }
  if (url.username || url.password) {
    throw new Error("URLs mit Zugangsdaten werden nicht abgeholt");
  }
  if (url.hostname.toLowerCase() === relayPublicHost()) {
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error(`Nicht unterstütztes Protokoll: ${url.protocol}`);
    }
    const ziel = new URL(relayInternUrl() + url.pathname + url.search);
    return { ziel, extern: false };
  }
  if (url.protocol !== "https:") {
    throw new Error(`Nur https-URLs werden abgeholt (erhalten: ${url.protocol}//${url.host})`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && istInterneAdresse(host)) {
    throw new Error(`Interne Adresse ${host} wird nicht abgeholt`);
  }
  if (host.toLowerCase() === "localhost" || host.toLowerCase().endsWith(".localhost")) {
    throw new Error(`Interner Host ${host} wird nicht abgeholt`);
  }
  return { ziel: url, extern: true };
}

/**
 * Holt eine Datei von einer URL.
 *  - nur https; Ausnahme: Host == RELAY_PUBLIC_HOST → http über RELAY_INTERN_URL
 *  - keine privaten/internen Adressen (auch nicht nach DNS-Auflösung/Redirect)
 *  - Größenlimit wird beim Streamen geprüft
 */
export async function urlAbholen(
  url: string,
  maxBytes: number = DEFAULT_MAX_BYTES
): Promise<AbgeholteDatei> {
  let aktuell = url;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const { ziel, extern } = zielBestimmen(aktuell);
    const antwort = await anfragen(ziel, extern, maxBytes);
    if ("weiter" in antwort) {
      aktuell = new URL(antwort.weiter, ziel).toString();
      continue;
    }
    const filename =
      dateinameAusContentDisposition(antwort.contentDisposition) ??
      dateinameAusPfad(new URL(aktuell)) ??
      "download";
    return {
      data: antwort.data,
      filename,
      contentType: antwort.contentType,
      size: antwort.data.byteLength,
    };
  }
  throw new Error(`Zu viele Weiterleitungen beim Abholen von ${url}`);
}

type Antwort =
  | { weiter: string }
  | { data: Buffer; contentType: string | null; contentDisposition: string | null };

function anfragen(ziel: URL, extern: boolean, maxBytes: number): Promise<Antwort> {
  return new Promise((resolve, reject) => {
    const modul = ziel.protocol === "https:" ? https : http;
    const req = modul.request(
      ziel,
      {
        method: "GET",
        // Für externe Hosts jede aufgelöste Adresse prüfen; die geprüfte
        // Adresse wird auch für die Verbindung verwendet.
        ...(extern ? { lookup: sichererLookup } : {}),
        timeout: TIMEOUT_MS,
        headers: { "User-Agent": "paperless-mcp", Accept: "*/*" },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          return resolve({ weiter: res.headers.location });
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return reject(new Error(`Abholen fehlgeschlagen: HTTP ${status} von ${ziel.host}`));
        }
        const laenge = Number(res.headers["content-length"]);
        if (Number.isFinite(laenge) && laenge > maxBytes) {
          res.destroy();
          return reject(zuGross(maxBytes));
        }
        const teile: Buffer[] = [];
        let summe = 0;
        res.on("data", (chunk: Buffer) => {
          summe += chunk.length;
          if (summe > maxBytes) {
            res.destroy();
            req.destroy();
            return reject(zuGross(maxBytes));
          }
          teile.push(chunk);
        });
        res.on("end", () => {
          const ct = res.headers["content-type"];
          const cd = res.headers["content-disposition"];
          resolve({
            data: Buffer.concat(teile),
            contentType: ct ? ct.split(";")[0].trim() : null,
            contentDisposition: cd ?? null,
          });
        });
        res.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Zeitüberschreitung beim Abholen von ${ziel.host}`)));
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ERR_SSRF_BLOCKED") return reject(new Error(err.message));
      reject(new Error(`Abholen von ${ziel.host} fehlgeschlagen: ${err.message}`));
    });
    req.end();
  });
}

function zuGross(maxBytes: number): Error {
  return new Error(
    `Datei ist größer als ${Math.round(maxBytes / 1024 / 1024)} MB – Abholen abgebrochen`
  );
}
