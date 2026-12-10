import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { connectionTypeIds, validateFolderPayload, validateObjectPayload, type Policy } from "./policy.js";
import { assertObjectName } from "./policy.js";
import { assertReplicationDelta } from "./replication-guard.js";

function rawPayload(args: string[], cwd: string): string {
  const file = args.indexOf("--file-path");
  const input = args.indexOf("--input");
  if ((file >= 0) === (input >= 0)) {
    throw new Error("Safeguard: provide exactly one --file-path or --input for this create/update.");
  }
  return file >= 0 ? readFileSync(resolve(cwd, args[file + 1]), "utf8") : args[input + 1];
}

/**
 * Called on normalized, authorized CLI args before authentication or spawning. Returns the exact
 * checked payload to snapshot, or undefined when no payload check applies.
 * - Name restrictions (DSP_ALLOW_WRITE_OBJECT_PREFIXES) apply to every object type.
 * - Replication flows are ALWAYS checked for a too-short delta interval (0 = continuous source extraction).
 */
export function checkedObjectPayload(policy: Policy, args: string[], cwd: string): string | undefined {
  if (args[0] !== "objects" || !["create", "update"].includes(args[2])) return;
  // Folders are organizational only and use SAP's fixed Folder_XXXXXXXX names; object prefixes do not apply.
  if (args[1] === "folders") return validateFolderPayload(rawPayload(args, cwd));
  const isReplicationFlow = args[1] === "replication-flows";
  if (!policy.writeObjectPrefixes.length && !isReplicationFlow) return;
  const raw = rawPayload(args, cwd);
  let checked = raw;
  if (isReplicationFlow) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error("Safeguard: replication flow payload must be valid JSON."); }
    assertReplicationDelta(parsed, `objects replication-flows ${args[2]}`);
    checked = JSON.stringify(parsed);
  }
  return policy.writeObjectPrefixes.length ? validateObjectPayload(policy, checked, args[1]) : checked;
}

const isMap = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Connection create/edit: the payload is always snapshotted (it contains credentials) after checking
 * that it is a JSON object, that its name matches DSP_ALLOW_WRITE_OBJECT_PREFIXES, and for create that
 * the name is not a different connection than requested. Returns the exact checked payload.
 */
export function checkedConnectionPayload(policy: Policy, args: string[], cwd: string): string | undefined {
  if (args[0] !== "spaces" || args[1] !== "connections" || !["create", "edit"].includes(args[2])) return;
  const file = args.indexOf("--file-path");
  if (file < 0) throw new Error("Safeguard: connection create/edit requires --file-path.");
  const raw = readFileSync(resolve(cwd, args[file + 1]), "utf8");
  let payload: unknown;
  try { payload = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch { throw new Error("Safeguard: connection payload file must be valid JSON."); }
  if (!isMap(payload)) throw new Error("Safeguard: connection payload must be a JSON object.");
  const name = payload.name;
  if (args[2] === "edit") {
    const requested = args[args.indexOf("--name") + 1];
    if (typeof name === "string" && name !== requested) {
      throw new Error(`Safeguard: payload name '${name}' differs from --name '${requested}'.`);
    }
    assertObjectName(policy, requested);
  } else {
    if (typeof name !== "string" || !name) throw new Error("Safeguard: connection payload needs a 'name'.");
    assertObjectName(policy, name);
    const typeIndex = args.indexOf("--type-id");
    if (typeIndex < 0 || !(connectionTypeIds as readonly string[]).includes(args[typeIndex + 1])) {
      throw new Error("Safeguard: unknown connection type.");
    }
  }
  return raw;
}

/** Send a private snapshot so changing the original file cannot bypass validation. */
export function snapshotArgs(args: string[], path: string): string[] {
  const output = [...args];
  const index = output.indexOf("--file-path") >= 0 ? output.indexOf("--file-path") : output.indexOf("--input");
  if (index < 0) throw new Error("Safeguard: missing payload argument.");
  output.splice(index, 2, "--file-path", path);
  return output;
}
