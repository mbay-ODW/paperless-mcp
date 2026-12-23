// The HTTP server must refuse to start without auth and check every configured kind.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";

let nextPort = 46000 + (process.pid % 5000);

function start(extra: Record<string, string>) {
  const port = nextPort++;
  const env: NodeJS.ProcessEnv = { ...process.env, PAPERLESS_URL: "http://127.0.0.1:9", PAPERLESS_API_KEY: "token" };
  for (const k of ["MCP_API_KEY", "ALLOW_NO_AUTH", "OIDC_INTROSPECTION_URL", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_ALLOWED_CLIENT_IDS"]) {
    delete env[k];
  }
  const child = spawn(
    process.execPath,
    ["--require", "ts-node/register", path.join(__dirname, "../index.ts"), "--http", "--port", String(port)],
    { env: { ...env, ...extra }, stdio: ["ignore", "ignore", "pipe"] }
  );
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
  return { port, child, exited, stderr: () => stderr };
}

async function status(port: number, auth?: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (auth !== undefined) headers.Authorization = auth;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
  });
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers, body });
      await res.body?.cancel();
      return res.status;
    } catch (e) {
      if (i >= 300) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

const REFUSED: [string, Record<string, string>][] = [
  ["nothing set", {}],
  ["empty key", { MCP_API_KEY: "" }],
  ["OIDC without secret", { OIDC_INTROSPECTION_URL: "http://127.0.0.1:9/", OIDC_CLIENT_ID: "x" }],
];
for (const [name, extra] of REFUSED) {
  test(`refuses to start: ${name}`, { timeout: 60000 }, async (t) => {
    const s = start(extra);
    t.after(() => s.child.kill());
    assert.notEqual(await s.exited, 0);
    assert.match(s.stderr(), /refusing to start/);
  });
}

test("static key only", async (t) => {
  const s = start({ MCP_API_KEY: "secret" });
  t.after(() => s.child.kill());
  assert.equal(await status(s.port), 401);
  assert.equal(await status(s.port, "Bearer wrong"), 401);
  assert.equal(await status(s.port, "Bearer secret"), 200);
});

test("OIDC only: tokens are introspected, nothing passes unchecked", async (t) => {
  const introspection = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ active: new URLSearchParams(body).get("token") === "good", client_id: "c" }));
    });
  });
  await new Promise<void>((r) => introspection.listen(0, "127.0.0.1", () => r()));
  const s = start({
    OIDC_INTROSPECTION_URL: `http://127.0.0.1:${(introspection.address() as AddressInfo).port}/`,
    OIDC_CLIENT_ID: "c",
    OIDC_CLIENT_SECRET: "s",
  });
  t.after(() => {
    s.child.kill();
    introspection.closeAllConnections();
    introspection.close();
  });
  assert.equal(await status(s.port), 401);
  assert.equal(await status(s.port, "Bearer "), 401);
  assert.equal(await status(s.port, "Bearer bad"), 401);
  assert.equal(await status(s.port, "Bearer good"), 200);
});

// Fake issuer: the token selects the answer; records what it was asked.
async function fakeIssuer() {
  const answers: Record<string, [number, string]> = {
    own: [200, JSON.stringify({ active: true, client_id: "c" })],
    foreign: [200, JSON.stringify({ active: true, client_id: "other" })],
    anonymous: [200, JSON.stringify({ active: true })],
    refresh: [200, JSON.stringify({ active: true, client_id: "c", token_use: "refresh_token" })],
    error: [500, JSON.stringify({ active: true, client_id: "c" })],
    html: [200, "<html>"],
  };
  const seen: URLSearchParams[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const form = new URLSearchParams(body);
      seen.push(form);
      const [code, payload] = answers[form.get("token") ?? ""] ?? [200, JSON.stringify({ active: true, client_id: "c" })];
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(payload);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const env = {
    OIDC_INTROSPECTION_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    OIDC_CLIENT_ID: "c",
    OIDC_CLIENT_SECRET: "s",
  };
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { env, seen, close };
}

test("OIDC: only access tokens of the own client are accepted", async (t) => {
  const issuer = await fakeIssuer();
  const s = start(issuer.env);
  t.after(() => {
    s.child.kill();
    issuer.close();
  });
  assert.equal(await status(s.port), 401);
  assert.equal(await status(s.port, "Bearer own"), 200);
  for (const token of ["foreign", "anonymous", "refresh", "error", "html"]) {
    assert.equal(await status(s.port, `Bearer ${token}`), 401, token);
  }
  assert.equal(issuer.seen[0].get("token_type_hint"), "access_token");
  const asked = issuer.seen.length;
  // The issuer would accept these: they must be rejected before it is asked.
  assert.equal(await status(s.port, "Bearer authelia_rt_x"), 401);
  assert.equal(await status(s.port, "Bearer authelia_ac_x"), 401);
  assert.equal(issuer.seen.length, asked);
});

test("OIDC: OIDC_ALLOWED_CLIENT_IDS replaces the own client", async (t) => {
  const issuer = await fakeIssuer();
  const s = start({ ...issuer.env, OIDC_ALLOWED_CLIENT_IDS: "x, other" });
  t.after(() => {
    s.child.kill();
    issuer.close();
  });
  assert.equal(await status(s.port, "Bearer foreign"), 200);
  assert.equal(await status(s.port, "Bearer own"), 401);
});

test("ALLOW_NO_AUTH=true is the explicit way out", async (t) => {
  const s = start({ ALLOW_NO_AUTH: "true" });
  t.after(() => s.child.kill());
  assert.equal(await status(s.port), 200);
});
