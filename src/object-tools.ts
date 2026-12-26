/**
 * Pure helpers for repository objects (no tenant access, no file writes):
 * - replication flow targets flagged metadata.isNew (the CLI does not create these tables),
 * - compact object reads without editorSettings (Graphical View uiModel can be 1+ MB),
 * - design-time vs deployment dates found in a read export,
 * - CSV pre-checks against a local table definition (incl. empty string -> NULL behaviour of the uploader),
 * - a consumable SQL preview/diagnostic view over a local table (local tables are not readable via the
 *   consumption API).
 */

type Map = Record<string, unknown>;
const isMap = (v: unknown): v is Map => v !== null && typeof v === "object" && !Array.isArray(v);

// ── Replication flow targets ─────────────────────────────────────────────

export type ReplicationTarget = { flow: string; target: string; is_new: boolean };

/** All target tables of the replication tasks in a payload, with their metadata.isNew flag. */
export function replicationTargets(payload: unknown): ReplicationTarget[] {
  if (!isMap(payload) || !isMap(payload.replicationflows)) return [];
  const out: ReplicationTarget[] = [];
  for (const [flow, def] of Object.entries(payload.replicationflows)) {
    const tasks = isMap(def) && isMap(def.contents) && Array.isArray(def.contents.replicationTasks) ? def.contents.replicationTasks : [];
    for (const task of tasks) {
      if (!isMap(task) || !isMap(task.targetObject) || typeof task.targetObject.name !== "string") continue;
      const meta = isMap(task.targetObject.metadata) ? task.targetObject.metadata : {};
      out.push({ flow, target: task.targetObject.name, is_new: meta.isNew === true || meta.isNew === "true" });
    }
  }
  return out;
}

export function replicationIsNewWarning(targets: ReplicationTarget[]): string | undefined {
  const fresh = targets.filter((t) => t.is_new).map((t) => t.target);
  if (!fresh.length) return undefined;
  return `Replication flow targets flagged metadata.isNew: true (${fresh.join(", ")}). The CLI saves and deploys the flow but does NOT create these target tables (observed 13.12.2026, no error or warning from SAP). ` +
    "Create each target first with objects local-tables create (columns/keys matching targetObject.definition), then save the flow. This MCP checks after a successful save whether the targets exist (post_checks.replication_targets).";
}

// ── Compact reads ────────────────────────────────────────────────────────

export type CompactRead = { object: unknown; omitted: Record<string, unknown>; original_chars: number; returned_chars: number };

/** Remove editorSettings (uiModel diagrams) and optionally other bulky sections from a read export. */
export function compactObjectExport(payload: unknown, options: { omitEditorSettings?: boolean; omitSections?: string[] } = {}): CompactRead {
  const original = JSON.stringify(payload) ?? "";
  if (!isMap(payload)) return { object: payload, omitted: {}, original_chars: original.length, returned_chars: original.length };
  const copy: Map = { ...payload };
  const omitted: Record<string, unknown> = {};
  const sections = new Set(options.omitSections ?? []);
  if (options.omitEditorSettings !== false) sections.add("editorSettings");
  for (const section of sections) {
    if (!(section in copy)) continue;
    const value = copy[section];
    omitted[section] = {
      keys: isMap(value) ? Object.keys(value) : undefined,
      chars: (JSON.stringify(value) ?? "").length,
    };
    delete copy[section];
  }
  const returned = JSON.stringify(copy) ?? "";
  return { object: copy, omitted, original_chars: original.length, returned_chars: returned.length };
}

/** Short structural summary (names, kinds, element counts) when even the compact export is too large. */
export function summarizeObjectExport(payload: unknown): Record<string, unknown> {
  if (!isMap(payload)) return {};
  const out: Record<string, unknown> = {};
  for (const [section, value] of Object.entries(payload)) {
    if (!isMap(value)) continue;
    out[section] = Object.fromEntries(Object.entries(value).map(([name, def]) => [name, isMap(def) ? {
      kind: def.kind ?? def._kind,
      label: def["@EndUserText.label"],
      elements: isMap(def.elements) ? Object.keys(def.elements) : undefined,
    } : typeof def]));
  }
  return out;
}

// ── Design-time vs deployment ────────────────────────────────────────────

const DATE_KEYS = ["modificationDate", "deploymentDate", "creationDate", "deployedAt", "modifiedAt", "changedAt", "createdAt"];

/**
 * Collect modification/deployment timestamps from a read export (top-level, _meta and serialized uiModel
 * strings). Returns the latest value per key and whether the last change is newer than the last deployment.
 */
export function deploymentInfo(payload: unknown): Record<string, unknown> {
  const found = new globalThis.Map<string, string[]>();
  const note = (key: string, value: unknown) => {
    if (typeof value !== "string" && typeof value !== "number") return;
    // uiModel placeholders (modificationDate: 0 in CLI-created views) are not dates; Date.parse("0") would be year 2000.
    const t = toTime(String(value).trim());
    if (t === undefined || t <= 0) return;
    const list = found.get(key) ?? [];
    list.push(String(value).trim());
    found.set(key, list);
  };
  const walk = (node: unknown, depth: number) => {
    if (depth > 12) return;
    if (typeof node === "string") {
      if (node.length > 50 && /Date"|At"/.test(node)) {
        for (const key of DATE_KEYS) {
          const re = new RegExp(`"${key}"\\s*:\\s*"?([^",}\\]]+)`, "g");
          for (const m of node.matchAll(re)) note(key, m[1]);
        }
      }
      return;
    }
    if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }
    if (!isMap(node)) return;
    for (const [k, v] of Object.entries(node)) {
      if (DATE_KEYS.includes(k)) note(k, v);
      else walk(v, depth + 1);
    }
  };
  walk(payload, 0);
  const latest = (key: string): string | undefined => {
    const values = found.get(key);
    if (!values?.length) return undefined;
    return values.map((v) => ({ v, t: toTime(v) })).sort((a, b) => (b.t ?? 0) - (a.t ?? 0))[0].v;
  };
  const modification = latest("modificationDate") ?? latest("modifiedAt") ?? latest("changedAt");
  const deployment = latest("deploymentDate") ?? latest("deployedAt");
  const mt = modification ? toTime(modification) : undefined;
  const dt = deployment ? toTime(deployment) : undefined;
  const iso = (t: number | undefined) => (t === undefined ? null : new Date(t).toISOString());
  return {
    modification_date: iso(mt),
    deployment_date: iso(dt),
    changes_not_deployed: mt !== undefined && dt !== undefined ? mt > dt + 60_000 : null,
    never_deployed: mt !== undefined && dt === undefined ? true : null,
    dates_available: mt !== undefined || dt !== undefined,
  };
}

/**
 * Interpret the repository status of `objects <type> list --select technicalName,status`.
 * Observed values (CLI 2026.22): "Deployed", "LocalChangesToDeploy" (saved with --no-deploy / unsaved deploy).
 * Unknown values are reported as needing attention rather than guessed.
 */
export function interpretRepositoryStatus(status: unknown): { deployed: boolean | null; changes_not_deployed: boolean | null; needs_attention: boolean | null } {
  if (typeof status !== "string" || !status.trim()) return { deployed: null, changes_not_deployed: null, needs_attention: null };
  const s = status.replace(/[\s_-]/g, "").toLowerCase();
  if (s === "deployed") return { deployed: true, changes_not_deployed: false, needs_attention: false };
  if (s.includes("changestodeploy")) return { deployed: true, changes_not_deployed: true, needs_attention: true };
  if (s.includes("notdeployed")) return { deployed: false, changes_not_deployed: true, needs_attention: true };
  return { deployed: null, changes_not_deployed: null, needs_attention: true };
}

/** Epoch seconds/milliseconds or an ISO-like date string -> epoch ms; numeric strings of other lengths are not dates. */
function toTime(value: string): number | undefined {
  if (/^\d{10}$/.test(value)) return Number(value) * 1000;
  if (/^\d{13}$/.test(value)) return Number(value);
  if (/^\d+$/.test(value) || !/^\d{4}-\d{2}-\d{2}/.test(value)) return undefined;
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : t;
}

// ── CSV pre-check ────────────────────────────────────────────────────────

/** RFC 4180 CSV parser (quotes, escaped quotes, CR/LF). Cells keep whether they were quoted. */
export function parseCsv(text: string, delimiter = ","): { value: string; quoted: boolean }[][] {
  const rows: { value: string; quoted: boolean }[][] = [];
  let row: { value: string; quoted: boolean }[] = [];
  let cell = "";
  let quoted = false;
  let inQuotes = false;
  let i = 0;
  const src = text.replace(/^﻿/, "");
  const endCell = () => { row.push({ value: cell, quoted }); cell = ""; quoted = false; };
  while (i < src.length) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i += 2; continue; }
      if (c === '"') { inQuotes = false; i++; continue; }
      cell += c; i++; continue;
    }
    if (c === '"' && cell === "") { inQuotes = true; quoted = true; i++; continue; }
    if (c === delimiter) { endCell(); i++; continue; }
    if (c === "\r" || c === "\n") {
      endCell();
      rows.push(row); row = [];
      if (c === "\r" && src[i + 1] === "\n") i++;
      i++; continue;
    }
    cell += c; i++;
  }
  if (inQuotes) throw new Error("CSV ends inside a quoted value (unbalanced quote).");
  if (cell !== "" || quoted || row.length) { endCell(); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0].value === "" && !r[0].quoted));
}

type Column = { name: string; type: string; length?: number; precision?: number; scale?: number; key: boolean; notNull: boolean };

/** Columns of the (first) local table in a read export or of a bare CSN entity. */
export function tableColumns(tableExport: unknown, name?: string): { table: string; columns: Column[] } {
  let table = name ?? "";
  let def: unknown = tableExport;
  if (isMap(tableExport) && isMap(tableExport.definitions)) {
    const defs = tableExport.definitions;
    table = name && name in defs ? name : Object.keys(defs)[0];
    def = defs[table];
  }
  if (!isMap(def) || !isMap(def.elements)) throw new Error("Table definition has no elements; pass the JSON of objects local-tables read (stdout).");
  const columns: Column[] = [];
  for (const [col, e] of Object.entries(def.elements)) {
    if (!isMap(e) || typeof e.type !== "string" || e.type === "cds.Association" || e.type === "cds.Composition") continue;
    columns.push({
      name: col, type: e.type,
      length: typeof e.length === "number" ? e.length : undefined,
      precision: typeof e.precision === "number" ? e.precision : undefined,
      scale: typeof e.scale === "number" ? e.scale : undefined,
      key: e.key === true, notNull: e.notNull === true || e.key === true,
    });
  }
  return { table, columns };
}

function typeProblem(c: Column, v: string): string | undefined {
  switch (c.type) {
    case "cds.Integer": case "cds.Integer64": case "cds.hana.TINYINT": case "cds.hana.SMALLINT": case "cds.UInt8": case "cds.Int16": case "cds.Int32": case "cds.Int64":
      return /^[+-]?\d+$/.test(v) ? undefined : "not an integer";
    case "cds.Decimal": case "cds.DecimalFloat": {
      if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(v)) return v.includes(",") ? "not a decimal (use '.' as decimal separator)" : "not a decimal";
      const [int, frac = ""] = v.replace(/^[+-]/, "").split(".");
      if (c.scale !== undefined && frac.length > c.scale) return `more than ${c.scale} decimal places`;
      if (c.precision !== undefined && int.replace(/^0+/, "").length > c.precision - (c.scale ?? 0)) return `exceeds precision ${c.precision},${c.scale ?? 0}`;
      return undefined;
    }
    case "cds.Double": case "cds.hana.REAL":
      return Number.isFinite(Number(v)) ? undefined : "not a number";
    case "cds.Boolean":
      return /^(true|false)$/i.test(v) ? undefined : "not true/false";
    case "cds.Date": {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return "not a date YYYY-MM-DD";
      const d = new Date(`${v}T00:00:00Z`);
      return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v ? "invalid calendar date" : undefined;
    }
    case "cds.Time":
      return /^\d{2}:\d{2}(:\d{2})?$/.test(v) ? undefined : "not a time HH:MM:SS";
    case "cds.Timestamp": case "cds.DateTime":
      return /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?)?$/.test(v) ? undefined : "not a timestamp YYYY-MM-DD HH:MM:SS";
    case "cds.String": case "cds.LargeString": case "cds.hana.NCHAR": case "cds.hana.VARCHAR":
      return c.length !== undefined && [...v].length > c.length ? `longer than ${c.length} characters` : undefined;
    default:
      return undefined;
  }
}

export type CsvCheck = {
  table: string;
  rows: number;
  ok: boolean;
  errors: string[];
  warnings: string[];
  columns: { name: string; type: string; key: boolean; empty_cells: number; problems: number }[];
  empty_string_columns: string[];
  upload: Record<string, unknown>;
};

export function validateCsvForTable(tableExport: unknown, csv: string, options: { delimiter?: string; tableName?: string; maxProblems?: number } = {}): CsvCheck {
  const { table, columns } = tableColumns(tableExport, options.tableName);
  const rows = parseCsv(csv, options.delimiter ?? ",");
  const errors: string[] = [];
  const warnings: string[] = [];
  const max = options.maxProblems ?? 50;
  const push = (list: string[], message: string) => { if (list.length < max) list.push(message); else if (list.length === max) list.push("... (more problems omitted)"); };
  if (!rows.length) errors.push("CSV is empty.");
  const header = rows[0]?.map((c) => c.value.trim()) ?? [];
  const byName = new globalThis.Map(columns.map((c) => [c.name, c]));
  const extra = header.filter((h) => !byName.has(h));
  const missing = columns.filter((c) => !header.includes(c.name));
  if (extra.length) errors.push(`CSV columns not in table ${table}: ${extra.join(", ")}. The uploader maps by column name; unknown columns are not loaded.`);
  for (const c of missing) {
    if (c.notNull) errors.push(`Required column '${c.name}' (${c.key ? "key" : "not null"}) is missing in the CSV header.`);
    else warnings.push(`Column '${c.name}' is missing in the CSV; it will be NULL.`);
  }
  const dupHeader = header.filter((h, i) => header.indexOf(h) !== i);
  if (dupHeader.length) errors.push(`Duplicate CSV header columns: ${[...new Set(dupHeader)].join(", ")}.`);
  const stats = columns.map((c) => ({ name: c.name, type: c.type, key: c.key, empty_cells: 0, problems: 0 }));
  const statOf = new globalThis.Map(stats.map((s) => [s.name, s]));
  const keyCols = columns.filter((c) => c.key && header.includes(c.name));
  const seenKeys = new globalThis.Map<string, number>();
  for (let r = 1; r < rows.length; r++) {
    const line = r + 1;
    const row = rows[r];
    if (row.length !== header.length) { push(errors, `Line ${line}: ${row.length} values, header has ${header.length}.`); continue; }
    for (let i = 0; i < header.length; i++) {
      const c = byName.get(header[i]);
      if (!c) continue;
      const value = row[i].value;
      const s = statOf.get(c.name)!;
      if (value === "") {
        s.empty_cells++;
        if (c.notNull) { s.problems++; push(errors, `Line ${line}: '${c.name}' is empty but ${c.key ? "a key" : "not null"} (the uploader stores empty as NULL).`); }
        continue;
      }
      const problem = typeProblem(c, value);
      if (problem) { s.problems++; push(errors, `Line ${line}: '${c.name}' = ${JSON.stringify(value.slice(0, 60))} is ${problem} (${c.type}${c.length ? `(${c.length})` : c.precision ? `(${c.precision},${c.scale ?? 0})` : ""}).`); }
    }
    if (keyCols.length) {
      const key = keyCols.map((c) => row[header.indexOf(c.name)]?.value ?? "").join("\u0000");
      const first = seenKeys.get(key);
      if (first !== undefined) push(errors, `Line ${line}: duplicate key (${keyCols.map((c) => c.name).join(", ")}) already in line ${first}.`);
      else seenKeys.set(key, line);
    }
  }
  const emptyStringColumns = stats.filter((s) => s.empty_cells > 0 && !columns.find((c) => c.name === s.name)?.notNull).map((s) => s.name);
  for (const name of emptyStringColumns) {
    const s = statOf.get(name)!;
    warnings.push(`'${name}': ${s.empty_cells} empty value(s). The Data Builder CSV upload stores empty strings (also quoted "") as NULL, not ''. Filters such as ${name} = '' then match 0 rows: use (${name} = '' OR ${name} IS NULL) or COALESCE(${name}, '') = ''.`);
  }
  if (!keyCols.length && columns.some((c) => c.key)) warnings.push("Key columns are not in the CSV; duplicate check skipped.");
  return {
    table,
    rows: Math.max(0, rows.length - 1),
    ok: errors.length === 0,
    errors,
    warnings,
    columns: stats,
    empty_string_columns: emptyStringColumns,
    upload: {
      supported_by_mcp: false,
      reason: "Neither the SAP Datasphere CLI (all objects/spaces/tasks commands of discovery 2026.10/2026.24) nor a documented public REST API writes rows into local tables. This MCP therefore only checks the file.",
      ui_steps: `Data Builder > open local table ${table} > Upload Data from CSV File (header row, delimiter '${options.delimiter ?? ","}', date format YYYY-MM-DD) > mode Append (table empty) or Overwrite; then Deploy if prompted.`,
      alternatives: "A data flow / transformation flow from a file connection, or SQL INSERT via a database user (Open SQL schema) into a table the user is allowed to write.",
      verify_after_upload: "Local tables are not readable via the consumption API: create a consumable preview view with prepare_table_preview_view, then count_relational_entity / query_relational_entity on it.",
    },
  };
}

// ── Preview / diagnostic view ────────────────────────────────────────────

const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;

export function buildTablePreviewView(tableExport: unknown, options: { viewName: string; tableName?: string; label?: string; nullEmptyColumns?: string[] | "all-strings" }) {
  const { table, columns } = tableColumns(tableExport, options.tableName);
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.]{0,99}$/.test(options.viewName)) throw new Error("view_name must be a technical name (letters, digits, underscore).");
  if (options.viewName === table) throw new Error("view_name must differ from the table name.");
  const diag = options.nullEmptyColumns === "all-strings"
    ? columns.filter((c) => c.type === "cds.String").map((c) => c.name)
    : options.nullEmptyColumns ?? [];
  for (const d of diag) if (!columns.some((c) => c.name === d)) throw new Error(`null_empty_columns: '${d}' is not a column of ${table}.`);
  const elements: Map = {};
  const select: unknown[] = [];
  const sql: string[] = [];
  for (const c of columns) {
    elements[c.name] = {
      "@EndUserText.label": c.name, type: c.type,
      ...(c.length !== undefined ? { length: c.length } : {}),
      ...(c.precision !== undefined ? { precision: c.precision } : {}),
      ...(c.scale !== undefined ? { scale: c.scale } : {}),
      ...(c.key ? { key: true, notNull: true } : {}),
    };
    select.push({ ref: ["T", c.name] });
    sql.push(`  "T".${quoteIdent(c.name)}`);
  }
  for (const d of diag) {
    const name = `${d}__STATE`;
    if (name in elements) throw new Error(`Column ${name} already exists.`);
    elements[name] = { "@EndUserText.label": `${d} NULL/EMPTY/VALUE`, type: "cds.String", length: 5 };
    select.push({
      xpr: ["case", "when", { ref: ["T", d] }, "is", "null", "then", { val: "NULL" }, "when", { ref: ["T", d] }, "=", { val: "" }, "then", { val: "EMPTY" }, "else", { val: "VALUE" }, "end"],
      cast: { type: "cds.String", length: 5 }, as: name,
    });
    sql.push(`  CAST(CASE WHEN "T".${quoteIdent(d)} IS NULL THEN 'NULL' WHEN "T".${quoteIdent(d)} = '' THEN 'EMPTY' ELSE 'VALUE' END AS NVARCHAR(5)) AS ${quoteIdent(name)}`);
  }
  const payload = {
    definitions: {
      [options.viewName]: {
        kind: "entity",
        "@EndUserText.label": options.label ?? `Preview of ${table}`,
        "@ObjectModel.modelingPattern": { "#": "DATA_STRUCTURE" },
        "@ObjectModel.supportedCapabilities": [{ "#": "DATA_STRUCTURE" }],
        "@DataWarehouse.consumption.external": true,
        elements,
        query: { SELECT: { from: { ref: [table], as: "T" }, columns: select } },
        "@DataWarehouse.sqlEditor.query": `SELECT\n${sql.join(",\n")}\nFROM ${quoteIdent(table)} AS "T"`,
      },
    },
  };
  return {
    table,
    view_name: options.viewName,
    diagnostic_columns: diag.map((d) => `${d}__STATE`),
    payload: JSON.stringify(payload),
    next_steps: [
      `Create the view in the SAME Space as ${table} (only on explicit request): datasphere_cli_run ["objects","views","create","--space","<SPACE>","--input", <payload>].`,
      `Count rows: count_relational_entity {space_id: <SPACE>, asset_id: "${options.viewName}"}.`,
      diag.length ? `NULL vs empty string: query_relational_entity {asset_id: "${options.viewName}", apply: "groupby((${diag[0]}__STATE),aggregate($count as N))"}.` : "Rows: query_relational_entity with top/select.",
    ],
    note: "Local tables are not served by the consumption API even with @DataWarehouse.consumption.external (HTTP 403). A deployed SQL view exposed for consumption is the supported way to read them through this MCP.",
  };
}
