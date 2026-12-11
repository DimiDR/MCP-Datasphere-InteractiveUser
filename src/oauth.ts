import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { spawn } from "node:child_process";
import { URL } from "node:url";
import open from "open";
import { currentContext, currentTenant, principalHash, type Principal } from "./context.js";
import { DEFAULT_TENANT_ID, type TenantConfig } from "./tenants.js";
import { audit } from "./audit.js";
import { dspFetch } from "./http.js";

export type TokenSet = {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  expires_at?: number;
  scope?: string;
  obtained_at: string;
  env_token_hash?: string;
};

/**
 * Where a token lives. Shared/local identities use the tenant token file (stdio behaviour as before);
 * per-user identities use a pluggable persistence (encrypted vault, see token-vault.ts).
 */
export type TokenSlot = Readonly<{
  /** `tenant|owner`; single-flight refresh and memory cache are per slot, never per process. */
  key: string;
  tenant: TenantConfig;
  file: string | null;
  envImport: boolean;
  perUser: boolean;
}>;

export interface TokenPersistence {
  load(key: string): TokenSet | null;
  save(key: string, token: TokenSet): void;
  delete(key: string): void;
}

let perUserPersistence: TokenPersistence | null = null;

/** Install the store for per-user tokens (HTTP mode). Without one, per-user tokens are memory-only. */
export function setPerUserTokenPersistence(persistence: TokenPersistence | null): void {
  perUserPersistence = persistence;
}

export function slotFor(tenant: TenantConfig, principal: Principal): TokenSlot {
  const perUser = principal.kind !== "local" && tenant.identity === "per-user";
  if (!perUser) {
    return { key: `${tenant.id}|shared`, tenant, file: tenant.tokenFile, envImport: tenant.envTokenImport, perUser: false };
  }
  return { key: `${tenant.id}|${principalHash(principal)}`, tenant, file: null, envImport: false, perUser: true };
}

export function currentSlot(): TokenSlot {
  const ctx = currentContext();
  return slotFor(ctx.tenant, ctx.principal);
}

const memoryTokens = new Map<string, TokenSet>();
const envTokenChecked = new Set<string>();

function tokenFromEnvironment(): TokenSet | null {
  const accessToken = process.env.DSP_ACCESS_TOKEN?.trim();
  if (!accessToken) return null;
  const refreshToken = process.env.DSP_REFRESH_TOKEN?.trim();
  let expiresAt = Date.now(); // Unknown expiry: refresh rather than assume validity.
  try {
    const claims = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8"));
    if (typeof claims.exp === "number" && Number.isFinite(claims.exp)) {
      expiresAt = claims.exp * 1000 - 60_000;
    }
  } catch {
    // Opaque tokens need an explicit expiry or a refresh token.
  }
  const explicitExpiry = process.env.DSP_ACCESS_TOKEN_EXPIRES_AT?.trim();
  if (explicitExpiry) {
    const parsed = Date.parse(explicitExpiry);
    if (!Number.isFinite(parsed)) {
      throw new Error("DSP_ACCESS_TOKEN_EXPIRES_AT must be a valid ISO date-time.");
    }
    expiresAt = parsed - 60_000;
  }
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: "Bearer",
    expires_at: expiresAt,
    obtained_at: new Date().toISOString(),
    env_token_hash: createHash("sha256").update(JSON.stringify([accessToken, refreshToken, explicitExpiry])).digest("hex"),
  };
}

function readPersisted(slot: TokenSlot): TokenSet | null {
  try {
    if (slot.perUser) return perUserPersistence?.load(slot.key) ?? null;
    if (slot.file && existsSync(slot.file)) {
      return JSON.parse(readFileSync(slot.file, "utf8")) as TokenSet;
    }
  } catch {
    // An invalid token file can be replaced by environment tokens / a new login.
  }
  return null;
}

export function loadToken(slot: TokenSlot = currentSlot()): TokenSet | null {
  const memory = memoryTokens.get(slot.key);
  if (memory && !isExpired(memory)) {
    return memory;
  }
  const stored = readPersisted(slot);
  if (slot.envImport && !envTokenChecked.has(slot.key)) {
    envTokenChecked.add(slot.key);
    const supplied = tokenFromEnvironment();
    if (supplied && supplied.env_token_hash !== stored?.env_token_hash) {
      saveToken(supplied, slot);
      return memoryTokens.get(slot.key) ?? null;
    }
  }
  if (stored) {
    memoryTokens.set(slot.key, stored);
    return stored;
  }
  // Memory-only slot (no file, no per-user store): keep the expired token so its refresh token can be used.
  const memoryOnly = slot.perUser ? !perUserPersistence : !slot.file;
  if (memory && memoryOnly) return memory;
  memoryTokens.delete(slot.key);
  return null;
}

export function saveToken(token: TokenSet, slot: TokenSlot = currentSlot()): void {
  const expiresAt =
    token.expires_at ??
    (token.expires_in
      ? Date.now() + Math.max(0, token.expires_in - 60) * 1000
      : undefined);
  const normalized: TokenSet = {
    ...token,
    expires_at: expiresAt,
    obtained_at: token.obtained_at || new Date().toISOString(),
  };
  memoryTokens.set(slot.key, normalized);
  if (slot.perUser) {
    perUserPersistence?.save(slot.key, normalized);
    return;
  }
  if (!slot.file) return;
  writeFileSync(slot.file, JSON.stringify(normalized, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function clearToken(slot: TokenSlot = currentSlot()): void {
  memoryTokens.delete(slot.key);
  envTokenChecked.add(slot.key); // Logout must not immediately re-import environment tokens.
  if (slot.perUser) {
    perUserPersistence?.delete(slot.key);
    return;
  }
  if (slot.file && existsSync(slot.file)) {
    unlinkSync(slot.file);
  }
}

export function isExpired(token: TokenSet): boolean {
  if (!token.expires_at) return false;
  return Date.now() >= token.expires_at;
}

export function authStatus(slot: TokenSlot = currentSlot()): {
  authenticated: boolean;
  expired: boolean;
  has_refresh_token: boolean;
  expires_at?: string;
  obtained_at?: string;
} {
  const token = loadToken(slot);
  if (!token?.access_token) {
    return { authenticated: false, expired: false, has_refresh_token: false };
  }
  const expired = isExpired(token);
  return {
    authenticated: !expired,
    expired,
    has_refresh_token: Boolean(token.refresh_token),
    expires_at: token.expires_at
      ? new Date(token.expires_at).toISOString()
      : undefined,
    obtained_at: token.obtained_at,
  };
}

export async function exchangeCode(
  tenant: TenantConfig,
  code: string,
  extra: { redirectUri?: string; codeVerifier?: string } = {},
): Promise<TokenSet> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: extra.redirectUri ?? tenant.oauth.redirectUri,
    client_id: tenant.oauth.clientId,
    client_secret: tenant.oauth.clientSecret(),
  });
  if (extra.codeVerifier) body.set("code_verifier", extra.codeVerifier);

  const res = await dspFetch(tenant.oauth.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    timeoutMs: 30_000,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Token exchange failed (${res.status}): ${text.slice(0, 500)}`);
  }
  const json = JSON.parse(text) as TokenSet;
  if (!json.access_token) {
    throw new Error("Token response missing access_token.");
  }
  return {
    ...json,
    obtained_at: new Date().toISOString(),
  };
}

async function refreshAccessToken(tenant: TenantConfig, refreshToken: string): Promise<TokenSet> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: tenant.oauth.clientId,
    client_secret: tenant.oauth.clientSecret(),
  });

  const res = await dspFetch(tenant.oauth.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    timeoutMs: 30_000,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Refresh failed (${res.status}): ${text.slice(0, 500)}`);
  }
  const json = JSON.parse(text) as TokenSet;
  return {
    ...json,
    refresh_token: json.refresh_token || refreshToken,
    obtained_at: new Date().toISOString(),
  };
}

const refreshInFlight = new Map<string, Promise<string>>();

/**
 * Per-user identity without a usable token: the user must (re)connect via the personal link from
 * login_interactive. Stable code so clients can react instead of parsing prose.
 */
export class ReconnectRequiredError extends Error {
  readonly code = "RECONNECT_REQUIRED";
  constructor(tenantId: string, reason: string) {
    super(`RECONNECT_REQUIRED: ${reason} Call login_interactive${tenantId === DEFAULT_TENANT_ID ? "" : ` (tenant '${tenantId}')`} to get your personal connect link, open it in a browser, then retry.`);
    this.name = "ReconnectRequiredError";
  }
}

function notAuthenticated(slot: TokenSlot, reason: string): Error {
  if (slot.perUser) return new ReconnectRequiredError(slot.tenant.id, `No Datasphere connection for tenant '${slot.tenant.id}'.`);
  return new Error(`${reason} Call tool login_interactive${slot.tenant.id === DEFAULT_TENANT_ID ? "" : ` with tenant '${slot.tenant.id}'`} first (opens browser for Authorization Code).`);
}

/**
 * Valid access token for the slot. `minValidityMs` refreshes early when the token would expire
 * sooner (e.g. before handing it to a long-running CLI process).
 */
export async function getValidAccessToken(slot: TokenSlot = currentSlot(), minValidityMs = 0): Promise<string> {
  const token = loadToken(slot);
  if (!token?.access_token) {
    throw notAuthenticated(slot, "Not authenticated.");
  }
  const stillValid = !isExpired(token) &&
    (!minValidityMs || !token.expires_at || token.expires_at - Date.now() > minValidityMs);
  if (stillValid) {
    return token.access_token;
  }
  if (!token.refresh_token) {
    if (!isExpired(token)) return token.access_token; // Cannot extend; still valid for now.
    clearToken(slot);
    throw notAuthenticated(slot, "Access token expired and no refresh_token.");
  }
  // Single flight per slot: parallel tool calls (e.g. get_space_runs_in_window) must not trigger
  // concurrent refreshes, which rotate refresh tokens and can invalidate each other.
  let pending = refreshInFlight.get(slot.key);
  if (!pending) {
    const { refresh_token: refreshToken, env_token_hash: envHash } = token;
    pending = (async () => {
      let fresh: TokenSet;
      try {
        fresh = await refreshAccessToken(slot.tenant, refreshToken);
      } catch (error) {
        audit({ event: "token_refresh", level: "warn", tenant: slot.tenant.id, perUser: slot.perUser, status: "error", errorMessage: error instanceof Error ? error.message : String(error) });
        // Per-user refresh tokens expire (default 30 days) or get revoked: ask for a reconnect, not a retry.
        if (slot.perUser && /\((400|401)\)/.test(error instanceof Error ? error.message : "")) {
          clearToken(slot);
          throw new ReconnectRequiredError(slot.tenant.id, "Your Datasphere session expired or was revoked.");
        }
        throw error;
      }
      const refreshed = { ...fresh, env_token_hash: envHash };
      saveToken(refreshed, slot);
      audit({ event: "token_refresh", tenant: slot.tenant.id, perUser: slot.perUser, status: "success" });
      return refreshed.access_token;
    })().finally(() => { refreshInFlight.delete(slot.key); });
    refreshInFlight.set(slot.key, pending);
  }
  return pending;
}

export function buildAuthorizeUrl(
  tenant: TenantConfig,
  state: string,
  extra: { redirectUri?: string; codeChallenge?: string } = {},
): string {
  const url = new URL(tenant.oauth.authorizeUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", tenant.oauth.clientId);
  url.searchParams.set("redirect_uri", extra.redirectUri ?? tenant.oauth.redirectUri);
  url.searchParams.set("state", state);
  if (extra.codeChallenge) {
    url.searchParams.set("code_challenge", extra.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  // Do NOT set prompt=login: XSUAA rewrites the Location with a raw "|" in
  // client_id, which immediately yields HTTP 400. Use InPrivate instead.
  return url.toString();
}

function spawnDetached(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      shell: false,
    });
    child.on("error", reject);
    child.unref();
    setImmediate(resolve);
  });
}

/**
 * Open a localhost bounce page in a private window.
 * Never put the authorize URL (contains "|" in client_id) on a Windows command line —
 * that caused HTTP 400 Bad Request.
 */
async function openPrivateBrowser(startUrl: string): Promise<void> {
  const localApp = process.env.LOCALAPPDATA || "";
  const programFiles = process.env["ProgramFiles"] || "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const candidates: Array<{ cmd: string; args: string[] }> = [
    {
      cmd: `${programFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
      args: ["--inprivate", startUrl],
    },
    {
      cmd: `${programFilesX86}\\Microsoft\\Edge\\Application\\msedge.exe`,
      args: ["--inprivate", startUrl],
    },
    {
      cmd: `${localApp}\\Google\\Chrome\\Application\\chrome.exe`,
      args: ["--incognito", startUrl],
    },
    {
      cmd: `${programFiles}\\Google\\Chrome\\Application\\chrome.exe`,
      args: ["--incognito", startUrl],
    },
  ];

  for (const c of candidates) {
    if (!existsSync(c.cmd)) continue;
    try {
      await spawnDetached(c.cmd, c.args);
      return;
    } catch {
      // try next
    }
  }

  console.error("Could not launch Edge/Chrome InPrivate. Open this URL manually:\n", startUrl);
  await open(startUrl);
}

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(body);
}

function loginStartHtml(authorizeUrl: string): string {
  // Embed via JSON so %, |, ! stay correctly encoded in the browser redirect.
  const hrefJson = JSON.stringify(authorizeUrl);
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"/>
<title>SAP Datasphere login</title>
</head><body>
<p>Redirecting to SAP Datasphere login…</p>
<p>If nothing happens, <a id="go" href="#">click here</a>.</p>
<script>
const href = ${hrefJson};
document.getElementById("go").href = href;
location.replace(href);
</script>
</body></html>`;
}

/**
 * Starts a one-shot localhost callback server, opens the browser for IdP login,
 * exchanges the authorization code, and persists the token.
 */
export async function loginInteractive(options?: {
  openBrowser?: boolean;
  timeoutMs?: number;
}): Promise<{ authorize_url: string; expires_at?: string }> {
  const tenant = currentTenant();
  const slot = currentSlot();
  tenant.oauth.clientSecret(); // fail fast if secret missing

  const openBrowser = options?.openBrowser !== false;
  const timeoutMs = options?.timeoutMs ?? 5 * 60 * 1000;
  const redirect = new URL(tenant.oauth.redirectUri);
  if (redirect.hostname !== "localhost" && redirect.hostname !== "127.0.0.1") {
    throw new Error(
      `Redirect URI must be localhost for the local browser login: ${tenant.oauth.redirectUri}`,
    );
  }
  const port = Number(redirect.port || 80);
  const callbackPath = redirect.pathname || "/callback";
  const startPath = "/login-start";
  const state = randomBytes(16).toString("hex");
  const authorizeUrl = buildAuthorizeUrl(tenant, state);
  const bounceUrl = `http://127.0.0.1:${port}${startPath}`;

  console.error("Authorize URL (for debug):", authorizeUrl);
  console.error("Opening private browser at:", bounceUrl);

  const token = await new Promise<TokenSet>((resolve, reject) => {
    let settled = false;
    const succeed = (value: TokenSet) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
        if (reqUrl.pathname === startPath) {
          sendHtml(res, 200, loginStartHtml(authorizeUrl));
          return;
        }
        if (reqUrl.pathname !== callbackPath) {
          sendHtml(res, 404, "<h1>Not found</h1>");
          return;
        }
        const err = reqUrl.searchParams.get("error");
        if (err) {
          const desc = reqUrl.searchParams.get("error_description") || err;
          sendHtml(res, 400, `<h1>OAuth error</h1><p>${desc}</p>`);
          server.close();
          fail(new Error(`OAuth error: ${desc}`));
          return;
        }
        const code = reqUrl.searchParams.get("code");
        const returnedState = reqUrl.searchParams.get("state");
        if (!code) {
          sendHtml(res, 400, "<h1>Missing code</h1>");
          return;
        }
        if (returnedState !== state) {
          sendHtml(res, 400, "<h1>Invalid state</h1>");
          server.close();
          fail(new Error("OAuth state mismatch"));
          return;
        }
        const exchanged = await exchangeCode(tenant, code);
        sendHtml(
          res,
          200,
          "<h1>Login OK</h1><p>You can close this tab.</p>",
        );
        server.close();
        succeed(exchanged);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        sendHtml(res, 500, `<h1>Token exchange failed</h1><pre>${msg}</pre>`);
        server.close();
        fail(e);
      }
    });

    const timer = setTimeout(() => {
      server.close();
      fail(new Error(`Login timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);

    server.on("error", (e) => {
      fail(e);
    });

    server.listen(port, "127.0.0.1", async () => {
      if (openBrowser) {
        try {
          await openPrivateBrowser(bounceUrl);
        } catch {
          // Caller can open bounceUrl / authorize_url manually
        }
      }
    });
  });

  saveToken(token, slot);
  return {
    authorize_url: authorizeUrl,
    expires_at: token.expires_at
      ? new Date(token.expires_at).toISOString()
      : token.expires_in
        ? new Date(Date.now() + token.expires_in * 1000).toISOString()
        : undefined,
  };
}
