import { datasphereCliRun, parseCliJson, type CliRunResult } from "./cli.js";
import { assertNotProtected, assertObjectName, assertOperation, FOLDER_NAME, folderMovableTypes } from "./policy.js";
import { currentPolicy } from "./context.js";

/**
 * Folder support via the official CLI commands `objects folders list/create` and
 * `objects <type> move-to-folder` (tenant discovery document 2026.24). All calls go through
 * datasphereCliRun, so DSP_ALLOW_WRITE / DSP_ALLOWED_WRITE_SPACES and object prefixes apply.
 */
export type MovableType = (typeof folderMovableTypes)[number];
export type Folder = { technical_name: string; business_name: string | null; folder_path: string | null };

const PAGE = 200;

/** Analytic models, fact models etc. have no CLI move-to-folder (discovery 2026.24). */
export const NO_MOVE_HINT = "object not found in any type that supports move-to-folder. Analytic models, fact models and other types without a CLI move: " +
  "put _meta.dependencies.folderAssignment = \"Folder_XXXXXXXX\" into definitions.<name> of the create payload (applied on create, read-back verified 13.12.2026), " +
  "or call update_object with folder (the read-back reports whether SAP kept the assignment; on update SAP may discard it). Otherwise move it in the Data Builder.";

function rows(result: CliRunResult, what: string): unknown[] {
  if (!result.ok || result.truncated || result.timed_out) {
    throw new Error(`${what} failed: ${(result.stderr || result.stdout).slice(0, 800) || `exit code ${result.exit_code}`}`);
  }
  const parsed = parseCliJson(result.stdout || "[]");
  const list = Array.isArray(parsed) ? parsed : (parsed as { value?: unknown } | null)?.value;
  if (!Array.isArray(list)) throw new Error(`${what}: unsupported CLI list format.`);
  return list;
}

function toFolder(row: unknown): Folder | undefined {
  if (typeof row === "string") return { technical_name: row, business_name: null, folder_path: null };
  if (!row || typeof row !== "object") return undefined;
  const r = row as Record<string, unknown>;
  if (typeof r.technicalName !== "string") return undefined;
  return {
    technical_name: r.technicalName,
    business_name: typeof r.businessName === "string" ? r.businessName : null,
    folder_path: typeof r.folderPath === "string" ? r.folderPath : null,
  };
}

/** All folders of a Space (pages through the CLI list until a short page). */
export async function listFolders(spaceId: string, options?: { noCache?: boolean }): Promise<Folder[]> {
  const out: Folder[] = [];
  for (let skip = 0; skip < 10_000; skip += PAGE) {
    const page = rows(await datasphereCliRun({
      args: ["objects", "folders", "list", "--space", spaceId, "--select", "technicalName,businessName,folderPath", "--top", String(PAGE), "--skip", String(skip)],
      noCache: options?.noCache,
    }), "objects folders list");
    for (const row of page) { const f = toFolder(row); if (f) out.push(f); }
    if (page.length < PAGE) break;
  }
  return out;
}

/** Derive a SAP-conform folder technical name (Folder_ + 8 uppercase letters) from a business name. */
export function folderTechnicalName(businessName: string, taken: Iterable<string> = []): string {
  const used = new Set(taken);
  const letters = businessName
    .replace(/[ÄäÖöÜü]/g, (c) => ({ Ä: "AE", ä: "AE", Ö: "OE", ö: "OE", Ü: "UE", ü: "UE" } as Record<string, string>)[c] ?? c)
    .replace(/ß/g, "SS")
    .normalize("NFKD")
    .toUpperCase()
    .replace(/[^A-Z]/g, "");
  const base = (letters + "XXXXXXXX").slice(0, 8);
  if (!used.has(`Folder_${base}`)) return `Folder_${base}`;
  // Vary the trailing letters deterministically until free.
  for (let n = 0; n < 26 * 26; n++) {
    const suffix = String.fromCharCode(65 + Math.floor(n / 26)) + String.fromCharCode(65 + (n % 26));
    const candidate = `Folder_${base.slice(0, 6)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error("No free folder technical name found; pass technical_name explicitly.");
}

function lastSegment(path: string | null): string | null {
  if (!path) return null;
  const parts = path.split("/").map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

export async function createFolder(options: {
  spaceId: string;
  businessName: string;
  technicalName?: string;
  parentFolder?: string;
}): Promise<Record<string, unknown>> {
  // Fail fast on the safeguard before any tenant read (the CLI runner re-checks the actual command).
  assertOperation(currentPolicy(), "write", options.spaceId);
  const name = options.businessName.trim();
  if (!name || name.length > 60) throw new Error("business_name must be 1-60 characters.");
  if (options.technicalName !== undefined && !FOLDER_NAME.test(options.technicalName)) {
    throw new Error("technical_name must match Folder_ + 8 uppercase letters (e.g. Folder_EONDELTA).");
  }
  const before = await listFolders(options.spaceId, { noCache: true });
  const byName = new Map(before.map((f) => [f.technical_name, f]));
  if (options.parentFolder !== undefined) {
    if (!FOLDER_NAME.test(options.parentFolder)) throw new Error("parent_folder must be a folder technical name (Folder_XXXXXXXX). Use list_folders.");
    if (!byName.has(options.parentFolder)) throw new Error(`Parent folder ${options.parentFolder} does not exist in Space ${options.spaceId}.`);
  }
  if (options.technicalName && byName.has(options.technicalName)) {
    return { created: false, reason: "technical name already exists", folder: byName.get(options.technicalName) };
  }
  const technicalName = options.technicalName ?? folderTechnicalName(name, byName.keys());
  const payload = {
    [technicalName]: {
      _kind: "sap.repo.folder",
      _folderProperties: options.parentFolder ? { name, parent: options.parentFolder } : { name },
    },
  };
  const result = await datasphereCliRun({
    args: ["objects", "folders", "create", "--space", options.spaceId, "--input", JSON.stringify(payload)],
  });
  if (!result.ok) {
    throw new Error(`objects folders create failed: ${(result.stderr || result.stdout).slice(0, 1200) || `exit code ${result.exit_code}`}`);
  }
  const after = await listFolders(options.spaceId, { noCache: true });
  const folder = after.find((f) => f.technical_name === technicalName);
  return {
    created: Boolean(folder),
    verified: Boolean(folder),
    folder: folder ?? { technical_name: technicalName, business_name: name, folder_path: null },
    parent_folder: options.parentFolder ?? null,
    cli_stdout: result.stdout.slice(0, 2000),
    warnings: folder ? undefined : ["Create returned success but the folder was not found in the folder list afterwards."],
  };
}

/** Find the CLI object type of a technical name (first movable type that lists it). */
async function detectType(spaceId: string, technicalName: string): Promise<MovableType | undefined> {
  for (const type of folderMovableTypes) {
    if (type === "folders" && !FOLDER_NAME.test(technicalName)) continue;
    const result = await datasphereCliRun({
      args: ["objects", type, "list", "--space", spaceId, "--technical-names", technicalName, "--select", "technicalName", "--top", "5"],
      noCache: true,
    });
    if (!result.ok) continue;
    try {
      if (rows(result, "detect").some((r) => (typeof r === "string" ? r : (r as { technicalName?: unknown })?.technicalName) === technicalName)) return type;
    } catch { /* try next type */ }
  }
  return undefined;
}

export async function moveObjectsToFolder(options: {
  spaceId: string;
  /** Target folder technical name; null/undefined = space root. */
  folder?: string | null;
  objects: { technical_name: string; type?: MovableType }[];
}): Promise<Record<string, unknown>> {
  const policy = currentPolicy();
  assertOperation(policy, "write", options.spaceId);
  // Fail fast before any CLI call (also read-only folder/type lookups): name prefixes and protected objects.
  for (const obj of options.objects) {
    if (FOLDER_NAME.test(obj.technical_name) && (obj.type === undefined || obj.type === "folders")) continue;
    assertObjectName(policy, obj.technical_name);
    assertNotProtected(policy, obj.technical_name, "move");
  }
  const folder = options.folder || undefined;
  if (folder !== undefined) {
    if (!FOLDER_NAME.test(folder)) throw new Error("folder must be a folder technical name (Folder_XXXXXXXX). Use list_folders or create_folder.");
    const folders = await listFolders(options.spaceId, { noCache: true });
    if (!folders.some((f) => f.technical_name === folder)) throw new Error(`Folder ${folder} does not exist in Space ${options.spaceId}.`);
  }
  const results: Record<string, unknown>[] = [];
  for (const obj of options.objects) {
    const type = obj.type ?? await detectType(options.spaceId, obj.technical_name);
    if (!type) {
      results.push({ technical_name: obj.technical_name, ok: false, error: NO_MOVE_HINT });
      continue;
    }
    try {
      const args = ["objects", type, "move-to-folder", "--space", options.spaceId, "--technical-name", obj.technical_name];
      if (folder) args.push("--folder", folder);
      const r = await datasphereCliRun({ args });
      results.push({
        technical_name: obj.technical_name,
        type,
        ok: r.ok,
        output: (r.ok ? r.stdout : r.stderr || r.stdout).trim().slice(0, 600) || undefined,
        warnings: r.ok ? undefined : r.warnings,
      });
    } catch (e) {
      results.push({ technical_name: obj.technical_name, type, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return {
    space_id: options.spaceId,
    target_folder: folder ?? "(space root)",
    moved: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
    note: "move-to-folder only changes the repository folder; the object definition and deployment are not changed.",
  };
}
