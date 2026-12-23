#!/usr/bin/env node
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  isInitializeRequest,
  isLegacyRequest,
  McpServer,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { randomUUID } from "node:crypto";
import express from "express";
import { parseArgs } from "node:util";
import { PaperlessAPI } from "./api/PaperlessAPI";
import {
  allowedClientIds,
  checkIntrospection,
  looksLikeNonAccessToken,
} from "./oidcGuard";
import { registerCorrespondentTools } from "./tools/correspondents";
import { registerCustomFieldTools } from "./tools/customFields";
import { registerDocumentTools } from "./tools/documents";
import { registerDocumentTypeTools } from "./tools/documentTypes";
import { registerTagTools } from "./tools/tags";
const { version } = require("../package.json") as { version: string };

// ---------------------------------------------------------------------------
// Logging – LOG_LEVEL env var: error|warn|info|debug|trace (default: info)
// ---------------------------------------------------------------------------
const LOG_LEVELS = ["error", "warn", "info", "debug", "trace"] as const;
type LogLevel = (typeof LOG_LEVELS)[number];
const requestedLevel = (process.env.LOG_LEVEL ?? "info").toLowerCase() as LogLevel;
const activeLevelIdx = Math.max(
  0,
  LOG_LEVELS.indexOf(LOG_LEVELS.includes(requestedLevel) ? requestedLevel : "info")
);
function lvlEnabled(l: LogLevel): boolean {
  return LOG_LEVELS.indexOf(l) <= activeLevelIdx;
}
const ts = () => new Date().toISOString();
const log = {
  error: (...a: unknown[]) =>
    lvlEnabled("error") && console.error(`[${ts()}] ERROR`, ...a),
  warn: (...a: unknown[]) =>
    lvlEnabled("warn") && console.warn(`[${ts()}] WARN `, ...a),
  info: (...a: unknown[]) =>
    lvlEnabled("info") && console.log(`[${ts()}] INFO `, ...a),
  debug: (...a: unknown[]) =>
    lvlEnabled("debug") && console.log(`[${ts()}] DEBUG`, ...a),
  trace: (...a: unknown[]) =>
    lvlEnabled("trace") && console.log(`[${ts()}] TRACE`, ...a),
};

const {
  values: { baseUrl, token, http: useHttp, port, publicUrl },
} = parseArgs({
  options: {
    baseUrl: { type: "string" },
    token: { type: "string" },
    http: { type: "boolean", default: false },
    port: { type: "string" },
    publicUrl: { type: "string", default: "" },
  },
  allowPositionals: true,
});

const resolvedBaseUrl = baseUrl || process.env.PAPERLESS_URL;
const resolvedToken = token || process.env.PAPERLESS_API_KEY;
const resolvedPublicUrl =
  publicUrl || process.env.PAPERLESS_PUBLIC_URL || resolvedBaseUrl;
const resolvedPort = port ? parseInt(port, 10) : 3000;

if (!resolvedBaseUrl || !resolvedToken) {
  console.error(
    "Usage: paperless-mcp --baseUrl <url> --token <token> [--http] [--port <port>] [--publicUrl <url>]"
  );
  console.error(
    "Or set PAPERLESS_URL and PAPERLESS_API_KEY environment variables."
  );
  process.exit(1);
}

async function main() {
  log.info(
    `paperless-mcp v${version} starting – LOG_LEVEL=${LOG_LEVELS[activeLevelIdx]} transport=${useHttp ? "http" : "stdio"} port=${resolvedPort}`
  );
  log.debug(
    `paperless: baseUrl=${resolvedBaseUrl} publicUrl=${resolvedPublicUrl} token_len=${resolvedToken!.length}`
  );

  // Initialize API client once. The McpServer itself is created PER SESSION
  // (see createServer): the SDK's Protocol keeps exactly one `_transport` and
  // sends every response through it, so sharing one server instance across
  // several HTTP sessions routes responses to whichever session connected
  // last – the other sessions' requests hang until the proxy gives up (502).
  // See incident 2026-10-27.
  const api = new PaperlessAPI(resolvedBaseUrl!, resolvedToken!);
  const createServer = () => {
    const server = new McpServer(
    { name: "paperless-ngx", version },
    {
      instructions: `
Paperless-NGX MCP Server Instructions

⚠️ CRITICAL: Always differentiate between operations on specific documents vs operations on the entire system:

- REMOVE operations (e.g., remove_tag in bulk_edit_documents): Affect only the specified documents, items remain in the system
- DELETE operations (e.g., delete_tag, delete_correspondent): Permanently delete items from the entire system, affecting ALL documents that use them

When a user asks to "remove" something, prefer operations that affect specific documents. Only use DELETE operations when explicitly asked to delete from the system.

To view documents in your Paperless-NGX web interface, construct URLs using this pattern:
${resolvedPublicUrl}/documents/{document_id}/

Example: If your base URL is "http://localhost:8000", the web interface URL would be "http://localhost:8000/documents/123/" for document ID 123.

The document tools return JSON data with document IDs that you can use to construct these URLs.
      `,
    }
    );
    registerDocumentTools(server, api);
    registerTagTools(server, api);
    registerCorrespondentTools(server, api);
    registerDocumentTypeTools(server, api);
    registerCustomFieldTools(server, api);
    return server;
  };
  log.info("Tool groups: documents, tags, correspondents, documentTypes, customFields (registered per session)");

  if (useHttp) {
    const app = express();
    // The body limit stays with Express (its 100 KiB default, as before). The
    // SDK defaults to 4 MiB when it reads or classifies a body itself.
    const MAX_REQUEST_BODY_BYTES = 100 * 1024;
    app.use(express.json({ limit: MAX_REQUEST_BODY_BYTES }));

    // Generic request log – sees EVERY incoming request before routing.
    app.use((req, _res, next) => {
      const auth = req.headers.authorization ?? "";
      const authPreview = auth
        ? auth.slice(0, 20) + (auth.length > 20 ? "…" : "")
        : "(none)";
      log.debug(
        `→ ${req.method} ${req.originalUrl}  auth=${authPreview}  ip=${req.ip}`
      );
      next();
    });

    // ------------------------------------------------------------------
    // OIDC / Bearer auth middleware
    // Same logic as hero-mcp:
    //   1. Neither MCP_API_KEY nor OIDC configured → refuse to start
    //      (ALLOW_NO_AUTH=true lets all requests pass, local dev only)
    //   2. Bearer == MCP_API_KEY → ok
    //   3. Bearer access token → introspect against Authelia → active and
    //      issued to an allowed client (see oidcGuard.ts) → ok
    //   4. Otherwise → 401
    // ------------------------------------------------------------------
    const mcpApiKey = process.env.MCP_API_KEY ?? "";
    const oidcIntrospectionUrl = process.env.OIDC_INTROSPECTION_URL ?? "";
    const oidcClientId = process.env.OIDC_CLIENT_ID ?? "";
    const oidcClientSecret = process.env.OIDC_CLIENT_SECRET ?? "";
    const oauthIssuer = process.env.OAUTH_ISSUER ?? "";
    const mcpServerUrl = process.env.MCP_SERVER_URL ?? "";
    const oidcAllowedClients = allowedClientIds(
      oidcClientId,
      process.env.OIDC_ALLOWED_CLIENT_IDS ?? ""
    );

    log.info(
      `[auth] config: MCP_API_KEY=${mcpApiKey ? `set(${mcpApiKey.length} chars)` : "NOT SET"} OIDC_INTROSPECTION_URL=${oidcIntrospectionUrl || "NOT SET"} OIDC_CLIENT_ID=${oidcClientId || "NOT SET"} OIDC_CLIENT_SECRET=${oidcClientSecret ? `set(${oidcClientSecret.length} chars)` : "NOT SET"} allowed_clients=${[...oidcAllowedClients].join(",") || "NONE"}`
    );
    log.info(
      `[oauth-discovery] OAUTH_ISSUER=${oauthIssuer || "NOT SET"} MCP_SERVER_URL=${mcpServerUrl || "NOT SET"}`
    );
    const authConfigured =
      !!mcpApiKey || !!(oidcIntrospectionUrl && oidcClientId && oidcClientSecret);
    // Fail closed: without any credentials configured the server must not start.
    if (!authConfigured) {
      if (!["1", "true", "yes"].includes((process.env.ALLOW_NO_AUTH ?? "").toLowerCase())) {
        console.error(
          "[auth] Neither MCP_API_KEY nor a complete OIDC triple configured - refusing to start (set ALLOW_NO_AUTH=true for local dev only)."
        );
        process.exit(1);
      }
      log.warn("[auth] ALLOW_NO_AUTH set - ALL requests pass unauthenticated.");
    }

    // Auth result: ok + reason ∈ {undefined, "no_header", "invalid_token"}.
    // The reason drives the WWW-Authenticate header on 401 responses so the
    // OAuth client (Claude.ai) can distinguish "refresh your token" from
    // "start over with a fresh authorization".
    type AuthResult = { ok: true } | { ok: false; reason: "no_header" | "invalid_token" };

    const isAuthorized = async (req: express.Request): Promise<AuthResult> => {
      const tag = `${req.method} ${req.path}`;
      if (!authConfigured) {
        log.debug(`[auth] ${tag} – ALLOW_NO_AUTH, passing through`);
        return { ok: true };
      }

      const auth = req.headers.authorization ?? "";
      if (!auth) {
        log.warn(`[auth] ${tag} – DENY: no Authorization header`);
        return { ok: false, reason: "no_header" };
      }

      if (mcpApiKey && auth === `Bearer ${mcpApiKey}`) {
        log.info(`[auth] ${tag} – OK: static MCP_API_KEY matched`);
        return { ok: true };
      }

      if (!auth.startsWith("Bearer ")) {
        log.warn(`[auth] ${tag} – DENY: Authorization is not a Bearer scheme`);
        return { ok: false, reason: "invalid_token" };
      }

      // Bearer ≠ MCP_API_KEY → try OIDC introspection.
      if (!oidcIntrospectionUrl || !oidcClientId || !oidcClientSecret) {
        log.warn(
          `[auth] ${tag} – DENY: Bearer JWT presented but OIDC introspection not fully configured (url=${
            oidcIntrospectionUrl ? "ok" : "MISSING"
          } id=${oidcClientId ? "ok" : "MISSING"} secret=${
            oidcClientSecret ? "ok" : "MISSING"
          })`
        );
        return { ok: false, reason: "invalid_token" };
      }

      const jwtToken = auth.slice(7);
      const deny = (reason: string): AuthResult => {
        log.warn(`[auth] DENY: ${reason}`);
        return { ok: false, reason: "invalid_token" };
      };
      if (looksLikeNonAccessToken(jwtToken)) return deny("not an access token");

      log.debug(
        `[auth] ${tag} – introspecting token (len=${jwtToken.length}) against ${oidcIntrospectionUrl}`
      );
      const startedAt = Date.now();
      try {
        const credentials = Buffer.from(
          `${oidcClientId}:${oidcClientSecret}`
        ).toString("base64");
        const resp = await fetch(oidcIntrospectionUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Authorization: `Basic ${credentials}`,
          },
          body: `token=${encodeURIComponent(jwtToken)}&token_type_hint=access_token`,
          signal: AbortSignal.timeout(5000),
        });
        log.debug(
          `[auth] ${tag} – introspection HTTP ${resp.status} in ${Date.now() - startedAt}ms`
        );
        if (resp.status !== 200) {
          return deny(`introspection returned non-200 (${resp.status})`);
        }
        let data: unknown;
        try {
          data = await resp.json();
        } catch {
          // The parser message would quote the response body.
          return deny("introspection response is not JSON");
        }
        const [ok, reason] = checkIntrospection(data, oidcAllowedClients);
        if (!ok) return deny(reason);
        const { sub, scope } = data as { sub?: string; scope?: string };
        log.info(
          `[auth] ${tag} – OK: OIDC token active sub=${sub ?? "?"} scope=${scope ?? "?"}`
        );
        return { ok: true };
      } catch (e) {
        log.error(`[auth] ${tag} – introspection exception:`, e);
        return deny("introspection request failed");
      }
    };

    /**
     * Send a 401.
     *   - reason "invalid_token" → emit an RFC 6750 WWW-Authenticate
     *     `Bearer error="invalid_token"` challenge. This is what
     *     triggers Claude.ai's silent refresh-token flow.
     *   - reason "no_header" → emit a "naked" 401 WITHOUT a
     *     WWW-Authenticate header. Sending `Bearer realm="…"` here
     *     would short-circuit Claude.ai's OAuth discovery (which
     *     fetches /.well-known/oauth-authorization-server) – the
     *     client treats `realm`-only challenges as plain Bearer auth.
     */
    const sendUnauthorized = (
      res: express.Response,
      reason: "no_header" | "invalid_token" = "no_header"
    ) => {
      if (reason === "invalid_token") {
        res.set(
          "WWW-Authenticate",
          'Bearer realm="paperless-mcp", error="invalid_token", error_description="The access token expired or is invalid"'
        );
      }
      res.status(401).json({ error: "Unauthorized" });
    };

    const authMiddleware: express.RequestHandler = async (req, res, next) => {
      const result = await isAuthorized(req);
      if (result.ok) return next();
      sendUnauthorized(res, result.reason);
    };

    // ------------------------------------------------------------------
    // Public OAuth discovery endpoints (RFC 9728 + RFC 8414).
    // Mounted BEFORE auth so Claude.ai can bootstrap the OAuth flow.
    // Only registered when OAUTH_ISSUER is set.
    // ------------------------------------------------------------------
    if (oauthIssuer && mcpServerUrl) {
      app.get("/.well-known/oauth-protected-resource", (_req, res) => {
        log.info("[discovery] /.well-known/oauth-protected-resource hit");
        res.json({
          resource: mcpServerUrl,
          authorization_servers: [oauthIssuer],
          bearer_methods_supported: ["header"],
          scopes_supported: ["openid", "profile", "email"],
        });
      });
    }
    if (oauthIssuer) {
      app.get("/.well-known/oauth-authorization-server", (_req, res) => {
        log.info("[discovery] /.well-known/oauth-authorization-server hit");
        res.json({
          issuer: oauthIssuer,
          authorization_endpoint: `${oauthIssuer}/api/oidc/authorization`,
          token_endpoint: `${oauthIssuer}/api/oidc/token`,
          jwks_uri: `${oauthIssuer}/jwks.json`,
          introspection_endpoint: `${oauthIssuer}/api/oidc/introspection`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["openid", "profile", "email"],
        });
      });
    }

    // ------------------------------------------------------------------
    // Streamable HTTP transport (current MCP spec) – STATEFUL.
    //
    // Mounted on BOTH /mcp and /sse (POST) so the same server works
    // regardless of which URL the user typed into the Claude.ai connector
    // dialog – modern Claude.ai always uses Streamable-HTTP semantics
    // (POST + json/event-stream Accept) even when the connector URL
    // ends in /sse.
    //
    // Stateful: the first request (Initialize) creates a transport,
    // subsequent requests carrying the same `mcp-session-id` header
    // reuse that transport instance. A stateless transport would
    // reject every call after the first with "Received request before
    // initialization was complete" – Claude.ai expects to initialize
    // ONCE and then send many tool calls on the same session.
    // ------------------------------------------------------------------
    const streamableTransports: Record<string, NodeStreamableHTTPServerTransport> =
      {};
    // Last-seen timestamp per session, used by the idle reaper below.
    // `onclose` is the only other place entries are removed from
    // streamableTransports, and it does not fire reliably when the
    // underlying connection dies uncleanly (proxy idle-timeout kill,
    // client vanishing mid-session, network blip) – without this sweep
    // those sessions leak forever and the process eventually can't
    // service new Initialize requests. See incident 2026-08-10.
    const streamableLastSeen: Record<string, number> = {};
    const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
    const SESSION_REAP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

    const reapIdleStreamableSessions = () => {
      const now = Date.now();
      for (const [sid, lastSeen] of Object.entries(streamableLastSeen)) {
        if (now - lastSeen <= SESSION_IDLE_TIMEOUT_MS) continue;
        const transport = streamableTransports[sid];
        log.warn(
          `[reaper] closing idle session ${sid} (idle ${Math.round((now - lastSeen) / 1000)}s)`
        );
        delete streamableTransports[sid];
        delete streamableLastSeen[sid];
        try {
          transport?.close();
        } catch (error) {
          log.error(`[reaper] error closing idle session ${sid}:`, error);
        }
      }
    };
    const reapTimer = setInterval(
      reapIdleStreamableSessions,
      SESSION_REAP_INTERVAL_MS
    );
    reapTimer.unref();

    const streamableHandler: express.RequestHandler = async (req, res) => {
      const tag = `[stream POST ${req.path}]`;
      const incomingSessionId = (req.headers["mcp-session-id"] as
        | string
        | undefined) ?? undefined;
      log.debug(
        `${tag} session=${incomingSessionId ?? "(new)"} body keys=${Object.keys(req.body ?? {}).join(",")}`
      );
      log.trace(`${tag} body: ${JSON.stringify(req.body).slice(0, 500)}`);

      try {
        let transport: NodeStreamableHTTPServerTransport;

        if (incomingSessionId && streamableTransports[incomingSessionId]) {
          // Reuse existing transport for this session.
          transport = streamableTransports[incomingSessionId];
          streamableLastSeen[incomingSessionId] = Date.now();
        } else if (isInitializeRequest(req.body)) {
          // Brand-new session – own McpServer + transport, registered on
          // session-init and cleaned up on close. A stale session id on an
          // initialize call is ignored (client re-initializing after 404).
          if (incomingSessionId) {
            log.info(
              `${tag} initialize with unknown session id ${incomingSessionId} – starting a new session`
            );
            delete req.headers["mcp-session-id"];
          }
          const sessionServer = createServer();
          transport = new NodeStreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid) => {
              log.info(
                `${tag} session initialized: ${sid} (active: ${Object.keys(streamableTransports).length + 1})`
              );
              streamableTransports[sid] = transport;
              streamableLastSeen[sid] = Date.now();
            },
          });
          await sessionServer.connect(transport);
          // Protocol.connect() installs its own transport.onclose, so chain
          // our cleanup AFTER connecting – setting it before (as earlier
          // versions did) got silently overwritten and sessions leaked.
          const protocolOnClose = transport.onclose;
          transport.onclose = () => {
            protocolOnClose?.();
            const sid = transport.sessionId;
            if (sid && streamableTransports[sid]) {
              delete streamableTransports[sid];
              delete streamableLastSeen[sid];
              log.info(
                `${tag} session closed: ${sid} (remaining: ${Object.keys(streamableTransports).length})`
              );
            }
          };
        } else if (incomingSessionId) {
          // Session id we no longer know (reaped, closed or server restarted).
          // MCP spec (Streamable HTTP, session management): respond 404 so
          // the client starts a new session. A 400 here left Claude.ai
          // retrying the dead session until the proxy reported 502.
          log.warn(
            `${tag} unknown or expired session ${incomingSessionId} – 404, client must re-initialize`
          );
          res.status(404).json({
            jsonrpc: "2.0",
            error: { code: -32001, message: "Session not found" },
            id: null,
          });
          return;
        } else {
          // Non-initialize request without any session id.
          log.warn(
            `${tag} bad request – no session id and not an initialize call`
          );
          res.status(400).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Bad Request: no session id and not an initialize call",
            },
            id: null,
          });
          return;
        }

        await transport.handleRequest(req, res, req.body);
        log.debug(`${tag} handled, response status=${res.statusCode}`);
      } catch (error) {
        log.error(`${tag} handler error:`, error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          });
        }
      }
    };

    // Streamable HTTP also supports GET (server-to-client SSE stream)
    // and DELETE (client-side session termination) on the same path.
    const streamableSessionLookupHandler: express.RequestHandler = async (
      req,
      res
    ) => {
      const sid = req.headers["mcp-session-id"] as string | undefined;
      if (!sid) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Missing session id" },
          id: null,
        });
        return;
      }
      if (!streamableTransports[sid]) {
        // Spec: unknown/terminated session → 404 so the client re-initializes.
        res.status(404).json({
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found" },
          id: null,
        });
        return;
      }
      streamableLastSeen[sid] = Date.now();
      await streamableTransports[sid].handleRequest(req, res);
    };

    // ------------------------------------------------------------------
    // Protocol 2026-07-28: per request, no sessions. Requests carrying the
    // per-request _meta envelope go to this handler; everything else keeps
    // the sessionful 2025-era path above. isLegacyRequest is the handler's
    // own classification, so the branch cannot disagree with it.
    // ------------------------------------------------------------------
    const logHandlerError = (e: Error) => log.error("[modern] handler error:", e);
    const modernHandler = toNodeHandler(
      createMcpHandler(() => createServer(), {
        legacy: "reject",
        maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
        onerror: logHandlerError,
      }),
      { maxRequestBodySize: MAX_REQUEST_BODY_BYTES, onerror: logHandlerError }
    );

    const postHandler: express.RequestHandler = async (req, res, next) => {
      // No parsed body (not application/json): nothing to classify, the
      // 2025-era path answers it as before.
      if (req.body === undefined) return streamableHandler(req, res, next);
      try {
        const probe = await toWebRequest(req, req.body, {
          maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
        });
        const legacy = await isLegacyRequest(probe, req.body, {
          maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
        });
        if (legacy) return streamableHandler(req, res, next);
        log.debug(`[modern POST ${req.path}] body keys=${Object.keys(req.body ?? {}).join(",")}`);
        await modernHandler(req, res, req.body);
        log.debug(`[modern POST ${req.path}] handled, response status=${res.statusCode}`);
      } catch (error) {
        log.error(`[POST ${req.path}] routing error:`, error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          });
        }
      }
    };

    app.post("/mcp", authMiddleware, postHandler);
    app.post("/sse", authMiddleware, postHandler);
    app.get("/mcp", authMiddleware, streamableSessionLookupHandler);
    app.delete("/mcp", authMiddleware, streamableSessionLookupHandler);
    // The HTTP+SSE transport is gone (no GET /sse or POST /messages traffic
    // left). /sse stays a Streamable HTTP alias for connectors configured
    // with that URL, including GET and DELETE for their sessions.
    app.get("/sse", authMiddleware, streamableSessionLookupHandler);
    app.delete("/sse", authMiddleware, streamableSessionLookupHandler);

    // Catch-all for unmatched routes – often the actual cause of "Not connected".
    app.use((req, res) => {
      log.warn(
        `[404] ${req.method} ${req.originalUrl} – no route matched. Headers: ${JSON.stringify(req.headers).slice(0, 300)}`
      );
      res.status(404).json({ error: "Not found", path: req.originalUrl });
    });

    app.listen(resolvedPort, () => {
      log.info(
        `MCP server listening on :${resolvedPort} (routes: /mcp /sse /.well-known/*)`
      );
    });
  } else {
    log.info("starting on stdio");
    serveStdio(() => createServer());
  }
}

main().catch((e) => {
  log.error("fatal:", e);
  process.exit(1);
});
