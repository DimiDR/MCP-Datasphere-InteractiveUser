import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateFolderPayload, validateObjectPayload, type Policy } from "./policy.js";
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

/** Send a private snapshot so changing the original file cannot bypass validation. */
export function snapshotArgs(args: string[], path: string): string[] {
  const output = [...args];
  const index = output.indexOf("--file-path") >= 0 ? output.indexOf("--file-path") : output.indexOf("--input");
  if (index < 0) throw new Error("Safeguard: missing payload argument.");
  output.splice(index, 2, "--file-path", path);
  return output;
}
