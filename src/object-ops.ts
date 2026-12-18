import { datasphereCliRun, parseCliJson, type CliRunResult } from "./cli.js";
import { currentPolicy } from "./context.js";
import {
  assertNotProtected, assertObjectName, assertOperation, FOLDER_NAME, objectTypes, payloadRoot, TECHNICAL_NAME,
} from "./policy.js";
import { assertUpdateTarget } from "./object-safeguard.js";
import { analyticModelSourceNames, validateAnalyticModel, type AnalyticModelValidation, type SourceDefinitions } from "./am-validate.js";
import { formatStrictBlockError, strictBlockingFindings, validateView, viewFindingLines, viewValidationMode, type ViewValidation } from "./view-validate.js";
import { compactObjectExport, deploymentInfo, interpretRepositoryStatus, replicationIsNewWarning, replicationTargets, summarizeObjectExport } from "./object-tools.js";

/**
 * Tenant-backed object operations built only on the guarded CLI runner (datasphereCliRun), so every
 * safeguard (DSP_ALLOW_*, Spaces, prefixes, DSP_PROTECTED_OBJECT_PREFIXES, payload snapshot) applies.
 * Nothing here deletes objects.
 */

type Map = Record<string, unknown>;
const isMap = (v: unknown): v is Map => v !== null && typeof v === "object" && !Array.isArray(v);

const NOT_FOUND = /fail(ed)? to read|not found|does not exist|404|no object/i;

function failure(result: CliRunResult): string {
  return (result.stderr || result.stdout).trim().slice(0, 1200) || `exit code ${result.exit_code}`;
}

function assertType(objectType: string): void {
  if (!objectTypes.has(objectType) || objectType === "folders") {
    throw new Error(`Unsupported object_type '${objectType}'. Use a CLI object type such as views, local-tables, analytic-models, replication-flows.`);
  }
}

/** Read an object export through the guarded CLI. Returns undefined when it does not exist. */
export async function readObjectExport(objectType: string, spaceId: string, technicalName: string, options: { noCache?: boolean } = {}): Promise<unknown | undefined> {
  const result = await datasphereCliRun({
    args: ["objects", objectType, "read", "--space", spaceId, "--technical-name", technicalName],
    noCache: options.noCache,
  });
  if (!result.ok) {
    if (NOT_FOUND.test(`${result.stdout}\n${result.stderr}`) && !result.timed_out) return undefined;
    throw new Error(`objects ${objectType} read ${technicalName} failed: ${failure(result)}`);
  }
  if (result.truncated) throw new Error(`objects ${objectType} read ${technicalName}: output truncated; cannot use it as a definition.`);
  return parseCliJson(result.stdout);
}

export async function readObject(options: {
  objectType: string; spaceId: string; technicalName: string; omitEditorSettings?: boolean; omitSections?: string[]; maxChars?: number;
}): Promise<Record<string, unknown>> {
  assertType(options.objectType);
  const exported = await readObjectExport(options.objectType, options.spaceId, options.technicalName);
  if (exported === undefined) throw new Error(`Object '${options.technicalName}' (${options.objectType}) was not found in Space '${options.spaceId}'.`);
  const compact = compactObjectExport(exported, { omitEditorSettings: options.omitEditorSettings, omitSections: options.omitSections });
  const max = options.maxChars ?? 200_000;
  const tooLarge = compact.returned_chars > max;
  return {
    space_id: options.spaceId,
    object_type: options.objectType,
    technical_name: options.technicalName,
    original_chars: compact.original_chars,
    returned_chars: tooLarge ? undefined : compact.returned_chars,
    omitted: compact.omitted,
    deployment: deploymentInfo(exported),
    ...(tooLarge
      ? { summary: summarizeObjectExport(compact.object), note: `Compact export still has ${compact.returned_chars} characters (> max_chars ${max}); only a summary is returned. Raise max_chars or omit more sections.` }
      : { object: compact.object }),
    hint: options.omitEditorSettings === false ? undefined : "editorSettings (Graphical View uiModel) omitted. Do not use this compact export as an update payload for Graphical Views: read with omit_editor_settings=false (or datasphere_cli_run read) to keep the canvas.",
  };
}

/** Read fact/dimension sources of an Analytic Model (views first, then local tables). Read-only. */
export async function fetchAnalyticModelSources(payload: unknown, spaceId: string, name?: string): Promise<{ sources: SourceDefinitions; errors: Record<string, string> }> {
  const { facts, dimensions } = analyticModelSourceNames(payload, name);
  const sources: SourceDefinitions = {};
  const errors: Record<string, string> = {};
  for (const entity of [...facts, ...dimensions].slice(0, 25)) {
    if (!TECHNICAL_NAME.test(entity)) { errors[entity] = "not a plain technical name (shared/cross-space source?)"; continue; }
    let found = false;
    for (const type of ["views", "local-tables", "remote-tables"]) {
      try {
        const exported = await readObjectExport(type, spaceId, entity);
        const def = isMap(exported) && isMap(exported.definitions) ? exported.definitions[entity] : undefined;
        if (isMap(def)) { sources[entity] = def; found = true; break; }
      } catch (e) {
        errors[entity] = e instanceof Error ? e.message.slice(0, 300) : String(e);
      }
    }
    if (found) delete errors[entity];
    else errors[entity] ??= `not found as view/local table/remote table in Space ${spaceId}`;
  }
  return { sources, errors };
}

export async function validateAnalyticModelRemote(options: {
  payload?: string; spaceId?: string; technicalName?: string; sourceSpaceId?: string; fetchSources?: boolean;
}): Promise<AnalyticModelValidation & { source_read_errors?: Record<string, string> }> {
  let payload: unknown;
  if (options.payload !== undefined) {
    try { payload = JSON.parse(options.payload.replace(/^﻿/, "")); } catch { throw new Error("payload must be valid JSON (the analytic model export)."); }
  } else {
    if (!options.spaceId || !options.technicalName) throw new Error("Pass payload, or space_id and technical_name of a deployed analytic model.");
    payload = await readObjectExport("analytic-models", options.spaceId, options.technicalName);
    if (payload === undefined) throw new Error(`Analytic model '${options.technicalName}' was not found in Space '${options.spaceId}'.`);
  }
  const sourceSpace = options.sourceSpaceId ?? options.spaceId;
  if (options.fetchSources === false || !sourceSpace) {
    const result = validateAnalyticModel(payload, { name: options.technicalName });
    return sourceSpace ? result : { ...result, note: `${result.note} No space_id given: source views were not read.` };
  }
  const { sources, errors } = await fetchAnalyticModelSources(payload, sourceSpace, options.technicalName);
  return { ...validateAnalyticModel(payload, { name: options.technicalName, sources }), source_read_errors: Object.keys(errors).length ? errors : undefined };
}

/** Local view checks (warnings only) for a payload or a saved view read with its editorSettings. Read-only. */
export async function validateViewRemote(options: { payload?: string; spaceId?: string; technicalName?: string }): Promise<ViewValidation> {
  let payload: unknown;
  if (options.payload !== undefined) {
    try { payload = JSON.parse(options.payload.replace(/^\uFEFF/, "")); } catch { throw new Error("payload must be valid JSON (the view export incl. editorSettings)."); }
  } else {
    if (!options.spaceId || !options.technicalName) throw new Error("Pass payload, or space_id and technical_name of a saved view.");
    payload = await readObjectExport("views", options.spaceId, options.technicalName);
    if (payload === undefined) throw new Error(`View '${options.technicalName}' was not found in Space '${options.spaceId}'.`);
  }
  return validateView(payload, { name: options.technicalName });
}

/** After a replication flow save: which target tables do not exist in the repository? */
export async function verifyReplicationTargets(spaceId: string, payload: unknown): Promise<Record<string, unknown> | undefined> {
  const targets = replicationTargets(payload);
  if (!targets.length) return undefined;
  const names = [...new Set(targets.map((t) => t.target))].filter((n) => TECHNICAL_NAME.test(n)).slice(0, 50);
  const result = await datasphereCliRun({
    args: ["objects", "local-tables", "list", "--space", spaceId, "--technical-names", names.join(","), "--top", "100"],
    noCache: true,
  });
  if (!result.ok) return { checked: false, error: failure(result).slice(0, 400) };
  let rows: unknown;
  try { rows = parseCliJson(result.stdout); } catch { return { checked: false, error: "unsupported CLI list output" }; }
  const list = Array.isArray(rows) ? rows : isMap(rows) && Array.isArray(rows.value) ? rows.value : [];
  const existing = new Set(list.map((r) => (typeof r === "string" ? r : isMap(r) ? r.technicalName : undefined)).filter((x): x is string => typeof x === "string"));
  const missing = names.filter((n) => !existing.has(n));
  return {
    checked: true,
    targets: names,
    missing,
    ok: missing.length === 0,
    ...(missing.length ? {
      message: `Replication flow saved, but target table(s) ${missing.join(", ")} do not exist in Space ${spaceId}. The CLI does not create targets flagged metadata.isNew: true. Create them with objects local-tables create (matching targetObject columns/keys) before starting the flow; then the flow writes into the existing tables.`,
    } : {}),
  };
}

/** Repository status per name from `objects <type> list --select technicalName,status` (one CLI call). */
async function listRepositoryStatus(objectType: string, spaceId: string, names: string[]): Promise<{ status: globalThis.Map<string, unknown>; error?: string; selectUsed: boolean }> {
  const restricted = currentPolicy().readObjectPrefixes.length > 0;
  const args = ["objects", objectType, "list", "--space", spaceId, "--technical-names", names.join(","), "--top", "100"];
  if (!restricted) args.push("--select", "technicalName,status");
  const listed = await datasphereCliRun({ args, noCache: true });
  const status = new globalThis.Map<string, unknown>();
  if (!listed.ok) return { status, error: failure(listed).slice(0, 400), selectUsed: !restricted };
  try {
    const rows = parseCliJson(listed.stdout);
    const list = Array.isArray(rows) ? rows : isMap(rows) && Array.isArray(rows.value) ? rows.value : [];
    for (const r of list) {
      if (typeof r === "string") status.set(r, null);
      else if (isMap(r) && typeof r.technicalName === "string") status.set(r.technicalName, r.status ?? null);
    }
  } catch { return { status, error: "unsupported CLI list output", selectUsed: !restricted }; }
  return { status, selectUsed: !restricted };
}

export async function objectDeployStatus(options: { spaceId: string; objectType: string; technicalNames: string[]; includeDates?: boolean }): Promise<Record<string, unknown>> {
  assertType(options.objectType);
  const names = options.technicalNames.slice(0, 25);
  for (const name of names) if (!TECHNICAL_NAME.test(name)) throw new Error(`Invalid technical name '${name}'.`);
  const { status, error: listError, selectUsed } = await listRepositoryStatus(options.objectType, options.spaceId, names);
  const objects: Record<string, unknown>[] = [];
  for (const name of names) {
    const entry: Record<string, unknown> = { technical_name: name, exists: listError ? null : status.has(name), status: status.get(name) ?? null };
    const fromStatus = interpretRepositoryStatus(entry.status);
    if (fromStatus.needs_attention !== null) Object.assign(entry, { deployed: fromStatus.deployed, needs_attention: fromStatus.needs_attention, changes_not_deployed: fromStatus.changes_not_deployed });
    if (options.includeDates !== false && (status.has(name) || listError)) {
      try {
        const exported = await readObjectExport(options.objectType, options.spaceId, name, { noCache: true });
        if (exported === undefined) entry.exists = false;
        else {
          const dates = deploymentInfo(exported);
          entry.modification_date = dates.modification_date;
          entry.deployment_date = dates.deployment_date;
          entry.dates_available = dates.dates_available;
          // The repository status is authoritative; dates only fill the gap when the list has no status.
          if (entry.changes_not_deployed === undefined || entry.changes_not_deployed === null) entry.changes_not_deployed = dates.changes_not_deployed;
          if (dates.never_deployed) entry.never_deployed = true;
        }
      } catch (e) { entry.read_error = e instanceof Error ? e.message.slice(0, 300) : String(e); }
    }
    objects.push(entry);
  }
  return {
    space_id: options.spaceId,
    object_type: options.objectType,
    objects,
    ...(listError ? { list_error: listError } : {}),
    ...(!selectUsed ? { note_status: "Read name restrictions are active: the CLI list runs without --select, so status is not available; dates come from the object read." } : {}),
    note: "status is the repository status of the CLI list (observed values: Deployed, LocalChangesToDeploy = saved but not deployed); changes_not_deployed is derived from it. " +
      "The CLI list only supports the fields technicalName and status, and the read export of SQL views and local tables contains no modification/deployment timestamps (dates_available: false); Graphical Views may carry them inside editorSettings.uiModel. " +
      "Unsaved editor changes in an open Data Builder tab are not visible to any API.",
  };
}

/** Dates of a read export combined with the repository status (authoritative for changes_not_deployed). */
function withStatus(status: unknown, dates: Record<string, unknown>): Record<string, unknown> {
  const s = interpretRepositoryStatus(status);
  return { status: status ?? null, ...dates, ...(s.changes_not_deployed !== null ? { changes_not_deployed: s.changes_not_deployed } : {}) };
}

export async function updateObject(options: {
  objectType: string;
  spaceId: string;
  technicalName: string;
  payload: string;
  confirmOverwrite: boolean;
  upsert?: boolean;
  noDeploy?: boolean;
  validate?: boolean;
  allowValidationErrors?: boolean;
  folder?: string;
}): Promise<Record<string, unknown>> {
  if (options.confirmOverwrite !== true) {
    throw new Error("update_object overwrites the saved (and by default deployed) definition of an existing object. Set confirm_overwrite: true after the user explicitly asked for this change. Nothing was changed.");
  }
  assertType(options.objectType);
  const policy = currentPolicy();
  assertOperation(policy, "write", options.spaceId);
  if (!TECHNICAL_NAME.test(options.technicalName)) throw new Error("Invalid technical_name.");
  assertObjectName(policy, options.technicalName);
  assertNotProtected(policy, options.technicalName, "update");
  let payload: unknown;
  try { payload = JSON.parse(options.payload.replace(/^﻿/, "")); } catch { throw new Error("payload must be valid JSON (the object export, not the CLI result envelope)."); }
  assertUpdateTarget(payload, options.objectType, options.technicalName);
  const warnings: string[] = [];

  if (options.folder !== undefined) {
    if (!FOLDER_NAME.test(options.folder)) throw new Error("folder must be a folder technical name (Folder_XXXXXXXX).");
    const root = payloadRoot(options.objectType);
    const def = (payload as Map)[root] && ((payload as Map)[root] as Map)[options.technicalName];
    if (!isMap(def)) throw new Error("Cannot set the folder: object definition missing.");
    const meta = isMap(def._meta) ? def._meta : (def._meta = {});
    const deps = isMap((meta as Map).dependencies) ? (meta as Map).dependencies as Map : ((meta as Map).dependencies = {}) as Map;
    deps.folderAssignment = options.folder;
  }

  const existing = await readObjectExport(options.objectType, options.spaceId, options.technicalName, { noCache: true });
  const statusOf = async (): Promise<unknown> => {
    const r = await listRepositoryStatus(options.objectType, options.spaceId, [options.technicalName]).catch(() => undefined);
    return r && !r.error && r.selectUsed ? r.status.get(options.technicalName) ?? null : undefined;
  };
  const statusBefore = existing === undefined ? null : await statusOf();
  if (existing === undefined && !options.upsert) {
    throw new Error(`Object '${options.technicalName}' (${options.objectType}) does not exist in Space '${options.spaceId}'. Use create, or upsert: true to create it. Nothing was changed.`);
  }
  const operation = existing === undefined ? "create" : "update";

  let validation: AnalyticModelValidation | undefined;
  if (options.objectType === "analytic-models" && options.validate !== false) {
    const { sources, errors } = await fetchAnalyticModelSources(payload, options.spaceId, options.technicalName);
    validation = { ...validateAnalyticModel(payload, { name: options.technicalName, sources }), ...(Object.keys(errors).length ? { source_read_errors: errors } : {}) } as AnalyticModelValidation;
    if (!validation.valid && !options.allowValidationErrors) {
      return {
        ok: false, changed: false, operation, blocked_by_validation: true, validation,
        message: `Analytic model has ${validation.error_count} validation error(s) the Data Builder would report. Fix them (see errors[].fix) or pass allow_validation_errors: true. Nothing was changed.`,
      };
    }
  }
  let viewValidation: ViewValidation | undefined;
  // DSP_VIEW_VALIDATION: off skips the view checks, warn attaches them, strict blocks definite bugs before the write
  // (operator setting: validate: false does not bypass strict).
  const viewMode = options.objectType === "views" ? viewValidationMode() : "off";
  if (viewMode !== "off" && (options.validate !== false || viewMode === "strict")) {
    viewValidation = validateView(payload, { name: options.technicalName });
    const blocking = viewMode === "strict" ? strictBlockingFindings(viewValidation) : [];
    if (blocking.length) {
      return {
        ok: false, changed: false, operation, blocked_by_validation: true, view_validation: viewValidation,
        blocking_codes: [...new Set(blocking.map((f) => f.code))],
        message: formatStrictBlockError(viewValidation, blocking),
      };
    }
    warnings.push(...viewFindingLines(viewValidation));
  }
  if (options.objectType === "replication-flows") {
    const w = replicationIsNewWarning(replicationTargets(payload));
    if (w) warnings.push(w);
  }

  const args = ["objects", options.objectType, operation, "--space", options.spaceId];
  if (operation === "update") args.push("--technical-name", options.technicalName);
  args.push("--input", JSON.stringify(payload));
  if (options.noDeploy) args.push("--no-deploy");
  const result = await datasphereCliRun({ args });
  const after = result.ok ? await readObjectExport(options.objectType, options.spaceId, options.technicalName, { noCache: true }).catch(() => undefined) : undefined;
  const statusAfter = result.ok ? await statusOf() : statusBefore;
  if (result.ok && options.folder) {
    const root = payloadRoot(options.objectType);
    const def = isMap(after) && isMap(after[root]) ? (after[root] as Map)[options.technicalName] : undefined;
    const actual = isMap(def) && isMap(def._meta) && isMap((def._meta as Map).dependencies) ? ((def._meta as Map).dependencies as Map).folderAssignment : undefined;
    if (actual !== options.folder) {
      warnings.push(`Folder ${options.folder} was sent in _meta.dependencies.folderAssignment but the read-back shows ${actual === undefined ? "no folder" : String(actual)}. SAP discards folder changes on update for some object types; move it in the Data Builder (or use move_objects_to_folder for supported types).`);
    }
  }
  let replication: Record<string, unknown> | undefined;
  if (result.ok && options.objectType === "replication-flows") {
    replication = await verifyReplicationTargets(options.spaceId, payload).catch((e) => ({ checked: false, error: e instanceof Error ? e.message : String(e) }));
    if (replication && replication.ok === false && typeof replication.message === "string") warnings.push(replication.message);
  }
  return {
    ok: result.ok,
    changed: result.ok,
    operation,
    space_id: options.spaceId,
    object_type: options.objectType,
    technical_name: options.technicalName,
    deployed: result.ok ? !options.noDeploy : false,
    cli: { exit_code: result.exit_code, stdout: result.stdout.slice(0, 2000), stderr: result.stderr.slice(0, 2000), warnings: result.warnings },
    before: existing === undefined ? null : withStatus(statusBefore, deploymentInfo(existing)),
    after: after === undefined ? null : withStatus(statusAfter, deploymentInfo(after)),
    ...(validation ? { validation } : {}),
    ...(viewValidation && (viewValidation.warning_count || viewValidation.info.length) ? { view_validation: viewValidation } : {}),
    ...(replication ? { replication_targets: replication } : {}),
    warnings: warnings.length ? warnings : undefined,
    note: "before/after.status is the repository status (Deployed, LocalChangesToDeploy = saved but not deployed). The CLI exposes no save/deploy timestamps for SQL views and local tables (dates_available: false). Read the object back (read_object) or query it to verify the change. Objects that consume this one (e.g. analytic models on a view) are not redeployed automatically.",
  };
}
