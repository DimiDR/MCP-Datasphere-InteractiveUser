import type { Server as NodeHttpServer } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import type { JWTVerifyGetKey } from "jose";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { audit } from "./audit.js";
import { AuthError, createAuthenticator } from "./auth/verifier.js";
import { newRequestId, type Principal } from "./context.js";
import { RateLimiter } from "./rate-limit.js";
import type { ServerConfig } from "./server-config.js";
import { defaultTenant, getTenant, listTenants } from "./tenants.js";
import { httpServerOptions, userLabel, type HttpRoute } from "./tool-runtime.js";
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from "./tools.js";

export type HttpAppOptions = {
  server: ServerConfig;
  /** Test hook: verify OIDC tokens against a local key set instead of the issuer's JWKS. */
  oidcKeySet?: JWTVerifyGetKey;
  /** Additional routes (e.g. /connect and /callback for per-user Datasphere login). */
  extraRoutes?: (app: express.Express, helpers: { connectLimiter: RateLimiter }) => void;
};

function jsonRpcError(res: Response, status: number, message: string, headers: Record<string, string> = {}): void {
  res.status(status).set(headers).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}

function clientAgent(req: Request): string | undefined {
  const ua = req.headers["user-agent"];
  return typeof ua === "string" ? ua.replace(/[^\x20-\x7E]/g, "").slice(0, 120) : undefined;
}

/**
 * Stateless Streamable HTTP (as ARC-1): every POST gets a fresh McpServer + transport bound to the
 * authenticated principal and the route's tenant. No sessions, no SSE legacy endpoint.
 */
export function createHttpApp(options: HttpAppOptions): express.Express {
  const { server } = options;
  const app = express();
  app.disable("x-powered-by");
  if (server.trustProxy) app.set("trust proxy", server.trustProxy);
  app.use(helmet());

  const authenticate = createAuthenticator(server, { oidcKeySet: options.oidcKeySet });
  const mcpLimiter = new RateLimiter(server.rateLimitPerMinute);
  const connectLimiter = new RateLimiter(server.connectRateLimitPerMinute);
  const resourceMetadataUrl = server.oidc && server.publicUrl ? `${server.publicUrl}/.well-known/oauth-protected-resource` : undefined;

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", name: SERVER_NAME, version: SERVER_VERSION, transport: "http-streamable", tenants: listTenants().length });
  });

  if (resourceMetadataUrl && server.oidc) {
    // RFC 9728: authorization server is the upstream OIDC issuer, or this server when the OAuth facade is on.
    const oidc = server.oidc;
    const authorizationServers = server.oauthFacade && server.publicUrl ? [server.publicUrl] : [oidc.issuer];
    app.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/{*path}"], (_req, res) => {
      res.json({
        resource: `${server.publicUrl}/mcp`,
        authorization_servers: authorizationServers,
        bearer_methods_supported: ["header"],
        scopes_supported: ["openid"],
      });
    });
  }

  /** Streamable HTTP spec: validate Origin to prevent DNS-rebinding attacks from browsers. */
  const originCheck = (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && !server.allowedOrigins.includes(origin.replace(/\/$/, ""))) {
      jsonRpcError(res, 403, "Origin not allowed.");
      return;
    }
    next();
  };
  const json = express.json({ limit: server.maxBodyBytes });

  const mcpHandler = (routeOf: (req: Request) => HttpRoute) => async (req: Request, res: Response) => {
    const requestId = newRequestId();
    if (req.method !== "POST") {
      jsonRpcError(res, 405, "Method not allowed: this stateless server accepts POST only.", { Allow: "POST" });
      return;
    }
    let principal: Principal;
    try {
      principal = await authenticate(req.headers.authorization);
    } catch (e) {
      const status = e instanceof AuthError ? e.status : 401;
      const message = e instanceof AuthError ? e.message : "Authentication failed.";
      audit({ event: "auth_failed", level: "warn", requestId, status, reason: message, ip: req.ip, clientAgent: clientAgent(req) });
      const challenge = `Bearer realm="${SERVER_NAME}"${status === 403 ? ', error="insufficient_scope"' : ""}${resourceMetadataUrl ? `, resource_metadata="${resourceMetadataUrl}"` : ""}`;
      jsonRpcError(res, status, message, { "WWW-Authenticate": challenge });
      return;
    }
    const wait = mcpLimiter.take(`${principal.kind}:${principal.id}`);
    if (wait) {
      audit({ event: "rate_limited", level: "warn", requestId, user: userLabel(principal), principalKind: principal.kind, retryAfterSeconds: wait });
      jsonRpcError(res, 429, "Rate limit exceeded.", { "Retry-After": String(wait) });
      return;
    }
    if (req.body === undefined) {
      jsonRpcError(res, 415, "Unsupported Media Type: POST requires an application/json body.");
      return;
    }
    let route: HttpRoute;
    try {
      route = routeOf(req);
    } catch (e) {
      jsonRpcError(res, 404, e instanceof Error ? e.message : "Unknown route.");
      return;
    }
    try {
      const mcp = createMcpServer(httpServerOptions({ principal, route, requestId, clientAgent: clientAgent(req) }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      audit({ event: "tool_call_end", level: "error", requestId, user: userLabel(principal), status: "error", errorMessage: e instanceof Error ? e.message : String(e) });
      if (!res.headersSent) jsonRpcError(res, 500, "Internal server error.");
    }
  };

  const mcpRoute = (routeOf: (req: Request) => HttpRoute) => [originCheck, json, mcpHandler(routeOf)];
  app.all("/mcp", ...mcpRoute(() => ({ kind: "pinned", tenant: defaultTenant() })));
  app.all("/t/:tenant/mcp", ...mcpRoute((req) => ({ kind: "pinned", tenant: getTenant(String(req.params.tenant)) })));
  if (server.multiRoute) app.all("/multi/mcp", ...mcpRoute(() => ({ kind: "multi" })));

  options.extraRoutes?.(app, { connectLimiter });

  app.use((_req: Request, res: Response) => { res.status(404).json({ error: "not_found" }); });
  // Body parser errors (invalid JSON, too large) → JSON-RPC errors without stack traces.
  app.use((error: { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    const status = error.status === 413 ? 413 : error.status && error.status < 500 ? 400 : 500;
    if (status === 400) {
      res.status(400).json({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error: invalid JSON." }, id: null });
      return;
    }
    jsonRpcError(res, status, status === 413 ? "Request body too large." : "Internal server error.");
  });
  return app;
}

export function listen(app: express.Express, host: string, port: number): Promise<NodeHttpServer> {
  return new Promise((resolveListen, reject) => {
    const httpServer = app.listen(port, host, () => resolveListen(httpServer));
    httpServer.on("error", reject);
  });
}
