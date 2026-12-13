import { mkdirSync, rmSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function isCliCacheFailure(stdout: string, stderr: string): boolean {
  const message = `${stdout}\n${stderr}`.toLowerCase();
  return message.includes("local cli cache is outdated") ||
    message.includes("cli cache is outdated") ||
    message.includes("config cache init") ||
    message.includes("failed to initialize the local cli cache");
}

export function cliCacheDir(home: string): string {
  return join(home, ".@sap", "datasphere-cli", ".cache");
}

/**
 * Prepare the MCP-owned CLI home: drop the cached secrets.json so the CLI falls back to the
 * fresh --secrets-file (its secrets chain is cache -> file -> options). Discovery files stay.
 */
export function prepareIsolatedCliHome(home: string): void {
  const dir = cliCacheDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(join(dir, "secrets.json"), { force: true });
}

/** Unauthorized + outdated CLI messages that a cache init retry cannot fix. */
export function cliFailureHints(stdout: string, stderr: string, args: readonly string[] = []): string[] {
  const message = `${stdout}\n${stderr}`.toLowerCase();
  // The outdated-CLI notice ("... Run 'npm install ...' to update") must not trigger command-specific hints.
  const backend = message.split("\n").filter((line) => !line.includes("installation is outdated")).join("\n");
  const command = args[0] === "objects" ? args[2] : undefined;
  const hints: string[] = [];
  if (message.includes("installation is outdated") && message.includes("unknown command")) {
    hints.push("The installed datasphere CLI does not know this command. Update it: npm install -g @sap/datasphere-cli@latest, then retry.");
  } else if (message.includes("installation is outdated")) {
    hints.push("'CLI installation is outdated' only means the tenant reports a newer minor version than the installed CLI. It is harmless unless commands are rejected as unknown.");
  }
  if (/\b401\b|unauthorized/.test(message)) {
    hints.push("CLI got 401 Unauthorized. Call login_interactive and retry; if it persists, check auth_status.");
  }
  if (backend.includes("failed to create an object")) {
    hints.push("create is not an upsert: it fails when an object with this technical name already exists (or the payload is invalid). To change an existing object use objects <type> update --space <id> --technical-name <name> --file-path|--input <payload>, or the update_object tool (confirm_overwrite: true; upsert: true creates it if missing).");
  }
  if (backend.includes("failed to update") || (command === "update" && backend.includes("failed to read"))) {
    hints.push("update only changes an existing object: check --technical-name, that the payload defines the same name, and that the object exists in this Space (read_object / objects <type> list --technical-names).");
  }
  return hints;
}

/** Read settings only. A saved default host differing from explicit --host is not proof of misrouting. */
export function inspectCliCache(tenantUrl: string, home = homedir(), legacy = process.env.CLI_LEGACY_CACHE_LOCATION === "true") {
  const settingsPath = join(cliCacheDir(home), "settings.json");
  const base = { settings_path: legacy ? null : settingsPath, configured_host: tenantUrl };
  if (legacy) return { ...base, status: "legacy_location_unchecked" as const, saved_host: null, host_matches: null };
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    const rawHost = settings?.host;
    if (typeof rawHost !== "string") {
      return { ...base, status: "host_unavailable" as const, saved_host: null, host_matches: null };
    }
    // Return only a valid HTTPS origin, never the rest of the settings or URL credentials.
    const saved = new URL(rawHost);
    if (saved.protocol !== "https:" || saved.username || saved.password ||
        saved.search || saved.hash || !["", "/"].includes(saved.pathname)) throw new Error("Invalid host");
    const matches = saved.origin === new URL(tenantUrl).origin;
    return { ...base, status: matches ? "host_matches" as const : "host_differs" as const,
      saved_host: saved.origin, host_matches: matches };
  } catch (error) {
    return { ...base, status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" as const : "unreadable_or_invalid" as const,
      saved_host: null, host_matches: null };
  }
}