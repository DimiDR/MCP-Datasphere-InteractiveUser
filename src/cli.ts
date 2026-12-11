import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { config } from "./config.js";
import { currentCacheScope, currentContext, currentPolicy, currentTenant } from "./context.js";
import { authorizeCli } from "./policy.js";
import { cacheKey, cliCache, clearCache } from "./cache.js";
import { Semaphore } from "./http.js";
import { checkedConnectionPayload, checkedObjectPayload, snapshotArgs } from "./object-safeguard.js";
import { checkedCliReadOutput } from "./read-safeguard.js";
import {
  cliFailureHints,
  inspectCliCache,
  isCliCacheFailure,
  prepareIsolatedCliHome,
} from "./cli-cache.js";
import {
  authStatus,
  getValidAccessToken,
  loadToken,
} from "./oauth.js";

const MAX_OUTPUT_CHARS = 2_000_000;
/** Do not keep huge exports in memory. */
const MAX_CACHED_OUTPUT_CHARS = 1_000_000;

/** Each CLI call is a full Node process (~1-3 s startup, ~100 MB). Bound parallel spawns. */
const cliSlots = new Semaphore((() => {
  const n = Number(process.env.DSP_CLI_CONCURRENCY);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 16) : 4;
})());

let cachedVersion: { key: string; value: string | null } | undefined;

export type CliRunResult = {
  ok: boolean;
  exit_code: number | null;
  args: string[];
  stdout: string;
  stderr: string;
  truncated: boolean;
  timed_out?: boolean;
  cache_init_retried?: boolean;
  warnings?: string[];
  list_page?: { raw_count: number };
  cache_hit?: boolean;
  /** Non-JSON notice lines the CLI printed before its JSON output (removed from stdout). */
  cli_notices?: string[];
};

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

function redact(text: string): string {
  return text
    .replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[REDACTED_JWT]")
    .replace(/(access_token|refresh_token|client_secret)\s*[:=]\s*["']?[^"'\\s]+/gi, "$1=[REDACTED]");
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

function resolveDatasphereEntry(preferred?: string): {
  command: string;
  argsPrefix: string[];
  displayPath: string;
} | null {
  const candidates: string[] = [];
  if (preferred?.trim()) candidates.push(preferred.trim());
  if (config.cli.path) candidates.push(config.cli.path);
  candidates.push(
    join(
      process.env.APPDATA || "",
      "npm",
      "node_modules",
      "@sap",
      "datasphere-cli",
      "terminal.js",
    ),
    join(
      process.env.APPDATA || "",
      "npm",
      "datasphere.cmd",
    ),
  );

  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;

    if (candidate.endsWith(".js") || candidate.endsWith(".mjs")) {
      return {
        command: process.execPath,
        argsPrefix: [candidate],
        displayPath: candidate,
      };
    }

    if (candidate.endsWith(".cmd") || candidate.endsWith(".bat")) {
      // Prefer resolving the npm shim to terminal.js (no shell:true).
      const fromCmd = tryResolveTerminalFromCmd(candidate);
      if (fromCmd) {
        return {
          command: process.execPath,
          argsPrefix: [fromCmd],
          displayPath: fromCmd,
        };
      }
    }
  }

  // Fall back to PATH lookup via `where`/`which` is fragile; try common global path.
  const npmRoot = join(
    process.env.APPDATA || "",
    "npm",
    "node_modules",
    "@sap",
    "datasphere-cli",
    "terminal.js",
  );
  if (existsSync(npmRoot)) {
    return {
      command: process.execPath,
      argsPrefix: [npmRoot],
      displayPath: npmRoot,
    };
  }

  return null;
}

function tryResolveTerminalFromCmd(cmdPath: string): string | null {
  try {
    const body = readFileSync(cmdPath, "utf8");
    const match = body.match(
      /["']?%dp0%\\?node_modules\\@sap\\datasphere-cli\\terminal\.js["']?/i,
    );
    if (match) {
      const resolved = join(
        dirname(cmdPath),
        "node_modules",
        "@sap",
        "datasphere-cli",
        "terminal.js",
      );
      if (existsSync(resolved)) return resolved;
    }
    const abs = body.match(
      /["']([^"']*node_modules[/\\]@sap[/\\]datasphere-cli[/\\]terminal\.js)["']/i,
    );
    if (abs?.[1] && existsSync(abs[1])) return abs[1];
  } catch {
    /* ignore */
  }
  return null;
}

async function writeSecretsFile(): Promise<{ path: string; cleanup: () => void }> {
  const tenant = currentTenant();
  await getValidAccessToken();
  const token = loadToken();
  if (!token?.access_token) {
    throw new Error(
      "Not authenticated. Call login_interactive first (opens browser for Authorization Code).",
    );
  }

  const dir = mkdtempSync(join(tmpdir(), "dsp-mcp-cli-"));
  const path = join(dir, "secrets.json");
  const secrets: Record<string, string> = {
    tenantUrl: tenant.tenantUrl,
    access_token: token.access_token,
    client_id: tenant.oauth.clientId,
    client_secret: tenant.oauth.clientSecret(),
    authorization_url: tenant.oauth.authorizeUrl,
    token_url: tenant.oauth.tokenUrl,
  };
  if (token.refresh_token) secrets.refresh_token = token.refresh_token;

  writeFileSync(path, JSON.stringify(secrets, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });

  return {
    path,
    cleanup: () => {
      try {
        unlinkSync(path);
      } catch {
        /* ignore */
      }
      try {
        rmdirSync(dir);
      } catch {
        /* ignore */
      }
    },
  };
}

function spawnCli(
  entry: { command: string; argsPrefix: string[] },
  cliArgs: string[],
  options: { cwd: string; timeoutMs: number; secretsPath: string },
) {
  return cliSlots.run(() => spawnCliNow(entry, cliArgs, options));
}

function spawnCliNow(
  entry: { command: string; argsPrefix: string[] },
  cliArgs: string[],
  options: { cwd: string; timeoutMs: number; secretsPath: string },
): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}> {
  const tenant = currentTenant();
  if (tenant.cliHome) prepareIsolatedCliHome(tenant.cliHome);
  const fullArgs = [
    ...entry.argsPrefix,
    ...cliArgs,
    "--host",
    tenant.tenantUrl,
    "--secrets-file",
    options.secretsPath,
    ...(cliArgs[0] === "objects" && cliArgs[2] === "delete" && !cliArgs.includes("--force") ? ["--force"] : []),
  ];

  return new Promise((resolvePromise) => {
    const child = spawn(entry.command, fullArgs, {
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      env: cliEnv(tenant.cliHome),
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref?.();
    }, options.timeoutMs);

    child.stdout?.on("data", (buf: Buffer) => {
      stdout += buf.toString("utf8");
    });
    child.stderr?.on("data", (buf: Buffer) => {
      stderr += buf.toString("utf8");
    });

    child.on("error", (e) => {
      clearTimeout(timer);
      resolvePromise({
        exitCode: 1,
        stdout,
        stderr: `${stderr}\n${e.message}`.trim(),
        timedOut,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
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
  raw: {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
  },
  extra?: Partial<CliRunResult>,
): CliRunResult {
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
  const hints = raw.exitCode !== 0 || raw.timedOut ? cliFailureHints(raw.stdout, raw.stderr) : [];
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

  const overHttp = currentContext().transport === "http";
  const cwd = overHttp
    ? (options.workingDirectory ? resolve(httpWorkspace ?? config.root, options.workingDirectory) : httpWorkspace ?? config.root)
    : options.workingDirectory ? resolve(options.workingDirectory) : config.root;
  assertHttpFileAccess(cwd, sanitized, Boolean(options.workingDirectory));
  if (!existsSync(cwd)) {
    throw new Error(`working_directory does not exist: ${cwd}`);
  }
  const payload = checkedObjectPayload(currentPolicy(), sanitized, cwd) ?? checkedConnectionPayload(currentPolicy(), sanitized, cwd);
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
  return executeCli(sanitized, cwd, payload, entry, timeoutMs);
}

async function executeCli(
  sanitized: string[],
  cwd: string,
  payload: string | undefined,
  entry: NonNullable<ReturnType<typeof resolveDatasphereEntry>>,
  timeoutMs: number,
): Promise<CliRunResult> {
  const secrets = await writeSecretsFile();
  const payloadPath = join(dirname(secrets.path), "checked-object.json");
  try {
    let executionArgs = sanitized;
    if (payload !== undefined) {
      writeFileSync(payloadPath, payload, { encoding: "utf8", mode: 0o600 });
      executionArgs = snapshotArgs(sanitized, payloadPath);
    }
    const preWarnings = graphicalViewUiModelWarnings(executionArgs, cwd);

    let result = await spawnCli(entry, executionArgs, {
      cwd,
      timeoutMs,
      secretsPath: secrets.path,
    });

    let cacheInitRetried = false;
    if (
      !result.timedOut &&
      result.exitCode !== 0 &&
      isCliCacheFailure(result.stdout, result.stderr)
    ) {
      cacheInitRetried = true;
      const init = await spawnCli(entry, ["config", "cache", "init"], {
        cwd,
        timeoutMs,
        secretsPath: secrets.path,
      });
      if (init.exitCode === 0 && !init.timedOut) {
        result = await spawnCli(entry, executionArgs, {
          cwd,
          timeoutMs,
          secretsPath: secrets.path,
        });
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
      secrets.cleanup();
    }
    // A failed or timed-out mutation may still have changed backend state.
    if (sanitized[0] === "objects" && ["create", "update", "delete", "move-to-folder"].includes(sanitized[2])) {
      clearCache();
    }
  }
}
