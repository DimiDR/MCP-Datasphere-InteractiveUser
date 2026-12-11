import { config as loadEnv } from "dotenv";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "./http.js";
import { parsePolicy } from "./policy.js";
import { minDeltaIntervalSeconds } from "./replication-guard.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = join(root, ".env");
if (existsSync(envPath)) {
  loadEnv({ path: envPath });
}

/**
 * The implicit single tenant from `.env` exists when DSP_TENANT_URL is set. Without it the server can
 * still start from tenants.json (multi-tenant); then the `.env` OAuth values are not required.
 */
export const envTenantConfigured = Boolean(process.env.DSP_TENANT_URL?.trim());

function required(name: string, value: string | undefined): string {
  if (!envTenantConfigured && !value?.trim()) return "";
  if (!value?.trim()) {
    throw new Error(
      `Missing ${name}. Copy .env.example to .env and set the OAuth client secret.`,
    );
  }
  return value.trim();
}

/** null = memory-only (DSP_TOKEN_FILE=none); default is <root>/.token.json. */
function resolveTokenFile(installRoot: string): string | null {
  const raw = process.env.DSP_TOKEN_FILE?.trim();
  if (!raw) return join(installRoot, ".token.json");
  if (raw.toLowerCase() === "none") return null;
  return isAbsolute(raw) ? raw : resolve(installRoot, raw);
}

/**
 * Private HOME for spawned datasphere CLI processes, or null for the user's global CLI cache
 * (DSP_CLI_HOME=global). The CLI prefers ~/.@sap/datasphere-cli/.cache/secrets.json over
 * --secrets-file, so a stale `datasphere login` there breaks every MCP CLI call with 401.
 * The default is per OS user and per tenant/client/token file, so identities never share it.
 */
function resolveCliHome(installRoot: string, tokenFile: string | null): string | null {
  const raw = process.env.DSP_CLI_HOME?.trim();
  if (raw?.toLowerCase() === "global") return null;
  if (raw) return isAbsolute(raw) ? raw : resolve(installRoot, raw);
  const identity = [process.env.DSP_TENANT_URL, process.env.DSP_OAUTH_CLIENT_ID, tokenFile ?? "memory"]
    .map((v) => v?.trim() ?? "").join("|");
  const id = createHash("sha256").update(identity).digest("hex").slice(0, 12);
  return join(homedir(), ".dsp-mcp-datasphere", "cli-home", id);
}

const tokenFile = resolveTokenFile(root);

export const config = {
  policy: parsePolicy(process.env),
  root,
  tokenFile,
  oauth: {
    clientId: required(
      "DSP_OAUTH_CLIENT_ID",
      process.env.DSP_OAUTH_CLIENT_ID,
    ),
    clientSecret: () => {
      const secret = process.env.DSP_OAUTH_CLIENT_SECRET?.trim();
      if (!secret) throw new Error("Missing DSP_OAUTH_CLIENT_SECRET. Copy .env.example to .env and set the OAuth client secret.");
      return secret;
    },
    authorizeUrl: required(
      "DSP_OAUTH_AUTHORIZE_URL",
      process.env.DSP_OAUTH_AUTHORIZE_URL,
    ),
    tokenUrl: required(
      "DSP_OAUTH_TOKEN_URL",
      process.env.DSP_OAUTH_TOKEN_URL,
    ),
    redirectUri:
      process.env.DSP_OAUTH_REDIRECT_URI?.trim() ||
      "http://localhost:8080/callback",
  },
  datasphere: {
    tenantUrl: required("DSP_TENANT_URL", process.env.DSP_TENANT_URL),
    tenantId: process.env.DSP_TENANT_ID?.trim() || "",
    /** Host for Tasks / Replication Flow REST APIs; SAP docs mention a separate `<tenant>.api.<region>` host. */
    apiUrl: (process.env.DSP_API_URL?.trim() || required("DSP_TENANT_URL", process.env.DSP_TENANT_URL)).replace(/\/$/, ""),
    spaceId: process.env.DSP_SPACE_ID?.trim() || "",
    assetId: process.env.DSP_ASSET_ID?.trim() || "",
  },
  /** Validated at startup so a malformed value fails fast instead of at the first replication flow write. */
  replication: {
    minDeltaIntervalSeconds: minDeltaIntervalSeconds(),
  },
  cli: {
    path: process.env.DSP_CLI_PATH?.trim() || "",
    home: resolveCliHome(root, tokenFile),
    timeoutSeconds: (() => {
      const raw = Number(process.env.DSP_CLI_TIMEOUT_SECONDS);
      if (!Number.isFinite(raw) || raw <= 0) return 120;
      return Math.min(600, Math.max(30, Math.floor(raw)));
    })(),
  },
};

export function analyticalDataUrl(spaceId = config.datasphere.spaceId, assetId = config.datasphere.assetId): string {
  return `${config.datasphere.tenantUrl}/api/v1/datasphere/consumption/analytical/${encodeURIComponent(spaceId)}/${encodeURIComponent(assetId)}`;
}
