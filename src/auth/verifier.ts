import { createHash, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import type { Principal, Scope } from "../context.js";
import { dspFetch } from "../http.js";
import type { ApiKeyEntry, OidcConfig, ServerConfig } from "../server-config.js";
import { displayProfile, isScope, PROFILES, scopesOf, type ProfileName } from "./profiles.js";

/** 401 = no/invalid credentials, 403 = authenticated but no role. */
export class AuthError extends Error {
  constructor(message: string, readonly status: 401 | 403) {
    super(message);
    this.name = "AuthError";
  }
}

export type Verifier = (token: string) => Promise<Principal | null>;

const digest = (value: string) => createHash("sha256").update(value).digest();

/** API keys for automation. Compared in constant time on SHA-256 digests. */
export function apiKeyVerifier(entries: readonly ApiKeyEntry[]): Verifier {
  const keys = entries.map((e) => ({ ...e, digest: digest(e.key) }));
  return async (token) => {
    const candidate = digest(token);
    let match: (typeof keys)[number] | undefined;
    for (const k of keys) if (timingSafeEqual(candidate, k.digest)) match = k;
    if (!match) return null;
    return Object.freeze({
      id: match.name ?? `apikey-${createHash("sha256").update(match.key).digest("hex").slice(0, 12)}`,
      kind: "api-key",
      name: match.name,
      profile: match.profile,
      scopes: PROFILES[match.profile],
    });
  };
}

function claimValues(payload: JWTPayload, claim: string): string[] {
  const value = claim.split(".").reduce<unknown>((obj, key) => (obj && typeof obj === "object" ? (obj as Record<string, unknown>)[key] : undefined), payload);
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string") return value.split(/\s+/).filter(Boolean);
  return [];
}

/** Map verified OIDC claims (IAS groups, XSUAA-style scopes) to a principal. */
export function principalFromClaims(payload: JWTPayload, oidc: OidcConfig): Principal {
  if (typeof payload.sub !== "string" || !payload.sub) throw new AuthError("Token has no subject.", 401);
  const profiles = new Set<ProfileName>();
  for (const group of claimValues(payload, oidc.roleClaim)) {
    const mapped = oidc.roleMap[group];
    if (mapped) profiles.add(mapped);
  }
  const direct: Scope[] = [];
  for (const raw of claimValues(payload, oidc.scopeClaim)) {
    const name = oidc.scopePrefix && raw.startsWith(oidc.scopePrefix) ? raw.slice(oidc.scopePrefix.length) : oidc.scopePrefix ? "" : raw;
    if (isScope(name)) direct.push(name);
  }
  if (!profiles.size && !direct.length && oidc.defaultProfile) profiles.add(oidc.defaultProfile);
  const scopes = scopesOf([...profiles], direct);
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return Object.freeze({
    id: payload.sub,
    kind: "oidc",
    email: str(payload.email),
    name: str(payload.name) ?? str(payload.user_name) ?? str(payload.preferred_username),
    profile: displayProfile([...profiles]),
    scopes,
    clientId: str(payload.azp) ?? str(payload.client_id) ?? str(payload.cid),
  });
}

/** OIDC bearer tokens (IAS as main path). Issuer, audience, signature, expiry are all mandatory. */
export function oidcVerifier(oidc: OidcConfig, options: { keySet?: JWTVerifyGetKey } = {}): Verifier {
  let keySet: Promise<JWTVerifyGetKey> | undefined = options.keySet ? Promise.resolve(options.keySet) : undefined;
  const getKeySet = () => {
    keySet ??= (async () => {
      let jwksUri = oidc.jwksUri;
      if (!jwksUri) {
        const res = await dspFetch(`${oidc.issuer}/.well-known/openid-configuration`, { timeoutMs: 10_000 });
        if (!res.ok) throw new Error(`OIDC discovery failed (${res.status}).`);
        const doc = await res.json() as { jwks_uri?: string; issuer?: string };
        if (!doc.jwks_uri) throw new Error("OIDC discovery has no jwks_uri.");
        jwksUri = doc.jwks_uri;
      }
      return createRemoteJWKSet(new URL(jwksUri));
    })().catch((e) => { keySet = undefined; throw e; });
    return keySet;
  };
  return async (token) => {
    if (token.split(".").length !== 3) return null;
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, await getKeySet(), {
        issuer: oidc.issuer,
        audience: oidc.audience,
        algorithms: [...oidc.algorithms],
        clockTolerance: oidc.clockToleranceSeconds,
        requiredClaims: ["exp", "sub"],
      }));
    } catch (e) {
      const code = (e as { code?: string }).code ?? "";
      throw new AuthError(`Invalid bearer token${code ? ` (${code})` : ""}.`, 401);
    }
    return principalFromClaims(payload, oidc);
  };
}

/** Chain: OIDC (JWT-shaped tokens) first, then API keys. */
export function createAuthenticator(server: ServerConfig, options: { oidcKeySet?: JWTVerifyGetKey } = {}) {
  const verifiers: Verifier[] = [];
  if (server.oidc) verifiers.push(oidcVerifier(server.oidc, { keySet: options.oidcKeySet }));
  if (server.apiKeys.length) verifiers.push(apiKeyVerifier(server.apiKeys));
  return async (authorization: string | undefined): Promise<Principal> => {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "");
    if (!match) throw new AuthError("Missing bearer token.", 401);
    let lastError: AuthError | undefined;
    for (const verify of verifiers) {
      try {
        const principal = await verify(match[1]);
        if (principal) {
          if (!principal.scopes.length) throw new AuthError("Authenticated, but no MCP role is assigned to this user.", 403);
          return principal;
        }
      } catch (e) {
        if (e instanceof AuthError && e.status === 403) throw e;
        lastError = e instanceof AuthError ? e : new AuthError("Authentication failed.", 401);
      }
    }
    throw lastError ?? new AuthError("Invalid bearer token.", 401);
  };
}
