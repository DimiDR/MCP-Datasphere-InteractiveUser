import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import { config } from "./config.js";
import { currentCacheScope, currentContext, currentPolicy, currentTenant, principalHash } from "./context.js";
import { listTenants, type TenantConfig } from "./tenants.js";
import { authorizeCli } from "./policy.js";
import { extendedCliCommand } from "./cli-extended.js";
import { audit } from "./audit.js";
import { cacheKey, cliCache, clearCache, clearTenantCache } from "./cache.js";
import { Semaphore } from "./http.js";
import { checkedConnectionPayload, checkedObjectPayload, rawPayload, snapshotArgs } from "./object-safeguard.js";
import { validateAnalyticModel } from "./am-validate.js";
import { formatStrictBlockError, strictBlockingFindings, validateView, viewFindingLines, viewValidationMode } from "./view-validate.js";
import { replicationIsNewWarning, replicationTargets } from "./object-tools.js";
import { checkedCliReadOutput } from "./read-safeguard.js";
import {
  cliCacheDir,
  cliFailureHints,
  inspectCliCache,
  isCliCacheFailure,
  prepareIsolatedCliHome,
} from "./cli-cache.js";
import {
  authStatus,
  currentSlot,
  getValidAccessToken,
  loadToken,
  type TokenSet,
} from "./oauth.js";

const MAX_OUTPUT_CHARS = 2_000_000;
/** Do not keep huge exports in memory. */
const MAX_CACHED_OUTPUT_CHARS = 1_000_000;

function envLimit(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 16) : fallback;
}

/** One semaphore per key, dropped again when idle. */
class KeyedLimiter {
  private entries = new Map<string, { sem: Semaphore; users: number }>();
  constructor(private readonly limit: number) {}
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { sem: new Semaphore(this.limit), users: 0 };
      this.entries.set(key, entry);
    }
    entry.users++;
    try {
      return await entry.sem.run(fn);
    } finally {
      if (--entry.users === 0) this.entries.delete(key);
    }
  }
  size(): number {
    return this.entries.size;
  }
}

/**
 * Fair CLI admission. Each CLI call is a full Node process (~1-3 s startup, ~100 MB), so spawns are bounded:
 * per user <= perUser, per tenant <= perTenant, globally <= global. Slots are taken in that order, so one
 * user's burst waits in its own queue instead of occupying all global slots.
 */
export class FairCliQueue {
  private readonly users: KeyedLimiter;
  private readonly tenants: KeyedLimiter;
  private readonly global: Semaphore;
  constructor(readonly limits: { global: number; perTenant: number; perUser: number }) {
    this.users = new KeyedLimiter(limits.perUser);
    this.tenants = new KeyedLimiter(limits.perTenant);
    this.global = new Semaphore(limits.global);
  }
  run<T>(tenantId: string, userKey: string | null, fn: () => Promise<T>): Promise<T> {
    const tenantAndGlobal = () => this.tenants.run(tenantId, () => this.global.run(fn));
    // The single local stdio user is not throttled per user.
    return userKey ? this.users.run(userKey, tenantAndGlobal) : tenantAndGlobal();
  }
  idle(): boolean {
    return this.users.size() === 0 && this.tenants.size() === 0;
  }
}

const globalCliLimit = envLimit("DSP_CLI_CONCURRENCY", 4);
const cliQueue = new FairCliQueue({
  global: globalCliLimit,
  perTenant: envLimit("DSP_CLI_TENANT_CONCURRENCY", globalCliLimit),
  perUser: envLimit("DSP_CLI_USER_CONCURRENCY", 2),
});

const CALL_DIR_PREFIX = "dsp-mcp-cli-";

/** Remove per-call directories (secrets, payload snapshots, temp homes) left behind by a crashed process. */
export function sweepStaleCliDirs(maxAgeMs = 60 * 60 * 1000, dir = tmpdir()): number {
  let removed = 0;
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return 0; }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    if (!name.startsWith(CALL_DIR_PREFIX)) continue;
    const path = join(dir, name);
    try {
      if (statSync(path).mtimeMs < cutoff) {
        rmSync(path, { recursive: true, force: true });
        removed++;
      }
    } catch { /* already gone or not ours */ }
  }
  return removed;
}

/**
 * Content of the CLI secrets file. Default: only tenantUrl + access_token - no refresh token and no client
 * secret, so the CLI cannot rotate the refresh token the server holds. DSP_CLI_SECRETS_MODE=full restores the
 * previous behaviour (stdio only).
 */
export function buildCliSecrets(tenant: TenantConfig, token: TokenSet, mode: "access-token" | "full"): Record<string, string> {
  if (mode === "access-token") return { tenantUrl: tenant.tenantUrl, access_token: token.access_token };
  const secrets: Record<string, string> = {
    tenantUrl: tenant.tenantUrl,
    access_token: token.access_token,
    client_id: tenant.oauth.clientId,
    client_secret: tenant.oauth.clientSecret(),
    authorization_url: tenant.oauth.authorizeUrl,
    token_url: tenant.oauth.tokenUrl,
  };
  if (token.refresh_token) secrets.refresh_token = token.refresh_token;
  return secrets;
}

function secretsMode(): "access-token" | "full" {
  const raw = process.env.DSP_CLI_SECRETS_MODE?.trim() || "access-token";
  if (raw !== "access-token" && raw !== "full") throw new Error("DSP_CLI_SECRETS_MODE must be access-token or full.");
  if (raw === "full" && currentContext().transport === "http") {
    throw new Error("Safeguard: DSP_CLI_SECRETS_MODE=full is not allowed in HTTP mode (refresh tokens never leave the server).");
  }
  return raw;
}

/** HTTP (or DSP_CLI_HOME_MODE=per-call): every CLI call gets its own short-lived HOME so identities never mix. */
function perCallHome(): boolean {
  return currentContext().transport === "http" || process.env.DSP_CLI_HOME_MODE?.trim() === "per-call";
}

const notSecrets = (src: string) => basename(src) !== "secrets.json";

/** Copy the tenant template (discovery/settings, never secrets.json) into the call directory. */
export function preparePerCallHome(template: string | null, callDir: string): string {
  const home = join(callDir, "home");
  if (template && existsSync(template)) {
    prepareIsolatedCliHome(template);
    cpSync(template, home, { recursive: true, filter: notSecrets });
  }
  const cache = cliCacheDir(home);
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  rmSync(join(cache, "secrets.json"), { force: true });
  return home;
}

/** After a successful `config cache init` in a per-call home, refresh the tenant template (without secrets). */
function updateTemplate(template: string | null, home: string): void {
  if (!template) return;
  try {
    mkdirSync(cliCacheDir(template), { recursive: true, mode: 0o700 });
    cpSync(cliCacheDir(home), cliCacheDir(template), { recursive: true, force: true, filter: notSecrets });
  } catch { /* the next call simply re-initializes */ }
}

let cachedVersion: { key: string; value: string | null } | undefined;

export type CliRunResult = {
  ok: boolean;
  exit_code: number | null;
  args: string[];
  stdout: string;
  stderr: string;
  truncated: boolean;
  timed_out?: boolean;
  /** The CLI waited for interactive input (e.g. a missing required option) and was stopped immediately. */
  interactive_prompt?: CliPrompt;
  cache_init_retried?: boolean;
  warnings?: string[];
  list_page?: { raw_count: number };
  cache_hit?: boolean;
  /** Non-JSON notice lines the CLI printed before its JSON output (removed from stdout). */
  cli_notices?: string[];
  /** Checks run after a successful save (e.g. replication flow target tables exist). */
  post_checks?: Record<string, unknown>;
};

/** DSP_AM_VALIDATION: warn (default) | block | off - local Analytic Model validation before create/update. */
export function amValidationMode(env: NodeJS.ProcessEnv = process.env): "warn" | "block" | "off" {
  const raw = env.DSP_AM_VALIDATION?.trim() || "warn";
  if (raw === "warn" || raw === "block" || raw === "off") return raw;
  throw new Error("DSP_AM_VALIDATION must be warn, block or off.");
}

/** DSP_VIEW_VALIDATION: warn (default) | strict | off - see view-validate.ts (re-exported for compatibility). */
export { viewValidationMode };

/**
 * Payload checks that do not change the command: Analytic Model design-time validation (E.3.x rules), view checks
 * (E.2.3/E.2.3a/E.2.3b) and replication flow targets flagged isNew. Returns warnings; throws (before anything is sent)
 * only for DSP_AM_VALIDATION=block and for blocking view findings with DSP_VIEW_VALIDATION=strict.
 */
export function objectPayloadPreChecks(args: string[], cwd: string, checked: string | undefined): { warnings: string[]; parsed?: unknown } {
  if (args[0] !== "objects" || !["create", "update"].includes(args[2])) return { warnings: [] };
  if (args[1] !== "analytic-models" && args[1] !== "replication-flows" && args[1] !== "views") return { warnings: [] };
  let parsed: unknown;
  try { parsed = JSON.parse((checked ?? rawPayload(args, cwd)).replace(/^\uFEFF/, "")); } catch { return { warnings: [] }; }
  const warnings: string[] = [];
  if (args[1] === "views") {
    const mode = viewValidationMode();
    if (mode === "off") return { warnings, parsed };
    const index = args.indexOf("--technical-name");
    const validation = validateView(parsed, { name: index >= 0 ? args[index + 1] : undefined });
    if (mode === "strict") {
      const blocking = strictBlockingFindings(validation);
      if (blocking.length) throw new Error(formatStrictBlockError(validation, blocking));
    }
    const lines = viewFindingLines(validation);
    if (lines.length) warnings.push(...lines, `View checks did not block (DSP_VIEW_VALIDATION=${mode}); the view was still sent. Run validate_view for the full report (incl. info findings).`);
    return { warnings, parsed };
  }
  if (args[1] === "replication-flows") {
    const w = replicationIsNewWarning(replicationTargets(parsed));
    if (w) warnings.push(w);
    return { warnings, parsed };
  }
  const mode = amValidationMode();
  if (mode === "off") return { warnings, parsed };
  const index = args.indexOf("--technical-name");
  const result = validateAnalyticModel(parsed, { name: index >= 0 ? args[index + 1] : undefined });
  const lines = [...result.errors, ...result.warnings].map((f) => `AM validation ${f.severity} [${f.code}] ${f.path}: ${f.message}${f.fix ? ` Fix: ${f.fix}` : ""}`);
  if (!result.valid && mode === "block") {
    throw new Error(`Safeguard: analytic model validation failed (DSP_AM_VALIDATION=block), nothing was sent:\n${lines.slice(0, 20).join("\n")}\nUse validate_analytic_model for the full report incl. source view checks.`);
  }
  if (lines.length) {
    warnings.push(...lines.slice(0, 20));
    warnings.push("Payload-only Analytic Model check (no source views read). Run validate_analytic_model with space_id for representative key, compound key, measure and time dimension checks against the deployed sources.");
  }
  return { warnings, parsed };
}

export type CliStatus = {
  cli_available: boolean;
  cli_path: string | null;
  cli_entry: string | null;
  version: string | null;
  host: string;
  mcp_authenticated: boolean;
  mcp_token_expired: boolean;
  notes: string[];
  cache: ReturnType<typeof inspectCliCache>;
};

const SECRET_KEYS = "access_token|refresh_token|id_token|client_secret|password";
const QUOTED_KEY_QUOTED_VALUE = new RegExp(`(["'])(${SECRET_KEYS})\\1(\\s*[:=]\\s*)(["'])(?:\\\\.|(?!\\4)[^\\\\])*\\4`, "gi");
const QUOTED_KEY_BARE_VALUE = new RegExp(`(["'])(${SECRET_KEYS})\\1(\\s*[:=]\\s*)(?!["'\\[])[^\\s,;}\\]]+`, "gi");
const BARE_KEY = new RegExp(`\\b(${SECRET_KEYS})(\\s*[:=]\\s*)(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s"',;&}\\]]+)`, "gi");

/**
 * Remove credentials from CLI output before it reaches the client: JWTs, bearer/basic credentials and the
 * values of well-known secret keys in key=value, key: value and JSON ("key":"value") notation.
 */
export function redact(text: string): string {
  return text
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[REDACTED_JWT]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(QUOTED_KEY_QUOTED_VALUE, "$1$2$1$3$4[REDACTED]$4")
    .replace(QUOTED_KEY_BARE_VALUE, "$1$2$1$3[REDACTED]")
    .replace(BARE_KEY, "$1$2[REDACTED]");
}

function truncate(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_OUTPUT_CHARS) return { text, truncated: false };
  return {
    text:
      text.slice(0, MAX_OUTPUT_CHARS) +
      `\n… [truncated ${text.length - MAX_OUTPUT_CHARS} chars]`,
    truncated: true,
  };
}

export type CliEntry = { command: string; argsPrefix: string[]; displayPath: string };

/** File system / environment access used by the CLI resolution (injectable for tests). */
export type ResolveDeps = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homedir: string;
  execPath: string;
  exists: (path: string) => boolean;
  isFile: (path: string) => boolean;
  realpath: (path: string) => string;
  readHead: (path: string) => string;
  /** `npm root -g`, or null when npm is unavailable. Called only if nothing else matched. */
  npmRootGlobal: () => string | null;
};

let npmRootCache: { value: string | null } | undefined;

function defaultNpmRootGlobal(): string | null {
  if (npmRootCache) return npmRootCache.value;
  let value: string | null = null;
  try {
    // Constant command; on Windows npm is a .cmd shim, which Node only spawns through a shell.
    const win = process.platform === "win32";
    const out = spawnSync(win ? "npm.cmd" : "npm", ["root", "-g"], {
      encoding: "utf8", timeout: 10_000, windowsHide: true, shell: win,
    });
    const line = out.status === 0 ? out.stdout.trim().split(/\r?\n/).pop()?.trim() : "";
    value = line || null;
  } catch { value = null; }
  npmRootCache = { value };
  return value;
}

export const defaultResolveDeps = (): ResolveDeps => ({
  platform: process.platform,
  env: process.env,
  homedir: homedir(),
  execPath: process.execPath,
  exists: existsSync,
  isFile: (p) => { try { return statSync(p).isFile(); } catch { return false; } },
  realpath: (p) => realpathSync(p),
  readHead: (p) => readFileSync(p, "utf8").slice(0, 4096),
  npmRootGlobal: defaultNpmRootGlobal,
});

const CLI_PACKAGE = ["@sap", "datasphere-cli", "terminal.js"] as const;

/**
 * Locate the official datasphere CLI. Order: explicit path (argument, DSP_CLI_PATH), the Windows npm prefix
 * (%APPDATA%\npm), `datasphere` on PATH (symlinks resolved to the JS entry), then global npm roots
 * ($NPM_CONFIG_PREFIX, `npm root -g`, /usr/local/lib/node_modules, /usr/lib/node_modules,
 * /opt/homebrew/lib/node_modules, ~/.npm-global/lib/node_modules). The CLI is always started without a shell.
 */
export function resolveDatasphereEntryWith(deps: ResolveDeps, preferred?: string, configuredPath?: string): CliEntry | null {
  const win = deps.platform === "win32";
  const path = win ? win32 : posix;
  const nodeEntry = (file: string): CliEntry => ({ command: deps.execPath, argsPrefix: [file], displayPath: file });

  const tryCandidate = (candidate: string): CliEntry | null => {
    if (!candidate || !deps.exists(candidate)) return null;
    const lower = candidate.toLowerCase();
    if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return nodeEntry(candidate);
    if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
      // Resolve the npm shim to terminal.js (no shell:true).
      const fromCmd = tryResolveTerminalFromCmd(candidate, deps);
      return fromCmd ? nodeEntry(fromCmd) : null;
    }
    if (win || !deps.isFile(candidate)) return null;
    // POSIX npm bin: usually a symlink to .../@sap/datasphere-cli/terminal.js.
    let real = candidate;
    try { real = deps.realpath(candidate); } catch { /* keep the link path */ }
    if (/\.(c|m)?js$/i.test(real)) return nodeEntry(real);
    try {
      if (/^#!.*\bnode\b/.test(deps.readHead(real).split("\n")[0] ?? "")) return nodeEntry(real);
    } catch { /* unreadable */ }
    // Executable wrapper script: run it directly (still without a shell).
    return { command: real, argsPrefix: [], displayPath: real };
  };

  const explicit: string[] = [];
  if (preferred?.trim()) explicit.push(preferred.trim());
  if (configuredPath?.trim()) explicit.push(configuredPath.trim());

  const appData = deps.env.APPDATA?.trim();
  const windowsPrefix = win && appData
    ? [path.join(appData, "npm", "node_modules", ...CLI_PACKAGE), path.join(appData, "npm", "datasphere.cmd")]
    : [];

  const onPath = (deps.env.PATH ?? deps.env.Path ?? "")
    .split(win ? ";" : ":")
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean)
    .map((dir) => path.join(dir, win ? "datasphere.cmd" : "datasphere"));

  for (const candidate of [...explicit, ...windowsPrefix, ...onPath]) {
    const entry = tryCandidate(candidate);
    if (entry) return entry;
  }

  const roots: string[] = [];
  const prefix = deps.env.NPM_CONFIG_PREFIX?.trim() || deps.env.npm_config_prefix?.trim();
  if (prefix) roots.push(win ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules"));
  if (!win) {
    roots.push(
      "/usr/local/lib/node_modules",
      "/usr/lib/node_modules",
      "/opt/homebrew/lib/node_modules",
      path.join(deps.homedir, ".npm-global", "lib", "node_modules"),
    );
  }
  for (const root of roots) {
    const entry = tryCandidate(path.join(root, ...CLI_PACKAGE));
    if (entry) return entry;
  }
  const npmRoot = deps.npmRootGlobal();
  if (npmRoot) return tryCandidate(path.join(npmRoot, ...CLI_PACKAGE));
  return null;
}

function resolveDatasphereEntry(preferred?: string): CliEntry | null {
  return resolveDatasphereEntryWith(defaultResolveDeps(), preferred, config.cli.path);
}

function tryResolveTerminalFromCmd(cmdPath: string, deps: ResolveDeps = defaultResolveDeps()): string | null {
  const path = deps.platform === "win32" ? win32 : posix;
  try {
    const body = deps.readHead(cmdPath);
    const match = body.match(
      /["']?%dp0%\\?node_modules\\@sap\\datasphere-cli\\terminal\.js["']?/i,
    );
    if (match) {
      const resolved = path.join(path.dirname(cmdPath), "node_modules", ...CLI_PACKAGE);
      if (deps.exists(resolved)) return resolved;
    }
    const abs = body.match(
      /["']([^"']*node_modules[/\\]@sap[/\\]datasphere-cli[/\\]terminal\.js)["']/i,
    );
    if (abs?.[1] && deps.exists(abs[1])) return abs[1];
  } catch {
    /* ignore */
  }
  return null;
}

type CallDir = { dir: string; secretsPath: string; home: string | null; perCall: boolean; cleanup: () => void };

/** Private per-call directory (0700) with secrets.json (0600) and, if needed, the temp HOME. Removed in finally. */
async function createCallDir(tenant: TenantConfig, timeoutMs: number): Promise<CallDir> {
  const slot = currentSlot();
  // Refresh early so the access token outlives the CLI process (the CLI gets no refresh token).
  await getValidAccessToken(slot, timeoutMs + 60_000);
  const token = loadToken(slot);
  if (!token?.access_token) {
    throw new Error(
      "Not authenticated. Call login_interactive first (opens browser for Authorization Code).",
    );
  }
  const mode = secretsMode();
  const dir = mkdtempSync(join(tmpdir(), CALL_DIR_PREFIX));
  const cleanup = () => { rmSync(dir, { recursive: true, force: true }); };
  try {
    const secretsPath = join(dir, "secrets.json");
    writeFileSync(secretsPath, JSON.stringify(buildCliSecrets(tenant, token, mode), null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    const perCall = perCallHome();
    let home = tenant.cliHome;
    if (perCall) home = preparePerCallHome(tenant.cliHome, dir);
    else if (home) prepareIsolatedCliHome(home);
    return { dir, secretsPath, home, perCall, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function spawnCli(
  entry: { command: string; argsPrefix: string[] },
  cliArgs: string[],
  options: { cwd: string; timeoutMs: number; secretsPath: string; home: string | null },
) {
  const ctx = currentContext();
  const userKey = ctx.principal.kind === "local" ? null : `${ctx.tenant.id}|${principalHash(ctx.principal)}`;
  return cliQueue.run(ctx.tenant.id, userKey, () => spawnCliNow(entry, cliArgs, options));
}

function spawnCliNow(
  entry: { command: string; argsPrefix: string[] },
  cliArgs: string[],
  options: { cwd: string; timeoutMs: number; secretsPath: string; home: string | null },
): Promise<CliProcessResult> {
  const tenant = currentTenant();
  const fullArgs = [
    ...entry.argsPrefix,
    ...cliArgs,
    "--host",
    tenant.tenantUrl,
    "--secrets-file",
    options.secretsPath,
    ...(cliArgs[0] === "objects" && cliArgs[2] === "delete" && !cliArgs.includes("--force") ? ["--force"] : []),
  ];

  return runCliProcess(entry.command, fullArgs, { cwd: options.cwd, timeoutMs: options.timeoutMs, env: cliEnv(options.home) });
}

/** A prompt the SAP CLI printed while waiting for interactive input (e.g. for a missing required option). */
export type CliPrompt = { /** Long option the CLI asked for, e.g. "--objectname". */ option?: string; /** The prompt line as printed. */ prompt: string };

const ANSI_ESCAPES = /\u001b\[[0-9;?]*[A-Za-z]/g;

/**
 * Detect an interactive prompt in CLI output. The SAP CLI asks for every missing required option with
 * "? Provide a value for option --name (description):"; other prompts of the prompts library look like
 * "? <question> » (Y/n)" / "? <question> › " / "? <question>:". Regular output (JSON, tables, notices) never has a line starting with "? ".
 */
export function detectInteractivePrompt(text: string): CliPrompt | null {
  const plain = text.replace(ANSI_ESCAPES, "");
  const named = /Provide a value for option\s+(--[A-Za-z0-9-]+)/.exec(plain);
  if (named) {
    const line = plain.slice(plain.lastIndexOf("\n", named.index) + 1).split(/\r?\n/, 1)[0].trim();
    return { option: named[1], prompt: line.slice(0, 300) };
  }
  const generic = /^[ \t]*\? .*(?:[\u203A\u00BB\u2026]|:[ \t]*$)/m.exec(plain);
  return generic ? { prompt: generic[0].trim().slice(0, 300) } : null;
}

export type CliProcessResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the process was killed because it waited for interactive input. */
  prompt?: CliPrompt;
};

/**
 * Run the CLI process to completion. stdin is closed (nothing can answer a prompt) and, as a second layer, the
 * output is watched for an interactive prompt: the process is then killed at once instead of hanging until
 * the timeout. Timer and kill handle are cleared when the process ends.
 */
export function runCliProcess(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<CliProcessResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let prompt: CliPrompt | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const terminate = () => {
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), 2000);
      killTimer.unref?.();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);
    const watchPrompt = (stream: string) => {
      if (prompt || timedOut) return;
      const found = detectInteractivePrompt(stream.slice(-4096));
      if (!found) return;
      prompt = found;
      clearTimeout(timer);
      terminate();
    };

    child.stdout?.on("data", (buf: Buffer) => {
      stdout += buf.toString("utf8");
      watchPrompt(stdout);
    });
    child.stderr?.on("data", (buf: Buffer) => {
      stderr += buf.toString("utf8");
      watchPrompt(stderr);
    });

    child.on("error", (e) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolvePromise({
        exitCode: 1,
        stdout,
        stderr: `${stderr}\n${e.message}`.trim(),
        timedOut,
        prompt,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolvePromise({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        prompt,
      });
    });
  });
}

/** Child env: no interactive prompts; with an isolated home, the CLI cache lives there. */
function cliEnv(home: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: process.env.CI || "1" };
  if (home) {
    // os.homedir() reads USERPROFILE on Windows and HOME elsewhere.
    env.USERPROFILE = home;
    env.HOME = home;
    delete env.CLI_LEGACY_CACHE_LOCATION;
  }
  return env;
}

/**
 * The CLI may print notices (e.g. "Your local CLI installation is outdated ...") before its JSON.
 * Return stdout starting at the first line that begins a JSON document, if that remainder parses;
 * otherwise return stdout unchanged.
 */
export function stripCliNotices(stdout: string): { stdout: string; notices: string[] } {
  try { JSON.parse(stdout); return { stdout, notices: [] }; } catch { /* look for leading notices */ }
  const lines = stdout.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const head = lines[i].trimStart();
    if (!head.startsWith("{") && !head.startsWith("[")) continue;
    const rest = lines.slice(i).join("\n");
    try {
      JSON.parse(rest);
      return { stdout: rest, notices: lines.slice(0, i).map((l) => l.trim()).filter(Boolean) };
    } catch { /* keep searching */ }
  }
  return { stdout, notices: [] };
}

/** Parse CLI JSON output, tolerating leading notice lines. Throws on non-JSON output. */
export function parseCliJson(stdout: string): unknown {
  return JSON.parse(stripCliNotices(stdout).stdout);
}

function packResult(
  args: string[],
  raw: CliProcessResult,
  extra?: Partial<CliRunResult>,
): CliRunResult {
  if (raw.prompt) {
    const asked = raw.prompt.option ?? "a value";
    const message = "The SAP CLI asked interactively for " + asked + " (" + raw.prompt.prompt + ") and was stopped at once instead of waiting for the timeout. " +
      "Pass every required option explicitly" + (raw.prompt.option ? ", e.g. " + raw.prompt.option + " <value>" : "") + ".";
    raw = { ...raw, exitCode: raw.exitCode === 0 ? 1 : raw.exitCode, stderr: message };
    extra = { ...extra, interactive_prompt: raw.prompt };
  }
  if (raw.exitCode === 0 && !raw.timedOut) {
    const stripped = stripCliNotices(raw.stdout);
    if (stripped.notices.length) {
      raw = { ...raw, stdout: stripped.stdout };
      extra = { ...extra, cli_notices: stripped.notices };
    }
  }
  let listPage: CliRunResult["list_page"];
  if (args[0] === "objects" && args[2] === "list" && raw.exitCode === 0 && !raw.timedOut) {
    try {
      const parsed = JSON.parse(raw.stdout);
      const rows = Array.isArray(parsed) ? parsed : parsed?.value;
      if (Array.isArray(rows)) listPage = { raw_count: rows.length };
    } catch { /* Non-JSON output is handled by the caller/read safeguard. */ }
  }
  if (currentPolicy().readObjectPrefixes.length && args[0] === "objects" && ["list", "read"].includes(args[2])) {
    raw = { ...raw, stdout: raw.exitCode === 0 && !raw.timedOut ? checkedCliReadOutput(currentPolicy(), args, raw.stdout) : "", stderr: raw.exitCode === 0 && !raw.timedOut ? "" : "CLI read failed; backend output hidden by read safeguard." };
  }
  const hints = raw.exitCode !== 0 || raw.timedOut ? cliFailureHints(raw.stdout, raw.stderr, args) : [];
  if (hints.length) extra = { ...extra, warnings: [...(extra?.warnings ?? []), ...hints] };
  const out = truncate(redact(raw.stdout));
  const errOut = truncate(redact(raw.stderr));
  return {
    ok: !raw.timedOut && raw.exitCode === 0,
    exit_code: raw.exitCode,
    args,
    stdout: out.text,
    stderr: errOut.text,
    truncated: out.truncated || errOut.truncated,
    timed_out: raw.timedOut || undefined,
    ...extra,
    list_page: listPage,
    warnings: args[0] === "objects" && args[2] === "list"
      ? [...(extra?.warnings ?? []), "CLI list returns one page only (default --top 25). Use --top/--skip until an empty raw page; for a complete table inventory use list_table_names. 'tables' is not a CLI type: use local-tables and remote-tables."]
      : extra?.warnings,
  };
}

/** Flag Graphical View creates that will show an empty Data Builder canvas. */
function graphicalViewUiModelWarnings(
  cliArgs: string[],
  cwd: string,
): string[] {
  const isViewsWrite =
    cliArgs[0]?.toLowerCase() === "objects" &&
    cliArgs[1]?.toLowerCase() === "views" &&
    ["create", "update"].includes(cliArgs[2]?.toLowerCase() ?? "");
  if (!isViewsWrite) return [];

  let filePath: string | undefined;
  for (let i = 0; i < cliArgs.length; i++) {
    const a = cliArgs[i];
    if (a === "--file-path" || a === "-f") {
      filePath = cliArgs[i + 1];
      break;
    }
    if (a.startsWith("--file-path=")) {
      filePath = a.slice("--file-path=".length);
      break;
    }
  }
  if (!filePath) return [];

  const abs = resolve(cwd, filePath);
  if (!existsSync(abs)) {
    return [
      `Graphical-view check skipped: payload file not found at ${abs}.`,
    ];
  }

  try {
    const payload = JSON.parse(readFileSync(abs, "utf8")) as {
      editorSettings?: Record<
        string,
        { editor?: { lastModifier?: string; default?: string }; uiModel?: unknown }
      >;
    };
    const settings = payload.editorSettings;
    if (!settings || typeof settings !== "object") {
      return [
        "Views create/update has no editorSettings. Data Builder Graphical canvas will be empty (query still runs). Clone editorSettings.uiModel from `objects views read` of a UI-built view, or omit GRAPHICALVIEWBUILDER.",
      ];
    }

    const warnings: string[] = [];
    for (const [viewName, cfg] of Object.entries(settings)) {
      const editor = cfg?.editor;
      const wantsGraphical =
        editor?.lastModifier === "GRAPHICALVIEWBUILDER" ||
        editor?.default === "GRAPHICALVIEWBUILDER";
      const uiModel = cfg?.uiModel;
      const hasUiModel =
        typeof uiModel === "string"
          ? uiModel.trim().length > 0
          : uiModel != null && typeof uiModel === "object";

      if (wantsGraphical && !hasUiModel) {
        warnings.push(
          `View "${viewName}" sets GRAPHICALVIEWBUILDER but has no editorSettings.uiModel. Deploy will succeed and OData queries work, but the Graphical View Builder canvas stays empty. Fix: clone a complete uiModel via \`objects views read\` from a UI-created join view (see cli-knowledge/csn-structure E.2.3a), adapt entity names, then recreate.`,
        );
      }
    }
    return warnings;
  } catch (e) {
    return [
      `Could not inspect view payload for uiModel: ${e instanceof Error ? e.message : String(e)}`,
    ];
  }
}

export async function datasphereCliStatus(): Promise<CliStatus> {
  const notes: string[] = [];
  const tenant = currentTenant();
  const cache = tenant.cliHome
    ? inspectCliCache(tenant.tenantUrl, tenant.cliHome, false)
    : inspectCliCache(tenant.tenantUrl);
  if (tenant.cliHome) {
    notes.push(`CLI runs with an MCP-owned cache home (${tenant.cliHome}); a global 'datasphere login' in the user profile is ignored. Set DSP_CLI_HOME=global to use the global cache.`);
  } else {
    notes.push("DSP_CLI_HOME=global: the CLI prefers ~/.@sap/datasphere-cli/.cache/secrets.json over the MCP token. A stale global login there causes 401 on every CLI call.");
  }
  if (cache.status === "host_differs") {
    notes.push("CLI cache settings contain a different default host. MCP commands always pass explicit --host and a session secrets file; this difference alone does not prove a routing failure. Cache initialization failures trigger one guarded config cache init retry.");
  }
  if (["missing", "unreadable_or_invalid", "legacy_location_unchecked"].includes(cache.status)) {
    notes.push("CLI cache settings are missing, invalid or use an unchecked legacy location; cache health cannot be confirmed from settings.");
  }
  const entry = resolveDatasphereEntry();
  const auth = authStatus();

  if (!entry) {
    notes.push(
      "datasphere CLI not found. Install with: npm install -g @sap/datasphere-cli",
    );
    notes.push(
      "Or set DSP_CLI_PATH to terminal.js (preferred) or datasphere.cmd.",
    );
  }

  if (!auth.authenticated) {
    notes.push(
      "MCP token missing or expired. Call login_interactive (do not run datasphere login — same localhost:8080 port).",
    );
  }

  let version: string | null = null;
  const versionKey = entry ? `${entry.command} ${entry.argsPrefix.join(" ")}` : "";
  if (entry && cachedVersion?.key === versionKey) {
    version = cachedVersion.value;
  } else if (entry) {
    try {
      const ver = await new Promise<string>((resolvePromise) => {
        const child = spawn(entry.command, [...entry.argsPrefix, "--version"], {
          shell: false,
          windowsHide: true,
        });
        let out = "";
        child.stdout?.on("data", (b: Buffer) => {
          out += b.toString("utf8");
        });
        child.stderr?.on("data", (b: Buffer) => {
          out += b.toString("utf8");
        });
        child.on("close", () => resolvePromise(out.trim()));
        child.on("error", () => resolvePromise(""));
        setTimeout(() => {
          child.kill();
          resolvePromise(out.trim());
        }, 15_000).unref?.();
      });
      version = ver || null;
      if (version) cachedVersion = { key: versionKey, value: version };
    } catch {
      version = null;
    }
  }

  if (entry && auth.authenticated) {
    notes.push(
      "CLI session uses this MCP's Interactive Usage token via a temp secrets file — no separate datasphere login.",
    );
  }

  return {
    cli_available: Boolean(entry),
    cli_path: entry?.displayPath ?? null,
    cli_entry: entry ? `${entry.command} ${entry.argsPrefix.join(" ")}` : null,
    version,
    host: currentTenant().tenantUrl,
    mcp_authenticated: auth.authenticated,
    mcp_token_expired: auth.expired,
    notes,
    cache,
  };
}

/**
 * Cache invalidation after a repository mutation. HTTP or several tenants: only the affected tenant's entries
 * (all its users), other tenants keep their cache. Single-tenant stdio: everything, as before.
 */
export function invalidateAfterCliWrite(
  tenantId: string,
  mode: { transport: "stdio" | "http"; tenantCount: number } = { transport: currentContext().transport, tenantCount: listTenants().length },
): "tenant" | "all" {
  if (mode.transport === "http" || mode.tenantCount > 1) {
    clearTenantCache(tenantId);
    return "tenant";
  }
  clearCache();
  return "all";
}

let httpWorkspace: string | undefined;

/** HTTP mode: confine working_directory and --file-path to this server directory (undefined = no file paths). */
export function configureHttpWorkspace(path: string | undefined): void {
  httpWorkspace = path ? resolve(path) : undefined;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Remote callers must not make the server read arbitrary local files (payloads are uploaded to the tenant).
 * Paths are resolved through symlinks before the containment check.
 */
function assertHttpFileAccess(cwd: string, args: string[], requestedCwd: boolean): void {
  if (currentContext().transport !== "http") return;
  const fileArgs = args.flatMap((a, i) => (a === "--file-path" ? [args[i + 1]] : a.startsWith("--file-path=") ? [a.slice(12)] : []));
  if (!requestedCwd && !fileArgs.length) return;
  if (!httpWorkspace) {
    throw new Error("Safeguard: server file paths (working_directory, --file-path) are disabled over HTTP. Pass JSON with --input, or have the operator set DSP_HTTP_WORKSPACE.");
  }
  const root = realpathSync(httpWorkspace);
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  if (!inside(root, real(cwd))) throw new Error("Safeguard: working_directory must be inside DSP_HTTP_WORKSPACE.");
  for (const f of fileArgs) {
    if (!inside(root, real(resolve(cwd, f)))) throw new Error("Safeguard: --file-path must be inside DSP_HTTP_WORKSPACE.");
  }
}

export async function datasphereCliRun(options: {
  args: string[];
  workingDirectory?: string;
  timeoutSeconds?: number;
  /** Bypass the read cache (used by safety preflights that must see the current definition). */
  noCache?: boolean;
}): Promise<CliRunResult> {
  const sanitized = authorizeCli(currentPolicy(), options.args);
  const extended = extendedCliCommand(sanitized);
  if (extended) {
    const ctx = currentContext();
    // Extended (administration) commands are audited explicitly, in addition to tool_call_start/end.
    audit({
      event: "extended_cli_command", level: extended.spec.op === "read" ? "info" : "warn", requestId: ctx.requestId,
      user: ctx.principal.name ?? ctx.principal.email ?? ctx.principal.id, principalKind: ctx.principal.kind,
      tenant: ctx.tenant.id, tool: "datasphere_cli_run", command: extended.command, operation: extended.spec.op, args: sanitized,
    });
  }

  const overHttp = currentContext().transport === "http";
  const cwd = overHttp
    ? (options.workingDirectory ? resolve(httpWorkspace ?? config.root, options.workingDirectory) : httpWorkspace ?? config.root)
    : options.workingDirectory ? resolve(options.workingDirectory) : config.root;
  assertHttpFileAccess(cwd, sanitized, Boolean(options.workingDirectory));
  if (!existsSync(cwd)) {
    throw new Error(`working_directory does not exist: ${cwd}`);
  }
  const payload = checkedObjectPayload(currentPolicy(), sanitized, cwd) ?? checkedConnectionPayload(currentPolicy(), sanitized, cwd);
  const preChecks = objectPayloadPreChecks(sanitized, cwd, payload);
  const entry = resolveDatasphereEntry();
  if (!entry) {
    throw new Error("datasphere CLI not found. Install @sap/datasphere-cli globally or set DSP_CLI_PATH.");
  }

  const timeoutSeconds = Math.min(
    600,
    Math.max(30, options.timeoutSeconds ?? config.cli.timeoutSeconds),
  );
  const timeoutMs = timeoutSeconds * 1000;

  const isRead = (sanitized[0] === "objects" && ["list", "read"].includes(sanitized[2])) ||
    (sanitized[0] === "spaces" && ["list", "read"].includes(sanitized[1]));
  if (isRead && !options.noCache) {
    // Read results are cached briefly (DSP_CLI_CACHE_TTL_MS); any create/update/delete clears the cache.
    const { value, cache_hit } = await cliCache.getOrFetch(
      cacheKey(currentCacheScope(), ["cli", JSON.stringify(sanitized)]),
      () => executeCli(sanitized, cwd, payload, entry, timeoutMs),
      (r) => r.ok && !r.truncated && r.stdout.length <= MAX_CACHED_OUTPUT_CHARS,
    );
    return { ...value, cache_hit };
  }
  const result = await executeCli(sanitized, cwd, payload, entry, timeoutMs);
  if (preChecks.warnings.length) result.warnings = [...preChecks.warnings, ...(result.warnings ?? [])];
  const space = sanitized[sanitized.indexOf("--space") + 1];
  if (result.ok && sanitized[1] === "replication-flows" && preChecks.parsed !== undefined && space) {
    try {
      const { verifyReplicationTargets } = await import("./object-ops.js");
      const check = await verifyReplicationTargets(space, preChecks.parsed);
      if (check) {
        result.post_checks = { ...(result.post_checks ?? {}), replication_targets: check };
        if (check.ok === false && typeof check.message === "string") result.warnings = [...(result.warnings ?? []), check.message];
      }
    } catch (e) {
      result.post_checks = { ...(result.post_checks ?? {}), replication_targets: { checked: false, error: e instanceof Error ? e.message : String(e) } };
    }
  }
  return result;
}

async function executeCli(
  sanitized: string[],
  cwd: string,
  payload: string | undefined,
  entry: NonNullable<ReturnType<typeof resolveDatasphereEntry>>,
  timeoutMs: number,
): Promise<CliRunResult> {
  const tenant = currentTenant();
  const call = await createCallDir(tenant, timeoutMs);
  const payloadPath = join(call.dir, "checked-object.json");
  const spawnOptions = { cwd, timeoutMs, secretsPath: call.secretsPath, home: call.home };
  try {
    let executionArgs = sanitized;
    if (payload !== undefined) {
      writeFileSync(payloadPath, payload, { encoding: "utf8", mode: 0o600 });
      executionArgs = snapshotArgs(sanitized, payloadPath);
    }
    const preWarnings = graphicalViewUiModelWarnings(executionArgs, cwd);

    let result = await spawnCli(entry, executionArgs, spawnOptions);

    let cacheInitRetried = false;
    if (
      !result.timedOut &&
      !result.prompt &&
      result.exitCode !== 0 &&
      isCliCacheFailure(result.stdout, result.stderr)
    ) {
      cacheInitRetried = true;
      const init = await spawnCli(entry, ["config", "cache", "init"], spawnOptions);
      if (init.exitCode === 0 && !init.timedOut) {
        if (call.perCall && call.home) updateTemplate(tenant.cliHome, call.home);
        result = await spawnCli(entry, executionArgs, spawnOptions);
      } else {
        return packResult(sanitized, init, {
          cache_init_retried: true,
          warnings: preWarnings.length ? preWarnings : undefined,
        });
      }
    }

    return packResult(sanitized, result, {
      cache_init_retried: cacheInitRetried || undefined,
      warnings: preWarnings.length ? preWarnings : undefined,
    });
  } finally {
    try {
      if (payload !== undefined && existsSync(payloadPath)) unlinkSync(payloadPath);
    } finally {
      // Secrets, payload snapshot and temp HOME go away together, also after errors and timeouts.
      call.cleanup();
    }
    // A failed or timed-out mutation may still have changed backend state.
    const extendedOp = extendedCliCommand(sanitized)?.spec.op;
    if ((sanitized[0] === "objects" && ["create", "update", "delete", "move-to-folder"].includes(sanitized[2])) ||
        (extendedOp !== undefined && extendedOp !== "read")) {
      invalidateAfterCliWrite(tenant.id);
    }
  }
}
