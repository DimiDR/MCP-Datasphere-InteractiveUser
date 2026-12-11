import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { Policy } from "./policy.js";
import { defaultTenant, type TenantConfig } from "./tenants.js";

/** Coarse user rights. A tool call needs its scope AND the tenant ceiling AND Datasphere rights. */
export type Scope = "read" | "write" | "delete" | "connections" | "task-run" | "admin";
export const ALL_SCOPES: readonly Scope[] = Object.freeze(["read", "write", "delete", "connections", "task-run", "admin"]);

export type PrincipalKind = "local" | "api-key" | "oidc";

/** Who is calling the MCP server (layer A identity). */
export type Principal = Readonly<{
  /** Stable, unique id within its kind (OIDC `sub`, API-key profile id, "local"). */
  id: string;
  kind: PrincipalKind;
  name?: string;
  email?: string;
  /** Authorization profile name (viewer, developer, admin ...), informational. */
  profile?: string;
  scopes: readonly Scope[];
  clientId?: string;
}>;

/** The single local user of a stdio process: unrestricted by roles, only the tenant ceiling applies. */
export const LOCAL_PRINCIPAL: Principal = Object.freeze({ id: "local", kind: "local", profile: "local", scopes: ALL_SCOPES });

export type RequestContext = Readonly<{
  requestId: string;
  tenant: TenantConfig;
  principal: Principal;
  /** Effective policy (tenant ceiling narrowed by the principal's scopes); defaults to tenant.policy. */
  policy?: Policy;
  transport: "stdio" | "http";
}>;

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** Context of the running call; outside any call (stdio, tests) the local user on the default tenant. */
export function currentContext(): RequestContext {
  return storage.getStore() ?? { requestId: "local", tenant: defaultTenant(), principal: LOCAL_PRINCIPAL, transport: "stdio" };
}

export function currentTenant(): TenantConfig {
  return currentContext().tenant;
}

export function currentPolicy(): Policy {
  const ctx = currentContext();
  return ctx.policy ?? ctx.tenant.policy;
}

export function newRequestId(): string {
  return randomUUID();
}

/** Short, non-reversible id for a principal; used in cache keys, token slots and audit. */
export function principalHash(principal: Principal): string {
  if (principal.kind === "local") return "local";
  return createHash("sha256").update(`${principal.kind}:${principal.id}`).digest("hex").slice(0, 16);
}

/**
 * Cache partition. Every cache key starts with tenant and principal, so results filtered by Data Access
 * Controls for one user are never served to another user or from another tenant.
 */
export type CacheScope = Readonly<{ tenantId: string; principalHash: string }>;

export function currentCacheScope(): CacheScope {
  const ctx = currentContext();
  return { tenantId: ctx.tenant.id, principalHash: principalHash(ctx.principal) };
}
