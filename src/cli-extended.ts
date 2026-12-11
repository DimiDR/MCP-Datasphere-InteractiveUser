/**
 * Extended SAP Datasphere CLI commands (tenant discovery document 2026.24) beyond the always-approved
 * objects / spaces list|read / spaces connections commands: administration (users, roles, scoped roles, database
 * users, spaces lifecycle and members, workload, configuration), Data Marketplace, catalog data products, tasks
 * (chains, replication flows, logs, consent), job status and objects packages export.
 *
 * All of them are locked behind DSP_ALLOW_EXTENDED_CLI (default false; tenants.json: policy.allowExtendedCli).
 * When unlocked, each command still needs its operation's switch: read -> DSP_ALLOW_READ, write ->
 * DSP_ALLOW_WRITE, delete -> DSP_ALLOW_DELETE. Over HTTP every extended command additionally needs the user
 * scope "admin" (see tool-policy.ts). Pure data module: no imports, so policy.ts and tool-policy.ts can share it.
 */

export type ExtendedCliOperation = "read" | "write" | "delete";

export type ExtendedCliSpec = Readonly<{
  op: ExtendedCliOperation;
  /** Long options that take a value (from the CLI help of discovery 2026.24). */
  values: readonly string[];
  /** Long boolean options. */
  bools: readonly string[];
}>;

/** Name of the .env lock switch (single place, used in error messages and docs). */
export const EXTENDED_CLI_ENV = "DSP_ALLOW_EXTENDED_CLI";

/**
 * Commands that stay blocked even with DSP_ALLOW_EXTENDED_CLI=true: they would change or reveal the CLI's
 * local authentication state (secrets file, host, discovery cache) that the MCP manages itself (vault tokens,
 * per-call secrets file and temp HOME), or are interactive/local-only.
 */
export const PERMANENTLY_BLOCKED_CLI = Object.freeze({
  login: "the MCP authenticates via login_interactive and passes a per-call secrets file; a CLI login would start its own OAuth flow on port 8080 and store a global refresh token.",
  logout: "would delete the CLI secrets the MCP does not own; use the MCP logout tool.",
  config: "config cache/host/secrets/passcode-url change or reveal the local CLI cache, default host and stored secrets that the MCP manages (the MCP runs 'config cache init' itself when needed).",
  help: "local help output only; not needed through the MCP.",
} as Record<string, string>);

export const EXTENDED_CLI_COMMANDS = Object.freeze({
  "catalog data-products install": { op: "write", values: ["--system-connection", "--api-resource-ord-id", "--space"], bools: [] },
  "catalog data-products uninstall": { op: "delete", values: ["--system-connection", "--api-resource-ord-id", "--space"], bools: [] },
  "configuration certificates list": { op: "read", values: [], bools: [] },
  "configuration system-connections authorize": { op: "write", values: ["--technical-name", "--spaces"], bools: [] },
  "configuration system-connections list": { op: "read", values: [], bools: [] },
  "dbusers certificate distinguishedname": { op: "write", values: ["--space", "--file-path", "--input"], bools: [] },
  "dbusers create": { op: "write", values: ["--space", "--databaseuser", "--file-path", "--input"], bools: [] },
  "dbusers delete": { op: "delete", values: ["--space", "--databaseuser"], bools: ["--force"] },
  "dbusers list": { op: "read", values: ["--space"], bools: [] },
  "dbusers password reset": { op: "write", values: ["--space", "--databaseuser"], bools: [] },
  "dbusers update": { op: "write", values: ["--space", "--databaseuser", "--file-path", "--input"], bools: [] },
  "global-roles list": { op: "read", values: [], bools: [] },
  "global-roles users add": { op: "write", values: ["--role", "--users"], bools: [] },
  "global-roles users list": { op: "read", values: ["--role"], bools: [] },
  "global-roles users remove": { op: "delete", values: ["--role", "--users"], bools: [] },
  "job-status get": { op: "read", values: ["--job-id"], bools: [] },
  "marketplace contexts-by-provider change-lifecycle-status": { op: "write", values: ["--provider-identifier", "--context-identifier"], bools: [] },
  "marketplace contexts-by-provider create": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace contexts-by-provider delete": { op: "delete", values: ["--provider-identifier", "--context-identifier"], bools: ["--force"] },
  "marketplace contexts-by-provider join": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace contexts-by-provider keys delete": { op: "delete", values: ["--provider-identifier", "--context-identifier", "--file-path", "--input"], bools: [] },
  "marketplace contexts-by-provider keys generate": { op: "write", values: ["--provider-identifier", "--context-identifier", "--file-path", "--input"], bools: [] },
  "marketplace contexts-by-provider keys list": { op: "read", values: ["--provider-identifier", "--context-identifier"], bools: [] },
  "marketplace contexts-by-provider leave": { op: "delete", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace contexts-by-provider list": { op: "read", values: ["--accept", "--provider-identifier"], bools: [] },
  "marketplace contexts-by-provider mass-delete": { op: "delete", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace contexts-by-provider overwrite": { op: "write", values: ["--provider-identifier", "--context-identifier", "--file-path", "--input"], bools: [] },
  "marketplace contexts-by-provider read": { op: "read", values: ["--provider-identifier", "--context-identifier"], bools: [] },
  "marketplace contexts-by-provider update": { op: "write", values: ["--provider-identifier", "--context-identifier", "--file-path", "--input"], bools: [] },
  "marketplace licenses-by-provider assign-users": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [] },
  "marketplace licenses-by-provider change-lifecycle-status": { op: "write", values: ["--provider-identifier", "--license-identifier"], bools: [] },
  "marketplace licenses-by-provider create": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace licenses-by-provider delete": { op: "delete", values: ["--provider-identifier", "--license-identifier"], bools: ["--force"] },
  "marketplace licenses-by-provider keys assign-users": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [] },
  "marketplace licenses-by-provider keys delete": { op: "delete", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [] },
  "marketplace licenses-by-provider keys generate": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [] },
  "marketplace licenses-by-provider keys list": { op: "read", values: ["--provider-identifier", "--license-identifier"], bools: [] },
  "marketplace licenses-by-provider list": { op: "read", values: ["--accept", "--provider-identifier"], bools: [] },
  "marketplace licenses-by-provider mass-delete": { op: "delete", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace licenses-by-provider overwrite": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [] },
  "marketplace licenses-by-provider products add": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [] },
  "marketplace licenses-by-provider products delete": { op: "delete", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [] },
  "marketplace licenses-by-provider read": { op: "read", values: ["--provider-identifier", "--license-identifier"], bools: [] },
  "marketplace licenses-by-provider update": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [] },
  "marketplace products change-lifecycle-status": { op: "write", values: ["--lifecycle-status", "--data-product-uuid"], bools: [] },
  "marketplace products create": { op: "write", values: ["--file-path", "--input"], bools: [] },
  "marketplace products delete": { op: "delete", values: ["--data-product-uuid"], bools: ["--force"] },
  "marketplace products install": { op: "write", values: ["--space-id", "--license-key", "--update-type", "--data-product-uuid"], bools: [] },
  "marketplace products list": { op: "read", values: ["--accept"], bools: [] },
  "marketplace products overwrite": { op: "write", values: ["--data-product-uuid", "--file-path", "--input"], bools: [] },
  "marketplace products read": { op: "read", values: ["--data-product-uuid"], bools: [] },
  "marketplace products update": { op: "write", values: ["--data-product-uuid", "--file-path", "--input"], bools: [] },
  "marketplace products-by-provider change-lifecycle-status": { op: "write", values: ["--lifecycle-status", "--provider-identifier", "--data-product-identifier"], bools: [] },
  "marketplace products-by-provider create": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace products-by-provider delete": { op: "delete", values: ["--provider-identifier", "--data-product-identifier"], bools: ["--force"] },
  "marketplace products-by-provider list": { op: "read", values: ["--accept", "--provider-identifier"], bools: [] },
  "marketplace products-by-provider overwrite": { op: "write", values: ["--provider-identifier", "--data-product-identifier", "--file-path", "--input"], bools: [] },
  "marketplace products-by-provider read": { op: "read", values: ["--provider-identifier", "--data-product-identifier"], bools: [] },
  "marketplace products-by-provider update": { op: "write", values: ["--provider-identifier", "--data-product-identifier", "--file-path", "--input"], bools: [] },
  "marketplace providers assign-users": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace providers create": { op: "write", values: ["--file-path", "--input"], bools: [] },
  "marketplace providers keys activate": { op: "write", values: ["--file-path", "--input"], bools: [] },
  "marketplace providers keys delete": { op: "delete", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace providers keys generate": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace providers keys list": { op: "read", values: ["--provider-identifier"], bools: [] },
  "marketplace providers list": { op: "read", values: ["--accept"], bools: [] },
  "marketplace providers overwrite": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace providers read": { op: "read", values: ["--provider-identifier"], bools: [] },
  "marketplace providers update": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [] },
  "marketplace releases create": { op: "write", values: ["--data-product-identifier", "--file-path", "--input"], bools: [] },
  "marketplace releases delete": { op: "delete", values: ["--data-product-identifier", "--release-identifier"], bools: ["--force"] },
  "marketplace releases list": { op: "read", values: ["--accept", "--data-product-identifier"], bools: [] },
  "marketplace releases lock": { op: "write", values: ["--data-product-identifier", "--release-identifier"], bools: ["--force"] },
  "marketplace releases lock-all": { op: "write", values: ["--data-product-identifier"], bools: ["--force"] },
  "marketplace releases overwrite": { op: "write", values: ["--data-product-identifier", "--release-identifier", "--file-path", "--input"], bools: [] },
  "marketplace releases publish": { op: "write", values: ["--data-product-identifier", "--release-identifier"], bools: ["--force"] },
  "marketplace releases read": { op: "read", values: ["--data-product-identifier", "--release-identifier"], bools: [] },
  "marketplace releases unlock": { op: "write", values: ["--data-product-identifier", "--release-identifier"], bools: ["--force"] },
  "marketplace releases unlock-all": { op: "write", values: ["--data-product-identifier"], bools: ["--force"] },
  "marketplace releases update": { op: "write", values: ["--data-product-identifier", "--release-identifier", "--file-path", "--input"], bools: [] },
  "objects packages export": { op: "write", values: ["--space", "--technical-name"], bools: ["--allow-overwrite"] },
  "scoped-roles create": { op: "write", values: ["--file-path", "--input"], bools: [] },
  "scoped-roles delete": { op: "delete", values: ["--role"], bools: ["--force"] },
  "scoped-roles list": { op: "read", values: [], bools: [] },
  "scoped-roles read": { op: "read", values: ["--role"], bools: [] },
  "scoped-roles scopes add": { op: "write", values: ["--role", "--scopes"], bools: [] },
  "scoped-roles scopes read": { op: "read", values: ["--role"], bools: [] },
  "scoped-roles scopes remove": { op: "delete", values: ["--role", "--scopes"], bools: [] },
  "scoped-roles update": { op: "write", values: ["--role", "--file-path", "--input"], bools: [] },
  "scoped-roles users add": { op: "write", values: ["--role", "--file-path", "--input"], bools: [] },
  "scoped-roles users read": { op: "read", values: ["--role"], bools: [] },
  "scoped-roles users remove": { op: "delete", values: ["--role", "--file-path", "--input"], bools: [] },
  "spaces connections delete": { op: "delete", values: ["--space", "--name"], bools: ["--force"] },
  "spaces create": { op: "write", values: ["--file-path", "--input"], bools: ["--force-definition-deployment", "--no-async"] },
  "spaces delete": { op: "delete", values: ["--space"], bools: ["--force"] },
  "spaces save": { op: "write", values: ["--file-path", "--input"], bools: ["--force-save"] },
  "spaces users add": { op: "write", values: ["--space", "--file-path", "--input"], bools: [] },
  "spaces users read": { op: "read", values: ["--space", "--accept"], bools: [] },
  "spaces users remove": { op: "delete", values: ["--space", "--file-path", "--input"], bools: [] },
  "spaces users update": { op: "write", values: ["--space", "--file-path", "--input"], bools: [] },
  "tasks chains cancel": { op: "write", values: ["--space", "--log-id"], bools: [] },
  "tasks chains retry": { op: "write", values: ["--space", "--object"], bools: [] },
  "tasks chains run": { op: "write", values: ["--input-parameters", "--space", "--object"], bools: [] },
  "tasks consent get": { op: "read", values: [], bools: [] },
  "tasks consent give": { op: "write", values: [], bools: [] },
  "tasks consent revoke": { op: "delete", values: [], bools: [] },
  "tasks logs get": { op: "read", values: ["--info-level", "--space", "--log-id"], bools: [] },
  "tasks logs get-extended": { op: "read", values: ["--accept", "--space", "--log-id"], bools: [] },
  "tasks logs list": { op: "read", values: ["--space", "--objectname"], bools: [] },
  "tasks replication-flows pause": { op: "write", values: ["--space", "--technical-name"], bools: [] },
  "tasks replication-flows pause-object": { op: "write", values: ["--space", "--technical-name", "--object"], bools: [] },
  "tasks replication-flows restart-object": { op: "write", values: ["--space", "--technical-name", "--object"], bools: [] },
  "tasks replication-flows resume": { op: "write", values: ["--space", "--technical-name"], bools: [] },
  "tasks replication-flows resume-object": { op: "write", values: ["--space", "--technical-name", "--object"], bools: [] },
  "tasks replication-flows run": { op: "write", values: ["--space", "--technical-name"], bools: [] },
  "tasks replication-flows status": { op: "read", values: ["--space", "--technical-name", "--object"], bools: [] },
  "tasks replication-flows stop": { op: "write", values: ["--space", "--technical-name"], bools: ["--no-cleanup"] },
  "users create": { op: "write", values: ["--file-path", "--input"], bools: [] },
  "users delete": { op: "delete", values: ["--users"], bools: ["--force"] },
  "users list": { op: "read", values: ["--accept"], bools: [] },
  "users update": { op: "write", values: ["--file-path", "--input"], bools: [] },
  "workload list": { op: "read", values: [], bools: [] },
  "workload update": { op: "write", values: ["--file-path", "--input"], bools: [] },
} as const satisfies Record<string, ExtendedCliSpec>);

export type ExtendedCliCommand = keyof typeof EXTENDED_CLI_COMMANDS;

/** Command words before the first option, e.g. ["users","list","--accept","x"] -> "users list". */
export function cliCommandWords(args: readonly unknown[]): string {
  const words: string[] = [];
  for (const a of args) {
    if (typeof a !== "string" || a.startsWith("-")) break;
    words.push(a);
  }
  return words.join(" ");
}

/** The extended command addressed by args (exact command path), or null. */
export function extendedCliCommand(args: readonly unknown[]): { command: ExtendedCliCommand; spec: ExtendedCliSpec } | null {
  const command = cliCommandWords(args);
  return Object.hasOwn(EXTENDED_CLI_COMMANDS, command)
    ? { command: command as ExtendedCliCommand, spec: EXTENDED_CLI_COMMANDS[command as ExtendedCliCommand] }
    : null;
}

/** First token is a permanently blocked command (login, logout, config ..., help) or a bare option. */
export function permanentlyBlockedCli(args: readonly unknown[]): string | null {
  const first = typeof args[0] === "string" ? args[0] : "";
  if (Object.hasOwn(PERMANENTLY_BLOCKED_CLI, first)) return first;
  return null;
}
