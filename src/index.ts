#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { audit, configureAuditFromEnv } from "./audit.js";
import { configureHttpWorkspace } from "./cli.js";
import { createHttpApp, listen } from "./http-server.js";
import { assertHttpAuthConfigured, parseServerConfig } from "./server-config.js";
import { initTenantRegistry } from "./tenant-registry.js";
import { listTenants } from "./tenants.js";
import { stdioServerOptions } from "./tool-runtime.js";
import { createMcpServer, SERVER_VERSION } from "./tools.js";

async function main() {
  const serverConfig = parseServerConfig();
  configureAuditFromEnv(serverConfig.transport);
  initTenantRegistry();

  if (serverConfig.transport === "stdio") {
    const server = createMcpServer(stdioServerOptions());
    await server.connect(new StdioServerTransport());
    return;
  }

  assertHttpAuthConfigured(serverConfig);
  configureHttpWorkspace(serverConfig.workspace);
  const app = createHttpApp({ server: serverConfig });
  const httpServer = await listen(app, serverConfig.host, serverConfig.port);
  audit({
    event: "server_start",
    version: SERVER_VERSION,
    transport: serverConfig.transport,
    address: `${serverConfig.host}:${serverConfig.port}`,
    tenants: listTenants().map((t) => ({ id: t.id, identity: t.identity })),
    auth: { oidc: Boolean(serverConfig.oidc), apiKeys: serverConfig.apiKeys.length },
  });
  console.error(`sap-datasphere-interactive-mcp ${SERVER_VERSION} listening on http://${serverConfig.host}:${serverConfig.port} (routes: /mcp, /t/<tenant>/mcp${serverConfig.multiRoute ? ", /multi/mcp" : ""}, /health)`);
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
