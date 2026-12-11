import type { Scope } from "../context.js";

/**
 * Role profiles (layer A). A profile only grants scopes; what a scope allows is still capped by the
 * tenant ceiling (tenants.json / DSP_ALLOW_*) and by the user's own Datasphere authorizations.
 */
export const PROFILES = Object.freeze({
  viewer: Object.freeze(["read"] as Scope[]),
  operator: Object.freeze(["read", "task-run"] as Scope[]),
  developer: Object.freeze(["read", "write", "connections", "task-run"] as Scope[]),
  admin: Object.freeze(["read", "write", "delete", "connections", "task-run", "admin"] as Scope[]),
});

export type ProfileName = keyof typeof PROFILES;

const KNOWN_SCOPES = new Set<Scope>(["read", "write", "delete", "connections", "task-run", "admin"]);

export function isScope(value: string): value is Scope {
  return KNOWN_SCOPES.has(value as Scope);
}

export function scopesOf(profiles: readonly ProfileName[], extra: readonly Scope[] = []): Scope[] {
  const out = new Set<Scope>(extra);
  for (const p of profiles) for (const s of PROFILES[p]) out.add(s);
  return [...out].sort();
}

/** Highest profile among a set, for display/audit only. */
export function displayProfile(profiles: readonly ProfileName[]): string | undefined {
  const order: ProfileName[] = ["admin", "developer", "operator", "viewer"];
  return order.find((p) => profiles.includes(p));
}
