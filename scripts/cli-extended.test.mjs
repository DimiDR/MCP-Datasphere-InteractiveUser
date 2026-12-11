import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Extended CLI commands (discovery 2026.24) behind DSP_ALLOW_EXTENDED_CLI. Pure authorization tests:
// nothing here spawns the CLI or reaches a tenant.
Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_CLIENT_SECRET: "test",
  DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
  DSP_ACCESS_TOKEN: "", DSP_REFRESH_TOKEN: "", DSP_TOKEN_FILE: "none",
  DSP_ALLOW_READ: "true", DSP_ALLOW_WRITE: "false", DSP_ALLOW_DELETE: "false", DSP_ALLOW_EXTENDED_CLI: "false",
  DSP_ALLOWED_WRITE_SPACES: "", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "", DSP_ALLOW_READ_OBJECT_PREFIXES: "",
});
const { authorizeCli, parsePolicy } = await import("../dist/policy.js");
const { EXTENDED_CLI_COMMANDS, EXTENDED_CLI_ENV, PERMANENTLY_BLOCKED_CLI, extendedCliCommand } = await import("../dist/cli-extended.js");
const { cliArgsScopes, requiredScopes, toolMayWrite, effectivePolicy } = await import("../dist/tool-policy.js");
const { parseTenantsFile } = await import("../dist/tenant-registry.js");
const { addAuditSink } = await import("../dist/audit.js");
const { datasphereCliRun } = await import("../dist/cli.js");
const { config } = await import("../dist/config.js");

const commands = Object.entries(EXTENDED_CLI_COMMANDS);
const SPACE_FLAGS = ["--space", "--space-id", "--spaces"];

/** Minimal valid argv: every Space option gets DEV, every other value option a harmless value. */
function argv(command, spec, space = "DEV") {
  const args = command.split(" ");
  for (const flag of spec.values) {
    if (SPACE_FLAGS.includes(flag)) args.push(flag, space);
    else if (flag === "--accept") args.push(flag, "application/json");
    else if (flag === "--input") continue; // payload via --file-path below
    else args.push(flag, flag === "--file-path" ? "payload.json" : "ABZ_X");
  }
  return args;
}

const locked = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOW_DELETE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });
const readOnly = parsePolicy({ DSP_ALLOW_EXTENDED_CLI: "true" });
const writer = parsePolicy({ DSP_ALLOW_EXTENDED_CLI: "true", DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });
const deleter = parsePolicy({ DSP_ALLOW_EXTENDED_CLI: "true", DSP_ALLOW_WRITE: "true", DSP_ALLOW_DELETE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });

test("discovery 2026.24: 123 extended commands, all 246 commands covered, every group present", () => {
  assert.equal(commands.length, 123);
  const groups = new Set(commands.map(([c]) => c.split(" ").slice(0, c.startsWith("spaces") || c.startsWith("objects") ? 2 : 1).join(" ")));
  for (const g of ["catalog", "configuration", "dbusers", "global-roles", "job-status", "marketplace", "scoped-roles", "tasks", "users", "workload", "spaces create", "spaces save", "spaces delete", "spaces users", "spaces connections", "objects packages"]) {
    assert.ok(groups.has(g), g);
  }
  const ops = { read: 0, write: 0, delete: 0 };
  for (const [, spec] of commands) ops[spec.op]++;
  assert.deepEqual(ops, { read: 33, write: 67, delete: 23 });
});

test("default DSP_ALLOW_EXTENDED_CLI=false rejects every extended command with the .env variable name", () => {
  assert.equal(EXTENDED_CLI_ENV, "DSP_ALLOW_EXTENDED_CLI");
  assert.equal(parsePolicy({}).extendedCli, false);
  for (const [command, spec] of commands) {
    for (const policy of [parsePolicy({}), locked]) {
      assert.throws(() => authorizeCli(policy, argv(command, spec)), (e) => {
        assert.match(e.message, /^Safeguard: command '.+' is not approved: extended CLI commands are locked by DSP_ALLOW_EXTENDED_CLI=false/);
        assert.ok(e.message.includes(command), command);
        return true;
      });
    }
  }
  assert.throws(() => parsePolicy({ DSP_ALLOW_EXTENDED_CLI: "yes" }), /DSP_ALLOW_EXTENDED_CLI must be exactly true or false/);
});

test("unlocked: read commands need only the switch, writes DSP_ALLOW_WRITE, deletes DSP_ALLOW_DELETE", () => {
  for (const [command, spec] of commands) {
    const args = argv(command, spec);
    if (spec.op === "read") {
      assert.deepEqual(authorizeCli(readOnly, args), args, command);
      assert.throws(() => authorizeCli(parsePolicy({ DSP_ALLOW_EXTENDED_CLI: "true", DSP_ALLOW_READ: "false" }), args), /read disabled by DSP_ALLOW_READ/, command);
    } else if (spec.op === "write") {
      assert.throws(() => authorizeCli(readOnly, args), /write disabled by DSP_ALLOW_WRITE/, command);
      assert.deepEqual(authorizeCli(writer, args), args, command);
    } else {
      assert.throws(() => authorizeCli(readOnly, args), /delete disabled by DSP_ALLOW_DELETE/, command);
      assert.throws(() => authorizeCli(writer, args), /delete disabled by DSP_ALLOW_DELETE/, command);
      const out = authorizeCli(deleter, args);
      assert.deepEqual(out.slice(0, args.length), args, command);
      // Non-interactive: --force is appended where the command offers it.
      assert.equal(out.includes("--force"), spec.bools.includes("--force"), command);
    }
  }
});

test("space-bound writes/deletes need the Space in DSP_ALLOWED_WRITE_SPACES and an explicit Space", () => {
  let checked = 0;
  for (const [command, spec] of commands) {
    const spaceFlag = spec.values.find((f) => SPACE_FLAGS.includes(f));
    if (!spaceFlag) continue;
    checked++;
    const withoutSpace = argv(command, spec).filter((a, i, all) => a !== spaceFlag && all[i - 1] !== spaceFlag);
    assert.throws(() => authorizeCli(deleter, withoutSpace), new RegExp("explicit " + spaceFlag + " is required"), command);
    if (spec.op !== "read") {
      assert.throws(() => authorizeCli(deleter, argv(command, spec, "PROD")), /Space 'PROD' is not in DSP_ALLOWED_WRITE_SPACES/, command);
    } else {
      authorizeCli(readOnly, argv(command, spec, "PROD"));
    }
  }
  assert.ok(checked >= 30);
  assert.throws(() => authorizeCli(deleter, ["configuration", "system-connections", "authorize", "--technical-name", "S", "--spaces", "DEV,PROD"]), /'PROD' is not in DSP_ALLOWED_WRITE_SPACES/);
  assert.throws(() => authorizeCli(deleter, ["dbusers", "list", "--space", "DEV;rm"]), /invalid technical Space ID/);
});

test("unlocked: option allowlist, credentials only via --file-path, name prefixes", () => {
  assert.throws(() => authorizeCli(deleter, ["users", "list", "--host", "https://evil.invalid"]), /unsupported option --host for users list/);
  assert.throws(() => authorizeCli(deleter, ["users", "list", "--secrets-file", "x.json"]), /unsupported option --secrets-file/);
  assert.throws(() => authorizeCli(deleter, ["global-roles", "list", "--verbose"]), /unsupported option --verbose.*\(none\)/);
  assert.throws(() => authorizeCli(deleter, ["users", "list", "--accept", "text/html"]), /invalid --accept/);
  assert.throws(() => authorizeCli(deleter, ["scoped-roles", "read", "--role", "A", "--role", "B"]), /duplicate option --role/);
  assert.throws(() => authorizeCli(deleter, ["scoped-roles", "read", "--role"]), /missing value for --role/);
  assert.throws(() => authorizeCli(deleter, ["dbusers", "create", "--space", "DEV", "--databaseuser", "U", "--input", "{\"password\":\"x\"}"]), /must be passed with --file-path/);
  assert.deepEqual(authorizeCli(deleter, ["users", "create", "--input", "[{\"userName\":\"A\"}]"]), ["users", "create", "--input", "[{\"userName\":\"A\"}]"]);
  assert.deepEqual(authorizeCli(readOnly, ["dbusers", "list", "-y", "DEV"]), ["dbusers", "list", "--space", "DEV"]);
  const prefixed = parsePolicy({ DSP_ALLOW_EXTENDED_CLI: "true", DSP_ALLOW_WRITE: "true", DSP_ALLOW_DELETE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "ABZ" });
  assert.throws(() => authorizeCli(prefixed, ["tasks", "replication-flows", "run", "--space", "DEV", "--technical-name", "OTHER"]), /does not match DSP_ALLOW_WRITE_OBJECT_PREFIXES/);
  authorizeCli(prefixed, ["tasks", "replication-flows", "run", "--space", "DEV", "--technical-name", "ABZ_RF"]);
  assert.throws(() => authorizeCli(prefixed, ["spaces", "connections", "delete", "--space", "DEV", "--name", "OTHER"]), /DSP_ALLOW_WRITE_OBJECT_PREFIXES/);
  assert.deepEqual(authorizeCli(prefixed, ["spaces", "connections", "delete", "--space", "DEV", "--name", "ABZ_C"]), ["spaces", "connections", "delete", "--space", "DEV", "--name", "ABZ_C", "--force"]);
  assert.deepEqual(authorizeCli(prefixed, ["objects", "packages", "export", "--space", "DEV", "--technical-name", "ABZ_PKG", "--allow-overwrite"]), ["objects", "packages", "export", "--space", "DEV", "--technical-name", "ABZ_PKG", "--allow-overwrite"]);
  // Existing approved commands are unchanged and do not need the switch.
  assert.deepEqual(authorizeCli(parsePolicy({}), ["spaces", "list"]), ["spaces", "list"]);
  assert.throws(() => authorizeCli(deleter, ["users", "frobnicate"]), /command is not approved.*DSP_ALLOW_EXTENDED_CLI=true/);
});

test("auth-related commands stay blocked even when everything is unlocked", () => {
  assert.deepEqual(Object.keys(PERMANENTLY_BLOCKED_CLI).sort(), ["config", "help", "login", "logout"]);
  const blocked = [
    ["login"], ["login", "--host", "https://x.invalid"], ["logout"],
    ["config", "secrets", "show"], ["config", "secrets", "reset"], ["config", "secrets", "check"],
    ["config", "host", "set", "https://x.invalid"], ["config", "host", "show"],
    ["config", "cache", "init"], ["config", "cache", "clean"], ["config", "cache", "show"],
    ["config", "passcode-url"], ["help"], ["help", "users"],
  ];
  for (const args of blocked) {
    for (const policy of [parsePolicy({}), deleter]) {
      assert.throws(() => authorizeCli(policy, args), new RegExp("Safeguard: '" + args[0] + "' is permanently blocked \\(also with DSP_ALLOW_EXTENDED_CLI=true\\)"), args.join(" "));
    }
  }
  assert.equal(extendedCliCommand(["login"]), null);
});

test("HTTP roles: extended commands need the admin scope; writes/deletes also write/delete", () => {
  for (const [command, spec] of commands) {
    const args = argv(command, spec);
    const expected = spec.op === "read" ? ["admin"] : ["admin", spec.op];
    assert.deepEqual(cliArgsScopes(args), expected, command);
    assert.deepEqual(requiredScopes("datasphere_cli_run", { args }).sort(), ["read", ...expected].sort(), command);
    assert.equal(toolMayWrite("datasphere_cli_run", { args }), spec.op !== "read", command);
  }
  // Existing commands keep their scopes (no admin).
  assert.deepEqual(cliArgsScopes(["objects", "views", "list", "--space", "DEV"]), []);
  assert.deepEqual(cliArgsScopes(["spaces", "connections", "create", "--space", "DEV"]), ["write", "connections"]);
  const tenantPolicy = deleter;
  const eff = (scopes) => effectivePolicy({ tenantPolicy, scopes, tool: "datasphere_cli_run" });
  assert.equal(eff(["read", "write", "delete"]).extendedCli, false, "developer without admin");
  assert.equal(eff(["read", "admin"]).extendedCli, true);
  assert.equal(effectivePolicy({ tenantPolicy: parsePolicy({}), scopes: ["read", "admin"], tool: "datasphere_cli_run" }).extendedCli, false, "roles never widen the tenant switch");
  // Admin without write scope: extended reads only.
  const adminOnly = eff(["read", "admin"]);
  authorizeCli(adminOnly, ["users", "list"]);
  assert.throws(() => authorizeCli(adminOnly, ["users", "delete", "--users", "A"]), /delete disabled/);
  assert.throws(() => authorizeCli(eff(["read", "write", "delete"]), ["users", "list"]), /locked by DSP_ALLOW_EXTENDED_CLI/);
  // Shared identity over HTTP stays read-only for extended commands too.
  const shared = effectivePolicy({ tenantPolicy, scopes: ["read", "write", "delete", "admin"], tool: "datasphere_cli_run", sharedIdentityOverHttp: true });
  authorizeCli(shared, ["scoped-roles", "list"]);
  assert.throws(() => authorizeCli(shared, ["scoped-roles", "create", "--file-path", "r.json"]), /write disabled/);
});

test("tenants.json policy.allowExtendedCli maps to the tenant switch (default false)", () => {
  const entry = (id, policy) => ({
    id, tenantUrl: "https://" + id + ".example.invalid", policy,
    oauth: { clientId: "c", clientSecretRef: "env:S", authorizeUrl: "https://a.example.invalid/authorize", tokenUrl: "https://a.example.invalid/token" },
  });
  const parsed = parseTenantsFile(JSON.stringify({ tenants: [entry("adm", { allowExtendedCli: true }), entry("plain", {})] }), tmpdir(), tmpdir());
  assert.equal(parsed.tenants[0].policy.extendedCli, true);
  assert.equal(parsed.tenants[1].policy.extendedCli, false);
  assert.throws(() => parseTenantsFile(JSON.stringify({ tenants: [entry("bad", { allowExtendedCli: "true" })] }), tmpdir(), tmpdir()));
});

test("extended commands are audited before execution", async () => {
  const events = [];
  const remove = addAuditSink((r) => events.push(r));
  const original = config.policy;
  config.policy = parsePolicy({ DSP_ALLOW_EXTENDED_CLI: "true" });
  try {
    // A missing working directory stops the call after authorization and audit, before any CLI/token access.
    await assert.rejects(() => datasphereCliRun({ args: ["users", "list"], workingDirectory: join(tmpdir(), "dsp-missing-" + Date.now()) }), /working_directory does not exist/);
    const e = events.find((r) => r.event === "extended_cli_command");
    assert.ok(e, "audit event");
    assert.equal(e.command, "users list");
    assert.equal(e.operation, "read");
    events.length = 0;
    config.policy = parsePolicy({});
    await assert.rejects(() => datasphereCliRun({ args: ["users", "list"] }), /DSP_ALLOW_EXTENDED_CLI/);
    assert.equal(events.filter((r) => r.event === "extended_cli_command").length, 0, "denied calls are not executed");
  } finally {
    config.policy = original;
    remove();
  }
});
