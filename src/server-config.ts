import { isAbsolute, resolve } from "node:path";
import { config } from "./config.js";
import { PROFILES, type ProfileName } from "./auth/profiles.js";
import { resolveSecretRef } from "./tenant-registry.js";

export type ApiKeyEntry = Readonly<{ key: string; profile: ProfileName; name?: string }>;

export type OidcConfig = Readonly<{
  issuer: string;
  audience: string;
  jwksUri?: string;
  roleClaim: string;
  roleMap: Readonly<Record<string, ProfileName>>;
  scopeClaim: string;
  scopePrefix: string;
  defaultProfile?: ProfileName;
  algorithms: readonly string[];
  clockToleranceSeconds: number;
}>;

export type ServerConfig = Readonly<{
  transport: "stdio" | "http-streamable";
  host: string;
  port: number;
  /** External base URL (https://mcp.example.com) for connect links, callback and resource metadata. */
  publicUrl?: string;
  apiKeys: readonly ApiKeyEntry[];
  oidc?: OidcConfig;
  /** Requests per minute per principal on MCP routes (0 = off). */
  rateLimitPerMinute: number;
  /** Requests per minute per client IP on /connect and /callback. */
  connectRateLimitPerMinute: number;
  multiRoute: boolean;
  allowedOrigins: readonly string[];
  trustProxy: number;
  maxBodyBytes: number;
  /** HTTP mode: server directory to which working_directory / --file-path are confined (unset = file paths disabled). */
  workspace?: string;
  /**
   * When true, advertise this server as the OAuth AS (DCR facade) instead of the upstream OIDC issuer.
   * Full facade config is validated separately by setupOAuthFacade().
   */
  oauthFacade: boolean;
}>;

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  return n;
}

function bool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be exactly true or false.`);
}

function profile(name: string, source: string): ProfileName {
  if (!(name in PROFILES)) throw new Error(`${source}: unknown profile '${name}'. Known: ${Object.keys(PROFILES).join(", ")}.`);
  return name as ProfileName;
}

/** DSP_API_KEYS="key:profile[:name],..." Keys need at least 32 characters of [A-Za-z0-9_-]. */
export function parseApiKeys(raw: string | undefined): ApiKeyEntry[] {
  if (!raw?.trim()) return [];
  const seen = new Set<string>();
  return raw.split(",").map((item) => item.trim()).filter(Boolean).map((item) => {
    const [key, prof, name, ...rest] = item.split(":");
    if (rest.length || !key || !prof) throw new Error("DSP_API_KEYS entries must be key:profile or key:profile:name.");
    if (!/^[A-Za-z0-9_-]{32,}$/.test(key)) throw new Error("DSP_API_KEYS: every key needs at least 32 characters of A-Z, a-z, 0-9, _ or -.");
    if (seen.has(key)) throw new Error("DSP_API_KEYS: duplicate key.");
    seen.add(key);
    if (name !== undefined && !/^[A-Za-z0-9_.@-]{1,64}$/.test(name)) throw new Error("DSP_API_KEYS: invalid name.");
    return Object.freeze({ key, profile: profile(prof, "DSP_API_KEYS"), name });
  });
}

/** DSP_OIDC_ROLE_MAP="IAS_GROUP:profile,..." */
function parseRoleMap(raw: string | undefined): Record<string, ProfileName> {
  const map: Record<string, ProfileName> = {};
  if (!raw?.trim()) return map;
  for (const item of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const idx = item.lastIndexOf(":");
    if (idx <= 0) throw new Error("DSP_OIDC_ROLE_MAP entries must be group:profile.");
    map[item.slice(0, idx)] = profile(item.slice(idx + 1), "DSP_OIDC_ROLE_MAP");
  }
  return map;
}

/** BTP: issuer/audience (and XSUAA jwks/scope defaults) from DSP_OIDC_VCAP_SERVICE. */
function oidcFromVcap(env: NodeJS.ProcessEnv): {
  issuer?: string;
  audience?: string;
  jwksUri?: string;
  scopePrefix?: string;
} {
  const name = env.DSP_OIDC_VCAP_SERVICE?.trim();
  if (!name) return {};
  let services: Record<string, Array<{ name?: string; label?: string; credentials?: Record<string, unknown> }>>;
  try { services = JSON.parse(env.VCAP_SERVICES || "{}"); } catch { throw new Error("VCAP_SERVICES is not valid JSON."); }
  let hit: { name?: string; label?: string; credentials?: Record<string, unknown> } | undefined;
  let labelKey: string | undefined;
  for (const [label, list] of Object.entries(services)) {
    const found = list?.find((s) => s?.name === name);
    if (found) {
      hit = found;
      labelKey = found.label ?? label;
      break;
    }
  }
  if (!hit?.credentials) throw new Error(`DSP_OIDC_VCAP_SERVICE: service '${name}' is not bound.`);
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const url = str(hit.credentials.url)?.replace(/\/$/, "");
  const audience = str(hit.credentials.clientid);
  const label = (labelKey ?? "").toLowerCase();
  const isXsuaa = label === "xsuaa" || label.includes("xsuaa");
  if (isXsuaa && url) {
    const xsappname = str(hit.credentials.xsappname);
    return {
      issuer: `${url}/oauth/token`,
      audience,
      jwksUri: `${url}/token_keys`,
      scopePrefix: xsappname ? `${xsappname}.` : undefined,
    };
  }
  return { issuer: url, audience };
}

function parseOidc(env: NodeJS.ProcessEnv): OidcConfig | undefined {
  const fromVcap = oidcFromVcap(env);
  const issuer = env.DSP_OIDC_ISSUER?.trim() || fromVcap.issuer;
  if (!issuer) return undefined;
  if (!issuer.startsWith("https://") && !bool(env, "DSP_OIDC_ALLOW_INSECURE_ISSUER", false)) {
    throw new Error("DSP_OIDC_ISSUER must be an https:// URL.");
  }
  const audience = env.DSP_OIDC_AUDIENCE?.trim() || fromVcap.audience;
  if (!audience) throw new Error("DSP_OIDC_AUDIENCE is required with DSP_OIDC_ISSUER (tokens for other applications must be rejected).");
  const defaultProfile = env.DSP_OIDC_DEFAULT_PROFILE?.trim();
  return Object.freeze({
    issuer: issuer.replace(/\/$/, ""),
    audience,
    jwksUri: env.DSP_OIDC_JWKS_URI?.trim() || fromVcap.jwksUri || undefined,
    roleClaim: env.DSP_OIDC_ROLE_CLAIM?.trim() || "groups",
    roleMap: Object.freeze(parseRoleMap(env.DSP_OIDC_ROLE_MAP)),
    scopeClaim: env.DSP_OIDC_SCOPE_CLAIM?.trim() || "scope",
    scopePrefix: env.DSP_OIDC_SCOPE_PREFIX?.trim() || fromVcap.scopePrefix || "",
    defaultProfile: defaultProfile ? profile(defaultProfile, "DSP_OIDC_DEFAULT_PROFILE") : undefined,
    algorithms: Object.freeze((env.DSP_OIDC_ALGORITHMS?.trim() || "RS256,ES256").split(",").map((s) => s.trim()).filter(Boolean)),
    clockToleranceSeconds: int(env, "DSP_OIDC_CLOCK_TOLERANCE_SECONDS", 30, 0, 300),
  });
}

export function parseServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawTransport = env.DSP_TRANSPORT?.trim() || "stdio";
  const transport = rawTransport === "http" ? "http-streamable" : rawTransport;
  if (transport !== "stdio" && transport !== "http-streamable") {
    throw new Error("DSP_TRANSPORT must be stdio or http-streamable.");
  }
  const addr = env.DSP_HTTP_ADDR?.trim() || "127.0.0.1:8080";
  const sep = addr.lastIndexOf(":");
  const host = sep > 0 ? addr.slice(0, sep) : "127.0.0.1";
  const port = Number(sep >= 0 ? addr.slice(sep + 1) : addr);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("DSP_HTTP_ADDR must be host:port.");
  const publicUrl = env.DSP_PUBLIC_URL?.trim().replace(/\/$/, "") || undefined;
  if (publicUrl && !/^https?:\/\//.test(publicUrl)) throw new Error("DSP_PUBLIC_URL must be an absolute http(s) URL.");
  const workspaceRaw = env.DSP_HTTP_WORKSPACE?.trim();
  return Object.freeze({
    transport,
    host,
    port,
    publicUrl,
    apiKeys: Object.freeze(parseApiKeys(env.DSP_API_KEYS?.trim() || (env.DSP_API_KEYS_REF?.trim() ? resolveSecretRef(env.DSP_API_KEYS_REF.trim(), config.root, env) : undefined))),
    oidc: parseOidc(env),
    rateLimitPerMinute: int(env, "DSP_RATE_LIMIT_PER_MINUTE", 0, 0, 100_000),
    connectRateLimitPerMinute: int(env, "DSP_CONNECT_RATE_LIMIT_PER_MINUTE", 20, 0, 10_000),
    multiRoute: bool(env, "DSP_MULTI_ROUTE", false),
    allowedOrigins: Object.freeze((env.DSP_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean)),
    trustProxy: int(env, "DSP_TRUST_PROXY", 0, 0, 10),
    maxBodyBytes: int(env, "DSP_HTTP_MAX_BODY_BYTES", 1_048_576, 1024, 50 * 1_048_576),
    workspace: workspaceRaw ? (isAbsolute(workspaceRaw) ? workspaceRaw : resolve(config.root, workspaceRaw)) : undefined,
    oauthFacade: bool(env, "DSP_OAUTH_FACADE", false),
  });
}

/** HTTP must never start without client authentication (fail closed, as ARC-1). */
export function assertHttpAuthConfigured(server: ServerConfig): void {
  if (!server.apiKeys.length && !server.oidc) {
    throw new Error("HTTP transport requires client authentication: set DSP_OIDC_ISSUER + DSP_OIDC_AUDIENCE (IAS) and/or DSP_API_KEYS. Refusing to start an unauthenticated server.");
  }
}
