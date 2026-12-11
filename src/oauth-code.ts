import { createHash, randomBytes } from "node:crypto";
import type express from "express";
import type { Request, Response } from "express";
import { audit } from "./audit.js";
import { currentContext, principalHash, type Principal, type PrincipalKind } from "./context.js";
import { buildAuthorizeUrl, exchangeCode, saveToken, setPerUserTokenPersistence, slotFor, type TokenSet } from "./oauth.js";
import type { RateLimiter } from "./rate-limit.js";
import { getTenant, type TenantConfig } from "./tenants.js";
import { VaultCipher, vaultFromEnv } from "./token-vault.js";

/**
 * Per-user Datasphere login for HTTP mode (plan phase 3, option A: Interactive Usage / Authorization Code).
 *
 * 1. login_interactive (authenticated MCP call) returns a personal, short-lived, single-use connect link.
 *    The ticket is encrypted (AES-GCM) and names tenant + MCP principal.
 * 2. GET /connect?ticket=... redirects the browser to the tenant's authorize URL with PKCE (S256) and an
 *    encrypted state that carries tenant, principal and the code verifier (stateless, nothing in memory
 *    except single-use nonces).
 * 3. GET /callback exchanges the code, checks that the Datasphere user matches the MCP principal
 *    (email/user_name, DSP_CONNECT_IDENTITY_CHECK) and stores the tokens in the vault slot tenant|principal.
 */
export type ConnectConfig = {
  publicUrl: string;
  cipher: VaultCipher;
  identityCheck: "email" | "off";
  ticketTtlMs: number;
};

let connectConfig: ConnectConfig | null = null;
const usedNonces = new Map<string, number>();

export function configureConnect(config: ConnectConfig | null): void {
  connectConfig = config;
  usedNonces.clear();
}

export function connectConfigured(): boolean {
  return connectConfig !== null;
}

export function callbackUrl(publicUrl: string): string {
  return `${publicUrl.replace(/\/$/, "")}/callback`;
}

type SealedPrincipal = { id: string; kind: PrincipalKind; email?: string; name?: string };
type Ticket = { t: string; p: SealedPrincipal; exp: number; n: string };
type State = Ticket & { v: string };

function requireConfig(): ConnectConfig {
  if (!connectConfig) throw new Error("Per-user connect is not configured (DSP_PUBLIC_URL and the token vault are required in HTTP mode).");
  return connectConfig;
}

function seal(purpose: "ticket" | "state", value: object): string {
  return requireConfig().cipher.encrypt(JSON.stringify(value), `connect:${purpose}`);
}

function unseal<T extends { exp: number; n: string }>(purpose: "ticket" | "state", token: unknown): T | null {
  if (typeof token !== "string" || token.length > 4096) return null;
  const plain = requireConfig().cipher.decrypt(token, `connect:${purpose}`);
  if (!plain) return null;
  try {
    const value = JSON.parse(plain) as T;
    return typeof value.exp === "number" && value.exp > Date.now() ? value : null;
  } catch {
    return null;
  }
}

/** Single use for tickets and states (in-process; the deployment runs one instance). */
function consumeNonce(purpose: string, nonce: string, exp: number): boolean {
  const now = Date.now();
  for (const [key, until] of usedNonces) if (until < now) usedNonces.delete(key);
  const key = `${purpose}:${nonce}`;
  if (usedNonces.has(key)) return false;
  usedNonces.set(key, exp);
  return true;
}

/** Personal connect link for the calling principal and tenant (called from login_interactive). */
export function createConnectLink(): { connect_url: string; expires_at: string; tenant: string } {
  const config = requireConfig();
  const ctx = currentContext();
  if (ctx.tenant.identity !== "per-user") throw new Error(`Tenant '${ctx.tenant.id}' uses a shared identity; there is no personal connect.`);
  const exp = Date.now() + config.ticketTtlMs;
  const p = ctx.principal;
  const ticket: Ticket = { t: ctx.tenant.id, p: { id: p.id, kind: p.kind, email: p.email, name: p.name }, exp, n: randomBytes(12).toString("base64url") };
  audit({ event: "connect_started", requestId: ctx.requestId, tenant: ctx.tenant.id, user: p.email ?? p.name ?? p.id, principalKind: p.kind });
  return {
    connect_url: `${config.publicUrl}/connect?ticket=${encodeURIComponent(seal("ticket", ticket))}`,
    expires_at: new Date(exp).toISOString(),
    tenant: ctx.tenant.id,
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function page(res: Response, status: number, title: string, message: string): void {
  res.status(status)
    .set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`);
}

function tokenClaims(token: TokenSet): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(token.access_token.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Bind the Datasphere account to the MCP principal: same person, otherwise reject (no foreign accounts). */
export function verifyIdentity(principal: SealedPrincipal, token: TokenSet, mode: "email" | "off"): { ok: true; datasphereUser?: string } | { ok: false; reason: string } {
  const claims = tokenClaims(token);
  const candidates = [claims.email, claims.user_name].filter((v): v is string => typeof v === "string" && v.length > 0);
  const datasphereUser = candidates[0];
  if (mode === "off") return { ok: true, datasphereUser };
  if (!principal.email) return { ok: false, reason: "Your MCP identity has no email to compare with the Datasphere user (DSP_CONNECT_IDENTITY_CHECK=email)." };
  const expected = principal.email.toLowerCase();
  if (!candidates.some((c) => c.toLowerCase() === expected)) {
    return { ok: false, reason: "The Datasphere user does not match your MCP identity. Sign in to Datasphere with the same account." };
  }
  return { ok: true, datasphereUser };
}

function principalFromSeal(p: SealedPrincipal): Principal {
  // Scopes are irrelevant for slot selection; the slot only depends on kind + id.
  return { id: p.id, kind: p.kind, email: p.email, name: p.name, scopes: [] };
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function registerConnectRoutes(app: express.Express, helpers: { connectLimiter: RateLimiter }): void {
  const limited = (req: Request, res: Response): boolean => {
    const wait = helpers.connectLimiter.take(`ip:${req.ip}`);
    if (!wait) return false;
    audit({ event: "rate_limited", level: "warn", ip: req.ip, path: req.path, retryAfterSeconds: wait });
    res.set("Retry-After", String(wait));
    page(res, 429, "Too many requests", "Please wait a moment and try again.");
    return true;
  };

  app.get("/connect", (req, res) => {
    if (limited(req, res)) return;
    const config = requireConfig();
    const ticket = unseal<Ticket>("ticket", req.query.ticket);
    if (!ticket || !consumeNonce("ticket", ticket.n, ticket.exp)) {
      audit({ event: "connect_failed", level: "warn", reason: "invalid_or_used_ticket", ip: req.ip });
      page(res, 400, "Link expired", "This connect link is invalid, expired or was already used. Ask your MCP client to call login_interactive again.");
      return;
    }
    let tenant: TenantConfig;
    try { tenant = getTenant(ticket.t); } catch { page(res, 400, "Unknown tenant", "The tenant of this link is no longer configured."); return; }
    if (tenant.identity !== "per-user") { page(res, 400, "Not available", "This tenant uses a shared identity; personal connect is disabled."); return; }
    const pkce = tenant.oauth.pkce ? pkcePair() : undefined;
    const state: State = { t: tenant.id, p: ticket.p, exp: Date.now() + 10 * 60_000, n: randomBytes(12).toString("base64url"), v: pkce?.verifier ?? "" };
    const location = buildAuthorizeUrl(tenant, seal("state", state), { redirectUri: callbackUrl(config.publicUrl), codeChallenge: pkce?.challenge });
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }).redirect(302, location);
  });

  app.get("/callback", async (req, res) => {
    if (limited(req, res)) return;
    const config = requireConfig();
    const state = unseal<State>("state", req.query.state);
    if (!state || !consumeNonce("state", state.n, state.exp)) {
      audit({ event: "connect_failed", level: "warn", reason: "invalid_or_used_state", ip: req.ip });
      page(res, 400, "Login failed", "Invalid or expired login state. Start again with login_interactive.");
      return;
    }
    const user = state.p.email ?? state.p.name ?? state.p.id;
    const fail = (status: number, reason: string, message: string) => {
      audit({ event: "connect_failed", level: "warn", tenant: state.t, user, principalKind: state.p.kind, reason });
      page(res, status, "Login failed", message);
    };
    if (typeof req.query.error === "string") {
      fail(400, `idp_error:${req.query.error}`, `The identity provider returned: ${String(req.query.error_description ?? req.query.error).slice(0, 200)}`);
      return;
    }
    if (typeof req.query.code !== "string" || !req.query.code) {
      fail(400, "missing_code", "No authorization code received.");
      return;
    }
    let tenant: TenantConfig;
    try { tenant = getTenant(state.t); } catch { fail(400, "unknown_tenant", "The tenant is no longer configured."); return; }
    // Never overwrite a shared tenant token through the browser flow.
    if (tenant.identity !== "per-user") { fail(400, "shared_identity_tenant", "This tenant uses a shared identity; personal connect is disabled."); return; }
    let token: TokenSet;
    try {
      token = await exchangeCode(tenant, req.query.code, { redirectUri: callbackUrl(config.publicUrl), codeVerifier: state.v || undefined });
    } catch {
      fail(502, "token_exchange_failed", "The Datasphere token exchange failed. Try again or contact the administrator.");
      return;
    }
    const identity = verifyIdentity(state.p, token, config.identityCheck);
    if (!identity.ok) {
      fail(403, "identity_mismatch", identity.reason);
      return;
    }
    const principal = principalFromSeal(state.p);
    saveToken(token, slotFor(tenant, principal));
    audit({ event: "connect_completed", tenant: tenant.id, user, principalKind: state.p.kind, principalHash: principalHash(principal), datasphereUser: identity.datasphereUser });
    page(res, 200, "Connected", `Your Datasphere account is connected to tenant '${tenant.id}'. You can close this tab and return to your MCP client.`);
  });
}

/**
 * HTTP startup: if any tenant uses per-user identity, install the encrypted vault and the connect flow.
 * Fails closed when the public URL or the vault key is missing.
 */
export function setupPerUserIdentity(options: {
  tenants: readonly TenantConfig[];
  publicUrl?: string;
  root: string;
  env?: NodeJS.ProcessEnv;
}): { enabled: boolean; vault?: "file" | "memory" } {
  const env = options.env ?? process.env;
  const perUser = options.tenants.filter((t) => t.identity === "per-user");
  if (!perUser.length) {
    configureConnect(null);
    setPerUserTokenPersistence(null);
    return { enabled: false };
  }
  if (!options.publicUrl) {
    throw new Error(`Per-user tenants (${perUser.map((t) => t.id).join(", ")}) need DSP_PUBLIC_URL; register ${"<DSP_PUBLIC_URL>/callback"} as redirect URI at the tenant's Interactive Usage OAuth client.`);
  }
  if (!options.publicUrl.startsWith("https://") && env.DSP_ALLOW_INSECURE_PUBLIC_URL?.trim() !== "true") {
    throw new Error("DSP_PUBLIC_URL must be https:// for the per-user OAuth callback (DSP_ALLOW_INSECURE_PUBLIC_URL=true only for local tests).");
  }
  const mode = env.DSP_CONNECT_IDENTITY_CHECK?.trim() || "email";
  if (mode !== "email" && mode !== "off") throw new Error("DSP_CONNECT_IDENTITY_CHECK must be email or off.");
  const ttlMinutes = Number(env.DSP_CONNECT_TICKET_TTL_MINUTES?.trim() || "10");
  if (!Number.isFinite(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 60) throw new Error("DSP_CONNECT_TICKET_TTL_MINUTES must be 1..60.");
  const { vault, cipher, kind } = vaultFromEnv(options.root, env);
  setPerUserTokenPersistence(vault);
  // Memory vault without a key: tickets/state only need to survive this process, so a random key is fine.
  const base = cipher ?? new VaultCipher(randomBytes(32));
  configureConnect({ publicUrl: options.publicUrl.replace(/\/$/, ""), cipher: base.derive("connect"), identityCheck: mode, ticketTtlMs: ttlMinutes * 60_000 });
  return { enabled: true, vault: kind };
}
