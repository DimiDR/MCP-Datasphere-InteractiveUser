import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import express, { type Request, type Response } from "express";
import { audit } from "./audit.js";
import { dspFetch } from "./http.js";
import type { RateLimiter } from "./rate-limit.js";
import { resolveSecretRef } from "./tenant-registry.js";
import { cipherFromEnv, VaultCipher } from "./token-vault.js";

/**
 * Optional OAuth 2.0 Authorization Server Facade with Dynamic Client Registration (RFC 7591 / 8414 / 9728).
 *
 * When DSP_OAUTH_FACADE=true, HTTP MCP clients (e.g. SAP Joule) discover this server as the AS,
 * register via DCR, and complete authorization_code + PKCE. The facade proxies to an upstream
 * IAS or XSUAA IdP and returns upstream tokens that auth/verifier.ts already validates on /mcp.
 *
 * Disabled by default — existing behaviour is unchanged when the flag is off.
 */

export type UpstreamKind = "ias" | "xsuaa";
export type TokenAuthMethod = "none" | "client_secret_post" | "client_secret_basic";
export type TokenField = "access_token" | "id_token";

export type OAuthFacadeConfig = Readonly<{
  publicUrl: string;
  cipher: VaultCipher;
  upstream: UpstreamKind;
  clientId: string;
  clientSecret: () => string;
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
  tokenField: TokenField;
  /** When true, DCR only accepts loopback redirect URIs. */
  loopbackOnly: boolean;
}>;

type DcrRecord = {
  redirect_uris: string[];
  token_endpoint_auth_method: TokenAuthMethod;
  grant_types: string[];
  response_types: string[];
  issued_at: number;
  /** SHA-256 hex of client_secret; omitted for public clients (auth method "none"). */
  secret_hash?: string;
};

type AuthState = {
  client_id: string;
  redirect_uri: string;
  client_state?: string;
  code_challenge: string;
  upstream_verifier: string;
  exp: number;
  n: string;
};

type AuthCode = {
  tokens: Record<string, unknown>;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  exp: number;
};

const CLIENT_PREFIX = "dspdcr.";
const STATE_TTL_MS = 600_000;
const CODE_TTL_MS = 120_000;
/** Cap in-memory authorization codes (TTL + single-use already bound growth). */
const MAX_AUTH_CODES = 10_000;
const AUTH_METHODS = new Set<TokenAuthMethod>(["none", "client_secret_post", "client_secret_basic"]);
const TOKEN_FIELDS = new Set<TokenField>(["access_token", "id_token"]);

let facadeConfig: OAuthFacadeConfig | null = null;
const usedNonces = new Map<string, number>();
/** Short-lived opaque authorization codes → upstream token payload (never embed tokens in redirect URLs). */
const authCodes = new Map<string, AuthCode>();

export function configureOAuthFacade(config: OAuthFacadeConfig | null): void {
  facadeConfig = config;
  usedNonces.clear();
  authCodes.clear();
}

export function oauthFacadeConfigured(): boolean {
  return facadeConfig !== null;
}

export function getOAuthFacadeConfig(): OAuthFacadeConfig | null {
  return facadeConfig;
}

function requireConfig(): OAuthFacadeConfig {
  if (!facadeConfig) throw new Error("OAuth facade is not configured.");
  return facadeConfig;
}

function bool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be exactly true or false.`);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/** Locate a bound CF service by instance name across all VCAP_SERVICES labels. */
function vcapCredentials(
  env: NodeJS.ProcessEnv,
  name: string,
): { label?: string; credentials: Record<string, unknown> } | undefined {
  let services: Record<string, Array<{ name?: string; label?: string; credentials?: Record<string, unknown> }>>;
  try {
    services = JSON.parse(env.VCAP_SERVICES || "{}");
  } catch {
    throw new Error("VCAP_SERVICES is not valid JSON.");
  }
  for (const [label, list] of Object.entries(services)) {
    const hit = list?.find((s) => s?.name === name);
    if (hit?.credentials) return { label: hit.label ?? label, credentials: hit.credentials };
  }
  return undefined;
}

function detectUpstream(env: NodeJS.ProcessEnv, vcapLabel?: string): UpstreamKind {
  const explicit = env.DSP_OAUTH_FACADE_UPSTREAM?.trim().toLowerCase();
  if (explicit === "ias" || explicit === "xsuaa") return explicit;
  if (explicit) throw new Error("DSP_OAUTH_FACADE_UPSTREAM must be ias or xsuaa.");
  const label = (vcapLabel ?? "").toLowerCase();
  if (label === "identity" || label.includes("identity")) return "ias";
  if (label === "xsuaa" || label.includes("xsuaa")) return "xsuaa";
  // Issuer URL heuristics when no VCAP label is available.
  const issuer = env.DSP_OIDC_ISSUER?.trim() ?? "";
  if (/accounts\.ondemand\.com|accounts\.cloud\.sap/i.test(issuer)) return "ias";
  if (/authentication\.[a-z0-9-]+\.hana\.ondemand\.com/i.test(issuer)) return "xsuaa";
  return "ias";
}

function defaultEndpoints(kind: UpstreamKind, base: string): { authorizeUrl: string; tokenUrl: string; scope: string } {
  const root = base.replace(/\/$/, "");
  if (kind === "ias") {
    return {
      authorizeUrl: `${root}/oauth2/authorize`,
      tokenUrl: `${root}/oauth2/token`,
      scope: "openid email",
    };
  }
  return {
    authorizeUrl: `${root}/oauth/authorize`,
    tokenUrl: `${root}/oauth/token`,
    scope: "",
  };
}

function parseKey(raw: string, source: string): Buffer {
  const value = raw.trim();
  const key = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (key.length !== 32) {
    throw new Error(`${source} must be 32 bytes, base64 or 64 hex characters.`);
  }
  return key;
}

function facadeCipher(env: NodeJS.ProcessEnv, root: string): VaultCipher {
  let raw = env.DSP_OAUTH_FACADE_KEY?.trim();
  if (!raw && env.DSP_OAUTH_FACADE_KEY_REF?.trim()) {
    raw = resolveSecretRef(env.DSP_OAUTH_FACADE_KEY_REF.trim(), root, env);
  }
  if (raw) return new VaultCipher(parseKey(raw, "DSP_OAUTH_FACADE_KEY")).derive("oauth-facade");
  const vault = cipherFromEnv(env);
  if (!vault) {
    throw new Error(
      "DSP_OAUTH_FACADE requires an encryption key: set DSP_OAUTH_FACADE_KEY / DSP_OAUTH_FACADE_KEY_REF, or DSP_VAULT_KEY (used via VaultCipher.derive(\"oauth-facade\")).",
    );
  }
  return vault.derive("oauth-facade");
}

function digestSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

function secretsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function seal(purpose: string, value: object): string {
  return requireConfig().cipher.encrypt(JSON.stringify(value), `oauth-facade:${purpose}`);
}

function unseal<T extends { exp: number }>(purpose: string, token: unknown, maxLen = 8192): T | null {
  if (typeof token !== "string" || token.length > maxLen) return null;
  const plain = requireConfig().cipher.decrypt(token, `oauth-facade:${purpose}`);
  if (!plain) return null;
  try {
    const value = JSON.parse(plain) as T;
    return typeof value.exp === "number" && value.exp > Date.now() ? value : null;
  } catch {
    return null;
  }
}

function consumeNonce(purpose: string, nonce: string, exp: number): boolean {
  const now = Date.now();
  for (const [key, until] of usedNonces) if (until < now) usedNonces.delete(key);
  const key = `${purpose}:${nonce}`;
  if (usedNonces.has(key)) return false;
  usedNonces.set(key, exp);
  return true;
}

function pruneAuthCodes(now = Date.now()): void {
  for (const [key, entry] of authCodes) if (entry.exp < now) authCodes.delete(key);
}

/** Issue a short opaque code; store the payload server-side (TTL 120s, single-use). */
function issueAuthCode(payload: AuthCode): string {
  pruneAuthCodes();
  if (authCodes.size >= MAX_AUTH_CODES) {
    // Evict soonest-expiring entries until under the cap (should be rare).
    const ranked = [...authCodes.entries()].sort((a, b) => a[1].exp - b[1].exp);
    for (const [key] of ranked) {
      authCodes.delete(key);
      if (authCodes.size < MAX_AUTH_CODES) break;
    }
  }
  const code = randomBytes(32).toString("base64url");
  authCodes.set(code, payload);
  return code;
}

/** Take (delete) a one-time opaque authorization code. */
function takeAuthCode(code: string): AuthCode | null {
  pruneAuthCodes();
  const payload = authCodes.get(code);
  if (!payload) return null;
  authCodes.delete(code);
  return payload.exp > Date.now() ? payload : null;
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function pkceChallengeOf(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export function isLoopbackHttpUrl(url: URL): boolean {
  return url.protocol === "http:" && isLoopbackHostname(url.hostname);
}

/** RFC 8252 §7.3: loopback redirects may differ only in port; others need an exact match. */
export function redirectUriAllowed(registeredUris: readonly string[], provided: string): boolean {
  let providedUrl: URL;
  try {
    providedUrl = new URL(provided);
  } catch {
    return false;
  }
  for (const registered of registeredUris) {
    let registeredUrl: URL;
    try {
      registeredUrl = new URL(registered);
    } catch {
      continue;
    }
    if (registered === provided) return true;
    if (
      isLoopbackHttpUrl(registeredUrl) &&
      isLoopbackHttpUrl(providedUrl) &&
      registeredUrl.protocol === providedUrl.protocol &&
      registeredUrl.hostname.toLowerCase() === providedUrl.hostname.toLowerCase() &&
      registeredUrl.pathname === providedUrl.pathname &&
      registeredUrl.search === providedUrl.search
    ) {
      return true;
    }
  }
  return false;
}

function parseableUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function redirectUriAcceptableForDcr(uri: string, loopbackOnly: boolean): boolean {
  const url = new URL(uri);
  if (isLoopbackHttpUrl(url)) return true;
  if (loopbackOnly) return false;
  return url.protocol === "https:";
}

function oauthError(res: Response, status: number, error: string, description?: string): void {
  const body: Record<string, string> = { error };
  if (description) body.error_description = description;
  res.status(status).set({ "Cache-Control": "no-store", Pragma: "no-cache" }).json(body);
}

/** Token-endpoint errors: log a concise structured reason (never tokens/secrets). */
function tokenEndpointError(
  res: Response,
  status: number,
  error: string,
  reason: string,
  description?: string,
): void {
  if (status === 400 || status === 401) {
    audit({ event: "oauth_facade_token", level: "warn", status, error, reason });
  }
  oauthError(res, status, error, description);
}

function issueClientId(record: DcrRecord): string {
  // Stateless: seal the registration (no server-side client store).
  const sealed = requireConfig().cipher.encrypt(JSON.stringify(record), "oauth-facade:client");
  return `${CLIENT_PREFIX}${sealed}`;
}

export function parseDcrClientId(clientId: string): DcrRecord | null {
  if (!clientId.startsWith(CLIENT_PREFIX)) return null;
  const sealed = clientId.slice(CLIENT_PREFIX.length);
  if (!sealed || sealed.length > 8192) return null;
  const plain = requireConfig().cipher.decrypt(sealed, "oauth-facade:client");
  if (!plain) return null;
  try {
    const record = JSON.parse(plain) as DcrRecord;
    if (!Array.isArray(record.redirect_uris) || !record.redirect_uris.length) return null;
    if (!AUTH_METHODS.has(record.token_endpoint_auth_method)) return null;
    if (typeof record.issued_at !== "number") return null;
    return record;
  } catch {
    return null;
  }
}

function resolveClient(clientId: string): { kind: "dcr"; record: DcrRecord } | { kind: "upstream"; redirect_uris: string[] } | null {
  const dcr = parseDcrClientId(clientId);
  if (dcr) return { kind: "dcr", record: dcr };
  const config = requireConfig();
  if (clientId === config.clientId) {
    // Pre-registered upstream client: only loopback redirects (local MCP tooling).
    return { kind: "upstream", redirect_uris: ["http://127.0.0.1/", "http://localhost/", "http://[::1]/"] };
  }
  return null;
}

function callbackUrl(publicUrl: string): string {
  return `${publicUrl.replace(/\/$/, "")}/oauth/callback`;
}

async function upstreamToken(body: URLSearchParams): Promise<{ ok: true; json: Record<string, unknown> } | { ok: false; status: number; text: string }> {
  const config = requireConfig();
  const res = await dspFetch(config.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
    timeoutMs: 30_000,
    retry: false,
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, text };
  try {
    return { ok: true, json: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { ok: false, status: 502, text: "Upstream token response was not JSON." };
  }
}

function pickAccessToken(tokens: Record<string, unknown>, field: TokenField): string | undefined {
  const value = tokens[field];
  return typeof value === "string" && value ? value : undefined;
}

function tokenResponseFromUpstream(tokens: Record<string, unknown>, field: TokenField): Record<string, unknown> | null {
  const access = pickAccessToken(tokens, field);
  if (!access) return null;
  const out: Record<string, unknown> = {
    access_token: access,
    token_type: typeof tokens.token_type === "string" ? tokens.token_type : "Bearer",
  };
  if (typeof tokens.expires_in === "number") out.expires_in = tokens.expires_in;
  else if (typeof tokens.expires_in === "string" && Number.isFinite(Number(tokens.expires_in))) out.expires_in = Number(tokens.expires_in);
  if (typeof tokens.refresh_token === "string" && tokens.refresh_token) out.refresh_token = tokens.refresh_token;
  if (typeof tokens.scope === "string" && tokens.scope) out.scope = tokens.scope;
  return out;
}

function readBasicAuth(header: string | undefined): { client_id: string; client_secret: string } | null {
  if (!header || !header.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    if (idx < 0) return null;
    return { client_id: decodeURIComponent(decoded.slice(0, idx)), client_secret: decodeURIComponent(decoded.slice(idx + 1)) };
  } catch {
    return null;
  }
}

function authenticateClient(req: Request): { client_id: string; record: DcrRecord | "upstream" } | { error: "invalid_client" } {
  const config = requireConfig();
  const basic = readBasicAuth(req.headers.authorization);
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
  const clientId = str(basic?.client_id) ?? str(body.client_id);
  const clientSecret = str(basic?.client_secret) ?? str(body.client_secret);
  if (!clientId) return { error: "invalid_client" };

  const resolved = resolveClient(clientId);
  if (!resolved) return { error: "invalid_client" };

  if (resolved.kind === "upstream") {
    const expected = config.clientSecret();
    if (!clientSecret || !secretsEqual(digestSecret(clientSecret), digestSecret(expected))) {
      return { error: "invalid_client" };
    }
    return { client_id: clientId, record: "upstream" };
  }

  const method = resolved.record.token_endpoint_auth_method;
  if (method === "none") {
    if (clientSecret) return { error: "invalid_client" };
    return { client_id: clientId, record: resolved.record };
  }
  if (!clientSecret || !resolved.record.secret_hash || !secretsEqual(digestSecret(clientSecret), resolved.record.secret_hash)) {
    return { error: "invalid_client" };
  }
  return { client_id: clientId, record: resolved.record };
}

/**
 * Fail-fast startup validation and config assembly when DSP_OAUTH_FACADE=true.
 * Requires DSP_PUBLIC_URL, OIDC verification, upstream client credentials, and an encryption key.
 */
export function setupOAuthFacade(options: {
  enabled: boolean;
  publicUrl?: string;
  oidcConfigured: boolean;
  root: string;
  env?: NodeJS.ProcessEnv;
}): { enabled: boolean; upstream?: UpstreamKind } {
  const env = options.env ?? process.env;
  if (!options.enabled) {
    configureOAuthFacade(null);
    return { enabled: false };
  }
  if (!options.publicUrl) {
    throw new Error("DSP_OAUTH_FACADE=true requires DSP_PUBLIC_URL (advertised as the authorization server issuer).");
  }
  if (!options.publicUrl.startsWith("https://") && env.DSP_ALLOW_INSECURE_PUBLIC_URL?.trim() !== "true") {
    throw new Error("DSP_PUBLIC_URL must be https:// when DSP_OAUTH_FACADE=true (DSP_ALLOW_INSECURE_PUBLIC_URL=true only for local tests).");
  }
  if (!options.oidcConfigured) {
    throw new Error("DSP_OAUTH_FACADE=true requires OIDC verification (DSP_OIDC_ISSUER + DSP_OIDC_AUDIENCE, or DSP_OIDC_VCAP_SERVICE).");
  }

  const vcapName = env.DSP_OIDC_VCAP_SERVICE?.trim();
  const vcap = vcapName ? vcapCredentials(env, vcapName) : undefined;
  if (vcapName && !vcap) throw new Error(`DSP_OIDC_VCAP_SERVICE: service '${vcapName}' is not bound.`);

  const upstream = detectUpstream(env, vcap?.label);
  const baseFromVcap = str(vcap?.credentials.url)?.replace(/\/$/, "");
  // Prefer VCAP API host for authorize/token. XSUAA JWT issuer is often <url>/oauth/token —
  // strip that suffix when deriving endpoint defaults from DSP_OIDC_ISSUER alone.
  let base = (env.DSP_OIDC_ISSUER?.trim() || baseFromVcap || "").replace(/\/$/, "");
  if (upstream === "xsuaa") {
    if (baseFromVcap) base = baseFromVcap;
    else if (base.endsWith("/oauth/token")) base = base.slice(0, -"/oauth/token".length);
  }
  const defaults = base ? defaultEndpoints(upstream, base) : undefined;

  const clientId =
    env.DSP_OAUTH_UPSTREAM_CLIENT_ID?.trim() ||
    str(vcap?.credentials.clientid) ||
    env.DSP_OIDC_AUDIENCE?.trim();
  if (!clientId) {
    throw new Error("DSP_OAUTH_FACADE=true requires upstream client id (DSP_OAUTH_UPSTREAM_CLIENT_ID, VCAP clientid, or DSP_OIDC_AUDIENCE).");
  }

  let secretRef = env.DSP_OAUTH_UPSTREAM_CLIENT_SECRET_REF?.trim();
  let clientSecretValue: string | undefined;
  if (secretRef) {
    clientSecretValue = resolveSecretRef(secretRef, options.root, env);
  } else if (str(vcap?.credentials.clientsecret)) {
    clientSecretValue = str(vcap!.credentials.clientsecret);
  }
  if (!clientSecretValue) {
    throw new Error(
      "DSP_OAUTH_FACADE=true requires upstream client secret via DSP_OAUTH_UPSTREAM_CLIENT_SECRET_REF (env:/file:/vcap:) or the bound VCAP service's clientsecret (never inline).",
    );
  }
  const secretSnapshot = clientSecretValue;

  const authorizeUrl = env.DSP_OAUTH_UPSTREAM_AUTHORIZE_URL?.trim() || defaults?.authorizeUrl;
  const tokenUrl = env.DSP_OAUTH_UPSTREAM_TOKEN_URL?.trim() || defaults?.tokenUrl;
  if (!authorizeUrl || !tokenUrl) {
    throw new Error(
      "DSP_OAUTH_FACADE=true requires upstream authorize/token URLs (DSP_OAUTH_UPSTREAM_AUTHORIZE_URL / DSP_OAUTH_UPSTREAM_TOKEN_URL, or DSP_OIDC_ISSUER / VCAP url for defaults).",
    );
  }

  const scope =
    env.DSP_OAUTH_UPSTREAM_SCOPE?.trim() ??
    (defaults?.scope ?? "");

  const tokenFieldRaw = (env.DSP_OAUTH_FACADE_TOKEN_FIELD?.trim() || "access_token") as TokenField;
  if (!TOKEN_FIELDS.has(tokenFieldRaw)) {
    throw new Error('DSP_OAUTH_FACADE_TOKEN_FIELD must be "access_token" or "id_token".');
  }

  const cipher = facadeCipher(env, options.root);
  configureOAuthFacade({
    publicUrl: options.publicUrl.replace(/\/$/, ""),
    cipher,
    upstream,
    clientId,
    clientSecret: () => secretSnapshot,
    authorizeUrl,
    tokenUrl,
    scope,
    tokenField: tokenFieldRaw,
    loopbackOnly: bool(env, "DSP_OAUTH_FACADE_LOOPBACK_ONLY", false),
  });
  return { enabled: true, upstream };
}

export function authorizationServerMetadata(config: OAuthFacadeConfig = requireConfig()): Record<string, unknown> {
  const issuer = config.publicUrl;
  const meta: Record<string, unknown> = {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
  };
  if (config.scope.trim()) {
    meta.scopes_supported = config.scope.split(/\s+/).filter(Boolean);
  }
  return meta;
}

export function registerOAuthFacadeRoutes(app: express.Express, helpers: { connectLimiter: RateLimiter }): void {
  const limited = (req: Request, res: Response): boolean => {
    const wait = helpers.connectLimiter.take(`ip:${req.ip}`);
    if (!wait) return false;
    audit({ event: "rate_limited", level: "warn", ip: req.ip, path: req.path, retryAfterSeconds: wait });
    res.set("Retry-After", String(wait));
    oauthError(res, 429, "temporarily_unavailable", "Rate limit exceeded.");
    return true;
  };

  const asMeta = (_req: Request, res: Response) => {
    res.set({ "Cache-Control": "no-store" }).json(authorizationServerMetadata());
  };
  app.get(["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"], asMeta);

  app.post("/oauth/register", express.json({ limit: "32kb" }), (req, res) => {
    if (limited(req, res)) return;
    const config = requireConfig();
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const rawUris = body.redirect_uris;
    if (!Array.isArray(rawUris) || !rawUris.length) {
      oauthError(res, 400, "invalid_client_metadata", "redirect_uris must be a non-empty array of URLs.");
      return;
    }
    const redirect_uris: string[] = [];
    for (const item of rawUris) {
      const uri = parseableUrl(item);
      if (!uri || !redirectUriAcceptableForDcr(uri, config.loopbackOnly)) {
        oauthError(
          res,
          400,
          "invalid_client_metadata",
          config.loopbackOnly
            ? "redirect_uris must be valid loopback http URLs."
            : "redirect_uris must be valid https or loopback http URLs.",
        );
        return;
      }
      redirect_uris.push(uri);
    }

    let authMethod = (str(body.token_endpoint_auth_method) || "client_secret_post") as TokenAuthMethod;
    if (!AUTH_METHODS.has(authMethod)) {
      oauthError(res, 400, "invalid_client_metadata", "unsupported token_endpoint_auth_method.");
      return;
    }

    const issued_at = Math.floor(Date.now() / 1000);
    const grant_types = ["authorization_code", "refresh_token"];
    const response_types = ["code"];
    let client_secret: string | undefined;
    let secret_hash: string | undefined;
    if (authMethod !== "none") {
      client_secret = randomBytes(32).toString("base64url");
      secret_hash = digestSecret(client_secret);
    }
    const record: DcrRecord = {
      redirect_uris,
      token_endpoint_auth_method: authMethod,
      grant_types,
      response_types,
      issued_at,
      secret_hash,
    };
    const client_id = issueClientId(record);
    const response: Record<string, unknown> = {
      client_id,
      client_id_issued_at: issued_at,
      redirect_uris,
      token_endpoint_auth_method: authMethod,
      grant_types,
      response_types,
    };
    if (client_secret) response.client_secret = client_secret;
    audit({ event: "oauth_facade_dcr", clientAuthMethod: authMethod, redirectCount: redirect_uris.length });
    res.status(201).set({ "Cache-Control": "no-store" }).json(response);
  });

  app.get("/oauth/authorize", (req, res) => {
    if (limited(req, res)) return;
    const config = requireConfig();
    const q = req.query;
    const responseType = str(q.response_type as string);
    const clientId = str(q.client_id as string);
    const redirectUri = str(q.redirect_uri as string);
    const codeChallenge = str(q.code_challenge as string);
    const codeChallengeMethod = str(q.code_challenge_method as string);
    const clientState = str(q.state as string);

    const failRedirect = (error: string, description: string) => {
      if (redirectUri && parseableUrl(redirectUri)) {
        try {
          const dest = new URL(redirectUri);
          dest.searchParams.set("error", error);
          dest.searchParams.set("error_description", description);
          if (clientState) dest.searchParams.set("state", clientState);
          res.redirect(302, dest.toString());
          return;
        } catch {
          /* fall through */
        }
      }
      oauthError(res, 400, error, description);
    };

    if (responseType !== "code") {
      failRedirect("unsupported_response_type", "Only response_type=code is supported.");
      return;
    }
    if (!clientId || !redirectUri || !codeChallenge) {
      failRedirect("invalid_request", "client_id, redirect_uri and code_challenge are required.");
      return;
    }
    if (codeChallengeMethod !== "S256") {
      failRedirect("invalid_request", "code_challenge_method must be S256.");
      return;
    }
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      failRedirect("invalid_request", "code_challenge must be a valid S256 challenge.");
      return;
    }

    const resolved = resolveClient(clientId);
    if (!resolved) {
      oauthError(res, 400, "invalid_client", "Unknown client_id.");
      return;
    }
    // Upstream pre-registered client: any loopback http redirect is allowed (local tooling).
    const ok =
      resolved.kind === "upstream"
        ? (() => {
            try {
              return isLoopbackHttpUrl(new URL(redirectUri));
            } catch {
              return false;
            }
          })()
        : redirectUriAllowed(resolved.record.redirect_uris, redirectUri);
    if (!ok) {
      oauthError(res, 400, "invalid_request", "redirect_uri is not registered for this client.");
      return;
    }

    const pkce = pkcePair();
    const state: AuthState = {
      client_id: clientId,
      redirect_uri: redirectUri,
      client_state: clientState,
      code_challenge: codeChallenge,
      upstream_verifier: pkce.verifier,
      exp: Date.now() + STATE_TTL_MS,
      n: randomBytes(12).toString("base64url"),
    };
    const sealedState = seal("state", state);

    const upstream = new URL(config.authorizeUrl);
    upstream.searchParams.set("response_type", "code");
    upstream.searchParams.set("client_id", config.clientId);
    upstream.searchParams.set("redirect_uri", callbackUrl(config.publicUrl));
    upstream.searchParams.set("code_challenge", pkce.challenge);
    upstream.searchParams.set("code_challenge_method", "S256");
    upstream.searchParams.set("state", sealedState);
    if (config.scope.trim()) upstream.searchParams.set("scope", config.scope);

    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }).redirect(302, upstream.toString());
  });

  app.get("/oauth/callback", async (req, res) => {
    if (limited(req, res)) return;
    const config = requireConfig();
    const state = unseal<AuthState>("state", req.query.state);
    if (!state || !state.n || !consumeNonce("state", state.n, state.exp)) {
      oauthError(res, 400, "invalid_request", "Invalid or expired state.");
      return;
    }

    const redirectWith = (params: Record<string, string>) => {
      const dest = new URL(state.redirect_uri);
      for (const [k, v] of Object.entries(params)) dest.searchParams.set(k, v);
      if (state.client_state) dest.searchParams.set("state", state.client_state);
      res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }).redirect(302, dest.toString());
    };

    if (typeof req.query.error === "string") {
      redirectWith({
        error: req.query.error,
        error_description: String(req.query.error_description ?? req.query.error).slice(0, 200),
      });
      return;
    }
    if (typeof req.query.code !== "string" || !req.query.code) {
      redirectWith({ error: "server_error", error_description: "Missing authorization code from upstream IdP." });
      return;
    }

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: req.query.code,
      redirect_uri: callbackUrl(config.publicUrl),
      client_id: config.clientId,
      client_secret: config.clientSecret(),
      code_verifier: state.upstream_verifier,
    });
    const exchanged = await upstreamToken(body);
    if (!exchanged.ok) {
      audit({ event: "oauth_facade_callback", level: "warn", status: "error", reason: "upstream_token_failed" });
      oauthError(res, 502, "server_error", "Upstream token exchange failed.");
      return;
    }
    if (!pickAccessToken(exchanged.json, config.tokenField) && !pickAccessToken(exchanged.json, "access_token")) {
      oauthError(res, 502, "server_error", "Upstream token response missing the configured token field.");
      return;
    }

    const code = issueAuthCode({
      tokens: exchanged.json,
      client_id: state.client_id,
      redirect_uri: state.redirect_uri,
      code_challenge: state.code_challenge,
      exp: Date.now() + CODE_TTL_MS,
    });
    redirectWith({ code });
  });

  // application/x-www-form-urlencoded only on the token endpoint (not globally).
  app.post(
    "/oauth/token",
    express.urlencoded({ extended: false, limit: "32kb" }),
    async (req, res) => {
      if (limited(req, res)) return;
      const config = requireConfig();
      const auth = authenticateClient(req);
      if ("error" in auth) {
        res.set("WWW-Authenticate", 'Basic realm="oauth"');
        tokenEndpointError(res, 401, "invalid_client", "client_authentication_failed");
        return;
      }

      const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
      const grantType = str(body.grant_type);
      if (grantType === "authorization_code") {
        const code = str(body.code);
        const redirectUri = str(body.redirect_uri);
        const codeVerifier = str(body.code_verifier);
        if (!code || !redirectUri || !codeVerifier) {
          tokenEndpointError(res, 400, "invalid_request", "missing_code_redirect_or_verifier", "code, redirect_uri and code_verifier are required.");
          return;
        }
        const payload = takeAuthCode(code);
        if (!payload) {
          tokenEndpointError(res, 400, "invalid_grant", "code_invalid_expired_or_used", "Authorization code is invalid, expired, or already used.");
          return;
        }
        if (payload.client_id !== auth.client_id) {
          tokenEndpointError(res, 400, "invalid_grant", "code_client_mismatch", "Authorization code was issued to another client.");
          return;
        }
        if (payload.redirect_uri !== redirectUri) {
          tokenEndpointError(res, 400, "invalid_grant", "redirect_uri_mismatch", "redirect_uri does not match.");
          return;
        }
        if (pkceChallengeOf(codeVerifier) !== payload.code_challenge) {
          tokenEndpointError(res, 400, "invalid_grant", "pkce_failed", "PKCE verification failed.");
          return;
        }
        const response = tokenResponseFromUpstream(payload.tokens, config.tokenField);
        if (!response) {
          tokenEndpointError(res, 400, "invalid_grant", "missing_token_field", "Stored upstream token response is missing the configured token field.");
          return;
        }
        res.set({ "Cache-Control": "no-store", Pragma: "no-cache" }).json(response);
        return;
      }

      if (grantType === "refresh_token") {
        const refreshToken = str(body.refresh_token);
        if (!refreshToken) {
          tokenEndpointError(res, 400, "invalid_request", "missing_refresh_token", "refresh_token is required.");
          return;
        }
        const params = new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: config.clientId,
          client_secret: config.clientSecret(),
        });
        if (config.scope.trim()) params.set("scope", config.scope);
        const refreshed = await upstreamToken(params);
        if (!refreshed.ok) {
          tokenEndpointError(res, 400, "invalid_grant", "upstream_refresh_failed", "Upstream refresh failed.");
          return;
        }
        const response = tokenResponseFromUpstream(refreshed.json, config.tokenField);
        if (!response) {
          tokenEndpointError(res, 400, "invalid_grant", "upstream_refresh_missing_token_field", "Upstream refresh response missing the configured token field.");
          return;
        }
        // Prefer a newly issued refresh_token; otherwise keep the one the client presented.
        if (!response.refresh_token) response.refresh_token = refreshToken;
        res.set({ "Cache-Control": "no-store", Pragma: "no-cache" }).json(response);
        return;
      }

      tokenEndpointError(res, 400, "unsupported_grant_type", "unsupported_grant_type", "Only authorization_code and refresh_token are supported.");
    },
  );
}
