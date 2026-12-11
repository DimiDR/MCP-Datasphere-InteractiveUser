import { config } from "./config.js";
import type { Policy } from "./policy.js";

/** How the server obtains the Datasphere identity for a call on this tenant. */
export type IdentityMode = "per-user" | "shared";

/**
 * Everything a tool call needs to talk to one Datasphere tenant. Modules read the tenant from the
 * request context (see context.ts) instead of the process-wide `.env` config.
 */
export type TenantConfig = {
  readonly id: string;
  readonly tenantUrl: string;
  /** Host for Tasks / Replication Flow REST APIs (defaults to tenantUrl). */
  readonly apiUrl: string;
  readonly tenantId: string;
  readonly spaceId: string;
  readonly assetId: string;
  readonly oauth: {
    readonly clientId: string;
    /** Resolved lazily so a missing secret only fails the call that needs it. */
    clientSecret(): string;
    readonly secretConfigured: boolean;
    readonly authorizeUrl: string;
    readonly tokenUrl: string;
    readonly redirectUri: string;
    /** Send a PKCE S256 challenge in the server-side Authorization Code flow. */
    readonly pkce: boolean;
  };
  /** Server ceiling for this tenant. Roles can only narrow it. */
  readonly policy: Policy;
  /** Token file for the shared/local identity (null = memory only). */
  readonly tokenFile: string | null;
  /** Private HOME template for spawned CLI processes (null = global CLI cache). */
  readonly cliHome: string | null;
  readonly identity: IdentityMode;
  /** Only the implicit `.env` tenant imports DSP_ACCESS_TOKEN / DSP_REFRESH_TOKEN. */
  readonly envTokenImport: boolean;
};

export const DEFAULT_TENANT_ID = "default";

/**
 * The implicit tenant described by `.env` (backwards compatible single-tenant mode). Getters read
 * the live `config` object so tests and callers that adjust `config` keep working.
 */
export const envTenant: TenantConfig = {
  id: DEFAULT_TENANT_ID,
  get tenantUrl() { return config.datasphere.tenantUrl; },
  get apiUrl() { return config.datasphere.apiUrl; },
  get tenantId() { return config.datasphere.tenantId; },
  get spaceId() { return config.datasphere.spaceId; },
  get assetId() { return config.datasphere.assetId; },
  oauth: {
    get clientId() { return config.oauth.clientId; },
    clientSecret: () => config.oauth.clientSecret(),
    get secretConfigured() { return Boolean(process.env.DSP_OAUTH_CLIENT_SECRET?.trim()); },
    get authorizeUrl() { return config.oauth.authorizeUrl; },
    get tokenUrl() { return config.oauth.tokenUrl; },
    get redirectUri() { return config.oauth.redirectUri; },
    pkce: process.env.DSP_OAUTH_PKCE?.trim() !== "false",
  },
  get policy() { return config.policy; },
  get tokenFile() { return config.tokenFile; },
  get cliHome() { return config.cli.home; },
  identity: "shared",
  envTokenImport: true,
};

const registry = new Map<string, TenantConfig>([[DEFAULT_TENANT_ID, envTenant]]);
let defaultTenantId = DEFAULT_TENANT_ID;

export function listTenants(): TenantConfig[] {
  return [...registry.values()];
}

export function defaultTenant(): TenantConfig {
  const tenant = registry.get(defaultTenantId);
  if (!tenant) throw new Error("No default tenant configured.");
  return tenant;
}

export function getTenant(id: string): TenantConfig {
  const tenant = registry.get(id);
  if (!tenant) {
    throw new Error(`Unknown tenant '${id}'. Configured tenants: ${[...registry.keys()].join(", ") || "(none)"}.`);
  }
  return tenant;
}

/** Replace the registry (used by the tenants.json loader and tests). */
export function setTenants(tenants: TenantConfig[], defaultId?: string): void {
  if (!tenants.length) throw new Error("At least one tenant must be configured.");
  const ids = new Set<string>();
  for (const t of tenants) {
    if (ids.has(t.id)) throw new Error(`Duplicate tenant id '${t.id}'.`);
    ids.add(t.id);
  }
  const chosen = defaultId ?? (ids.has(DEFAULT_TENANT_ID) ? DEFAULT_TENANT_ID : tenants[0].id);
  if (!ids.has(chosen)) throw new Error(`Default tenant '${chosen}' is not configured.`);
  registry.clear();
  for (const t of tenants) registry.set(t.id, t);
  defaultTenantId = chosen;
}

export function analyticalDataUrlFor(tenant: TenantConfig, spaceId = tenant.spaceId, assetId = tenant.assetId): string {
  return `${tenant.tenantUrl.replace(/\/$/, "")}/api/v1/datasphere/consumption/analytical/${encodeURIComponent(spaceId)}/${encodeURIComponent(assetId)}`;
}
