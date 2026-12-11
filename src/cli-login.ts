#!/usr/bin/env node
/**
 * Standalone CLI login (outside MCP) — useful to obtain a token before Cursor.
 * Usage: npm run login
 * Optional: LOGIN_TIMEOUT_SECONDS=900 npm run login
 * Token path: DSP_TOKEN_FILE (default <root>/.token.json; "none" = memory only).
 * Multi-tenant (tenants.json): LOGIN_TENANT=<id> npm run login (default: the default tenant).
 */
import { LOCAL_PRINCIPAL, newRequestId, runWithContext } from "./context.js";
import { loginInteractive, authStatus, loadToken } from "./oauth.js";
import { initTenantRegistry } from "./tenant-registry.js";
import { defaultTenant, getTenant } from "./tenants.js";

initTenantRegistry();
const tenant = process.env.LOGIN_TENANT?.trim() ? getTenant(process.env.LOGIN_TENANT.trim()) : defaultTenant();
const timeoutSeconds = Number(process.env.LOGIN_TIMEOUT_SECONDS || "900");
const { result, token, status } = await runWithContext(
  { requestId: newRequestId(), tenant, principal: LOCAL_PRINCIPAL, transport: "stdio" },
  async () => {
    const loginResult = await loginInteractive({
      openBrowser: true,
      timeoutMs: Math.max(30, timeoutSeconds) * 1000,
    });
    return { result: loginResult, token: loadToken(), status: authStatus() };
  },
);
let identity = null;
if (token?.access_token) {
  try {
    const payload = JSON.parse(
      Buffer.from(token.access_token.split(".")[1], "base64url").toString("utf8"),
    );
    identity = {
      user_name: payload.user_name,
      email: payload.email,
      given_name: payload.given_name,
      family_name: payload.family_name,
      origin: payload.origin,
      zdn: payload.ext_attr?.zdn,
      grant_type: payload.grant_type,
    };
  } catch {
    identity = { decode_error: true };
  }
}
console.log(JSON.stringify({ ok: true, tenant: tenant.id, ...result, ...status, identity }, null, 2));
