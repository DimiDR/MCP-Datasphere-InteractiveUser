import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";

Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_CLIENT_SECRET: "test",
  DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
  DSP_ACCESS_TOKEN: "", DSP_REFRESH_TOKEN: "", DSP_TOKEN_FILE: "none",
  DSP_ALLOW_READ: "true", DSP_ALLOW_WRITE: "false", DSP_ALLOW_DELETE: "false",
  DSP_ALLOWED_WRITE_SPACES: "", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "", DSP_ALLOW_READ_OBJECT_PREFIXES: "",
});
const { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } = await import("jose");
const { parseServerConfig, assertHttpAuthConfigured, parseApiKeys } = await import("../dist/server-config.js");
const { createHttpApp, listen } = await import("../dist/http-server.js");
const { parseTenantsFile } = await import("../dist/tenant-registry.js");
const { setTenants, envTenant } = await import("../dist/tenants.js");
const { addAuditSink, redact } = await import("../dist/audit.js");
const { effectivePolicy } = await import("../dist/tool-policy.js");
const { parsePolicy } = await import("../dist/policy.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");

const KEYS = {
  viewer: "v".repeat(40),
  developer: "d".repeat(40),
  admin: "a".repeat(40),
};
const ISSUER = "https://ias.example.invalid";
const AUDIENCE = "dsp-mcp";
let keyPair, keySet, httpServer, base, auditLog = [], removeSink;

async function idToken(claims = {}, options = {}) {
  let jwt = new SignJWT({ email: "alice@example.com", groups: ["DSP_DEV"], ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience(options.audience ?? AUDIENCE)
    .setSubject(options.sub ?? "alice-sub")
    .setIssuedAt();
  jwt = jwt.setExpirationTime(options.exp ?? "5m");
  return jwt.sign(keyPair.privateKey);
}

const tenantsJson = JSON.stringify({ tenants: [
  { id: "dev", tenantUrl: "https://dev.example.invalid", tokenFile: "none",
    oauth: { clientId: "c", clientSecretRef: "env:DSP_OAUTH_CLIENT_SECRET", authorizeUrl: "https://dev.example.invalid/a", tokenUrl: "https://dev.example.invalid/t" },
    policy: { allowWrite: true, writeSpaces: ["DEV"] }, identity: { mode: "shared" } },
] });

before(async () => {
  keyPair = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(keyPair.publicKey)), kid: "k1", alg: "RS256" };
  keySet = createLocalJWKSet({ keys: [jwk] });
  setTenants([envTenant, ...parseTenantsFile(tenantsJson, tmpdir(), tmpdir()).tenants]);
  const server = parseServerConfig({
    DSP_TRANSPORT: "http-streamable", DSP_HTTP_ADDR: "127.0.0.1:0",
    DSP_API_KEYS: `${KEYS.viewer}:viewer:ci-viewer,${KEYS.developer}:developer:ci-dev,${KEYS.admin}:admin:ci-admin`,
    DSP_OIDC_ISSUER: ISSUER, DSP_OIDC_AUDIENCE: AUDIENCE, DSP_OIDC_ROLE_MAP: "DSP_DEV:developer,DSP_VIEW:viewer",
    DSP_MULTI_ROUTE: "true", DSP_ALLOWED_ORIGINS: "https://allowed.example", DSP_RATE_LIMIT_PER_MINUTE: "1000",
    DSP_PUBLIC_URL: "https://mcp.example",
  });
  const app = createHttpApp({ server, oidcKeySet: keySet });
  httpServer = await listen(app, "127.0.0.1", 0);
  base = `http://127.0.0.1:${httpServer.address().port}`;
  removeSink = addAuditSink((r) => auditLog.push(r));
});

after(async () => {
  removeSink?.();
  setTenants([envTenant]);
  await new Promise((r) => httpServer.close(r));
});

async function connect(path, token) {
  const client = new Client({ name: "http-test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}${path}`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

async function callText(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  return { isError: Boolean(r.isError), text: r.content?.[0]?.text ?? "" };
}

function rawPost(path, headers = {}, body = { jsonrpc: "2.0", id: 1, method: "tools/list" }) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("server config fails closed", () => {
  assert.throws(() => assertHttpAuthConfigured(parseServerConfig({ DSP_TRANSPORT: "http-streamable" })), /requires client authentication/);
  assert.throws(() => parseServerConfig({ DSP_OIDC_ISSUER: ISSUER }), /DSP_OIDC_AUDIENCE is required/);
  assert.throws(() => parseServerConfig({ DSP_OIDC_ISSUER: "http://ias", DSP_OIDC_AUDIENCE: "x" }), /https/);
  assert.throws(() => parseApiKeys("short:viewer"), /at least 32/);
  assert.throws(() => parseApiKeys(`${"x".repeat(32)}:root`), /unknown profile/);
  assert.throws(() => parseServerConfig({ DSP_TRANSPORT: "sse" }), /DSP_TRANSPORT/);
  assert.equal(parseServerConfig({ DSP_TRANSPORT: "http" }).transport, "http-streamable");
  assert.equal(parseServerConfig({}).host, "127.0.0.1", "binds to localhost unless configured");
  const vcap = JSON.stringify({ "user-provided": [{ name: "dsp-mcp-secrets", credentials: { apiKeys: `${KEYS.viewer}:viewer:from-vcap` } }] });
  assert.equal(parseServerConfig({ DSP_API_KEYS_REF: "vcap:dsp-mcp-secrets/apiKeys", VCAP_SERVICES: vcap }).apiKeys[0].name, "from-vcap");
  const ias = JSON.stringify({ identity: [{ name: "dsp-mcp-ias", credentials: { url: "https://t.accounts.ondemand.com", clientid: "ias-client" } }] });
  const fromIas = parseServerConfig({ DSP_OIDC_VCAP_SERVICE: "dsp-mcp-ias", VCAP_SERVICES: ias });
  assert.equal(fromIas.oidc.issuer, "https://t.accounts.ondemand.com");
  assert.equal(fromIas.oidc.audience, "ias-client");
  assert.throws(() => parseServerConfig({ DSP_OIDC_VCAP_SERVICE: "missing", VCAP_SERVICES: ias }), /not bound/);
});

test("health is public, MCP routes require a bearer token", async () => {
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, "ok");
  const anonymous = await rawPost("/mcp");
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get("www-authenticate"), /Bearer realm=.*resource_metadata="https:\/\/mcp\.example\/\.well-known\/oauth-protected-resource"/);
  assert.equal((await rawPost("/mcp", { Authorization: "Bearer wrong-key" })).status, 401);
  assert.equal((await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${KEYS.viewer}` } })).status, 405);
  const meta = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
  assert.deepEqual(meta.authorization_servers, [ISSUER]);
  assert.equal((await rawPost("/mcp", { Authorization: `Bearer ${KEYS.viewer}` }, "{bad json")).status, 400);
  assert.equal((await rawPost("/mcp", { Authorization: `Bearer ${KEYS.viewer}`, Origin: "https://evil.example" })).status, 403);
  assert.notEqual((await rawPost("/mcp", { Authorization: `Bearer ${KEYS.viewer}`, Origin: "https://allowed.example" })).status, 403);
  assert.ok(auditLog.some((r) => r.event === "auth_failed" && r.status === 401));
});

test("OIDC (IAS) tokens: issuer, audience, expiry and role mapping are enforced", async () => {
  const good = await idToken();
  const client = await connect("/mcp", good);
  try {
    const status = JSON.parse((await callText(client, "auth_status")).text);
    assert.equal(status.tenant, "default");
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === "run_task_chain"), "developer sees task tools");
    assert.ok(!tools.some((t) => t.name === "list_users"), "developer does not see admin tools");
  } finally { await client.close(); }
  assert.equal((await rawPost("/mcp", { Authorization: `Bearer ${await idToken({}, { audience: "other-app" })}` })).status, 401);
  assert.equal((await rawPost("/mcp", { Authorization: `Bearer ${await idToken({}, { issuer: "https://evil.example" })}` })).status, 401);
  assert.equal((await rawPost("/mcp", { Authorization: `Bearer ${await idToken({}, { exp: Math.floor(Date.now() / 1000) - 3600 })}` })).status, 401);
  const noRole = await rawPost("/mcp", { Authorization: `Bearer ${await idToken({ groups: ["SOMETHING_ELSE"] })}` });
  assert.equal(noRole.status, 403);
  assert.match(noRole.headers.get("www-authenticate"), /insufficient_scope/);
});

test("scopes hide and block tools; shared identity is read-only over HTTP", async () => {
  const viewer = await connect("/t/dev/mcp", KEYS.viewer);
  try {
    const { tools } = await viewer.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("list_spaces"));
    for (const hidden of ["run_task_chain", "create_folder", "cli_create_connection", "list_users"]) assert.ok(!names.includes(hidden), hidden);
    assert.ok(!tools.some((t) => t.inputSchema.properties?.tenant), "pinned route has no tenant parameter");
    const cliWrite = await callText(viewer, "datasphere_cli_run", { args: ["objects", "views", "create", "--space", "DEV", "--input", "{}"] });
    assert.ok(cliWrite.isError);
    assert.match(cliWrite.text, /Forbidden: 'datasphere_cli_run' needs scope write/);
    assert.ok(auditLog.some((r) => r.event === "auth_scope_denied" && r.user === "ci-viewer"));
    const login = await callText(viewer, "login_interactive");
    assert.match(login.text, /shared Datasphere token/);
    const logout = await callText(viewer, "logout");
    assert.match(logout.text, /cannot be removed over HTTP/);
  } finally { await viewer.close(); }

  const dev = await connect("/t/dev/mcp", KEYS.developer);
  try {
    const status = JSON.parse((await callText(dev, "auth_status")).text);
    assert.equal(status.tenant, "dev");
    assert.equal(status.safeguard.write, false, "tenant allows write, but shared identity over HTTP is locked");
    const write = await callText(dev, "create_folder", { space_id: "DEV", business_name: "X" });
    assert.ok(write.isError);
    assert.match(write.text, /Safeguard: write disabled/);
  } finally { await dev.close(); }
});

test("unknown tenant routes return 404 only after authentication", async () => {
  assert.equal((await rawPost("/t/nope/mcp")).status, 401);
  assert.equal((await rawPost("/t/nope/mcp", { Authorization: `Bearer ${KEYS.viewer}` })).status, 404);
});

test("aggregated /multi/mcp requires tenant and is read-only", async () => {
  const admin = await connect("/multi/mcp", KEYS.admin);
  try {
    const { tools } = await admin.listTools();
    assert.ok(tools.every((t) => t.inputSchema.required?.includes("tenant")), "tenant is mandatory");
    for (const hidden of ["run_task_chain", "create_folder", "cli_create_connection"]) assert.ok(!tools.some((t) => t.name === hidden));
    assert.ok(tools.some((t) => t.name === "list_users"), "admin read tools stay available");
    const status = JSON.parse((await callText(admin, "auth_status", { tenant: "dev" })).text);
    assert.equal(status.tenant, "dev");
    assert.equal(status.safeguard.write, false);
    const cliWrite = await callText(admin, "datasphere_cli_run", { tenant: "dev", args: ["objects", "views", "create", "--space", "DEV", "--input", "{}"] });
    assert.match(cliWrite.text, /Safeguard: write disabled/);
  } finally { await admin.close(); }
});

test("server file paths are disabled over HTTP unless a workspace is configured", async () => {
  const viewer = await connect("/mcp", KEYS.viewer);
  try {
    const r = await callText(viewer, "datasphere_cli_run", { args: ["objects", "views", "list", "--space", "DEV"], working_directory: "C:/Windows" });
    assert.ok(r.isError);
    assert.match(r.text, /server file paths .* are disabled over HTTP/);
  } finally { await viewer.close(); }
});

test("audit events carry request id, user and tenant; secrets are redacted", async () => {
  auditLog.length = 0;
  const viewer = await connect("/t/dev/mcp", KEYS.viewer);
  try {
    await callText(viewer, "search_catalog", { query: "password=hunter2 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl" });
  } finally { await viewer.close(); }
  const start = auditLog.find((r) => r.event === "tool_call_start" && r.tool === "search_catalog");
  const end = auditLog.find((r) => r.event === "tool_call_end" && r.tool === "search_catalog");
  assert.ok(start && end);
  assert.equal(start.user, "ci-viewer");
  assert.equal(start.tenant, "dev");
  assert.equal(start.requestId, end.requestId);
  assert.ok(typeof end.durationMs === "number");
  const serialized = JSON.stringify(auditLog);
  assert.doesNotMatch(serialized, /hunter2/);
  assert.doesNotMatch(serialized, /eyJzdWIiOiIxIn0/);
  assert.deepEqual(redact({ client_secret: "x", nested: { Authorization: "Bearer abcdefghijk" }, ok: true, has_refresh_token: true }),
    { client_secret: "[REDACTED]", nested: { Authorization: "[REDACTED]" }, ok: true, has_refresh_token: true });
});

test("per-principal rate limit returns 429 with Retry-After", async () => {
  const server = parseServerConfig({ DSP_TRANSPORT: "http-streamable", DSP_API_KEYS: `${KEYS.viewer}:viewer`, DSP_RATE_LIMIT_PER_MINUTE: "2" });
  const limited = await listen(createHttpApp({ server }), "127.0.0.1", 0);
  try {
    const url = `http://127.0.0.1:${limited.address().port}/mcp`;
    const post = () => fetch(url, { method: "POST", headers: { Authorization: `Bearer ${KEYS.viewer}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    assert.notEqual((await post()).status, 429);
    assert.notEqual((await post()).status, 429);
    const third = await post();
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get("retry-after")) >= 1);
  } finally {
    await new Promise((r) => limited.close(r));
  }
});

test("effective policy = tenant ceiling AND scopes AND route/identity locks", () => {
  const tenantPolicy = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOW_DELETE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });
  const ro = parsePolicy({});
  const p = (scopes, tool, extra = {}) => effectivePolicy({ tenantPolicy, scopes, tool, ...extra });
  assert.equal(p(["read"], "datasphere_cli_run").write, false);
  assert.equal(p(["read", "write"], "datasphere_cli_run").write, true);
  assert.equal(p(["read", "write"], "datasphere_cli_run").delete, false);
  assert.equal(p(["read", "task-run"], "run_task_chain").write, true, "task-run scope enables task writes");
  assert.equal(p(["read", "write"], "run_task_chain").write, false, "write scope alone does not run tasks");
  assert.equal(p(["read", "connections"], "cli_create_connection").write, true);
  assert.equal(p(["read", "write", "delete"], "datasphere_cli_run", { readOnlyRoute: true }).write, false);
  assert.equal(p(["read", "write", "delete"], "datasphere_cli_run", { sharedIdentityOverHttp: true }).delete, false);
  assert.equal(effectivePolicy({ tenantPolicy: ro, scopes: ["read", "write", "delete"], tool: "datasphere_cli_run" }).write, false, "roles never widen the ceiling");
  assert.deepEqual(p(["read", "write"], "datasphere_cli_run").writeSpaces, ["DEV"]);
});
