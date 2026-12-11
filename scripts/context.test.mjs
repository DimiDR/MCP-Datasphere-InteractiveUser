import { test } from "node:test";
import assert from "node:assert/strict";

Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_CLIENT_SECRET: "test",
  DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
  DSP_ACCESS_TOKEN: "", DSP_REFRESH_TOKEN: "", DSP_TOKEN_FILE: "none",
  DSP_ALLOW_READ: "true", DSP_ALLOW_WRITE: "false", DSP_ALLOW_DELETE: "false",
  DSP_ALLOWED_WRITE_SPACES: "", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "", DSP_ALLOW_READ_OBJECT_PREFIXES: "",
});
const { parsePolicy } = await import("../dist/policy.js");
const { runWithContext, currentPolicy, currentCacheScope, currentContext, principalHash, LOCAL_PRINCIPAL } = await import("../dist/context.js");
const { envTenant, setTenants, defaultTenant } = await import("../dist/tenants.js");
const { cacheKey, clearCache, metadataCache } = await import("../dist/cache.js");
const oauth = await import("../dist/oauth.js");
const catalog = await import("../dist/catalog.js");

const perUserTenant = {
  id: "t2", tenantUrl: "https://t2.example.invalid", apiUrl: "https://t2.example.invalid", tenantId: "", spaceId: "", assetId: "",
  oauth: { clientId: "c2", clientSecret: () => "s2", secretConfigured: true, authorizeUrl: "https://t2.example.invalid/authorize", tokenUrl: "https://t2.example.invalid/token", redirectUri: "https://mcp.example/callback", pkce: true },
  policy: parsePolicy({}), tokenFile: null, cliHome: null, identity: "per-user", envTokenImport: false,
};
const alice = { id: "alice-sub", kind: "oidc", email: "alice@example.com", scopes: ["read"] };
const bob = { id: "bob-sub", kind: "oidc", email: "bob@example.com", scopes: ["read"] };
const ctx = (principal, tenant = perUserTenant, extra = {}) => ({ requestId: `r-${principal.id}`, tenant, principal, transport: "http", ...extra });

setTenants([envTenant, perUserTenant]);

test("outside a call the local user works on the default tenant", () => {
  const c = currentContext();
  assert.equal(c.tenant.id, "default");
  assert.equal(c.principal, LOCAL_PRINCIPAL);
  assert.equal(defaultTenant().id, "default");
  assert.deepEqual(currentCacheScope(), { tenantId: "default", principalHash: "local" });
});

test("cache keys require a tenant/principal scope and differ per user and tenant", () => {
  assert.throws(() => cacheKey(undefined, ["x"]), /scope/);
  assert.throws(() => cacheKey({ tenantId: "", principalHash: "p" }, ["x"]), /scope/);
  const a = runWithContext(ctx(alice), () => cacheKey(currentCacheScope(), ["q"]));
  const b = runWithContext(ctx(bob), () => cacheKey(currentCacheScope(), ["q"]));
  const aOther = runWithContext(ctx(alice, envTenant), () => cacheKey(currentCacheScope(), ["q"]));
  assert.notEqual(a, b);
  assert.notEqual(a, aOther);
  assert.ok(a.startsWith(`t2:${principalHash(alice)}:`));
  assert.notEqual(principalHash(alice), principalHash({ ...alice, kind: "api-key" }));
});

test("effective policy comes from the request context", () => {
  const readOnly = parsePolicy({ DSP_ALLOW_READ: "true" });
  const narrowed = parsePolicy({ DSP_ALLOW_READ: "false" });
  assert.equal(runWithContext(ctx(alice, perUserTenant, { policy: narrowed }), () => currentPolicy().read), false);
  assert.equal(runWithContext(ctx(alice), () => currentPolicy().read), readOnly.read);
});

test("tokens are stored per tenant and principal and never shared", () => {
  runWithContext(ctx(alice), () => oauth.saveToken({ access_token: "alice-token", expires_at: Date.now() + 3600_000 }));
  runWithContext(ctx(bob), () => oauth.saveToken({ access_token: "bob-token", expires_at: Date.now() + 3600_000 }));
  assert.equal(runWithContext(ctx(alice), () => oauth.loadToken()?.access_token), "alice-token");
  assert.equal(runWithContext(ctx(bob), () => oauth.loadToken()?.access_token), "bob-token");
  // The shared slot of the default tenant is unaffected.
  assert.equal(oauth.loadToken(), null);
  // A per-user principal on a shared-identity tenant uses the tenant's shared slot.
  assert.equal(oauth.slotFor(envTenant, alice).key, "default|shared");
  assert.equal(oauth.slotFor(perUserTenant, LOCAL_PRINCIPAL).key, "t2|shared");
  runWithContext(ctx(alice), () => oauth.clearToken());
  assert.equal(runWithContext(ctx(alice), () => oauth.loadToken()), null);
  assert.equal(runWithContext(ctx(bob), () => oauth.loadToken()?.access_token), "bob-token");
  runWithContext(ctx(bob), () => oauth.clearToken());
});

test("refresh is single-flight per slot, independent across users", async () => {
  const originalFetch = globalThis.fetch;
  const refreshes = [];
  globalThis.fetch = async (url, options) => {
    const body = new URLSearchParams(String(options.body));
    refreshes.push(body.get("refresh_token"));
    await new Promise((r) => setTimeout(r, 20));
    return new Response(JSON.stringify({ access_token: `new-${body.get("refresh_token")}`, expires_in: 3600 }), { status: 200 });
  };
  try {
    runWithContext(ctx(alice), () => oauth.saveToken({ access_token: "old-a", refresh_token: "ra", expires_at: 1 }));
    runWithContext(ctx(bob), () => oauth.saveToken({ access_token: "old-b", refresh_token: "rb", expires_at: 1 }));
    const results = await Promise.all([
      runWithContext(ctx(alice), () => oauth.getValidAccessToken()),
      runWithContext(ctx(alice), () => oauth.getValidAccessToken()),
      runWithContext(ctx(bob), () => oauth.getValidAccessToken()),
      runWithContext(ctx(bob), () => oauth.getValidAccessToken()),
    ]);
    assert.deepEqual(results, ["new-ra", "new-ra", "new-rb", "new-rb"]);
    assert.deepEqual(refreshes.sort(), ["ra", "rb"]);
    // minValidity forces an early refresh of a token that is valid but about to expire.
    runWithContext(ctx(alice), () => oauth.saveToken({ access_token: "short", refresh_token: "ra2", expires_at: Date.now() + 30_000 }));
    assert.equal(await runWithContext(ctx(alice), () => oauth.getValidAccessToken(undefined, 120_000)), "new-ra2");
  } finally {
    globalThis.fetch = originalFetch;
    runWithContext(ctx(alice), () => oauth.clearToken());
    runWithContext(ctx(bob), () => oauth.clearToken());
  }
});

test("catalog cache never serves one user's Data-Access-Control-filtered result to another", async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options) => {
    const auth = new Headers(options.headers).get("authorization");
    seen.push(auth);
    const who = auth === "Bearer alice-token" ? "ALICE_SPACE" : "BOB_SPACE";
    return new Response(JSON.stringify({ value: [{ name: who }] }), { status: 200 });
  };
  clearCache();
  try {
    runWithContext(ctx(alice), () => oauth.saveToken({ access_token: "alice-token", expires_at: Date.now() + 3600_000 }));
    runWithContext(ctx(bob), () => oauth.saveToken({ access_token: "bob-token", expires_at: Date.now() + 3600_000 }));
    const a1 = await runWithContext(ctx(alice), () => catalog.listSpaces(false));
    const b1 = await runWithContext(ctx(bob), () => catalog.listSpaces(false));
    const a2 = await runWithContext(ctx(alice), () => catalog.listSpaces(false));
    assert.match(JSON.stringify(a1), /ALICE_SPACE/);
    assert.match(JSON.stringify(b1), /BOB_SPACE/);
    assert.doesNotMatch(JSON.stringify(b1), /ALICE_SPACE/);
    assert.match(JSON.stringify(a2), /ALICE_SPACE/);
    assert.deepEqual(seen, ["Bearer alice-token", "Bearer bob-token"], "second alice call is a cache hit, bob is not");
    // Scoped clear only drops one partition.
    runWithContext(ctx(alice), () => clearCache(currentCacheScope()));
    const keys = metadataCache.stats().keys;
    assert.ok(keys.every((k) => !k.startsWith(`t2:${principalHash(alice)}:`)));
    assert.ok(keys.some((k) => k.startsWith(`t2:${principalHash(bob)}:`)));
  } finally {
    globalThis.fetch = originalFetch;
    clearCache();
    runWithContext(ctx(alice), () => oauth.clearToken());
    runWithContext(ctx(bob), () => oauth.clearToken());
  }
});
