import { datasphereCliRun, parseCliJson, type CliRunResult } from "./cli.js";
import { assertObjectName, assertOperation, connectionTypeIds } from "./policy.js";
import { currentPolicy } from "./context.js";
import { filterNamedList, redactSecrets } from "./read-safeguard.js";

/**
 * Space connections through the official CLI commands `spaces connections list|get|validate|create|edit`
 * (tenant discovery 2026.24). Every call goes through datasphereCliRun, so the CLI safeguard
 * (DSP_ALLOW_READ/WRITE, DSP_ALLOWED_WRITE_SPACES, object prefixes) applies. Credentials are only read
 * from a file (--file-path) and outputs are passed through redactSecrets.
 */
export { connectionTypeIds };

type Runner = typeof datasphereCliRun;

function output(result: CliRunResult, what: string): unknown {
  if (!result.ok || result.timed_out) {
    throw new Error(`${what} failed (exit ${result.exit_code}${result.timed_out ? ", timeout" : ""}): ${redactText(result.stderr || result.stdout).slice(0, 800)}`);
  }
  const text = result.stdout.trim();
  if (!text) return null;
  try { return redactSecrets(parseCliJson(text)); } catch { return redactText(text).slice(0, 4000); }
}

/** Mask credential-like key/value pairs in plain-text CLI output. */
export function redactText(text: string): string {
  return text
    .replace(/("(?:[^"]*(?:pass(?:word)?|secret|token|credential|private.?key|api.?key)[^"]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"***"')
    .replace(/\b((?:pass(?:word)?|secret|token|credential|private.?key|api.?key)[A-Za-z0-9_]*\s*[=:]\s*)\S+/gi, "$1***");
}

function checkName(name: string, operation: "read" | "write"): void {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) throw new Error(`Safeguard: invalid connection name '${name}'.`);
  assertObjectName(currentPolicy(), name, operation);
}

export async function cliListConnections(spaceId: string, options: { top?: number; skip?: number } = {}, run: Runner = datasphereCliRun) {
  assertOperation(currentPolicy(), "read");
  const args = ["spaces", "connections", "list", "--space", spaceId, "--top", String(options.top ?? 100), "--skip", String(options.skip ?? 0)];
  const data = output(await run({ args }), "spaces connections list");
  return { space_id: spaceId, via: "cli", connections: filterNamedList(currentPolicy(), data, "connection") };
}

export async function cliGetConnection(spaceId: string, name: string, run: Runner = datasphereCliRun) {
  assertOperation(currentPolicy(), "read");
  checkName(name, "read");
  const data = output(await run({ args: ["spaces", "connections", "get", "--space", spaceId, "--name", name] }), "spaces connections get");
  return { space_id: spaceId, connection: name, via: "cli", definition: data };
}

export async function cliValidateConnection(spaceId: string, name: string, run: Runner = datasphereCliRun) {
  assertOperation(currentPolicy(), "read");
  checkName(name, "read");
  const data = output(await run({ args: ["spaces", "connections", "validate", "--space", spaceId, "--name", name] }), "spaces connections validate");
  return { space_id: spaceId, connection: name, via: "cli", validation: data };
}

export async function cliCreateConnection(spaceId: string, typeId: string, filePath: string, run: Runner = datasphereCliRun) {
  assertOperation(currentPolicy(), "write", spaceId);
  if (!(connectionTypeIds as readonly string[]).includes(typeId)) throw new Error(`Unknown connection type '${typeId}'.`);
  const data = output(await run({ args: ["spaces", "connections", "create", "--space", spaceId, "--type-id", typeId, "--file-path", filePath] }), "spaces connections create");
  return { space_id: spaceId, type_id: typeId, via: "cli", result: data };
}

export async function cliEditConnection(spaceId: string, name: string, filePath: string, run: Runner = datasphereCliRun) {
  assertOperation(currentPolicy(), "write", spaceId);
  checkName(name, "write");
  const data = output(await run({ args: ["spaces", "connections", "edit", "--space", spaceId, "--name", name, "--file-path", filePath] }), "spaces connections edit");
  return { space_id: spaceId, connection: name, via: "cli", result: data };
}
