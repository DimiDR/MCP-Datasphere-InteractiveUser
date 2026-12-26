import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";

Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test",
  DSP_OAUTH_CLIENT_SECRET: "test",
  DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token",
  DSP_TENANT_URL: "https://example.invalid",
  DSP_ACCESS_TOKEN: "",
  DSP_REFRESH_TOKEN: "",
  DSP_TOKEN_FILE: "none",
  DSP_ALLOW_READ: "true",
  DSP_ALLOW_WRITE: "false",
  DSP_ALLOW_DELETE: "false",
});

const { parseServerConfig } = await import("../dist/server-config.js");
const { createHttpApp, listen } = await import("../dist/http-server.js");
const {
  setupOAuthFacade,
  registerOAuthFacadeRoutes,
  configureOAuthFacade,
  redirectUriAllowed,
  isLoopbackHttpUrl,
  authorizationServerMetadata,
  getOAuthFacadeConfig,
} = await import("../dist/oauth-facade.js");
const { VaultCipher } = await import("../dist/token-vault.js");

const PUBLIC = "https://mcp.example";
const ISSUER = "https://ias.example.invalid";
const AUDIENCE = "dsp-mcp-oidc";
const UPSTREAM_ID = "upstream-client";
const UPSTREAM_SECRET = "upstream-secret-value";
const VAULT_KEY = randomBytes(32).toString("base64");

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function facadeEnv(extra = {}) {
  return {
    DSP_OAUTH_FACADE: "true",
    DSP_PUBLIC_URL: PUBLIC,
    DSP_OIDC_ISSUER: ISSUER,
    DSP_OIDC_AUDIENCE: AUDIENCE,
    DSP_OIDC_ALLOW_INSECURE_ISSUER: "true",
    DSP_ALLOW_INSECURE_PUBLIC_URL: "true",
    DSP_OAUTH_UPSTREAM_CLIENT_ID: UPSTREAM_ID,
    DSP_OAUTH_UPSTREAM_CLIENT_SECRET_REF: "env:UPSTREAM_SECRET",
    UPSTREAM_SECRET,
    DSP_VAULT_KEY: VAULT_KEY,
    DSP_OAUTH_FACADE_UPSTREAM: "ias",
    ...extra,
  };
}

async function startApp(envOverrides = {}, { tokenField } = {}) {
  const env = facadeEnv(envOverrides);
  if (tokenField) env.DSP_OAUTH_FACADE_TOKEN_FIELD = tokenField;
  const server = parseServerConfig({
    DSP_TRANSPORT: "http-streamable",
    DSP_HTTP_ADDR: "127.0.0.1:0",
    DSP_API_KEYS: `${"k".repeat(32)}:viewer:ci`,
    DSP_OIDC_ISSUER: ISSUER,
    DSP_OIDC_AUDIENCE: AUDIENCE,
    DSP_OIDC_ALLOW_INSECURE_ISSUER: "true",
    DSP_PUBLIC_URL: PUBLIC,
    DSP_ALLOW_INSECURE_PUBLIC_URL: "true",
    DSP_OAUTH_FACADE: "true",
    DSP_CONNECT_RATE_LIMIT_PER_MINUTE: "10000",
  });
  const facade = setupOAuthFacade({
    enabled: true,
    publicUrl: PUBLIC,
    oidcConfigured: true,
    root: tmpdir(),
    env,
  });
  assert.equal(facade.enabled, true);
  const app = createHttpApp({
    server,
    extraRoutes: (expressApp, helpers) => registerOAuthFacadeRoutes(expressApp, helpers),
  });
  const httpServer = await listen(app, "127.0.0.1", 0);
  const base = `http://127.0.0.1:${httpServer.address().port}`;
  return { httpServer, base, env };
}

let originalFetch;

before(() => {
  originalFetch = globalThis.fetch;
});

after(() => {
  globalThis.fetch = originalFetch;
  configureOAuthFacade(null);
});

beforeEach(() => {
  globalThis.fetch = originalFetch;
});

test("redirectUriAllowed: exact match and RFC 8252 loopback port tolerance", () => {
  assert.equal(redirectUriAllowed(["https://app.example/cb"], "https://app.example/cb"), true);
  assert.equal(redirectUriAllowed(["https://app.example/cb"], "https://app.example/other"), false);
  assert.equal(redirectUriAllowed(["http://127.0.0.1:9/cb"], "http://127.0.0.1:54321/cb"), true);
  assert.equal(redirectUriAllowed(["http://localhost:9/cb"], "http://localhost:1111/cb"), true);
  assert.equal(redirectUriAllowed(["http://[::1]:9/cb"], "http://[::1]:2222/cb"), true);
  assert.equal(redirectUriAllowed(["http://127.0.0.1:9/cb"], "http://127.0.0.1:9/other"), false);
  assert.equal(redirectUriAllowed(["http://127.0.0.1:9/cb"], "https://127.0.0.1:9/cb"), false);
  assert.equal(isLoopbackHttpUrl(new URL("http://127.0.0.1:1/x")), true);
  assert.equal(isLoopbackHttpUrl(new URL("https://127.0.0.1/x")), false);
});

test("setupOAuthFacade fails fast when required config is missing", () => {
  assert.equal(setupOAuthFacade({ enabled: false, oidcConfigured: false, root: tmpdir() }).enabled, false);

  assert.throws(
    () => setupOAuthFacade({ enabled: true, oidcConfigured: true, root: tmpdir(), env: facadeEnv({ DSP_PUBLIC_URL: undefined }) }),
    /DSP_PUBLIC_URL/,
  );
  assert.throws(
    () => setupOAuthFacade({ enabled: true, publicUrl: PUBLIC, oidcConfigured: false, root: tmpdir(), env: facadeEnv() }),
    /OIDC verification/,
  );
  assert.throws(
    () => setupOAuthFacade({
      enabled: true,
      publicUrl: PUBLIC,
      oidcConfigured: true,
      root: tmpdir(),
      env: facadeEnv({ DSP_OAUTH_UPSTREAM_CLIENT_SECRET_REF: undefined, UPSTREAM_SECRET: undefined }),
    }),
    /client secret/,
  );
  assert.throws(
    () => setupOAuthFacade({
      enabled: true,
      publicUrl: PUBLIC,
      oidcConfigured: true,
      root: tmpdir(),
      env: facadeEnv({ DSP_VAULT_KEY: undefined, DSP_OAUTH_FACADE_KEY: undefined }),
    }),
    /encryption key/,
  );
  assert.throws(
    () => setupOAuthFacade({
      enabled: true,
      publicUrl: "http://localhost:8080",
      oidcConfigured: true,
      root: tmpdir(),
      env: facadeEnv({ DSP_ALLOW_INSECURE_PUBLIC_URL: "false" }),
    }),
    /https:\/\//,
  );
});

test("IAS and XSUAA modes pick default authorize/token URLs and VCAP credentials", () => {
  const ias = setupOAuthFacade({
    enabled: true,
    publicUrl: PUBLIC,
    oidcConfigured: true,
    root: tmpdir(),
    env: facadeEnv({ DSP_OAUTH_FACADE_UPSTREAM: "ias" }),
  });
  assert.equal(ias.upstream, "ias");
  assert.equal(getOAuthFacadeConfig().authorizeUrl, `${ISSUER}/oauth2/authorize`);
  assert.equal(getOAuthFacadeConfig().tokenUrl, `${ISSUER}/oauth2/token`);
  assert.equal(getOAuthFacadeConfig().scope, "openid email");

  const xsuaa = setupOAuthFacade({
    enabled: true,
    publicUrl: PUBLIC,
    oidcConfigured: true,
    root: tmpdir(),
    env: facadeEnv({
      DSP_OAUTH_FACADE_UPSTREAM: "xsuaa",
      DSP_OIDC_ISSUER: "https://tenant.authentication.eu10.hana.ondemand.com",
      DSP_OAUTH_UPSTREAM_SCOPE: "",
    }),
  });
  assert.equal(xsuaa.upstream, "xsuaa");
  assert.equal(getOAuthFacadeConfig().authorizeUrl, "https://tenant.authentication.eu10.hana.ondemand.com/oauth/authorize");
  assert.equal(getOAuthFacadeConfig().tokenUrl, "https://tenant.authentication.eu10.hana.ondemand.com/oauth/token");

  const vcap = JSON.stringify({
    identity: [{
      name: "dsp-mcp-ias",
      label: "identity",
      credentials: {
        url: "https://vcap-ias.accounts.ondemand.com",
        clientid: "vcap-client",
        clientsecret: "vcap-secret",
      },
    }],
  });
  setupOAuthFacade({
    enabled: true,
    publicUrl: PUBLIC,
    oidcConfigured: true,
    root: tmpdir(),
    env: {
      DSP_OAUTH_FACADE: "true",
      DSP_ALLOW_INSECURE_PUBLIC_URL: "true",
      DSP_OIDC_VCAP_SERVICE: "dsp-mcp-ias",
      VCAP_SERVICES: vcap,
      DSP_VAULT_KEY: VAULT_KEY,
      DSP_OIDC_ISSUER: undefined,
      DSP_OIDC_AUDIENCE: undefined,
      DSP_OAUTH_UPSTREAM_CLIENT_ID: undefined,
      DSP_OAUTH_UPSTREAM_CLIENT_SECRET_REF: undefined,
    },
  });
  assert.equal(getOAuthFacadeConfig().clientId, "vcap-client");
  assert.equal(getOAuthFacadeConfig().clientSecret(), "vcap-secret");
  assert.equal(getOAuthFacadeConfig().authorizeUrl, "https://vcap-ias.accounts.ondemand.com/oauth2/authorize");
  assert.equal(getOAuthFacadeConfig().upstream, "ias");

  // XSUAA VCAP: authorize/token stay on <url>; OIDC issuer/jwks/scopePrefix are derived separately.
  const xsuaaVcap = JSON.stringify({
    xsuaa: [{
      name: "dsp-mcp-xsuaa",
      label: "xsuaa",
      credentials: {
        url: "https://tenant.authentication.eu10.hana.ondemand.com",
        clientid: "xsuaa-client",
        clientsecret: "xsuaa-secret",
        xsappname: "dsp-mcp",
      },
    }],
  });
  setupOAuthFacade({
    enabled: true,
    publicUrl: PUBLIC,
    oidcConfigured: true,
    root: tmpdir(),
    env: {
      DSP_OAUTH_FACADE: "true",
      DSP_ALLOW_INSECURE_PUBLIC_URL: "true",
      DSP_OIDC_VCAP_SERVICE: "dsp-mcp-xsuaa",
      VCAP_SERVICES: xsuaaVcap,
      DSP_VAULT_KEY: VAULT_KEY,
      DSP_OIDC_ISSUER: undefined,
      DSP_OIDC_AUDIENCE: undefined,
      DSP_OAUTH_UPSTREAM_CLIENT_ID: undefined,
      DSP_OAUTH_UPSTREAM_CLIENT_SECRET_REF: undefined,
      DSP_OAUTH_FACADE_UPSTREAM: undefined,
    },
  });
  assert.equal(getOAuthFacadeConfig().upstream, "xsuaa");
  assert.equal(getOAuthFacadeConfig().clientId, "xsuaa-client");
  assert.equal(
    getOAuthFacadeConfig().authorizeUrl,
    "https://tenant.authentication.eu10.hana.ondemand.com/oauth/authorize",
  );
  assert.equal(
    getOAuthFacadeConfig().tokenUrl,
    "https://tenant.authentication.eu10.hana.ondemand.com/oauth/token",
  );

  // Issuer ending in /oauth/token must not double-append path segments.
  setupOAuthFacade({
    enabled: true,
    publicUrl: PUBLIC,
    oidcConfigured: true,
    root: tmpdir(),
    env: facadeEnv({
      DSP_OAUTH_FACADE_UPSTREAM: "xsuaa",
      DSP_OIDC_ISSUER: "https://tenant.authentication.eu10.hana.ondemand.com/oauth/token",
      DSP_OAUTH_UPSTREAM_SCOPE: "",
    }),
  });
  assert.equal(
    getOAuthFacadeConfig().authorizeUrl,
    "https://tenant.authentication.eu10.hana.ondemand.com/oauth/authorize",
  );
});

test("XSUAA VCAP binding auto-derives OIDC issuer, jwksUri and scopePrefix", () => {
  const xsuaaVcap = JSON.stringify({
    xsuaa: [{
      name: "dsp-mcp-xsuaa",
      label: "xsuaa",
      credentials: {
        url: "https://tenant.authentication.eu10.hana.ondemand.com",
        clientid: "xsuaa-client",
        xsappname: "dsp-mcp",
      },
    }],
  });
  const cfg = parseServerConfig({
    DSP_OIDC_VCAP_SERVICE: "dsp-mcp-xsuaa",
    VCAP_SERVICES: xsuaaVcap,
  });
  assert.equal(cfg.oidc.issuer, "https://tenant.authentication.eu10.hana.ondemand.com/oauth/token");
  assert.equal(cfg.oidc.audience, "xsuaa-client");
  assert.equal(cfg.oidc.jwksUri, "https://tenant.authentication.eu10.hana.ondemand.com/token_keys");
  assert.equal(cfg.oidc.scopePrefix, "dsp-mcp.");

  // Explicit overrides win.
  const overridden = parseServerConfig({
    DSP_OIDC_VCAP_SERVICE: "dsp-mcp-xsuaa",
    VCAP_SERVICES: xsuaaVcap,
    DSP_OIDC_ISSUER: "https://custom.example/oauth/token",
    DSP_OIDC_AUDIENCE: "custom-aud",
    DSP_OIDC_JWKS_URI: "https://custom.example/keys",
    DSP_OIDC_SCOPE_PREFIX: "custom.",
    DSP_OIDC_ALLOW_INSECURE_ISSUER: "true",
  });
  assert.equal(overridden.oidc.issuer, "https://custom.example/oauth/token");
  assert.equal(overridden.oidc.audience, "custom-aud");
  assert.equal(overridden.oidc.jwksUri, "https://custom.example/keys");
  assert.equal(overridden.oidc.scopePrefix, "custom.");
});

test("parseServerConfig oauthFacade flag defaults false and does not alter other defaults", () => {
  assert.equal(parseServerConfig({}).oauthFacade, false);
  assert.equal(parseServerConfig({ DSP_OAUTH_FACADE: "true" }).oauthFacade, true);
  assert.throws(() => parseServerConfig({ DSP_OAUTH_FACADE: "yes" }), /true or false/);
});

test("discovery metadata: protected resource points at facade; AS metadata is complete", async () => {
  const { httpServer, base } = await startApp();
  try {
    const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    assert.deepEqual(pr.authorization_servers, [PUBLIC]);
    assert.equal(pr.resource, `${PUBLIC}/mcp`);

    const alias = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.deepEqual(alias.authorization_servers, [PUBLIC]);

    const asDoc = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(asDoc.issuer, PUBLIC);
    assert.equal(asDoc.authorization_endpoint, `${PUBLIC}/oauth/authorize`);
    assert.equal(asDoc.token_endpoint, `${PUBLIC}/oauth/token`);
    assert.equal(asDoc.registration_endpoint, `${PUBLIC}/oauth/register`);
    assert.deepEqual(asDoc.response_types_supported, ["code"]);
    assert.deepEqual(asDoc.grant_types_supported, ["authorization_code", "refresh_token"]);
    assert.deepEqual(asDoc.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(asDoc.token_endpoint_auth_methods_supported, ["none", "client_secret_post", "client_secret_basic"]);
    assert.deepEqual(asDoc.scopes_supported, ["openid", "email"]);

    const oidcAlias = await (await fetch(`${base}/.well-known/openid-configuration`)).json();
    assert.equal(oidcAlias.issuer, PUBLIC);

    // Unit helper stays consistent with HTTP.
    assert.equal(authorizationServerMetadata().issuer, PUBLIC);
  } finally {
    await new Promise((r) => httpServer.close(r));
  }
});

test("without facade, protected resource still advertises the upstream OIDC issuer", async () => {
  configureOAuthFacade(null);
  const server = parseServerConfig({
    DSP_TRANSPORT: "http-streamable",
    DSP_HTTP_ADDR: "127.0.0.1:0",
    DSP_API_KEYS: `${"k".repeat(32)}:viewer:ci`,
    DSP_OIDC_ISSUER: ISSUER,
    DSP_OIDC_AUDIENCE: AUDIENCE,
    DSP_OIDC_ALLOW_INSECURE_ISSUER: "true",
    DSP_PUBLIC_URL: PUBLIC,
    DSP_OAUTH_FACADE: "false",
  });
  assert.equal(server.oauthFacade, false);
  const app = createHttpApp({ server });
  const httpServer = await listen(app, "127.0.0.1", 0);
  const base = `http://127.0.0.1:${httpServer.address().port}`;
  try {
    const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    assert.deepEqual(pr.authorization_servers, [ISSUER]);
    assert.equal((await fetch(`${base}/.well-known/oauth-authorization-server`)).status, 404);
  } finally {
    await new Promise((r) => httpServer.close(r));
  }
});

test("DCR issues sealed client_id; rejects invalid redirect_uris; supports auth method none", async () => {
  const { httpServer, base } = await startApp();
  try {
    const bad = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [] }),
    });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, "invalid_client_metadata");

    const badUrl = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["not-a-url"] }),
    });
    assert.equal(badUrl.status, 400);

    const confidential = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:9/cb", "https://app.example/cb"] }),
    });
    assert.equal(confidential.status, 201);
    const conf = await confidential.json();
    assert.match(conf.client_id, /^dspdcr\./);
    assert.ok(conf.client_secret);
    assert.equal(conf.token_endpoint_auth_method, "client_secret_post");
    assert.ok(conf.client_id_issued_at);

    const pub = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["http://localhost:0/cb"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(pub.status, 201);
    const publicClient = await pub.json();
    assert.equal(publicClient.token_endpoint_auth_method, "none");
    assert.equal(publicClient.client_secret, undefined);
  } finally {
    await new Promise((r) => httpServer.close(r));
  }
});

test("DCR loopback-only mode rejects https redirect URIs", async () => {
  const { httpServer, base } = await startApp({ DSP_OAUTH_FACADE_LOOPBACK_ONLY: "true" });
  try {
    const res = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://app.example/cb"] }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "invalid_client_metadata");
  } finally {
    await new Promise((r) => httpServer.close(r));
  }
});

async function registerClient(base, redirectUri, authMethod = "client_secret_post") {
  const res = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: authMethod }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

test("authorize validates PKCE/S256, redirects to upstream with sealed state; loopback port tolerance", async () => {
  const { httpServer, base } = await startApp();
  try {
    const client = await registerClient(base, "http://127.0.0.1:9/cb");
    const { challenge } = pkce();

    const missingPkce = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:9/cb")}`,
      { redirect: "manual" },
    );
    assert.ok([302, 400].includes(missingPkce.status));

    const authorize = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}` +
        `&redirect_uri=${encodeURIComponent("http://127.0.0.1:54321/cb")}` +
        `&code_challenge=${challenge}&code_challenge_method=S256&state=client-state-1`,
      { redirect: "manual" },
    );
    assert.equal(authorize.status, 302);
    const location = new URL(authorize.headers.get("location"));
    assert.equal(location.origin + location.pathname, `${ISSUER}/oauth2/authorize`);
    assert.equal(location.searchParams.get("client_id"), UPSTREAM_ID);
    assert.equal(location.searchParams.get("redirect_uri"), `${PUBLIC}/oauth/callback`);
    assert.equal(location.searchParams.get("response_type"), "code");
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    assert.ok(location.searchParams.get("code_challenge"));
    assert.ok(location.searchParams.get("state"));
    assert.equal(location.searchParams.get("scope"), "openid email");

    const badRedirect = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}` +
        `&redirect_uri=${encodeURIComponent("https://evil.example/cb")}` +
        `&code_challenge=${challenge}&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    assert.equal(badRedirect.status, 400);
  } finally {
    await new Promise((r) => httpServer.close(r));
  }
});

test("full code flow: callback exchanges upstream code; token endpoint verifies PKCE; replay rejected", async () => {
  const { httpServer, base } = await startApp();
  const upstreamCalls = [];
  try {
    const redirectUri = "http://127.0.0.1:9/cb";
    const client = await registerClient(base, redirectUri);
    const { verifier, challenge } = pkce();

    globalThis.fetch = async (url, options = {}) => {
      const u = String(url);
      // Only mock the upstream IdP — never the local facade /oauth/token.
      if (u.startsWith(`${ISSUER}/oauth2/token`) || u.startsWith(`${ISSUER}/oauth/token`)) {
        upstreamCalls.push({ url: u, body: options.body?.toString?.() ?? String(options.body) });
        const params = new URLSearchParams(options.body);
        if (params.get("grant_type") === "authorization_code") {
          assert.equal(params.get("client_id"), UPSTREAM_ID);
          assert.equal(params.get("client_secret"), UPSTREAM_SECRET);
          assert.equal(params.get("redirect_uri"), `${PUBLIC}/oauth/callback`);
          assert.ok(params.get("code_verifier"));
          return new Response(JSON.stringify({
            access_token: "upstream-access",
            refresh_token: "upstream-refresh",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "openid email",
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
      }
      return originalFetch(url, options);
    };

    const authorize = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256&state=s1`,
      { redirect: "manual" },
    );
    const upstreamLoc = new URL(authorize.headers.get("location"));
    const sealedState = upstreamLoc.searchParams.get("state");

    const callback = await fetch(
      `${base}/oauth/callback?code=upstream-code&state=${encodeURIComponent(sealedState)}`,
      { redirect: "manual" },
    );
    assert.equal(callback.status, 302);
    const clientLoc = new URL(callback.headers.get("location"));
    assert.equal(clientLoc.origin + clientLoc.pathname, "http://127.0.0.1:9/cb");
    assert.equal(clientLoc.searchParams.get("state"), "s1");
    const code = clientLoc.searchParams.get("code");
    assert.ok(code);
    assert.match(code, /^[A-Za-z0-9_-]{40,60}$/, "opaque authorization code should be short base64url");
    assert.equal(upstreamCalls.length, 1);

    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        client_secret: client.client_secret,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = await tokenRes.json();
    assert.equal(tokens.access_token, "upstream-access");
    assert.equal(tokens.token_type, "Bearer");
    assert.equal(tokens.expires_in, 3600);
    assert.equal(tokens.refresh_token, "upstream-refresh");
    assert.equal(tokens.scope, "openid email");

    const replay = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        client_secret: client.client_secret,
        code_verifier: verifier,
      }),
    });
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, "invalid_grant");

    const badSecret = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: "x",
        redirect_uri: redirectUri,
        client_id: client.client_id,
        client_secret: "wrong",
        code_verifier: verifier,
      }),
    });
    assert.equal(badSecret.status, 401);
    assert.equal((await badSecret.json()).error, "invalid_client");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((r) => httpServer.close(r));
  }
});

test("large (~12 KB) upstream token response still completes callback + token exchange", async () => {
  const { httpServer, base } = await startApp();
  try {
    const redirectUri = "http://127.0.0.1:9/cb";
    const client = await registerClient(base, redirectUri);
    const { verifier, challenge } = pkce();
    // Simulate a real SAP XSUAA response: long JWT access_token + refresh_token (~12 KB JSON).
    const largeAccess = `hdr.${"A".repeat(9000)}.sig`;
    const largeRefresh = `rt.${"B".repeat(2500)}.sig`;
    const upstreamBody = JSON.stringify({
      access_token: largeAccess,
      refresh_token: largeRefresh,
      token_type: "bearer",
      expires_in: 43199,
      scope: "openid uaa.user dsp-mcp.read",
      jti: "large-token-jti",
    });
    assert.ok(Buffer.byteLength(upstreamBody) > 11_000, "fixture must exceed the old 8 KB seal limit");

    globalThis.fetch = async (url, options = {}) => {
      if (String(url).startsWith(`${ISSUER}/oauth2/token`) || String(url).startsWith(`${ISSUER}/oauth/token`)) {
        return new Response(upstreamBody, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return originalFetch(url, options);
    };

    const authorize = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256&state=large`,
      { redirect: "manual" },
    );
    const sealedState = new URL(authorize.headers.get("location")).searchParams.get("state");
    const callback = await fetch(
      `${base}/oauth/callback?code=upstream-large&state=${encodeURIComponent(sealedState)}`,
      { redirect: "manual" },
    );
    assert.equal(callback.status, 302);
    const clientLoc = new URL(callback.headers.get("location"));
    const code = clientLoc.searchParams.get("code");
    assert.ok(code);
    assert.ok(code.length < 100, "opaque code must stay short even when upstream tokens are large");
    assert.ok(!code.includes(largeAccess.slice(0, 20)), "redirect must not embed upstream tokens");

    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        client_secret: client.client_secret,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = await tokenRes.json();
    assert.equal(tokens.access_token, largeAccess);
    assert.equal(tokens.refresh_token, largeRefresh);
    assert.equal(tokens.expires_in, 43199);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((r) => httpServer.close(r));
  }
});

test("token field id_token maps upstream id_token to access_token; refresh_token is proxied", async () => {
  const { httpServer, base } = await startApp({}, { tokenField: "id_token" });
  try {
    const redirectUri = "http://127.0.0.1:9/cb";
    const client = await registerClient(base, redirectUri, "none");
    const { verifier, challenge } = pkce();

    globalThis.fetch = async (url, options = {}) => {
      const u = String(url);
      if (u.startsWith(`${ISSUER}/oauth2/token`)) {
        const params = new URLSearchParams(options.body);
        if (params.get("grant_type") === "authorization_code") {
          return new Response(JSON.stringify({
            access_token: "opaque-not-used",
            id_token: "jwt-id-token-value",
            refresh_token: "rt-1",
            expires_in: 600,
          }), { status: 200 });
        }
        if (params.get("grant_type") === "refresh_token") {
          assert.equal(params.get("refresh_token"), "rt-1");
          return new Response(JSON.stringify({
            access_token: "opaque-2",
            id_token: "jwt-id-token-refreshed",
            refresh_token: "rt-2",
            expires_in: 600,
          }), { status: 200 });
        }
      }
      return originalFetch(url, options);
    };

    const authorize = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    const sealedState = new URL(authorize.headers.get("location")).searchParams.get("state");
    const callback = await fetch(
      `${base}/oauth/callback?code=up&state=${encodeURIComponent(sealedState)}`,
      { redirect: "manual" },
    );
    const code = new URL(callback.headers.get("location")).searchParams.get("code");

    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    assert.equal((await tokenRes.json()).access_token, "jwt-id-token-value");

    const refresh = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: "rt-1",
        client_id: client.client_id,
      }),
    });
    assert.equal(refresh.status, 200);
    const refreshed = await refresh.json();
    assert.equal(refreshed.access_token, "jwt-id-token-refreshed");
    assert.equal(refreshed.refresh_token, "rt-2");

    const unsupported = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: client.client_id }),
    });
    assert.equal(unsupported.status, 400);
    assert.equal((await unsupported.json()).error, "unsupported_grant_type");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((r) => httpServer.close(r));
  }
});

test("callback returns 502 on upstream token failure; upstream error is forwarded to client redirect", async () => {
  const { httpServer, base } = await startApp();
  try {
    const redirectUri = "http://127.0.0.1:9/cb";
    const client = await registerClient(base, redirectUri);
    const { challenge } = pkce();

    const authorize = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256&state=err`,
      { redirect: "manual" },
    );
    const sealedState = new URL(authorize.headers.get("location")).searchParams.get("state");

    const idpError = await fetch(
      `${base}/oauth/callback?error=access_denied&error_description=nope&state=${encodeURIComponent(sealedState)}`,
      { redirect: "manual" },
    );
    assert.equal(idpError.status, 302);
    const errLoc = new URL(idpError.headers.get("location"));
    assert.equal(errLoc.searchParams.get("error"), "access_denied");
    assert.equal(errLoc.searchParams.get("state"), "err");

    // Fresh state for 502 path
    const authorize2 = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    const state2 = new URL(authorize2.headers.get("location")).searchParams.get("state");
    globalThis.fetch = async (url, options = {}) => {
      if (String(url).startsWith(`${ISSUER}/oauth2/token`)) {
        return new Response("boom", { status: 500 });
      }
      return originalFetch(url, options);
    };
    const fail = await fetch(
      `${base}/oauth/callback?code=x&state=${encodeURIComponent(state2)}`,
      { redirect: "manual" },
    );
    assert.equal(fail.status, 502);
    assert.equal((await fail.json()).error, "server_error");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((r) => httpServer.close(r));
  }
});

test("client_secret_basic authentication works at the token endpoint", async () => {
  const { httpServer, base } = await startApp();
  try {
    const redirectUri = "http://127.0.0.1:9/cb";
    const client = await registerClient(base, redirectUri, "client_secret_basic");
    const { verifier, challenge } = pkce();

    globalThis.fetch = async (url, options = {}) => {
      if (String(url).startsWith(`${ISSUER}/oauth2/token`)) {
        return new Response(JSON.stringify({ access_token: "a", expires_in: 60 }), { status: 200 });
      }
      return originalFetch(url, options);
    };

    const authorize = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    const state = new URL(authorize.headers.get("location")).searchParams.get("state");
    const callback = await fetch(
      `${base}/oauth/callback?code=up&state=${encodeURIComponent(state)}`,
      { redirect: "manual" },
    );
    const code = new URL(callback.headers.get("location")).searchParams.get("code");
    const basic = Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64");
    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basic}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    assert.equal((await tokenRes.json()).access_token, "a");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((r) => httpServer.close(r));
  }
});

test("VaultCipher purpose binding: oauth-facade derive is distinct from raw vault key", () => {
  const master = new VaultCipher(randomBytes(32));
  const a = master.derive("oauth-facade");
  const b = master.derive("connect");
  const sealed = a.encrypt("hello", "oauth-facade:state");
  assert.equal(a.decrypt(sealed, "oauth-facade:state"), "hello");
  assert.equal(a.decrypt(sealed, "oauth-facade:code"), null);
  assert.equal(b.decrypt(sealed, "oauth-facade:state"), null);
});
