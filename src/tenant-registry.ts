import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { config, envTenantConfigured } from "./config.js";
import { parsePolicy } from "./policy.js";
import { DEFAULT_TENANT_ID, envTenant, setTenants, type TenantConfig } from "./tenants.js";

/**
 * tenants.json: one entry per Datasphere tenant. Secrets are never stored inline, only as references:
 *   env:VAR_NAME                     environment variable
 *   file:/path/to/secret             file content (relative paths: relative to tenants.json)
 *   vcap:<service-name>/<key>        Cloud Foundry user-provided service credential (VCAP_SERVICES)
 */
const idPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const httpsUrl = z.string().url().refine((v) => v.startsWith("https://"), "must be an https:// URL");
const spaceList = z.array(z.string().regex(/^[A-Za-z0-9_]+$/, "technical Space IDs only (letters, digits, underscore)"));
const prefixList = z.array(z.string().regex(/^[A-Za-z0-9_]+\*?$/, "prefixes like ABZ* or HRA; no bare * or empty entries"));

const tenantSchema = z.object({
  id: z.string().regex(idPattern, "lowercase letters, digits, - and _, max 32 chars"),
  tenantUrl: httpsUrl,
  apiUrl: httpsUrl.optional(),
  tenantId: z.string().optional(),
  defaultSpaceId: z.string().regex(/^[A-Za-z0-9_]*$/).optional(),
  defaultAssetId: z.string().optional(),
  oauth: z.object({
    clientId: z.string().min(1),
    clientSecretRef: z.string().regex(/^(env|file|vcap):.+$/, "must be env:NAME, file:PATH or vcap:SERVICE/KEY"),
    authorizeUrl: httpsUrl,
    tokenUrl: httpsUrl,
    redirectUri: z.string().url().optional(),
    pkce: z.boolean().optional(),
  }).strict(),
  policy: z.object({
    allowRead: z.boolean().optional(),
    allowWrite: z.boolean().optional(),
    allowDelete: z.boolean().optional(),
    /** DSP_ALLOW_EXTENDED_CLI for this tenant (default false). */
    allowExtendedCli: z.boolean().optional(),
    writeSpaces: spaceList.optional(),
    writeObjectPrefixes: prefixList.optional(),
    readObjectPrefixes: prefixList.optional(),
    /** DSP_PROTECTED_OBJECT_PREFIXES: never create/update/delete/move these objects. */
    protectedObjectPrefixes: prefixList.optional(),
  }).strict().optional(),
  identity: z.object({ mode: z.enum(["shared", "per-user"]) }).strict().optional(),
  /** Token file for the shared identity; "none" = memory only. Default: <root>/.token.<id>.json */
  tokenFile: z.string().optional(),
  /** CLI home template; "global" = user's global CLI cache. Default: per-tenant MCP-owned home. */
  cliHome: z.string().optional(),
}).strict();

const fileSchema = z.object({
  $schema: z.string().optional(),
  defaultTenant: z.string().optional(),
  tenants: z.array(tenantSchema).min(1),
}).strict();

export type TenantFileEntry = z.infer<typeof tenantSchema>;

const INLINE_SECRET_KEYS = /^(client_?secret|secret|password|access_?token|refresh_?token)$/i;

/** Clear error for the most dangerous mistake (inline secrets) before the generic schema check. */
function rejectInlineSecrets(value: unknown, path: string[] = []): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (INLINE_SECRET_KEYS.test(key)) {
      throw new Error(`tenants.json: '${[...path, key].join(".")}' looks like an inline secret. Use oauth.clientSecretRef (env:, file: or vcap:) instead.`);
    }
    rejectInlineSecrets(child, [...path, key]);
  }
}

/** Resolve a secret reference at call time (supports rotation; never cached, never logged). */
export function resolveSecretRef(ref: string, baseDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const sep = ref.indexOf(":");
  const kind = ref.slice(0, sep);
  const target = ref.slice(sep + 1);
  let value: string | undefined;
  if (kind === "env") {
    value = env[target];
    if (!value?.trim()) throw new Error(`Secret reference env:${target} is not set.`);
  } else if (kind === "file") {
    const path = isAbsolute(target) ? target : resolve(baseDir, target);
    try { value = readFileSync(path, "utf8"); } catch { throw new Error(`Secret reference file:${target} is not readable.`); }
  } else if (kind === "vcap") {
    const slash = target.lastIndexOf("/");
    const service = target.slice(0, slash);
    const key = target.slice(slash + 1);
    let services: Record<string, Array<{ name?: string; credentials?: Record<string, unknown> }>> = {};
    try { services = JSON.parse(env.VCAP_SERVICES || "{}"); } catch { throw new Error("VCAP_SERVICES is not valid JSON."); }
    const instance = Object.values(services).flat().find((s) => s?.name === service);
    const found = instance?.credentials?.[key];
    value = typeof found === "string" ? found : undefined;
    if (!value) throw new Error(`Secret reference vcap:${target} not found in VCAP_SERVICES.`);
  } else {
    throw new Error(`Unsupported secret reference kind '${kind}'.`);
  }
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`Secret reference ${kind}:${target} is empty.`);
  return trimmed;
}

/** MCP-owned CLI home per tenant/client/token file, so identities never share a CLI cache. */
export function defaultCliHome(parts: string[]): string {
  const id = createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 12);
  return join(homedir(), ".dsp-mcp-datasphere", "cli-home", id);
}

export function buildTenant(entry: TenantFileEntry, baseDir: string, root = config.root): TenantConfig {
  const p = entry.policy ?? {};
  const policy = parsePolicy({
    DSP_ALLOW_READ: String(p.allowRead ?? true),
    DSP_ALLOW_WRITE: String(p.allowWrite ?? false),
    DSP_ALLOW_DELETE: String(p.allowDelete ?? false),
    DSP_ALLOW_EXTENDED_CLI: String(p.allowExtendedCli ?? false),
    DSP_ALLOWED_WRITE_SPACES: (p.writeSpaces ?? []).join(","),
    DSP_ALLOW_WRITE_OBJECT_PREFIXES: (p.writeObjectPrefixes ?? []).join(","),
    DSP_ALLOW_READ_OBJECT_PREFIXES: (p.readObjectPrefixes ?? []).join(","),
    DSP_PROTECTED_OBJECT_PREFIXES: (p.protectedObjectPrefixes ?? []).join(","),
  });
  const rawTokenFile = entry.tokenFile?.trim();
  const tokenFile = rawTokenFile?.toLowerCase() === "none"
    ? null
    : rawTokenFile
      ? (isAbsolute(rawTokenFile) ? rawTokenFile : resolve(baseDir, rawTokenFile))
      : join(root, `.token.${entry.id}.json`);
  const rawCliHome = entry.cliHome?.trim();
  const cliHome = rawCliHome?.toLowerCase() === "global"
    ? null
    : rawCliHome
      ? (isAbsolute(rawCliHome) ? rawCliHome : resolve(baseDir, rawCliHome))
      : defaultCliHome([entry.tenantUrl, entry.oauth.clientId, tokenFile ?? "memory"]);
  const secretRef = entry.oauth.clientSecretRef;
  const secretConfigured = (() => { try { resolveSecretRef(secretRef, baseDir); return true; } catch { return false; } })();
  return Object.freeze({
    id: entry.id,
    tenantUrl: entry.tenantUrl.replace(/\/$/, ""),
    apiUrl: (entry.apiUrl ?? entry.tenantUrl).replace(/\/$/, ""),
    tenantId: entry.tenantId ?? "",
    spaceId: entry.defaultSpaceId ?? "",
    assetId: entry.defaultAssetId ?? "",
    oauth: Object.freeze({
      clientId: entry.oauth.clientId,
      clientSecret: () => resolveSecretRef(secretRef, baseDir),
      secretConfigured,
      authorizeUrl: entry.oauth.authorizeUrl,
      tokenUrl: entry.oauth.tokenUrl,
      redirectUri: entry.oauth.redirectUri ?? "http://localhost:8080/callback",
      pkce: entry.oauth.pkce ?? true,
    }),
    policy,
    tokenFile,
    cliHome,
    identity: entry.identity?.mode ?? "shared",
    envTokenImport: false,
  });
}

export function parseTenantsFile(raw: string, baseDir: string, root = config.root): { tenants: TenantConfig[]; defaultTenant?: string } {
  let json: unknown;
  try { json = JSON.parse(raw); } catch { throw new Error("tenants.json is not valid JSON."); }
  rejectInlineSecrets(json);
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`tenants.json invalid at '${issue.path.join(".") || "(root)"}': ${issue.message}`);
  }
  const tenants = parsed.data.tenants.map((entry) => buildTenant(entry, baseDir, root));
  const seen = new Set<string>();
  for (const t of tenants) {
    if (seen.has(t.id)) throw new Error(`tenants.json: duplicate tenant id '${t.id}'.`);
    seen.add(t.id);
  }
  const tokenFiles = tenants.map((t) => t.tokenFile).filter(Boolean);
  if (new Set(tokenFiles).size !== tokenFiles.length) throw new Error("tenants.json: two tenants share one tokenFile.");
  return { tenants, defaultTenant: parsed.data.defaultTenant };
}

export function tenantsFilePath(env: NodeJS.ProcessEnv = process.env, root = config.root): string | null {
  const raw = env.DSP_TENANTS_FILE?.trim();
  if (raw) return isAbsolute(raw) ? raw : resolve(root, raw);
  const fallback = join(root, "tenants.json");
  return existsSync(fallback) ? fallback : null;
}

/**
 * Build the tenant registry at startup: the implicit `.env` tenant ("default", if DSP_TENANT_URL is set)
 * plus all tenants from tenants.json. Fails closed on any configuration error.
 */
export function initTenantRegistry(env: NodeJS.ProcessEnv = process.env): TenantConfig[] {
  const path = tenantsFilePath(env);
  const tenants: TenantConfig[] = [];
  if (envTenantConfigured) tenants.push(envTenant);
  let fileDefault: string | undefined;
  // DSP_TENANTS_JSON: the same document inline (container platforms without a config mount). No secrets inside.
  const inline = env.DSP_TENANTS_JSON?.trim();
  if (inline && path && env.DSP_TENANTS_FILE?.trim()) throw new Error("Set either DSP_TENANTS_FILE or DSP_TENANTS_JSON, not both.");
  if (inline || path) {
    if (!inline && path && !existsSync(path)) throw new Error(`DSP_TENANTS_FILE not found: ${path}`);
    const parsed = inline ? parseTenantsFile(inline, config.root) : parseTenantsFile(readFileSync(path!, "utf8"), dirname(path!));
    if (envTenantConfigured && parsed.tenants.some((t) => t.id === DEFAULT_TENANT_ID)) {
      throw new Error(`tenants.json must not define id '${DEFAULT_TENANT_ID}' while DSP_TENANT_URL configures the implicit .env tenant.`);
    }
    tenants.push(...parsed.tenants);
    fileDefault = parsed.defaultTenant;
  }
  if (!tenants.length) {
    throw new Error("No Datasphere tenant configured. Copy .env.example to .env (single tenant) or create tenants.json (see tenants.example.json).");
  }
  setTenants(tenants, env.DSP_DEFAULT_TENANT?.trim() || fileDefault);
  return tenants;
}
