import { z } from "zod";
import { LOCAL_PRINCIPAL, newRequestId, runWithContext } from "./context.js";
import { defaultTenant, getTenant, listTenants, type TenantConfig } from "./tenants.js";
import { toolMayWrite } from "./tool-policy.js";
import type { ServerOptions, ToolResult } from "./tools.js";

export function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/** Optional `tenant` argument added to every tool when several tenants share one stdio process. */
export function tenantParameter(defaultId: string, required = false) {
  const ids = listTenants().map((t) => t.id);
  const description = required
    ? `Tenant id (required on this route). One of: ${ids.join(", ")}.`
    : `Tenant id (see list_tenants). Default: ${defaultId}. Required for tools that change tenant state when several tenants are configured. One of: ${ids.join(", ")}.`;
  const base = z.string().min(1).max(32).describe(description);
  return required ? base : base.optional();
}

/**
 * Pick the tenant for a call. Reads fall back to the default tenant; anything that can write needs an
 * explicit tenant when more than one is configured (protection against "wrong system written", ARC-1 ADR-0005).
 */
export function resolveCallTenant(name: string, args: Record<string, unknown>): TenantConfig {
  const requested = typeof args.tenant === "string" ? args.tenant.trim() : "";
  if (requested) return getTenant(requested);
  if (listTenants().length > 1 && toolMayWrite(name, args)) {
    throw new Error(`Safeguard: '${name}' can change tenant state; pass tenant explicitly (configured: ${listTenants().map((t) => t.id).join(", ")}).`);
  }
  return defaultTenant();
}

function withoutTenant(args: Record<string, unknown>): Record<string, unknown> {
  if (!("tenant" in args)) return args;
  const { tenant: _ignored, ...rest } = args;
  return rest;
}

/** stdio: one local user. With several tenants every tool gets an optional `tenant` parameter. */
export function stdioServerOptions(): ServerOptions {
  if (listTenants().length < 2) return {};
  const defaultId = defaultTenant().id;
  return {
    extendShape: (_name, shape) => ({ ...shape, tenant: tenantParameter(defaultId) }),
    wrap: (name, handler) => async (args, extra) => {
      let tenant: TenantConfig;
      try {
        tenant = resolveCallTenant(name, args ?? {});
      } catch (e) {
        return errorResult(e instanceof Error ? e.message : String(e));
      }
      return runWithContext(
        { requestId: newRequestId(), tenant, principal: LOCAL_PRINCIPAL, transport: "stdio" },
        () => handler(withoutTenant(args ?? {}), extra),
      );
    },
  };
}

export { withoutTenant };
