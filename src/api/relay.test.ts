import assert from "node:assert/strict";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import {
  dateinameAusContentDisposition,
  istInterneAdresse,
  relayAblegen,
  sichererLookup,
  urlAbholen,
} from "./relay";

// Lokaler Fake-Server: spielt sowohl den File-Relay (/intern/ablegen, /f/...)
// als auch beliebige Download-Endpunkte.
interface Aufruf {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
let aufrufe: Aufruf[] = [];
let server: http.Server;
let basis: string;

before(async () => {
  server = http.createServer((req, res) => {
    const teile: Buffer[] = [];
    req.on("data", (c) => teile.push(c));
    req.on("end", () => {
      const body = Buffer.concat(teile);
      aufrufe.push({ method: req.method, url: req.url, headers: req.headers, body });
      const url = new URL(req.url ?? "/", "http://x");

      if (url.pathname === "/intern/ablegen") {
        if (req.headers.authorization !== "Bearer geheim") {
          res.writeHead(401).end("token falsch");
          return;
        }
        if (url.searchParams.get("filename") === "riesig.pdf") {
          res.writeHead(413).end("zu groß");
          return;
        }
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            upload_id: "u1",
            download_url: "https://relay.test/f/tok123",
            filename: url.searchParams.get("filename"),
            mime_type: req.headers["content-type"] ?? "application/octet-stream",
            size_bytes: body.length,
            sha256: "x",
            expires_in_seconds: 3600,
            max_downloads: Number(url.searchParams.get("max_downloads") ?? 1),
          })
        );
        return;
      }
      if (url.pathname === "/f/tok123") {
        res.writeHead(200, {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="falsch.pdf"; filename*=UTF-8''Rechnung%20M%C3%A4rz.pdf`,
        });
        res.end("%PDF-1.4 inhalt");
        return;
      }
      if (url.pathname.startsWith("/ohne-cd/")) {
        res.writeHead(200, { "Content-Type": "application/pdf" });
        res.end("abc");
        return;
      }
      if (url.pathname === "/gross-mit-laenge") {
        res.writeHead(200, { "Content-Length": String(5000) });
        res.end(Buffer.alloc(5000));
        return;
      }
      if (url.pathname === "/gross-gestreamt") {
        res.writeHead(200); // chunked, ohne Content-Length
        let n = 0;
        const timer = setInterval(() => {
          if (n++ >= 10 || res.destroyed) {
            clearInterval(timer);
            res.end();
            return;
          }
          res.write(Buffer.alloc(1000));
        }, 1);
        return;
      }
      if (url.pathname === "/umleitung-intern") {
        res.writeHead(302, { Location: "http://127.0.0.1:1/geheim" });
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  basis = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

beforeEach(() => {
  aufrufe = [];
  process.env.RELAY_INTERN_URL = basis;
  process.env.RELAY_PUBLIC_HOST = "relay.test";
  process.env.RELAY_INTERN_TOKEN = "geheim";
});

// --- relayAblegen -----------------------------------------------------------

test("relayAblegen legt die Datei mit quelle=paperless-mcp ab", async () => {
  const out = await relayAblegen(Buffer.from("%PDF-1.4 x"), "Brief Ä.pdf", "application/pdf", {
    maxDownloads: 2,
  });
  assert.equal(out.download_url, "https://relay.test/f/tok123");
  assert.equal(out.size_bytes, 10);
  assert.equal(out.max_downloads, 2);
  const a = aufrufe[0];
  assert.equal(a.method, "POST");
  const q = new URL(a.url!, "http://x").searchParams;
  assert.equal(q.get("quelle"), "paperless-mcp");
  assert.equal(q.get("filename"), "Brief Ä.pdf");
  assert.equal(q.get("max_downloads"), "2");
  assert.equal(a.headers.authorization, "Bearer geheim");
  assert.equal(a.headers["content-type"], "application/pdf");
  assert.equal(a.body.toString(), "%PDF-1.4 x");
});

test("relayAblegen ohne Token meldet das verständlich", async () => {
  delete process.env.RELAY_INTERN_TOKEN;
  await assert.rejects(relayAblegen(Buffer.from("x"), "a.pdf"), /RELAY_INTERN_TOKEN fehlt/);
  assert.equal(aufrufe.length, 0);
});

test("relayAblegen übersetzt 401 und 413", async () => {
  process.env.RELAY_INTERN_TOKEN = "falsch";
  await assert.rejects(relayAblegen(Buffer.from("x"), "a.pdf"), /Token .* falsch/);
  process.env.RELAY_INTERN_TOKEN = "geheim";
  await assert.rejects(relayAblegen(Buffer.from("x"), "riesig.pdf"), /zu groß/);
});

// --- urlAbholen: Relay-Host ------------------------------------------------

test("urlAbholen holt Relay-Links intern über RELAY_INTERN_URL (Pfad + Query)", async () => {
  const out = await urlAbholen("https://relay.test/f/tok123?dl=1");
  assert.equal(aufrufe[0].url, "/f/tok123?dl=1");
  assert.equal(out.data.toString(), "%PDF-1.4 inhalt");
  assert.equal(out.contentType, "application/pdf");
  // filename* hat Vorrang vor filename
  assert.equal(out.filename, "Rechnung März.pdf");
});

test("urlAbholen nimmt ohne Content-Disposition das letzte Pfadsegment", async () => {
  const out = await urlAbholen("https://RELAY.test/ohne-cd/Kontoauszug%2012.pdf");
  assert.equal(out.filename, "Kontoauszug 12.pdf");
});

// --- urlAbholen: Größenlimit -----------------------------------------------

test("urlAbholen bricht bei zu großem Content-Length ab", async () => {
  await assert.rejects(urlAbholen("https://relay.test/gross-mit-laenge", 1000), /größer als/);
});

test("urlAbholen bricht beim Streamen über dem Limit ab", async () => {
  await assert.rejects(urlAbholen("https://relay.test/gross-gestreamt", 4500), /größer als/);
  const out = await urlAbholen("https://relay.test/gross-gestreamt", 20_000);
  assert.equal(out.size, 10_000);
});

// --- urlAbholen: SSRF ------------------------------------------------------

test("urlAbholen lehnt http und interne Adressen ab", async () => {
  await assert.rejects(urlAbholen("http://example.com/a.pdf"), /Nur https/);
  await assert.rejects(urlAbholen("ftp://example.com/a.pdf"), /Nur https/);
  await assert.rejects(urlAbholen(`https://127.0.0.1:1/a.pdf`), /Interne Adresse/);
  await assert.rejects(urlAbholen("https://10.1.2.3/a.pdf"), /Interne Adresse/);
  await assert.rejects(urlAbholen("https://192.168.1.10/a.pdf"), /Interne Adresse/);
  await assert.rejects(urlAbholen("https://169.254.169.254/latest"), /Interne Adresse/);
  await assert.rejects(urlAbholen("https://[::1]/a.pdf"), /Interne Adresse/);
  await assert.rejects(urlAbholen("https://[fd00::1]/a.pdf"), /Interne Adresse/);
  await assert.rejects(urlAbholen("https://[::ffff:127.0.0.1]/a.pdf"), /Interne Adresse/);
  await assert.rejects(urlAbholen("https://localhost/a.pdf"), /Interner Host/);
  await assert.rejects(urlAbholen("https://user:pw@example.com/a.pdf"), /Zugangsdaten/);
});

test("urlAbholen folgt keiner Weiterleitung auf interne http-Ziele", async () => {
  await assert.rejects(urlAbholen("https://relay.test/umleitung-intern"), /Nur https/);
});

test("DNS-Lookup lehnt Namen ab, die auf interne Adressen zeigen", async () => {
  const err = await new Promise<NodeJS.ErrnoException | null>((resolve) =>
    sichererLookup("localhost", {}, (e) => resolve(e))
  );
  assert.ok(err);
  assert.equal(err!.code, "ERR_SSRF_BLOCKED");
});

test("istInterneAdresse erkennt private, Loopback, Link-Local und ULA", () => {
  for (const a of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.5.4",
    "192.168.0.1",
    "169.254.1.1",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "fe80::1",
    "fd12:3456::1",
    "::ffff:192.168.1.1",
    "::ffff:a00:1",
  ]) {
    assert.equal(istInterneAdresse(a), true, a);
  }
  for (const a of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "2a00:1450:4001::200e", "::ffff:8.8.8.8"]) {
    assert.equal(istInterneAdresse(a), false, a);
  }
});

test("dateinameAusContentDisposition", () => {
  assert.equal(dateinameAusContentDisposition(`attachment; filename="a b.pdf"`), "a b.pdf");
  assert.equal(dateinameAusContentDisposition(`attachment; filename=plain.pdf`), "plain.pdf");
  assert.equal(
    dateinameAusContentDisposition(`attachment; filename="x.pdf"; filename*=utf-8''%C3%9C.pdf`),
    "Ü.pdf"
  );
  assert.equal(dateinameAusContentDisposition(`attachment; filename="../../etc/passwd"`), "passwd");
  assert.equal(dateinameAusContentDisposition("inline"), null);
  assert.equal(dateinameAusContentDisposition(undefined), null);
});
