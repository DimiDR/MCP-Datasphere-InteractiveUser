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
 *
 * Every command lists its required options (requiredOptions / requiredAnyOf, derived from the required path and
 * query parameters and the required request body of the discovery document) so that a missing one is rejected
 * immediately instead of letting the SAP CLI prompt interactively until the timeout.
 */

export type ExtendedCliOperation = "read" | "write" | "delete";

export type ExtendedCliSpec = Readonly<{
  op: ExtendedCliOperation;
  /** Long options that take a value (from the CLI help of discovery 2026.24). */
  values: readonly string[];
  /** Long boolean options. */
  bools: readonly string[];
  /**
   * Long options the SAP CLI requires (discovery 2026.24: required path/query parameters). When one is missing
   * the CLI does not fail: it asks for it interactively on stdin and hangs until the wrapper timeout. They are
   * therefore checked before the CLI is started (see missingRequiredOptions).
   */
  requiredOptions?: readonly string[];
  /**
   * Alternative required options: at least one option of each group must be given, e.g. the request body of
   * most create/update commands as [["--file-path", "--input"]].
   */
  requiredAnyOf?: readonly (readonly string[])[];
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
  "catalog data-products install": { op: "write", values: ["--system-connection", "--api-resource-ord-id", "--space"], bools: [], requiredOptions: ["--system-connection","--api-resource-ord-id","--space"] },
  "catalog data-products uninstall": { op: "delete", values: ["--system-connection", "--api-resource-ord-id", "--space"], bools: [], requiredOptions: ["--system-connection","--api-resource-ord-id","--space"] },
  "configuration certificates list": { op: "read", values: [], bools: [] },
  "configuration system-connections authorize": { op: "write", values: ["--technical-name", "--spaces"], bools: [], requiredOptions: ["--technical-name","--spaces"] },
  "configuration system-connections list": { op: "read", values: [], bools: [] },
  "dbusers certificate distinguishedname": { op: "write", values: ["--space", "--file-path", "--input"], bools: [], requiredOptions: ["--space"], requiredAnyOf: [["--file-path","--input"]] },
  "dbusers create": { op: "write", values: ["--space", "--databaseuser", "--file-path", "--input"], bools: [], requiredOptions: ["--space","--databaseuser"], requiredAnyOf: [["--file-path","--input"]] },
  "dbusers delete": { op: "delete", values: ["--space", "--databaseuser"], bools: ["--force"], requiredOptions: ["--space","--databaseuser"] },
  "dbusers list": { op: "read", values: ["--space"], bools: [], requiredOptions: ["--space"] },
  "dbusers password reset": { op: "write", values: ["--space", "--databaseuser"], bools: [], requiredOptions: ["--space","--databaseuser"] },
  "dbusers update": { op: "write", values: ["--space", "--databaseuser", "--file-path", "--input"], bools: [], requiredOptions: ["--space","--databaseuser"] },
  "global-roles list": { op: "read", values: [], bools: [] },
  "global-roles users add": { op: "write", values: ["--role", "--users"], bools: [], requiredOptions: ["--role","--users"] },
  "global-roles users list": { op: "read", values: ["--role"], bools: [], requiredOptions: ["--role"] },
  "global-roles users remove": { op: "delete", values: ["--role", "--users"], bools: [], requiredOptions: ["--role","--users"] },
  "job-status get": { op: "read", values: ["--job-id"], bools: [], requiredOptions: ["--job-id"] },
  "marketplace contexts-by-provider change-lifecycle-status": { op: "write", values: ["--provider-identifier", "--context-identifier"], bools: [], requiredOptions: ["--provider-identifier","--context-identifier"] },
  "marketplace contexts-by-provider create": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace contexts-by-provider delete": { op: "delete", values: ["--provider-identifier", "--context-identifier"], bools: ["--force"], requiredOptions: ["--provider-identifier","--context-identifier"] },
  "marketplace contexts-by-provider join": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace contexts-by-provider keys delete": { op: "delete", values: ["--provider-identifier", "--context-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--context-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace contexts-by-provider keys generate": { op: "write", values: ["--provider-identifier", "--context-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--context-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace contexts-by-provider keys list": { op: "read", values: ["--provider-identifier", "--context-identifier"], bools: [], requiredOptions: ["--provider-identifier","--context-identifier"] },
  "marketplace contexts-by-provider leave": { op: "delete", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace contexts-by-provider list": { op: "read", values: ["--accept", "--provider-identifier"], bools: [], requiredOptions: ["--provider-identifier"] },
  "marketplace contexts-by-provider mass-delete": { op: "delete", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace contexts-by-provider overwrite": { op: "write", values: ["--provider-identifier", "--context-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--context-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace contexts-by-provider read": { op: "read", values: ["--provider-identifier", "--context-identifier"], bools: [], requiredOptions: ["--provider-identifier","--context-identifier"] },
  "marketplace contexts-by-provider update": { op: "write", values: ["--provider-identifier", "--context-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--context-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace licenses-by-provider assign-users": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--license-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace licenses-by-provider change-lifecycle-status": { op: "write", values: ["--provider-identifier", "--license-identifier"], bools: [], requiredOptions: ["--provider-identifier","--license-identifier"] },
  "marketplace licenses-by-provider create": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace licenses-by-provider delete": { op: "delete", values: ["--provider-identifier", "--license-identifier"], bools: ["--force"], requiredOptions: ["--provider-identifier","--license-identifier"] },
  "marketplace licenses-by-provider keys assign-users": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--license-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace licenses-by-provider keys delete": { op: "delete", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--license-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace licenses-by-provider keys generate": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--license-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace licenses-by-provider keys list": { op: "read", values: ["--provider-identifier", "--license-identifier"], bools: [], requiredOptions: ["--provider-identifier","--license-identifier"] },
  "marketplace licenses-by-provider list": { op: "read", values: ["--accept", "--provider-identifier"], bools: [], requiredOptions: ["--provider-identifier"] },
  "marketplace licenses-by-provider mass-delete": { op: "delete", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace licenses-by-provider overwrite": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--license-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace licenses-by-provider products add": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--license-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace licenses-by-provider products delete": { op: "delete", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--license-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace licenses-by-provider read": { op: "read", values: ["--provider-identifier", "--license-identifier"], bools: [], requiredOptions: ["--provider-identifier","--license-identifier"] },
  "marketplace licenses-by-provider update": { op: "write", values: ["--provider-identifier", "--license-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--license-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace products change-lifecycle-status": { op: "write", values: ["--lifecycle-status", "--data-product-uuid"], bools: [], requiredOptions: ["--data-product-uuid","--lifecycle-status"] },
  "marketplace products create": { op: "write", values: ["--file-path", "--input"], bools: [], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace products delete": { op: "delete", values: ["--data-product-uuid"], bools: ["--force"], requiredOptions: ["--data-product-uuid"] },
  "marketplace products install": { op: "write", values: ["--space-id", "--license-key", "--update-type", "--data-product-uuid"], bools: [], requiredOptions: ["--data-product-uuid","--space-id"] },
  "marketplace products list": { op: "read", values: ["--accept"], bools: [] },
  "marketplace products overwrite": { op: "write", values: ["--data-product-uuid", "--file-path", "--input"], bools: [], requiredOptions: ["--data-product-uuid"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace products read": { op: "read", values: ["--data-product-uuid"], bools: [], requiredOptions: ["--data-product-uuid"] },
  "marketplace products update": { op: "write", values: ["--data-product-uuid", "--file-path", "--input"], bools: [], requiredOptions: ["--data-product-uuid"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace products-by-provider change-lifecycle-status": { op: "write", values: ["--lifecycle-status", "--provider-identifier", "--data-product-identifier"], bools: [], requiredOptions: ["--provider-identifier","--data-product-identifier","--lifecycle-status"] },
  "marketplace products-by-provider create": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace products-by-provider delete": { op: "delete", values: ["--provider-identifier", "--data-product-identifier"], bools: ["--force"], requiredOptions: ["--provider-identifier","--data-product-identifier"] },
  "marketplace products-by-provider list": { op: "read", values: ["--accept", "--provider-identifier"], bools: [], requiredOptions: ["--provider-identifier"] },
  "marketplace products-by-provider overwrite": { op: "write", values: ["--provider-identifier", "--data-product-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--data-product-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace products-by-provider read": { op: "read", values: ["--provider-identifier", "--data-product-identifier"], bools: [], requiredOptions: ["--provider-identifier","--data-product-identifier"] },
  "marketplace products-by-provider update": { op: "write", values: ["--provider-identifier", "--data-product-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier","--data-product-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace providers assign-users": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace providers create": { op: "write", values: ["--file-path", "--input"], bools: [], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace providers keys activate": { op: "write", values: ["--file-path", "--input"], bools: [], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace providers keys delete": { op: "delete", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace providers keys generate": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace providers keys list": { op: "read", values: ["--provider-identifier"], bools: [], requiredOptions: ["--provider-identifier"] },
  "marketplace providers list": { op: "read", values: ["--accept"], bools: [] },
  "marketplace providers overwrite": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace providers read": { op: "read", values: ["--provider-identifier"], bools: [], requiredOptions: ["--provider-identifier"] },
  "marketplace providers update": { op: "write", values: ["--provider-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--provider-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace releases create": { op: "write", values: ["--data-product-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--data-product-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace releases delete": { op: "delete", values: ["--data-product-identifier", "--release-identifier"], bools: ["--force"], requiredOptions: ["--data-product-identifier","--release-identifier"] },
  "marketplace releases list": { op: "read", values: ["--accept", "--data-product-identifier"], bools: [], requiredOptions: ["--data-product-identifier"] },
  "marketplace releases lock": { op: "write", values: ["--data-product-identifier", "--release-identifier"], bools: ["--force"], requiredOptions: ["--data-product-identifier","--release-identifier"] },
  "marketplace releases lock-all": { op: "write", values: ["--data-product-identifier"], bools: ["--force"], requiredOptions: ["--data-product-identifier"] },
  "marketplace releases overwrite": { op: "write", values: ["--data-product-identifier", "--release-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--data-product-identifier","--release-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "marketplace releases publish": { op: "write", values: ["--data-product-identifier", "--release-identifier"], bools: ["--force"], requiredOptions: ["--data-product-identifier","--release-identifier"] },
  "marketplace releases read": { op: "read", values: ["--data-product-identifier", "--release-identifier"], bools: [], requiredOptions: ["--data-product-identifier","--release-identifier"] },
  "marketplace releases unlock": { op: "write", values: ["--data-product-identifier", "--release-identifier"], bools: ["--force"], requiredOptions: ["--data-product-identifier","--release-identifier"] },
  "marketplace releases unlock-all": { op: "write", values: ["--data-product-identifier"], bools: ["--force"], requiredOptions: ["--data-product-identifier"] },
  "marketplace releases update": { op: "write", values: ["--data-product-identifier", "--release-identifier", "--file-path", "--input"], bools: [], requiredOptions: ["--data-product-identifier","--release-identifier"], requiredAnyOf: [["--file-path","--input"]] },
  "objects packages export": { op: "write", values: ["--space", "--technical-name"], bools: ["--allow-overwrite"], requiredOptions: ["--space","--technical-name"] },
  "scoped-roles create": { op: "write", values: ["--file-path", "--input"], bools: [], requiredAnyOf: [["--file-path","--input"]] },
  "scoped-roles delete": { op: "delete", values: ["--role"], bools: ["--force"], requiredOptions: ["--role"] },
  "scoped-roles list": { op: "read", values: [], bools: [] },
  "scoped-roles read": { op: "read", values: ["--role"], bools: [], requiredOptions: ["--role"] },
  "scoped-roles scopes add": { op: "write", values: ["--role", "--scopes"], bools: [], requiredOptions: ["--role","--scopes"] },
  "scoped-roles scopes read": { op: "read", values: ["--role"], bools: [], requiredOptions: ["--role"] },
  "scoped-roles scopes remove": { op: "delete", values: ["--role", "--scopes"], bools: [], requiredOptions: ["--role","--scopes"] },
  "scoped-roles update": { op: "write", values: ["--role", "--file-path", "--input"], bools: [], requiredOptions: ["--role"], requiredAnyOf: [["--file-path","--input"]] },
  "scoped-roles users add": { op: "write", values: ["--role", "--file-path", "--input"], bools: [], requiredOptions: ["--role"], requiredAnyOf: [["--file-path","--input"]] },
  "scoped-roles users read": { op: "read", values: ["--role"], bools: [], requiredOptions: ["--role"] },
  "scoped-roles users remove": { op: "delete", values: ["--role", "--file-path", "--input"], bools: [], requiredOptions: ["--role"], requiredAnyOf: [["--file-path","--input"]] },
  "spaces connections delete": { op: "delete", values: ["--space", "--name"], bools: ["--force"], requiredOptions: ["--space","--name"] },
  "spaces create": { op: "write", values: ["--file-path", "--input"], bools: ["--force-definition-deployment", "--no-async"], requiredAnyOf: [["--file-path","--input"]] },
  "spaces delete": { op: "delete", values: ["--space"], bools: ["--force"], requiredOptions: ["--space"] },
  "spaces save": { op: "write", values: ["--file-path", "--input"], bools: ["--force-save"], requiredAnyOf: [["--file-path","--input"]] },
  "spaces users add": { op: "write", values: ["--space", "--file-path", "--input"], bools: [], requiredOptions: ["--space"], requiredAnyOf: [["--file-path","--input"]] },
  "spaces users read": { op: "read", values: ["--space", "--accept"], bools: [], requiredOptions: ["--space"] },
  "spaces users remove": { op: "delete", values: ["--space", "--file-path", "--input"], bools: [], requiredOptions: ["--space"], requiredAnyOf: [["--file-path","--input"]] },
  "spaces users update": { op: "write", values: ["--space", "--file-path", "--input"], bools: [], requiredOptions: ["--space"], requiredAnyOf: [["--file-path","--input"]] },
  "tasks chains cancel": { op: "write", values: ["--space", "--log-id"], bools: [], requiredOptions: ["--space","--log-id"] },
  "tasks chains retry": { op: "write", values: ["--space", "--object"], bools: [], requiredOptions: ["--space","--object"] },
  "tasks chains run": { op: "write", values: ["--input-parameters", "--space", "--object"], bools: [], requiredOptions: ["--space","--object"] },
  "tasks consent get": { op: "read", values: [], bools: [] },
  "tasks consent give": { op: "write", values: [], bools: [] },
  "tasks consent revoke": { op: "delete", values: [], bools: [] },
  "tasks logs get": { op: "read", values: ["--info-level", "--space", "--log-id"], bools: [], requiredOptions: ["--space","--log-id"] },
  "tasks logs get-extended": { op: "read", values: ["--accept", "--space", "--log-id"], bools: [], requiredOptions: ["--space","--log-id"] },
  "tasks logs list": { op: "read", values: ["--space", "--objectname"], bools: [], requiredOptions: ["--space","--objectname"] },
  "tasks replication-flows pause": { op: "write", values: ["--space", "--technical-name"], bools: [], requiredOptions: ["--space","--technical-name"] },
  "tasks replication-flows pause-object": { op: "write", values: ["--space", "--technical-name", "--object"], bools: [], requiredOptions: ["--space","--technical-name","--object"] },
  "tasks replication-flows restart-object": { op: "write", values: ["--space", "--technical-name", "--object"], bools: [], requiredOptions: ["--space","--technical-name","--object"] },
  "tasks replication-flows resume": { op: "write", values: ["--space", "--technical-name"], bools: [], requiredOptions: ["--space","--technical-name"] },
  "tasks replication-flows resume-object": { op: "write", values: ["--space", "--technical-name", "--object"], bools: [], requiredOptions: ["--space","--technical-name","--object"] },
  "tasks replication-flows run": { op: "write", values: ["--space", "--technical-name"], bools: [], requiredOptions: ["--space","--technical-name"] },
  "tasks replication-flows status": { op: "read", values: ["--space", "--technical-name", "--object"], bools: [], requiredOptions: ["--space","--technical-name"] },
  "tasks replication-flows stop": { op: "write", values: ["--space", "--technical-name"], bools: ["--no-cleanup"], requiredOptions: ["--space","--technical-name"] },
  "users create": { op: "write", values: ["--file-path", "--input"], bools: [], requiredAnyOf: [["--file-path","--input"]] },
  "users delete": { op: "delete", values: ["--users"], bools: ["--force"], requiredOptions: ["--users"] },
  "users list": { op: "read", values: ["--accept"], bools: [] },
  "users update": { op: "write", values: ["--file-path", "--input"], bools: [], requiredAnyOf: [["--file-path","--input"]] },
  "workload list": { op: "read", values: [], bools: [] },
  "workload update": { op: "write", values: ["--file-path", "--input"], bools: [], requiredAnyOf: [["--file-path","--input"]] },
} as const satisfies Record<string, ExtendedCliSpec>);

export type ExtendedCliCommand = keyof typeof EXTENDED_CLI_COMMANDS;

/**
 * Required options (or alternative groups) of a command that are absent. 'given' holds the normalized long
 * option names actually passed (short aliases such as -y already mapped, --opt=value reduced to --opt).
 * Returns human-readable entries, e.g. ["--objectname", "--file-path or --input"]; empty when complete.
 */
export function missingRequiredOptions(spec: ExtendedCliSpec, given: ReadonlySet<string>): string[] {
  const missing = (spec.requiredOptions ?? []).filter((o) => !given.has(o));
  for (const group of spec.requiredAnyOf ?? []) {
    if (!group.some((o) => given.has(o))) missing.push(group.join(" or "));
  }
  return missing;
}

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
