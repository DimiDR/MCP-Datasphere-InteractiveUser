#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { initTenantRegistry } from "./tenant-registry.js";
import { stdioServerOptions } from "./tool-runtime.js";
import { createMcpServer } from "./tools.js";

async function main() {
  initTenantRegistry();
  const server = createMcpServer(stdioServerOptions());
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
