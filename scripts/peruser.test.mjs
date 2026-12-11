import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const work = mkdtempSync(join(tmpdir(), "dsp-peruser-"));
const fakeCli = join(work, "fake-cli.mjs");
writeFileSync(fakeCli, `
import { readFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
const secretsPath = args[args.indexOf("--secrets-file") + 1];
const secrets = JSON.parse(readFileSync(secretsPath, "utf8"));
process.stdout.write(JSON.stringify({
  secretKeys: Object.keys(secrets).sort(),
  tokenMatches: secrets.access_token === process.env.EXPECTED_TOKEN,
  home: process.env.HOME, userprofile: process.env.USERPROFILE, secretsPath,
  homeHasSecrets: existsSync(process.env.HOME + "/.@sap/datasphere-cli/.cache/secrets.json"),
  homeHasSettings: existsSync(process.env.HOME + "/.@sap/datasphere-cli/.cache/settings.json"),
}));
`);
const cliTemplate = join(work, "cli-template");

Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_CLIENT_SECRET: "test",
  DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
  DSP_ACCESS_TOKEN: "", DSP_REFRESH_TOKEN: "", DSP_TOKEN_FILE: "none",
  DSP_ALLOW_READ: "true", DSP_ALLOW_WRITE: "false", DSP_ALLOW_DELETE: "false",
  DSP_ALLOWED_WRITE_SPACES: "", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "", DSP_ALLOW_READ_OBJECT_PREFIXES: "",
  DSP_CLI_PATH: fakeCli, DSP_CLI_HOME: cliTemplate, DSP_CLI_SECRETS_MODE: "",
});
const { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } = await import("jose");
const { VaultCipher, FileTokenVault, vaultFromEnv } = await import("../dist/token-vault.js");
const { setupPerUserIdentity, registerConnectRoutes, verifyIdentity, configureConnect } = await import("../dist/oauth-code.js");
const { parseServerConfig } = await import("../dist/server-config.js");
const { createHttpApp, listen } = await import("../dist/http-server.js");
const { parseTenantsFile } = await import("../dist/tenant-registry.js");
const { setTenants, envTenant, listTenants } = await import("../dist/tenants.js");
const { runWithContext, LOCAL_PRINCIPAL } = await import("../dist/context.js");
const oauth = await import("../dist/oauth.js");
const cli = await import("../dist/cli.js");
const { addAuditSink } = await import("../dist/audit.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");

const ISSUER = "https://ias.example.invalid";
const PUBLIC = "https://mcp.example";
const vaultDir = join(work, "vault");
const vaultKey = randomBytes(32).toString("base64");
let keyPair, httpServer, base, auditLog = [], removeSink;
const tokenRequests = [];
let nextTokenEmail = "alice@example.com";
let refreshStatus = 200;
const realFetch = globalThis.fetch;

const fakeJwt = (claims) => `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

async function idToken(sub, email) {
  return new SignJWT({ email, groups: ["DSP_DEV"] }).setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(ISSUER).setAudience("dsp-mcp").setSubject(sub).setIssuedAt().setExpirationTime("5m").sign(keyPair.privateKey);
}

const tenantsJson = JSON.stringify({ tenants: [
  { id: "pu", tenantUrl: "https://pu.example.invalid", tokenFile: "none",
    oauth: { clientId: "pu-client", clientSecretRef: "env:DSP_OAUTH_CLIENT_SECRET", authorizeUrl: "https://pu.auth.example.invalid/oauth/authorize", tokenUrl: "https://pu.auth.example.invalid/oauth/token" },
    policy: { allowWrite: true, writeSpaces: ["DEV"] }, identity: { mode: "per-user" } },
] });

before(async () => {
  keyPair = await generateKeyPair("RS256");
  const keySet = createLocalJWKSet({ keys: [{ ...(await exportJWK(keyPair.publicKey)), kid: "k1", alg: "RS256" }] });
  setTenants([envTenant, ...parseTenantsFile(tenantsJson, work, work).tenants]);
  // Token endpoint of the per-user tenant is mocked; everything else (the local MCP server) passes through.
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === "https://pu.auth.example.invalid/oauth/token") {
      const body = new URLSearchParams(String(init.body));
      tokenRequests.push(Object.fromEntries(body));
      if (body.get("grant_type") === "refresh_token") {
        if (refreshStatus !== 200) return new Response('{"error":"invalid_grant"}', { status: refreshStatus });
        return new Response(JSON.stringify({ access_token: fakeJwt({ email: "alice@example.com", n: 2 }), expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ access_token: fakeJwt({ email: nextTokenEmail, user_name: nextTokenEmail }), refresh_token: `rt-${nextTokenEmail}`, expires_in: 3600 }), { status: 200 });
    }
    return realFetch(url, init);
  };
  const setup = setupPerUserIdentity({ tenants: listTenants(), publicUrl: PUBLIC, root: work, env: { DSP_VAULT_KEY: vaultKey, DSP_VAULT_DIR: vaultDir } });
  assert.deepEqual(setup, { enabled: true, vault: "file" });
  const server = parseServerConfig({ DSP_TRANSPORT: "http-streamable", DSP_OIDC_ISSUER: ISSUER, DSP_OIDC_AUDIENCE: "dsp-mcp", DSP_OIDC_ROLE_MAP: "DSP_DEV:developer", DSP_PUBLIC_URL: PUBLIC });
  httpServer = await listen(createHttpApp({ server, oidcKeySet: keySet, extraRoutes: registerConnectRoutes }), "127.0.0.1", 0);
  base = `http://127.0.0.1:${httpServer.address().port}`;
  removeSink = addAuditSink((r) => auditLog.push(r));
});

after(async () => {
  removeSink?.();
  globalThis.fetch = realFetch;
  configureConnect(null);
  oauth.setPerUserTokenPersistence(null);
  setTenants([envTenant]);
  await new Promise((r) => httpServer.close(r));
  rmSync(work, { recursive: true, force: true });
});

async function connect(token) {
  const client = new Client({ name: "peruser-test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/t/pu/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const call = async (client, name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { isError: Boolean(r.isError), text: r.content?.[0]?.text ?? "" };
};
const localUrl = (u) => u.replace(PUBLIC, base);

async function connectFlow(client) {
  const link = JSON.parse((await call(client, "login_interactive")).text);
  assert.ok(link.connect_url.startsWith(`${PUBLIC}/connect?ticket=`));
  const redirect = await fetch(localUrl(link.connect_url), { redirect: "manual" });
  assert.equal(redirect.status, 302);
  const location = new URL(redirect.headers.get("location"));
  return { link, location };
}

test("vault cipher: authenticated, slot-bound, rotatable", () => {
  const k1 = randomBytes(32), k2 = randomBytes(32);
  const c1 = new VaultCipher(k1);
  const sealed = c1.encrypt("secret-token", "token:pu|alice");
  assert.doesNotMatch(sealed, /secret-token/);
  assert.equal(c1.decrypt(sealed, "token:pu|alice"), "secret-token");
  assert.equal(c1.decrypt(sealed, "token:pu|bob"), null, "copying a file to another slot does not decrypt");
  const parts = sealed.split(".");
  parts[3] = Buffer.from("tampered").toString("base64url");
  assert.equal(c1.decrypt(parts.join("."), "token:pu|alice"), null);
  assert.equal(c1.decrypt("garbage", "x"), null);
  const rotated = new VaultCipher(k2, [k1]);
  assert.equal(rotated.decrypt(sealed, "token:pu|alice"), "secret-token");
  assert.ok(rotated.isStale(sealed));
  assert.equal(new VaultCipher(k2).decrypt(sealed, "token:pu|alice"), null);
  assert.notEqual(c1.derive("connect").encrypt("x", "a").split(".")[1], sealed.split(".")[1], "derived keys differ");
  assert.throws(() => new VaultCipher(randomBytes(16)), /32 bytes/);
  assert.throws(() => vaultFromEnv(work, {}), /DSP_VAULT_KEY/);
  assert.equal(vaultFromEnv(work, { DSP_VAULT: "memory" }).kind, "memory");
  assert.throws(() => vaultFromEnv(work, { DSP_VAULT_KEY: "dG9vIHNob3J0" }), /32 bytes/);
  const vcap = JSON.stringify({ "user-provided": [{ name: "dsp-mcp-secrets", credentials: { vaultKey: k1.toString("base64") } }] });
  const fromRef = vaultFromEnv(work, { DSP_VAULT: "memory", DSP_VAULT_KEY_REF: "vcap:dsp-mcp-secrets/vaultKey", VCAP_SERVICES: vcap });
  assert.equal(fromRef.cipher.decrypt(sealed, "token:pu|alice"), "secret-token", "vault key from a CF user-provided service");
});

test("file vault stores encrypted tokens under opaque names", () => {
  const dir = join(work, "fv");
  const vault = new FileTokenVault(dir, new VaultCipher(randomBytes(32)));
  vault.save("pu|abc", { access_token: "plain-access", refresh_token: "plain-refresh", obtained_at: "now" });
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  assert.doesNotMatch(files[0], /pu|abc/);
  const raw = readFileSync(join(dir, files[0]), "utf8");
  assert.doesNotMatch(raw, /plain-access|plain-refresh/);
  assert.equal(vault.load("pu|abc").refresh_token, "plain-refresh");
  assert.equal(new FileTokenVault(dir, new VaultCipher(randomBytes(32))).load("pu|abc"), null, "wrong key reads nothing");
  vault.delete("pu|abc");
  assert.equal(vault.load("pu|abc"), null);
});

test("startup fails closed without public URL or vault key", () => {
  const tenants = parseTenantsFile(tenantsJson, work, work).tenants;
  assert.throws(() => setupPerUserIdentity({ tenants, root: work, env: { DSP_VAULT_KEY: vaultKey } }), /DSP_PUBLIC_URL/);
  assert.throws(() => setupPerUserIdentity({ tenants, publicUrl: "http://mcp", root: work, env: { DSP_VAULT_KEY: vaultKey } }), /https/);
  assert.throws(() => setupPerUserIdentity({ tenants, publicUrl: PUBLIC, root: work, env: {} }), /DSP_VAULT_KEY/);
  // Restore the configuration used by the HTTP tests.
  setupPerUserIdentity({ tenants: listTenants(), publicUrl: PUBLIC, root: work, env: { DSP_VAULT_KEY: vaultKey, DSP_VAULT_DIR: vaultDir } });
});

test("connect flow: PKCE, single-use ticket and state, identity binding, per-user isolation", async () => {
  const alice = await connect(await idToken("alice-sub", "alice@example.com"));
  const bob = await connect(await idToken("bob-sub", "bob@example.com"));
  try {
    const before = await call(alice, "list_spaces");
    assert.ok(before.isError);
    assert.match(before.text, /RECONNECT_REQUIRED/);

    const { link, location } = await connectFlow(alice);
    assert.equal(location.origin + location.pathname, "https://pu.auth.example.invalid/oauth/authorize");
    assert.equal(location.searchParams.get("redirect_uri"), `${PUBLIC}/callback`);
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    const challenge = location.searchParams.get("code_challenge");
    const state = location.searchParams.get("state");
    assert.ok(challenge && state);
    assert.doesNotMatch(state, /alice/, "state is encrypted");
    assert.equal((await fetch(localUrl(link.connect_url), { redirect: "manual" })).status, 400, "ticket is single-use");

    nextTokenEmail = "alice@example.com";
    const cb = await fetch(`${base}/callback?code=code-1&state=${encodeURIComponent(state)}`);
    assert.equal(cb.status, 200);
    assert.match(await cb.text(), /Connected/);
    const exchange = tokenRequests.find((r) => r.code === "code-1");
    assert.equal(createHash("sha256").update(exchange.code_verifier).digest("base64url"), challenge, "PKCE verifier matches");
    assert.equal(exchange.redirect_uri, `${PUBLIC}/callback`);
    assert.equal((await fetch(`${base}/callback?code=code-1&state=${encodeURIComponent(state)}`)).status, 400, "state is single-use");
    assert.equal((await fetch(`${base}/callback?code=x&state=forged`)).status, 400);

    const aliceStatus = JSON.parse((await call(alice, "auth_status")).text);
    assert.equal(aliceStatus.authenticated, true);
    assert.equal(aliceStatus.identity, "per-user");
    assert.equal(aliceStatus.safeguard.write, true, "per-user identity may write within the tenant ceiling");
    assert.equal(JSON.parse((await call(bob, "auth_status")).text).authenticated, false, "bob is not connected by alice's login");
    assert.ok(readdirSync(vaultDir).length >= 1);
    assert.doesNotMatch(readdirSync(vaultDir).map((f) => readFileSync(join(vaultDir, f), "utf8")).join(), /rt-alice/);
    assert.ok(auditLog.some((r) => r.event === "connect_completed" && r.user === "alice@example.com" && r.datasphereUser === "alice@example.com"));

    // Bob tries to bind alice's Datasphere account to his MCP identity -> rejected, nothing stored.
    const bobFlow = await connectFlow(bob);
    nextTokenEmail = "alice@example.com";
    const mismatch = await fetch(`${base}/callback?code=code-2&state=${encodeURIComponent(bobFlow.location.searchParams.get("state"))}`);
    assert.equal(mismatch.status, 403);
    assert.equal(JSON.parse((await call(bob, "auth_status")).text).authenticated, false);
    assert.ok(auditLog.some((r) => r.event === "connect_failed" && r.reason === "identity_mismatch"));

    const out = await call(alice, "logout");
    assert.equal(out.isError, false);
    assert.equal(JSON.parse((await call(alice, "auth_status")).text).authenticated, false);
  } finally {
    await alice.close();
    await bob.close();
  }
});

test("identity check rules", () => {
  const token = { access_token: fakeJwt({ email: "Alice@Example.com" }) };
  assert.equal(verifyIdentity({ id: "a", kind: "oidc", email: "alice@example.com" }, token, "email").ok, true);
  assert.equal(verifyIdentity({ id: "a", kind: "oidc", email: "eve@example.com" }, token, "email").ok, false);
  assert.equal(verifyIdentity({ id: "k", kind: "api-key" }, token, "email").ok, false, "API keys cannot bind accounts by default");
  assert.equal(verifyIdentity({ id: "k", kind: "api-key" }, token, "off").ok, true);
});

test("expired per-user refresh token yields RECONNECT_REQUIRED and clears the slot", async () => {
  const tenant = listTenants().find((t) => t.id === "pu");
  const principal = { id: "carol-sub", kind: "oidc", email: "carol@example.com", scopes: ["read"] };
  const slot = oauth.slotFor(tenant, principal);
  oauth.saveToken({ access_token: "old", refresh_token: "rt-carol", expires_at: 1 }, slot);
  refreshStatus = 400;
  try {
    await assert.rejects(oauth.getValidAccessToken(slot), (e) => e.code === "RECONNECT_REQUIRED");
    assert.equal(oauth.loadToken(slot), null);
    refreshStatus = 200;
    oauth.saveToken({ access_token: "old", refresh_token: "rt-carol", expires_at: 1 }, slot);
    assert.match(await oauth.getValidAccessToken(slot), /^eyJ/);
    assert.ok(auditLog.some((r) => r.event === "token_refresh" && r.status === "success" && r.tenant === "pu"));
  } finally {
    refreshStatus = 200;
    oauth.clearToken(slot);
  }
});

test("CLI secrets contain only tenantUrl + access_token by default", () => {
  const tenant = listTenants().find((t) => t.id === "pu");
  const token = { access_token: "a", refresh_token: "r", obtained_at: "" };
  assert.deepEqual(Object.keys(cli.buildCliSecrets(tenant, token, "access-token")).sort(), ["access_token", "tenantUrl"]);
  const full = cli.buildCliSecrets(tenant, token, "full");
  assert.equal(full.refresh_token, "r");
  assert.equal(full.client_secret, "test");
});

test("CLI runner over HTTP: per-call HOME from template without secrets, access token only, cleanup", async () => {
  mkdirSync(join(cliTemplate, ".@sap", "datasphere-cli", ".cache"), { recursive: true });
  writeFileSync(join(cliTemplate, ".@sap", "datasphere-cli", ".cache", "settings.json"), '{"host":"https://pu.example.invalid"}');
  writeFileSync(join(cliTemplate, ".@sap", "datasphere-cli", ".cache", "secrets.json"), '{"access_token":"stale-global"}');
  const tenant = { ...listTenants().find((t) => t.id === "pu"), cliHome: cliTemplate };
  const principal = { id: "dave-sub", kind: "oidc", email: "dave@example.com", scopes: ["read"] };
  const slot = oauth.slotFor(tenant, principal);
  oauth.saveToken({ access_token: "tok-dave", refresh_token: "rt-dave", expires_at: Date.now() + 3600_000 }, slot);
  process.env.EXPECTED_TOKEN = "tok-dave";
  try {
    const result = await runWithContext({ requestId: "r1", tenant, principal, transport: "http" },
      () => cli.datasphereCliRun({ args: ["spaces", "list"], noCache: true }));
    assert.equal(result.ok, true, result.stderr);
    const seen = JSON.parse(result.stdout);
    assert.deepEqual(seen.secretKeys, ["access_token", "tenantUrl"]);
    assert.equal(seen.tokenMatches, true);
    assert.equal(seen.home, seen.userprofile);
    assert.ok(seen.home.startsWith(join(seen.secretsPath, "..")), "HOME lives inside the per-call directory");
    assert.equal(seen.homeHasSecrets, false, "template secrets.json is never copied");
    assert.equal(seen.homeHasSettings, true, "discovery/settings are copied");
    assert.equal(existsSync(seen.secretsPath), false, "per-call directory removed after the run");
    assert.equal(existsSync(join(cliTemplate, ".@sap", "datasphere-cli", ".cache", "secrets.json")), false, "template is scrubbed");

    process.env.DSP_CLI_SECRETS_MODE = "full";
    await assert.rejects(runWithContext({ requestId: "r2", tenant, principal, transport: "http" },
      () => cli.datasphereCliRun({ args: ["spaces", "list"], noCache: true })), /not allowed in HTTP mode/);
  } finally {
    process.env.DSP_CLI_SECRETS_MODE = "";
    oauth.clearToken(slot);
  }
});

test("CLI runner in stdio keeps the shared tenant home", async () => {
  const slot = oauth.slotFor(envTenant, LOCAL_PRINCIPAL);
  oauth.saveToken({ access_token: "tok-local", expires_at: Date.now() + 3600_000 }, slot);
  process.env.EXPECTED_TOKEN = "tok-local";
  try {
    const result = await cli.datasphereCliRun({ args: ["spaces", "list"], noCache: true });
    const seen = JSON.parse(result.stdout);
    assert.equal(seen.home, cliTemplate);
    assert.deepEqual(seen.secretKeys, ["access_token", "tenantUrl"]);
    assert.equal(existsSync(seen.secretsPath), false);
  } finally {
    oauth.clearToken(slot);
  }
});

test("fair CLI queue: one user's burst does not starve another user", async () => {
  const queue = new cli.FairCliQueue({ global: 2, perTenant: 2, perUser: 1 });
  const order = [];
  const job = (label, ms) => () => new Promise((r) => { order.push(`start:${label}`); setTimeout(() => { order.push(`end:${label}`); r(label); }, ms); });
  await Promise.all([
    queue.run("t", "alice", job("a1", 30)),
    queue.run("t", "alice", job("a2", 30)),
    queue.run("t", "alice", job("a3", 30)),
    queue.run("t", "bob", job("b1", 5)),
  ]);
  assert.ok(order.indexOf("start:b1") < order.indexOf("start:a2"), `bob starts before alice's second job: ${order}`);
  let active = 0, peak = 0;
  const counted = () => async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 5)); active--; };
  await Promise.all(Array.from({ length: 8 }, (_, i) => queue.run("t", `u${i}`, counted())));
  assert.equal(peak, 2, "global limit holds");
  assert.ok(queue.idle(), "idle keys are released");
});

test("stale per-call directories are swept on startup", () => {
  const dir = join(work, "sweep");
  mkdirSync(join(dir, "dsp-mcp-cli-old"), { recursive: true });
  mkdirSync(join(dir, "dsp-mcp-cli-new"), { recursive: true });
  mkdirSync(join(dir, "other-old"), { recursive: true });
  const old = new Date(Date.now() - 2 * 3600_000);
  utimesSync(join(dir, "dsp-mcp-cli-old"), old, old);
  utimesSync(join(dir, "other-old"), old, old);
  assert.equal(cli.sweepStaleCliDirs(3600_000, dir), 1);
  assert.deepEqual(readdirSync(dir).sort(), ["dsp-mcp-cli-new", "other-old"]);
});
