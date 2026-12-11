import { z } from "zod";
import { audit } from "./audit.js";
import { LOCAL_PRINCIPAL, newRequestId, runWithContext, type Principal, type RequestContext } from "./context.js";
import { defaultTenant, getTenant, listTenants, type TenantConfig } from "./tenants.js";
import { effectivePolicy, requiredScopes, toolMayWrite, toolScope } from "./tool-policy.js";
import type { ServerOptions, ToolResult } from "./tools.js";

export function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/** `tenant` argument: optional in stdio with several tenants, required on the aggregated HTTP route. */
export function tenantParameter(defaultId: string | undefined, required = false) {
  const ids = listTenants().map((t) => t.id);
  const description = required
    ? `Tenant id (required on this route, read-only). One of: ${ids.join(", ")}.`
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

export function withoutTenant(args: Record<string, unknown>): Record<string, unknown> {
  if (!("tenant" in args)) return args;
  const { tenant: _ignored, ...rest } = args;
  return rest;
}

export function userLabel(principal: Principal): string {
  return principal.email ?? principal.name ?? principal.id;
}

type CallSetup = (name: string, args: Record<string, unknown>) => RequestContext;

/** Shared wrapper: build the call context (may throw = denied), then run the handler inside it with audit. */
function instrumented(setup: CallSetup): NonNullable<ServerOptions["wrap"]> {
  return (name, handler) => async (args, extra) => {
    const input = args ?? {};
    let ctx: RequestContext;
    try {
      ctx = setup(name, input);
    } catch (e) {
      return errorResult(e instanceof Error ? e.message : String(e));
    }
    const base = { requestId: ctx.requestId, user: userLabel(ctx.principal), principalKind: ctx.principal.kind, tenant: ctx.tenant.id, tool: name };
    const started = Date.now();
    audit({ event: "tool_call_start", ...base, args: withoutTenant(input) });
    const result = await runWithContext(ctx, () => handler(withoutTenant(input), extra)).catch((e: unknown) =>
      errorResult(e instanceof Error ? e.message : String(e)));
    const errorText = result.isError ? result.content[0]?.text ?? "" : "";
    if (errorText.includes("Safeguard:")) audit({ event: "safety_blocked", level: "warn", ...base, reason: errorText });
    audit({
      event: "tool_call_end", ...base, level: result.isError ? "warn" : "info",
      status: result.isError ? "error" : "success", durationMs: Date.now() - started,
      resultSize: result.content.reduce((n, c) => n + (c.text?.length ?? 0), 0),
      errorMessage: errorText || undefined,
    });
    return result;
  };
}

/** stdio: one local user. With several tenants every tool gets an optional `tenant` parameter. */
export function stdioServerOptions(): ServerOptions {
  const multi = listTenants().length > 1;
  return {
    extendShape: multi ? (_name, shape) => ({ ...shape, tenant: tenantParameter(defaultTenant().id) }) : undefined,
    wrap: instrumented((name, args) => ({
      requestId: newRequestId(),
      tenant: resolveCallTenant(name, args),
      principal: LOCAL_PRINCIPAL,
      transport: "stdio",
    })),
  };
}

export type HttpRoute = { kind: "pinned"; tenant: TenantConfig } | { kind: "multi" };

/**
 * HTTP: one server per request for an authenticated principal.
 * - pinned route (/mcp, /t/<tenant>/mcp): no tenant parameter, writes possible within the effective policy;
 * - aggregated route (/multi/mcp): mandatory tenant parameter, read-only tools only.
 * Tools the principal has no scope for are not listed and are rejected if called anyway.
 */
export function httpServerOptions(options: { principal: Principal; route: HttpRoute; requestId: string; clientAgent?: string }): ServerOptions {
  const { principal, route, requestId } = options;
  const has = new Set(principal.scopes);
  const readOnlyTool = (name: string) => ["read", "admin"].includes(toolScope(name));
  return {
    include: (name) => has.has(toolScope(name)) && (route.kind === "pinned" || readOnlyTool(name)),
    extendShape: route.kind === "multi" ? (_name, shape) => ({ ...shape, tenant: tenantParameter(undefined, true) }) : undefined,
    wrap: instrumented((name, args) => {
      const tenant = route.kind === "pinned" ? route.tenant : getTenant(String(args.tenant ?? ""));
      const missing = requiredScopes(name, args).filter((s) => !has.has(s));
      if (missing.length) {
        audit({ event: "auth_scope_denied", level: "warn", requestId, user: userLabel(principal), principalKind: principal.kind, tenant: tenant.id, tool: name, missing });
        throw new Error(`Forbidden: '${name}' needs scope ${missing.join(", ")} (your profile: ${principal.profile ?? "none"}).`);
      }
      const policy = effectivePolicy({
        tenantPolicy: tenant.policy,
        scopes: principal.scopes,
        tool: name,
        readOnlyRoute: route.kind === "multi",
        sharedIdentityOverHttp: tenant.identity === "shared",
      });
      return { requestId, tenant, principal, policy, transport: "http" };
    }),
  };
}
