import assert from "node:assert/strict";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { registerDocumentTools } from "./documents";
import { createPaperlessApiMock } from "../test/mocks/paperlessApi";

// Fake-Relay für die Tool-Tests
let server: http.Server;
let abgelegt: { url?: string; body: Buffer }[] = [];

before(async () => {
  server = http.createServer((req, res) => {
    const teile: Buffer[] = [];
    req.on("data", (c) => teile.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/intern/ablegen") {
        abgelegt.push({ url: req.url, body: Buffer.concat(teile) });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            upload_id: "u1",
            download_url: "https://relay.test/f/abc",
            filename: url.searchParams.get("filename"),
            mime_type: req.headers["content-type"],
            size_bytes: Buffer.concat(teile).length,
            sha256: "x",
            expires_in_seconds: 1800,
            max_downloads: Number(url.searchParams.get("max_downloads") ?? 1),
          })
        );
        return;
      }
      if (url.pathname === "/f/upload") {
        res.writeHead(200, {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="Scan 1.pdf"`,
        });
        res.end("%PDF-1.7 scan");
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.RELAY_INTERN_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.RELAY_PUBLIC_HOST = "relay.test";
  process.env.RELAY_INTERN_TOKEN = "geheim";
});

after(() => server.close());
beforeEach(() => {
  abgelegt = [];
});

function setup() {
  const tools: Record<string, (args: any, extra: any) => Promise<any>> = {};
  const server = {
    registerTool: (name: string, _config: unknown, handler: any) => {
      tools[name] = handler;
    },
  };
  const api = createPaperlessApiMock() as any;
  const posted: { document: Buffer; filename: string; metadata: any }[] = [];
  api.downloadDocument = async (id: number, original?: boolean) => ({
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename="doc-${id}${original ? "-orig" : ""}.pdf"`,
    },
    data: new TextEncoder().encode("%PDF-1.4 dokument").buffer,
  });
  api.postDocument = async (document: Buffer, filename: string, metadata: any) => {
    posted.push({ document, filename, metadata });
    return "42";
  };
  registerDocumentTools(server as any, api);
  return { tools, posted };
}

const parse = (r: any) => JSON.parse(r.content[0].text);

test("download_document liefert standardmäßig einen Link", async () => {
  const out = parse(await setup().tools.download_document({ id: 7 }, {}));
  assert.equal(out.download_url, "https://relay.test/f/abc");
  assert.equal(out.filename, "doc-7.pdf");
  assert.equal(out.mime_type, "application/pdf");
  assert.equal(out.size_bytes, 17);
  assert.equal(out.expires_in_seconds, 1800);
  assert.match(out.hinweis, /Link/);
  assert.equal(abgelegt[0].body.toString(), "%PDF-1.4 dokument");
  assert.match(abgelegt[0].url!, /quelle=paperless-mcp/);
});

test("download_document mit as_base64 behält das alte Verhalten", async () => {
  const r = await setup().tools.download_document({ id: 7, as_base64: true }, {});
  assert.equal(r.content[0].type, "resource");
  assert.equal(Buffer.from(r.content[0].resource.blob, "base64").toString(), "%PDF-1.4 dokument");
  assert.equal(r.content[0].resource.uri, "paperless://documents/7/doc-7.pdf");
  assert.equal(abgelegt.length, 0);
});

test("paperless_file_link reicht original und max_downloads durch", async () => {
  const out = parse(
    await setup().tools.paperless_file_link({ id: 9, original: true, max_downloads: 3 }, {})
  );
  assert.equal(out.filename, "doc-9-orig.pdf");
  assert.equal(out.max_downloads, 3);
  assert.match(abgelegt[0].url!, /max_downloads=3/);
});

test("post_document holt die Datei per url", async () => {
  const { tools, posted } = setup();
  const out = parse(await tools.post_document({ url: "https://relay.test/f/upload", title: "T" }, {}));
  assert.deepEqual(out, { id: 42 });
  assert.equal(posted[0].filename, "Scan 1.pdf");
  assert.equal(posted[0].document.toString(), "%PDF-1.7 scan");
  assert.deepEqual(posted[0].metadata, { title: "T" });
});

test("post_document verlangt genau eines von url und file", async () => {
  const { tools, posted } = setup();
  await assert.rejects(tools.post_document({ filename: "a.pdf" }, {}), /exactly one/);
  await assert.rejects(
    tools.post_document({ url: "https://relay.test/f/upload", file: "YQ==", filename: "a" }, {}),
    /exactly one/
  );
  await assert.rejects(tools.post_document({ file: "YQ==" }, {}), /filename/);
  const out = parse(await tools.post_document({ file: "YQ==", filename: "a.txt" }, {}));
  assert.deepEqual(out, { id: 42 });
  assert.equal(posted[0].document.toString(), "a");
});
