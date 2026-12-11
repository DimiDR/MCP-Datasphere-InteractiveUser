/** Fail-closed application safeguard. SAP authorizations still apply independently. */
export type Operation = "read" | "write" | "delete";
export type Policy = Readonly<{
  read: boolean;
  write: boolean;
  delete: boolean;
  writeSpaces: readonly string[];
  writeObjectPrefixes: readonly string[];
  readObjectPrefixes: readonly string[];
}>;

export function parsePolicy(env: NodeJS.ProcessEnv): Policy {
  if (env.DSP_ALLOWED_OBJECT_PREFIXES?.trim()) {
    throw new Error("DSP_ALLOWED_OBJECT_PREFIXES was replaced: use DSP_ALLOW_READ_OBJECT_PREFIXES and DSP_ALLOW_WRITE_OBJECT_PREFIXES.");
  }
  const boolean = (name: string, fallback: boolean): boolean => {
    const raw = env[name];
    if (raw === undefined) return fallback;
    if (raw.trim() === "true") return true;
    if (raw.trim() === "false") return false;
    throw new Error(`${name} must be exactly true or false.`);
  };
  const raw = env.DSP_ALLOWED_WRITE_SPACES?.trim() ?? "";
  const spaces = raw ? raw.split(",").map((s) => s.trim()) : [];
  if (spaces.some((s) => !/^[A-Za-z0-9_]+$/.test(s))) {
    throw new Error("DSP_ALLOWED_WRITE_SPACES must contain comma-separated technical Space IDs (letters, digits, underscore); no wildcards.");
  }
  const parsePrefixes = (key: string): readonly string[] => {
    const prefixRaw = env[key]?.trim() ?? "";
    const prefixes = prefixRaw ? prefixRaw.split(",").map((s) => s.trim()) : [];
    if (prefixes.some((s) => !/^[A-Za-z0-9_]+\*?$/.test(s))) {
      throw new Error(`${key} must contain comma-separated prefixes, optionally ending in * (e.g. ABZ*,HRA). Bare * and empty entries are not allowed.`);
    }
    return Object.freeze([...new Set(prefixes.map((s) => s.replace(/\*$/, "")))]);
  };
  return Object.freeze({
    read: boolean("DSP_ALLOW_READ", true),
    write: boolean("DSP_ALLOW_WRITE", false),
    delete: boolean("DSP_ALLOW_DELETE", false),
    writeSpaces: Object.freeze([...new Set(spaces)]),
    writeObjectPrefixes: parsePrefixes("DSP_ALLOW_WRITE_OBJECT_PREFIXES"),
    readObjectPrefixes: parsePrefixes("DSP_ALLOW_READ_OBJECT_PREFIXES"),
  });
}

export function objectNameAllowed(policy: Policy, name: unknown, operation: Operation): boolean {
  const prefixes = operation === "read" ? policy.readObjectPrefixes : policy.writeObjectPrefixes;
  if (!prefixes.length) return true;
  return typeof name === "string" && /^[A-Za-z0-9_][A-Za-z0-9_.]*$/.test(name) &&
    prefixes.some((prefix) => name.startsWith(prefix));
}

export function assertObjectName(policy: Policy, name: string, operation: Operation = "write"): void {
  if (!objectNameAllowed(policy, name, operation)) {
    throw new Error(`Safeguard: object '${name}' does not match DSP_ALLOW_${operation === "read" ? "READ" : "WRITE"}_OBJECT_PREFIXES.`);
  }
}

export function readPrefixFilter(policy: Policy, field: string, filter?: string): string | undefined {
  if (!policy.readObjectPrefixes.length) return filter;
  const restriction = policy.readObjectPrefixes.map((prefix) => `startswith(${field},'${prefix}')`).join(" or ");
  return filter ? `(${restriction}) and (${filter})` : `(${restriction})`;
}

/** Inspect every submitted object, not references to existing source objects. */
/** Folder payload: exactly one Folder_XXXXXXXX key with _kind sap.repo.folder and a business name. */
export function validateFolderPayload(raw: string): string {
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { throw new Error("Safeguard: folder payload must be valid JSON."); }
  const isMap = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isMap(payload) || Object.keys(payload).length !== 1) throw new Error("Safeguard: folder payload must contain exactly one folder.");
  const [name, def] = Object.entries(payload)[0];
  if (!FOLDER_NAME.test(name)) throw new Error("Safeguard: folder technical name must match Folder_ + 8 uppercase letters.");
  if (!isMap(def) || def._kind !== "sap.repo.folder" || !isMap(def._folderProperties)) {
    throw new Error("Safeguard: folder payload needs _kind 'sap.repo.folder' and _folderProperties.");
  }
  const props = def._folderProperties;
  if (typeof props.name !== "string" || !props.name.trim() || props.name.length > 60) {
    throw new Error("Safeguard: folder business name (_folderProperties.name) must be 1-60 characters.");
  }
  if (props.parent !== undefined && (typeof props.parent !== "string" || !FOLDER_NAME.test(props.parent))) {
    throw new Error("Safeguard: folder parent must be a folder technical name (Folder_ + 8 uppercase letters).");
  }
  return JSON.stringify(payload);
}

export function validateObjectPayload(policy: Policy, raw: string, objectType: string, operation: Operation = "write"): string {
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { throw new Error("Safeguard: object payload must be valid JSON."); }
  const isMap = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isMap(payload)) throw new Error("Safeguard: object payload must be a JSON object.");
  const root = ({ "data-flows": "dataflows", "replication-flows": "replicationflows", "transformation-flows": "transformationflows", "task-chains": "taskchains" } as Record<string, string>)[objectType] ?? "definitions";
  if (!isMap(payload[root]) || !Object.keys(payload[root]).length) {
    throw new Error(`Safeguard: cannot determine object names; non-empty '${root}' required.`);
  }
  const namedSections = new Set(["definitions", "dataflows", "replicationflows", "transformationflows", "taskchains", "businessLayerDefinitions", "editorSettings", "sharing"]);
  for (const [section, value] of Object.entries(payload)) {
    if (["$version", "version", "meta"].includes(section)) continue;
    if (!namedSections.has(section) || !isMap(value)) {
      throw new Error(`Safeguard: unsupported payload section '${section}' with name restrictions enabled.`);
    }
    for (const [name, definition] of Object.entries(value)) {
      assertObjectName(policy, name, operation);
      if (!isMap(definition)) throw new Error(`Safeguard: invalid definition for '${name}'.`);
      // Replication flows can create/write target tables inside the flow payload.
      // Reads may expose references to existing targets outside the read prefix.
      if (section === "replicationflows" && operation === "write") {
        if (definition.targets !== undefined) {
          if (!isMap(definition.targets)) throw new Error(`Safeguard: invalid replication targets for '${name}'.`);
          for (const target of Object.keys(definition.targets)) assertObjectName(policy, target, operation);
        }
        const tasks = isMap(definition.contents) ? definition.contents.replicationTasks : undefined;
        if (tasks !== undefined) {
          if (!Array.isArray(tasks)) throw new Error(`Safeguard: invalid replication tasks for '${name}'.`);
          for (const task of tasks) {
            if (!isMap(task) || !isMap(task.targetObject) || typeof task.targetObject.name !== "string") {
              throw new Error(`Safeguard: cannot determine replication target for '${name}'.`);
            }
            assertObjectName(policy, task.targetObject.name, operation);
          }
        }
      }
    }
  }
  // Serialize the exact parsed representation checked above, including duplicate-key normalization.
  return JSON.stringify(payload);
}

export function assertOperation(policy: Policy, operation: Operation, space?: string): void {
  if (!policy[operation]) throw new Error(`Safeguard: ${operation} disabled by DSP_ALLOW_${operation.toUpperCase()}.`);
  if (operation !== "read" && (!space || !policy.writeSpaces.includes(space))) {
    throw new Error(`Safeguard: Space '${space ?? ""}' is not in DSP_ALLOWED_WRITE_SPACES.`);
  }
}

/**
 * Approved `objects <type>` groups. `packages` and the deleteAnyway delete option are in the tenant discovery
 * document (2026.10); `logical-tables` is a newer CLI group and is approved with the same list/read/create/
 * update/delete safeguards (the installed CLI rejects it as unknown command if the tenant does not offer it).
 */
export const objectTypes: ReadonlySet<string> = new Set([
  "remote-tables", "local-tables", "logical-tables", "packages", "views", "analytic-models", "er-models",
  "data-flows", "replication-flows", "transformation-flows", "task-chains",
  "data-access-controls", "business-entities", "fact-models", "consumption-models",
  "intelligent-lookups", "contexts", "types", "ontologies", "services", "folders",
]);

/** Object types whose CLI exposes `move-to-folder` (tenant discovery document 2026.24). */
export const folderMovableTypes = Object.freeze([
  "remote-tables", "local-tables", "er-models", "views", "task-chains", "data-flows",
  "replication-flows", "transformation-flows", "business-entities", "ontologies", "folders",
] as const);
const movable = new Set<string>(folderMovableTypes);

/** SAP: folder technical names are Folder_ followed by exactly 8 uppercase letters. */
export const FOLDER_NAME = /^Folder_[A-Z]{8}$/;

/** Only known command/option combinations can reach the CLI. No inherited scope. */
export function authorizeCli(policy: Policy, args: string[]): string[] {
  const deny = (message: string): never => { throw new Error(`Safeguard: ${message}`); };
  if (!Array.isArray(args) || !args.length || args.some((a) => typeof a !== "string" || !a || a.includes("\0"))) {
    return deny("args must be non-empty CLI string tokens.");
  }
  if (args[0] === "objects" && ["tables", "table", "dwctable", "dwc_table"].includes(args[1])) {
    return deny(`'${args[1]}' is not a Datasphere CLI object type. Use list_table_names for all tables, or objects local-tables list and objects remote-tables list with --space and explicit --top/--skip (default page size 25).`);
  }
  const objects = args[0] === "objects" && objectTypes.has(args[1]);
  const spaces = args[0] === "spaces";
  if (args[0] === "spaces" && args[1] === "connections") return authorizeConnectionsCli(policy, args);
  const action = args[objects ? 2 : 1];
  const move = objects && action === "move-to-folder";
  if (move && !movable.has(args[1])) return deny(`objects ${args[1]} has no move-to-folder command.`);
  if (!(objects && ["list", "read", "create", "update", "delete"].includes(action)) && !move &&
      !(spaces && ["list", "read"].includes(action))) {
    return deny("command is not approved. Use objects <type> list/read/create/update/delete/move-to-folder or spaces list/read.");
  }
  const operation: Operation = action === "delete" ? "delete" : ["create", "update", "move-to-folder"].includes(action) ? "write" : "read";
  const valueFlags = new Set(["--space"]);
  const boolFlags = new Set<string>();
  if (objects && action === "list") ["--technical-names", "--filter", "--select", "--top", "--skip"].forEach((f) => valueFlags.add(f));
  if (objects && ["read", "delete", "move-to-folder"].includes(action)) valueFlags.add("--technical-name");
  if (move) valueFlags.add("--folder");
  if (objects && action === "read") valueFlags.add("--accept");
  if (operation === "write" && !move) {
    ["--file-path", "--input", "--custom-validation-options"].forEach((f) => valueFlags.add(f));
    ["--save-anyway", "--allow-missing-dependencies", "--no-deploy"].forEach((f) => boolFlags.add(f));
  }
  // --delete-anyway (discovery: deleteAnyway) deletes even if other objects depend on it; only reachable when
  // delete itself is allowed (assertOperation below) - never for read or write commands.
  if (operation === "delete") ["--force", "--delete-anyway"].forEach((f) => boolFlags.add(f));
  if (spaces && action === "read") boolFlags.add("--no-space-definition");
  const output = args.slice(0, objects ? 3 : 2);
  const seen = new Set<string>();
  let space: string | undefined;
  for (let i = output.length; i < args.length; i++) {
    const token = args[i];
    const eq = token.indexOf("=");
    const rawFlag = eq < 0 ? token : token.slice(0, eq);
    // Short options are command-dependent; only the unambiguous Space alias is accepted.
    const flag = rawFlag === "-y" ? "--space" : rawFlag;
    if (seen.has(flag)) return deny(`duplicate option ${flag}.`);
    seen.add(flag);
    if (boolFlags.has(flag) && eq < 0) { output.push(flag); continue; }
    if (!valueFlags.has(flag)) return deny(`unsupported option ${rawFlag}; use documented long options.`);
    const value = eq < 0 ? args[++i] : token.slice(eq + 1);
    if (!value || value.startsWith("-")) return deny(`missing value for ${flag}.`);
    if (flag === "--space") {
      if (!/^[A-Za-z0-9_]+$/.test(value)) return deny("invalid technical Space ID.");
      space = value;
    }
    if (flag === "--folder" && !FOLDER_NAME.test(value)) {
      return deny("invalid --folder; use a folder technical name like Folder_ABCDEFGH, or omit --folder to move to the space root.");
    }
    output.push(flag, value);
  }
  if ((objects || action === "read") && !space) return deny("explicit --space is required; CLI defaults are not used.");
  assertOperation(policy, operation, space);
  if (operation === "read" && policy.readObjectPrefixes.length) {
    if (spaces && action === "read") return deny("spaces read can export other objects; use scoped object read or get_space_info.");
    if (objects && action === "read") {
      const index = output.indexOf("--technical-name");
      if (index < 0) return deny("explicit --technical-name required with read name restrictions enabled.");
      assertObjectName(policy, output[index + 1], "read");
    }
    if (objects && action === "list") {
      // Select only the technical name to avoid nested definitions bypassing the read scope.
      if (seen.has("--select")) return deny("custom --select is not supported for CLI lists with read name restrictions; use consumption catalog tools.");
      const index = output.indexOf("--filter");
      const filter = readPrefixFilter(policy, "technicalName", index >= 0 ? output[index + 1] : undefined)!;
      if (index >= 0) output[index + 1] = filter;
      else output.push("--filter", filter);
      output.push("--select", "technicalName");
    }
  }
  if (move) {
    const index = output.indexOf("--technical-name");
    if (index < 0) return deny("move-to-folder requires --technical-name.");
    // Folders follow SAP's fixed Folder_XXXXXXXX pattern and are exempt from object name prefixes.
    if (args[1] !== "folders") assertObjectName(policy, output[index + 1]);
    else if (!FOLDER_NAME.test(output[index + 1])) return deny("folder technical name must match Folder_ + 8 uppercase letters.");
  }
  if (operation === "delete" && policy.writeObjectPrefixes.length) {
    const index = output.indexOf("--technical-name");
    if (index < 0) return deny("explicit --technical-name required with name restrictions enabled.");
    assertObjectName(policy, output[index + 1]);
  }
  return output;
}

/** Connection type IDs accepted by `spaces connections create --type-id` (tenant discovery 2026.24). */
export const connectionTypeIds = Object.freeze([
  "ABAP", "ADL", "ATHENA", "AZURESQL", "BIGQUERY", "CDI", "CONFLUENT", "GCS", "GENERICJDBC", "GENERICHTTP",
  "HANA", "HDFS", "HDLDB", "HDL_FILES", "REDSHIFT", "KAFKA", "MSSQL", "ODATA", "ORACLEDB", "S3",
  "SAPBWMODELTRANSFER", "SAPBW", "SAPECC", "SAPSF", "SAPS4HANACLOUD", "SAPS4HANAOP", "SFTP", "SNOWFLAKE",
  "SIGNAVIO", "ONELAKE", "WASB", "MYSQL",
] as const);

/**
 * `spaces connections list|get|validate|create|edit`. Connection payloads carry credentials, so create/edit
 * accept only --file-path (never --input, which would put secrets on the command line / process list).
 * Deleting connections is not approved.
 */
function authorizeConnectionsCli(policy: Policy, args: string[]): string[] {
  const deny = (message: string): never => { throw new Error(`Safeguard: ${message}`); };
  const action = args[2];
  if (action === "delete") return deny("deleting connections is not approved.");
  if (!["list", "get", "validate", "create", "edit"].includes(action)) {
    return deny("command is not approved. Use spaces connections list/get/validate/create/edit.");
  }
  const operation: Operation = ["create", "edit"].includes(action) ? "write" : "read";
  const valueFlags = new Set(["--space"]);
  const boolFlags = new Set<string>();
  if (action === "list") ["--top", "--skip"].forEach((f) => valueFlags.add(f));
  if (["get", "validate", "edit"].includes(action)) valueFlags.add("--name");
  if (action === "create") valueFlags.add("--type-id");
  if (operation === "write") valueFlags.add("--file-path");
  const output = args.slice(0, 3);
  const seen = new Set<string>();
  let space: string | undefined;
  for (let i = 3; i < args.length; i++) {
    const token = args[i];
    const eq = token.indexOf("=");
    const rawFlag = eq < 0 ? token : token.slice(0, eq);
    const flag = rawFlag === "-y" ? "--space" : rawFlag;
    if (flag === "--input" || flag === "-i") {
      return deny("connection payloads must be passed with --file-path (credentials must not appear on the command line).");
    }
    if (seen.has(flag)) return deny(`duplicate option ${flag}.`);
    seen.add(flag);
    if (boolFlags.has(flag) && eq < 0) { output.push(flag); continue; }
    if (!valueFlags.has(flag)) return deny(`unsupported option ${rawFlag} for spaces connections ${action}; use documented long options.`);
    const value = eq < 0 ? args[++i] : token.slice(eq + 1);
    if (!value || (value.startsWith("-") && flag !== "--file-path")) return deny(`missing value for ${flag}.`);
    if (flag === "--space") {
      if (!/^[A-Za-z0-9_]+$/.test(value)) return deny("invalid technical Space ID.");
      space = value;
    }
    if (flag === "--name" && !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value)) return deny("invalid connection name.");
    if (flag === "--type-id" && !(connectionTypeIds as readonly string[]).includes(value)) return deny(`unknown connection type '${value}'.`);
    if ((flag === "--top" || flag === "--skip") && !/^[0-9]+$/.test(value)) return deny(`${flag} must be a non-negative integer.`);
    output.push(flag, value);
  }
  if (!space) return deny("explicit --space is required; CLI defaults are not used.");
  assertOperation(policy, operation, space);
  if (["get", "validate", "edit"].includes(action)) {
    const index = output.indexOf("--name");
    if (index < 0) return deny(`spaces connections ${action} requires --name.`);
    assertObjectName(policy, output[index + 1], operation === "write" ? "write" : "read");
  }
  if (operation === "write" && !output.includes("--file-path")) return deny(`spaces connections ${action} requires --file-path.`);
  if (action === "create" && !output.includes("--type-id")) return deny("spaces connections create requires --type-id.");
  return output;
}
