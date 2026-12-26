#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { audit, configureAuditFromEnv } from "./audit.js";
import { configureHttpWorkspace, sweepStaleCliDirs } from "./cli.js";
import { config } from "./config.js";
import { registerConnectRoutes, setupPerUserIdentity } from "./oauth-code.js";
import { registerOAuthFacadeRoutes, setupOAuthFacade } from "./oauth-facade.js";
import { createHttpApp, listen } from "./http-server.js";
import { assertHttpAuthConfigured, parseServerConfig } from "./server-config.js";
import { initTenantRegistry } from "./tenant-registry.js";
import { listTenants } from "./tenants.js";
import { stdioServerOptions } from "./tool-runtime.js";
import { createMcpServer, SERVER_VERSION } from "./tools.js";

/** `--transport=http-streamable` overrides DSP_TRANSPORT (works the same on Windows and Linux shells). */
function envWithArgs(): NodeJS.ProcessEnv {
  const flag = process.argv.slice(2).find((a) => a.startsWith("--transport="));
  return flag ? { ...process.env, DSP_TRANSPORT: flag.slice("--transport=".length) } : process.env;
}

async function main() {
  const serverConfig = parseServerConfig(envWithArgs());
  configureAuditFromEnv(serverConfig.transport);
  initTenantRegistry();
  sweepStaleCliDirs();

  if (serverConfig.transport === "stdio") {
    const server = createMcpServer(stdioServerOptions());
    await server.connect(new StdioServerTransport());
    return;
  }

  assertHttpAuthConfigured(serverConfig);
  configureHttpWorkspace(serverConfig.workspace);
  const perUser = setupPerUserIdentity({ tenants: listTenants(), publicUrl: serverConfig.publicUrl, root: config.root });
  const facade = setupOAuthFacade({
    enabled: serverConfig.oauthFacade,
    publicUrl: serverConfig.publicUrl,
    oidcConfigured: Boolean(serverConfig.oidc),
    root: config.root,
  });
  const app = createHttpApp({
    server: serverConfig,
    extraRoutes: (expressApp, helpers) => {
      if (perUser.enabled) registerConnectRoutes(expressApp, helpers);
      if (facade.enabled) registerOAuthFacadeRoutes(expressApp, helpers);
    },
  });
  const httpServer = await listen(app, serverConfig.host, serverConfig.port);
  audit({
    event: "server_start",
    version: SERVER_VERSION,
    transport: serverConfig.transport,
    address: `${serverConfig.host}:${serverConfig.port}`,
    tenants: listTenants().map((t) => ({ id: t.id, identity: t.identity })),
    auth: { oidc: Boolean(serverConfig.oidc), apiKeys: serverConfig.apiKeys.length, oauthFacade: facade.enabled },
    perUserIdentity: perUser,
  });
  const oauthRoutes = facade.enabled ? ", /oauth/*, /.well-known/oauth-authorization-server" : "";
  console.error(`sap-datasphere-interactive-mcp ${SERVER_VERSION} listening on http://${serverConfig.host}:${serverConfig.port} (routes: /mcp, /t/<tenant>/mcp${serverConfig.multiRoute ? ", /multi/mcp" : ""}${perUser.enabled ? ", /connect, /callback" : ""}${oauthRoutes}, /health)`);
  const shutdown = () => {
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
