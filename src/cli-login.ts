#!/usr/bin/env node
/**
 * Standalone CLI login (outside MCP) — useful to obtain a token before Cursor.
 * Usage: npm run login
 * Optional: LOGIN_TIMEOUT_SECONDS=900 npm run login
 * Token path: DSP_TOKEN_FILE (default <root>/.token.json; "none" = memory only).
 */
import { loginInteractive, authStatus, loadToken } from "./oauth.js";

const timeoutSeconds = Number(process.env.LOGIN_TIMEOUT_SECONDS || "900");
const result = await loginInteractive({
  openBrowser: true,
  timeoutMs: Math.max(30, timeoutSeconds) * 1000,
});
let identity = null;
const token = loadToken();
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
console.log(JSON.stringify({ ok: true, ...result, ...authStatus(), identity }, null, 2));
