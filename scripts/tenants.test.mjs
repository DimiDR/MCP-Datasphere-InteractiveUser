import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_CLIENT_SECRET: "test",
  DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
  DSP_ACCESS_TOKEN: "", DSP_REFRESH_TOKEN: "", DSP_TOKEN_FILE: "none",
  DSP_ALLOW_READ: "true", DSP_ALLOW_WRITE: "false", DSP_ALLOW_DELETE: "false",
  DSP_ALLOWED_WRITE_SPACES: "", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "", DSP_ALLOW_READ_OBJECT_PREFIXES: "",
});
const { parseTenantsFile, resolveSecretRef, initTenantRegistry } = await import("../dist/tenant-registry.js");
const { listTenants, defaultTenant, getTenant, setTenants, envTenant } = await import("../dist/tenants.js");
const { resolveCallTenant, stdioServerOptions } = await import("../dist/tool-runtime.js");
const { TOOL_SCOPES, toolMayWrite, cliArgsScopes } = await import("../dist/tool-policy.js");
const { createMcpServer, allToolNames } = await import("../dist/tools.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const entry = (id, extra = {}) => ({
  id,
  tenantUrl: `https://${id}.example.invalid`,
  oauth: {
    clientId: `client-${id}`, clientSecretRef: `env:SECRET_${id.toUpperCase()}`,
    authorizeUrl: `https://${id}.auth.example.invalid/oauth/authorize`, tokenUrl: `https://${id}.auth.example.invalid/oauth/token`,
  },
  ...extra,
});
const file = (tenants, extra = {}) => JSON.stringify({ tenants, ...extra });

test("tenants.json is validated strictly and fails closed", () => {
  const ok = parseTenantsFile(file([entry("dev", { policy: { allowWrite: true, writeSpaces: ["DEV"], writeObjectPrefixes: ["Z_*"] } }), entry("prod")], { defaultTenant: "prod" }), tmpdir(), tmpdir());
  assert.equal(ok.defaultTenant, "prod");
  assert.deepEqual(ok.tenants.map((t) => t.id), ["dev", "prod"]);
  const dev = ok.tenants[0];
  assert.equal(dev.policy.write, true);
  assert.deepEqual(dev.policy.writeSpaces, ["DEV"]);
  assert.deepEqual(dev.policy.writeObjectPrefixes, ["Z_"]);
  assert.equal(ok.tenants[1].policy.write, false, "write defaults to off");
  assert.equal(dev.identity, "shared");
  assert.equal(dev.tokenFile, join(tmpdir(), ".token.dev.json"));
  assert.notEqual(dev.cliHome, ok.tenants[1].cliHome, "CLI homes are per tenant");
  assert.equal(dev.envTokenImport, false);

  const bad = [
    [file([{ ...entry("dev"), oauth: { ...entry("dev").oauth, clientSecret: "plain" } }]), /inline secret/],
    [file([{ ...entry("dev"), refresh_token: "x" }]), /inline secret/],
    [file([entry("dev"), entry("dev")]), /duplicate tenant id/],
    [file([{ ...entry("dev"), tenantUrl: "http://dev.example.invalid" }]), /https/],
    [file([entry("Dev!")]), /tenants\.0\.id/],
    [file([entry("dev", { policy: { writeSpaces: ["A*"] } })]), /writeSpaces/],
    [file([entry("dev", { policy: { readObjectPrefixes: ["*"] } })]), /readObjectPrefixes/],
    [file([entry("dev", { surprise: true })]), /Unrecognized key/],
    [file([{ ...entry("dev"), oauth: { ...entry("dev").oauth, clientSecretRef: "plain-secret" } }]), /clientSecretRef/],
    [file([entry("a", { tokenFile: "same.json" }), entry("b", { tokenFile: "same.json" })]), /share one tokenFile/],
    [file([]), /tenants/],
    ["{not json", /not valid JSON/],
  ];
  for (const [raw, pattern] of bad) assert.throws(() => parseTenantsFile(raw, tmpdir(), tmpdir()), pattern);
});

test("secret references resolve from env, file and VCAP_SERVICES, never inline", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsp-secret-"));
  try {
    writeFileSync(join(dir, "s.txt"), "file-secret\n");
    const env = {
      MY_SECRET: "env-secret",
      VCAP_SERVICES: JSON.stringify({ "user-provided": [{ name: "dsp-secrets", credentials: { dev: "vcap-secret" } }] }),
    };
    assert.equal(resolveSecretRef("env:MY_SECRET", dir, env), "env-secret");
    assert.equal(resolveSecretRef("file:s.txt", dir, env), "file-secret");
    assert.equal(resolveSecretRef("vcap:dsp-secrets/dev", dir, env), "vcap-secret");
    assert.throws(() => resolveSecretRef("env:MISSING", dir, env), /not set/);
    assert.throws(() => resolveSecretRef("file:missing.txt", dir, env), /not readable/);
    assert.throws(() => resolveSecretRef("vcap:dsp-secrets/prod", dir, env), /not found/);
    // Error messages name the reference, never a value.
    try { resolveSecretRef("env:MISSING", dir, env); } catch (e) { assert.doesNotMatch(e.message, /env-secret/); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registry merges the implicit .env tenant with tenants.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsp-tenants-"));
  try {
    const path = join(dir, "tenants.json");
    writeFileSync(path, file([entry("dev"), entry("prod")]));
    const tenants = initTenantRegistry({ ...process.env, DSP_TENANTS_FILE: path });
    assert.deepEqual(tenants.map((t) => t.id), ["default", "dev", "prod"]);
    assert.equal(defaultTenant().id, "default");
    initTenantRegistry({ ...process.env, DSP_TENANTS_FILE: path, DSP_DEFAULT_TENANT: "dev" });
    assert.equal(defaultTenant().id, "dev");
    assert.throws(() => getTenant("nope"), /Unknown tenant 'nope'/);
    writeFileSync(path, file([entry("default")]));
    assert.throws(() => initTenantRegistry({ ...process.env, DSP_TENANTS_FILE: path }), /must not define id 'default'/);
    assert.throws(() => initTenantRegistry({ ...process.env, DSP_TENANTS_FILE: join(dir, "missing.json") }), /not found/);
    const inline = initTenantRegistry({ ...process.env, DSP_TENANTS_FILE: "", DSP_TENANTS_JSON: file([entry("qa")]) });
    assert.deepEqual(inline.map((t) => t.id), ["default", "qa"]);
    assert.throws(() => initTenantRegistry({ ...process.env, DSP_TENANTS_FILE: path, DSP_TENANTS_JSON: file([entry("qa")]) }), /either/);
  } finally {
    setTenants([envTenant]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool policy matrix covers every tool, and write detection is explicit", () => {
  const names = allToolNames();
  assert.equal(new Set(names).size, names.length, "tool names are unique");
  for (const name of names) assert.ok(TOOL_SCOPES[name], `missing matrix entry for ${name}`);
  for (const name of Object.keys(TOOL_SCOPES)) assert.ok(names.includes(name), `matrix entry without tool: ${name}`);
  assert.equal(toolMayWrite("list_spaces", {}), false);
  assert.equal(toolMayWrite("run_task_chain", {}), true);
  assert.equal(toolMayWrite("create_folder", {}), true);
  assert.equal(toolMayWrite("datasphere_cli_run", { args: ["objects", "views", "list", "--space", "A"] }), false);
  assert.equal(toolMayWrite("datasphere_cli_run", { args: ["objects", "views", "create", "--space", "A"] }), true);
  assert.deepEqual(cliArgsScopes(["objects", "views", "delete"]), ["delete"]);
  assert.deepEqual(cliArgsScopes(["spaces", "connections", "create"]), ["write", "connections"]);
  assert.throws(() => toolMayWrite("unknown_tool", {}), /fail closed/);
});

test("with several tenants reads default, writes need an explicit tenant", () => {
  const { tenants } = parseTenantsFile(file([entry("dev"), entry("prod")]), tmpdir(), tmpdir());
  setTenants([envTenant, ...tenants]);
  try {
    assert.equal(resolveCallTenant("list_spaces", {}).id, "default");
    assert.equal(resolveCallTenant("list_spaces", { tenant: "prod" }).id, "prod");
    assert.throws(() => resolveCallTenant("create_folder", {}), /pass tenant explicitly/);
    assert.equal(resolveCallTenant("create_folder", { tenant: "dev" }).id, "dev");
    assert.throws(() => resolveCallTenant("datasphere_cli_run", { args: ["objects", "views", "delete"] }), /explicitly/);
    setTenants([envTenant]);
    assert.equal(resolveCallTenant("create_folder", {}).id, "default", "single tenant: no extra friction");
  } finally {
    setTenants([envTenant]);
  }
});

test("stdio server routes calls to the chosen tenant and enforces its policy", async () => {
  const { tenants } = parseTenantsFile(file([
    entry("dev", { policy: { allowWrite: true, writeSpaces: ["DEV"] } }),
    entry("prod", { policy: { allowRead: true, allowWrite: false } }),
  ]), tmpdir(), tmpdir());
  setTenants([envTenant, ...tenants]);
  const server = createMcpServer(stdioServerOptions());
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.every((t) => t.inputSchema.properties?.tenant), "every tool has an optional tenant parameter");
    assert.ok(tools.find((t) => t.name === "list_tenants"));
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { isError: Boolean(r.isError), text: r.content[0].text };
    };
    const status = await call("auth_status", { tenant: "prod" });
    assert.equal(JSON.parse(status.text).tenant, "prod");
    assert.equal(JSON.parse(status.text).tenant_url, "https://prod.example.invalid");
    const listed = JSON.parse((await call("list_tenants")).text);
    assert.deepEqual(listed.tenants.map((t) => t.id), ["default", "dev", "prod"]);
    assert.doesNotMatch(JSON.stringify(listed), /SECRET_|clientSecret/);
    const noTenant = await call("create_folder", { space_id: "DEV", business_name: "X" });
    assert.ok(noTenant.isError);
    assert.match(noTenant.text, /pass tenant explicitly/);
    const prodWrite = await call("create_folder", { tenant: "prod", space_id: "DEV", business_name: "X" });
    assert.ok(prodWrite.isError);
    assert.match(prodWrite.text, /Safeguard: write disabled/);
    const unknown = await call("list_spaces", { tenant: "qa" });
    assert.match(unknown.text, /Unknown tenant 'qa'/);
  } finally {
    await client.close();
    setTenants([envTenant]);
  }
});
