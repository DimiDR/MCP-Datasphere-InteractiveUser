import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { connectionTypeIds, validateFolderPayload, validateObjectPayload, type Policy } from "./policy.js";
import { assertNotProtected, assertObjectName, payloadRoot } from "./policy.js";
import { assertReplicationDelta } from "./replication-guard.js";

export function rawPayload(args: string[], cwd: string): string {
  const file = args.indexOf("--file-path");
  const input = args.indexOf("--input");
  if ((file >= 0) === (input >= 0)) {
    throw new Error("Safeguard: provide exactly one --file-path or --input for this create/update.");
  }
  return file >= 0 ? readFileSync(resolve(cwd, args[file + 1]), "utf8") : args[input + 1];
}

/** Named top-level sections of an object payload whose keys are object names. */
const NAMED_SECTIONS = ["definitions", "dataflows", "replicationflows", "transformationflows", "taskchains", "businessLayerDefinitions"];

/** All object names a payload would create or overwrite (incl. replication flow target tables). */
export function payloadObjectNames(payload: unknown): string[] {
  const names = new Set<string>();
  if (!isMap(payload)) return [];
  for (const section of NAMED_SECTIONS) {
    const value = payload[section];
    if (!isMap(value)) continue;
    for (const [name, definition] of Object.entries(value)) {
      names.add(name);
      if (section !== "replicationflows" || !isMap(definition)) continue;
      if (isMap(definition.targets)) Object.keys(definition.targets).forEach((t) => names.add(t));
      const tasks = isMap(definition.contents) ? definition.contents.replicationTasks : undefined;
      if (Array.isArray(tasks)) {
        for (const task of tasks) {
          if (isMap(task) && isMap(task.targetObject) && typeof task.targetObject.name === "string") names.add(task.targetObject.name);
        }
      }
    }
  }
  return [...names];
}

/**
 * update overwrites the object named by --technical-name with the payload. The payload must define exactly
 * that object in its root map, otherwise another object could be overwritten under a wrong name.
 */
export function assertUpdateTarget(payload: unknown, objectType: string, technicalName: string): void {
  if (objectType === "folders") {
    if (!isMap(payload) || !Object.keys(payload).includes(technicalName)) {
      throw new Error(`Safeguard: update --technical-name '${technicalName}' does not match the folder in the payload.`);
    }
    return;
  }
  const root = payloadRoot(objectType);
  const section = isMap(payload) ? payload[root] : undefined;
  const keys = isMap(section) ? Object.keys(section) : [];
  if (!keys.includes(technicalName)) {
    throw new Error(`Safeguard: update --technical-name '${technicalName}' is not defined in the payload root '${root}' (found: ${keys.slice(0, 10).join(", ") || "none"}). The payload must contain the object that is updated.`);
  }
}

/**
 * Called on normalized, authorized CLI args before authentication or spawning. Returns the exact
 * checked payload to snapshot, or undefined when no payload check applies.
 * - Name restrictions (DSP_ALLOW_WRITE_OBJECT_PREFIXES) apply to every object type.
 * - Replication flows are ALWAYS checked for a too-short delta interval (0 = continuous source extraction).
 * - update: the payload must define the object named by --technical-name (always checked and snapshotted).
 * - DSP_PROTECTED_OBJECT_PREFIXES: no payload object (incl. replication targets) may be protected.
 */
export function checkedObjectPayload(policy: Policy, args: string[], cwd: string): string | undefined {
  if (args[0] !== "objects" || !["create", "update"].includes(args[2])) return;
  const isUpdate = args[2] === "update";
  const technicalName = isUpdate && args.indexOf("--technical-name") >= 0 ? args[args.indexOf("--technical-name") + 1] : undefined;
  if (isUpdate && !technicalName) throw new Error("Safeguard: update requires --technical-name.");
  // Folders are organizational only and use SAP's fixed Folder_XXXXXXXX names; object prefixes do not apply.
  if (args[1] === "folders") {
    const checked = validateFolderPayload(rawPayload(args, cwd));
    if (technicalName) assertUpdateTarget(JSON.parse(checked), "folders", technicalName);
    return checked;
  }
  const isReplicationFlow = args[1] === "replication-flows";
  const protectedNames = (policy.protectedObjectPrefixes ?? []).length > 0;
  if (!policy.writeObjectPrefixes.length && !isReplicationFlow && !isUpdate && !protectedNames) return;
  const raw = rawPayload(args, cwd);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    throw new Error(isReplicationFlow ? "Safeguard: replication flow payload must be valid JSON." : "Safeguard: object payload must be valid JSON.");
  }
  if (isReplicationFlow) assertReplicationDelta(parsed, `objects replication-flows ${args[2]}`);
  if (technicalName) assertUpdateTarget(parsed, args[1], technicalName);
  for (const name of payloadObjectNames(parsed)) assertNotProtected(policy, name, args[2]);
  const checked = JSON.stringify(parsed);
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
