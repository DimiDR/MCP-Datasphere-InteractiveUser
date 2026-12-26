/**
 * Read-only data audit of a deployed Analytic Model or consumption view (`audit_model_data`).
 *
 * Design-time validators (validate_view, validate_analytic_model) check the definition; this module checks the DATA
 * the deployed object returns, to catch modelling bugs that only show up in numbers:
 * (a) AUDIT_SOURCE_TOTAL_MISMATCH      - measure totals of the object differ from its source (fact) view;
 * (b) AUDIT_DIMENSION_FANOUT           - the sum over the groups of one dimension differs from the overall total
 *                                        (double counting through a join/association fan-out, or lost rows);
 * (c) AUDIT_EMPTY_VS_NULL_SPLIT        - a dimension has both '' and NULL members (two blank rows in drilldowns,
 *                                        typical for UNIONs that fill a column with '' in one branch);
 * (d) AUDIT_ASSOCIATION_NULL_KEYS /    - association foreign keys that are NULL/'' or that have no matching member in
 *     AUDIT_ASSOCIATION_ORPHAN_KEYS      the target dimension (dimension attributes and texts stay empty);
 * (e) AUDIT_REPEATED_MEASURE_WARNING   - the same non-zero value repeats on many rows (a pre-aggregated helper value
 *                                        that inflates by factor N when summed).
 *
 * All tenant access goes through the injected AuditAdapter (read-only). Every check degrades into `skipped[]` on
 * HTTP 400/403/404, unreadable metadata or unsupported queries; the audit itself never throws for those.
 */

import { analyticModelSourceNames, parseOnCondition } from "./am-validate.js";

type Map = Record<string, unknown>;
const isMap = (v: unknown): v is Map => v !== null && typeof v === "object" && !Array.isArray(v);
const enumValue = (v: unknown): string | undefined => (isMap(v) && typeof v["#"] === "string" ? v["#"] : typeof v === "string" ? v : undefined);

// ── Adapter (dependency injection) ────────────────────────────────────────────

export type AuditEndpoint = "analytical" | "relational";
export type AuditTarget = { spaceId: string; name: string; endpoint: AuditEndpoint };
export type AuditScalar = string | number | boolean | null;
export type AuditRow = Record<string, unknown>;
export type AuditRows = { rows: AuditRow[]; truncated: boolean };

/** Structured filter: the adapter translates it to OData; tests evaluate it in memory. */
export type AuditFilter =
  | { kind: "raw"; expression: string }
  | { kind: "isNull"; column: string }
  | { kind: "isEmpty"; column: string }
  | { kind: "equals"; values: Record<string, AuditScalar> }
  | { kind: "and" | "or"; items: AuditFilter[] };

export type AuditDefinition = { objectType: string; payload: unknown };
export type AuditFieldInfo = { measures: string[]; dimensions: string[] };

/** Read-only tenant access used by the audit. Every method may throw; errors become skipped[] entries. */
export interface AuditAdapter {
  /** Read the design-time definition (CSN export), trying the object types in order. undefined = not found. */
  readDefinition(spaceId: string, technicalName: string, objectTypes: readonly string[]): Promise<AuditDefinition | undefined>;
  /** Measures/dimensions from the consumption $metadata (fallback when the CSN is not readable). */
  describeFields?(target: AuditTarget): Promise<AuditFieldInfo | undefined>;
  /** Sum of `measures` grouped by `groupBy` (empty = one total row). */
  aggregate(target: AuditTarget, request: { groupBy: string[]; measures: string[]; filter?: AuditFilter; top: number }): Promise<AuditRows>;
  /** Row-level records (relational only). */
  rows(target: AuditTarget, request: { columns: string[]; filter?: AuditFilter; top: number }): Promise<AuditRows>;
  /** Exact row count after the filter (relational only). */
  count(target: AuditTarget, filter?: AuditFilter): Promise<number | undefined>;
}

// ── Output ────────────────────────────────────────────────────────────────────

export type AuditSeverity = "error" | "warning" | "info";
export type AuditFinding = { severity: AuditSeverity; code: string; message: string; details: Record<string, unknown> };
export type AuditSkip = { check: string; target: string; reason: string };
export type MeasureTotal = { target: number | null; source: number | null; diff: number | null; diff_pct: number | null };
export type AuditObjectKind = "analytic-model" | "view" | "unknown";

export type ModelAuditResult = {
  status: "ok" | "warnings" | "errors";
  object: { space_id: string; technical_name: string; kind: AuditObjectKind };
  source: { technical_name: string; auto_detected: boolean } | null;
  summary: { errors: number; warnings: number; info: number; measures_checked: number; dimensions_checked: number; skipped: number };
  totals: Record<string, MeasureTotal>;
  findings: AuditFinding[];
  skipped: AuditSkip[];
  audited: { measures: string[]; dimensions: string[]; associations: string[]; measures_auto_detected: boolean; dimensions_auto_detected: boolean };
  note: string;
};

export type ModelAuditOptions = {
  spaceId: string;
  technicalName: string;
  sourceName?: string;
  measures?: string[];
  dimensions?: string[];
  filter?: string;
  maxDimensions?: number;
  tolerance?: number;
};

export const AUDIT_CODES = Object.freeze({
  sourceTotalMismatch: "AUDIT_SOURCE_TOTAL_MISMATCH",
  dimensionFanout: "AUDIT_DIMENSION_FANOUT",
  emptyVsNullSplit: "AUDIT_EMPTY_VS_NULL_SPLIT",
  associationNullKeys: "AUDIT_ASSOCIATION_NULL_KEYS",
  associationOrphanKeys: "AUDIT_ASSOCIATION_ORPHAN_KEYS",
  repeatedMeasure: "AUDIT_REPEATED_MEASURE_WARNING",
});

export const AUDIT_DEFAULTS = Object.freeze({ maxDimensions: 8, tolerance: 0.01 });
export const AUDIT_LIMITS = Object.freeze({
  maxDimensions: 25,
  maxMeasures: 20,
  maxAssociations: 10,
  /** Groups per dimension; a dimension with more members is not summed (incomplete). */
  maxGroups: 5000,
  /** Distinct foreign key values compared with the dimension master data. */
  maxDistinctKeys: 1000,
  /** Key tuples per dimension lookup request. */
  orphanChunk: 40,
  /** Row sample for the repeated-measure check. */
  sampleRows: 1000,
  /** Repeated-measure rule: at least this many rows with the same non-zero value ... */
  repeatMinRows: 4,
  /** ... that make up at least this share of the non-zero rows, or a distinct-value ratio at most repeatMaxDistinctRatio. */
  repeatMinShare: 0.5,
  repeatMaxDistinctRatio: 0.1,
});

const NUMERIC_TYPES = new Set([
  "cds.Decimal", "cds.DecimalFloat", "cds.Double", "cds.Integer", "cds.Integer64", "cds.Int16", "cds.Int32", "cds.Int64",
  "cds.UInt8", "cds.hana.SMALLINT", "cds.hana.TINYINT", "cds.hana.REAL", "cds.hana.SMALLDECIMAL",
]);
const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OBJECT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_\-]{0,99}$/;

// ── Helpers ───────────────────────────────────────────────────────────────────

/** HTTP status of an adapter error: `status`/`statusCode` property or "(403)" / "HTTP 403" in the message. */
export function httpStatusOf(error: unknown): number | undefined {
  if (isMap(error)) {
    for (const key of ["status", "statusCode"]) if (typeof error[key] === "number") return error[key] as number;
  }
  const message = error instanceof Error ? error.message : String(error);
  const m = /\((\d{3})\)/.exec(message) ?? /\b(?:HTTP|status)\s*:?\s*(\d{3})\b/i.exec(message);
  return m ? Number(m[1]) : undefined;
}

/** Short, data-free reason for skipped[] (the backend body is not echoed). */
export function skipReason(error: unknown): string {
  const status = httpStatusOf(error);
  const message = (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 200);
  switch (status) {
    case 400: return `HTTP 400: query not supported by this object (e.g. $apply, filter column or input parameters) - ${message}`;
    case 401: return "HTTP 401: not authenticated (login_interactive).";
    case 403: return "HTTP 403: not authorized or not exposed for consumption.";
    case 404: return "HTTP 404: not found or not exposed for consumption.";
    default: return status ? `HTTP ${status}: ${message}` : message;
  }
}

export function toNumber(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

const round = (n: number, digits = 6) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

function sumColumn(rows: AuditRow[], column: string): number | undefined {
  let total = 0;
  let seen = false;
  for (const r of rows) {
    const n = toNumber(r[column]);
    if (n !== undefined) { total += n; seen = true; }
  }
  return seen ? total : rows.length === 0 ? 0 : undefined;
}

function pct(diff: number, base: number): number | null {
  if (base === 0) return diff === 0 ? 0 : null;
  return round((diff / Math.abs(base)) * 100, 4);
}

const andFilter = (...items: (AuditFilter | undefined)[]): AuditFilter | undefined => {
  const list = items.filter((x): x is AuditFilter => !!x);
  return list.length === 0 ? undefined : list.length === 1 ? list[0] : { kind: "and", items: list };
};

// ── OData translation (used by the real adapter; exported for tests) ──────────

/** OData literal for a value read from a JSON response. */
export function odataLiteral(value: AuditScalar): string {
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return `'${value.replace(/'/g, "''")}'`;
}

/** Structured filter -> OData $filter expression. */
export function toODataFilter(filter: AuditFilter): string {
  switch (filter.kind) {
    case "raw": return filter.expression;
    case "isNull": return `${filter.column} eq null`;
    case "isEmpty": return `${filter.column} eq ''`;
    case "equals": {
      const parts = Object.entries(filter.values).map(([k, v]) => `${k} eq ${odataLiteral(v)}`);
      return parts.length > 1 ? `(${parts.join(" and ")})` : parts[0] ?? "true";
    }
    case "and":
    case "or": {
      const parts = filter.items.map((f) => (f.kind === "and" || f.kind === "or" || f.kind === "raw" ? `(${toODataFilter(f)})` : toODataFilter(f)));
      return parts.join(` ${filter.kind} `);
    }
  }
}

/** Relational $apply for a sum per group (or one total row): [filter(...)/]groupby((A,B),aggregate(M with sum as M)). */
export function relationalApply(groupBy: string[], measures: string[], filter?: AuditFilter): string {
  const aggregate = measures.length ? `aggregate(${measures.map((m) => `${m} with sum as ${m}`).join(",")})` : "";
  const core = groupBy.length
    ? `groupby((${groupBy.join(",")})${aggregate ? `,${aggregate}` : ""})`
    : aggregate;
  if (!core) throw new Error("relationalApply needs groupBy columns or measures.");
  return filter ? `filter(${toODataFilter(filter)})/${core}` : core;
}

// ── Definition analysis ───────────────────────────────────────────────────────

type MeasureSpec = { name: string; sourceColumn: string };
type AssociationSpec = { name: string; target: string; pairs: { local: string; remote: string }[] };

function mainDefinition(payload: unknown, name: string): Map | undefined {
  if (!isMap(payload) || !isMap(payload.definitions)) return undefined;
  const def = payload.definitions[name];
  if (isMap(def)) return def;
  const first = Object.values(payload.definitions).find(isMap);
  return first;
}

function businessLayerOf(payload: unknown, name: string): Map | undefined {
  if (!isMap(payload) || !isMap(payload.businessLayerDefinitions)) return undefined;
  const bl = payload.businessLayerDefinitions[name] ?? Object.values(payload.businessLayerDefinitions).find(isMap);
  return isMap(bl) ? bl : undefined;
}

function isAnalyticModel(def: AuditDefinition | undefined, name: string): boolean {
  if (!def) return false;
  if (def.objectType === "analytic-models") return true;
  const main = mainDefinition(def.payload, name);
  return !!main && enumValue(main["@DataWarehouse.editorType"]) === "DWCQueryModelEditor";
}

function elementsOf(def: Map | undefined): Map {
  return def && isMap(def.elements) ? def.elements : {};
}

/** Associations (target + FK column pairs) declared on a CSN entity. */
export function associationsOf(def: Map | undefined): AssociationSpec[] {
  const out: AssociationSpec[] = [];
  for (const [name, e] of Object.entries(elementsOf(def))) {
    if (!isMap(e) || e.type !== "cds.Association" || typeof e.target !== "string") continue;
    const pairs = parseOnCondition(e.on, name);
    if (pairs.length) out.push({ name, target: e.target, pairs });
  }
  return out;
}

function isMeasureElement(e: Map): boolean {
  const type = enumValue(e["@AnalyticsDetails.measureType"]);
  if (type) return true;
  const agg = enumValue(e["@Aggregation.default"]);
  return !!agg && agg.toUpperCase() === "SUM";
}

/** Base measures of an Analytic Model (fact source measures, not auxiliary) with their fact source column. */
function analyticModelMeasures(payload: unknown, name: string): MeasureSpec[] {
  const bl = businessLayerOf(payload, name);
  const out: MeasureSpec[] = [];
  if (bl && isMap(bl.measures)) {
    for (const [m, spec] of Object.entries(bl.measures)) {
      if (!isMap(spec) || spec.isAuxiliary === true) continue;
      const type = typeof spec.measureType === "string" ? spec.measureType : "";
      if (type && !/FactSourceMeasure$/.test(type)) continue;
      const mapping = isMap(spec.measureMapping) ? Object.values(spec.measureMapping).find(isMap) : undefined;
      const column = mapping && typeof mapping.key === "string" ? mapping.key : m;
      out.push({ name: m, sourceColumn: column });
    }
  }
  if (out.length) return out;
  const main = mainDefinition(payload, name);
  for (const [m, e] of Object.entries(elementsOf(main))) {
    if (isMap(e) && enumValue(e["@AnalyticsDetails.measureType"]) === "BASE") out.push({ name: m, sourceColumn: m });
  }
  return out;
}

/** Analytic Model attribute -> fact source column (only fact source attributes). */
function analyticModelAttributeColumns(payload: unknown, name: string): globalThis.Map<string, string> {
  const result = new globalThis.Map<string, string>();
  const bl = businessLayerOf(payload, name);
  if (!bl || !isMap(bl.attributes)) return result;
  for (const [attr, spec] of Object.entries(bl.attributes)) {
    if (!isMap(spec)) continue;
    const mapping = isMap(spec.attributeMapping) ? Object.values(spec.attributeMapping).find(isMap) : undefined;
    result.set(attr, mapping && typeof mapping.key === "string" ? mapping.key : attr);
  }
  return result;
}

/** Summable measures of a view: annotated measures (SUM), else numeric non-key, non-FK columns. */
function viewMeasures(def: Map | undefined): MeasureSpec[] {
  const elements = elementsOf(def);
  const fk = new Set(associationsOf(def).flatMap((a) => a.pairs.map((p) => p.local)));
  const annotated = Object.entries(elements).filter(([, e]) => isMap(e) && isMeasureElement(e)).map(([n]) => n);
  const nonSum = new Set(Object.entries(elements)
    .filter(([, e]) => isMap(e) && enumValue(e["@Aggregation.default"]) !== undefined && enumValue(e["@Aggregation.default"])!.toUpperCase() !== "SUM")
    .map(([n]) => n));
  const names = annotated.length
    ? annotated.filter((n) => !nonSum.has(n))
    : Object.entries(elements)
      .filter(([n, e]) => isMap(e) && e.key !== true && typeof e.type === "string" && NUMERIC_TYPES.has(e.type) && !fk.has(n) && !nonSum.has(n))
      .map(([n]) => n);
  return names.map((n) => ({ name: n, sourceColumn: n }));
}

/** Dimension candidates in priority order: association FK columns, keys, other string attributes. */
function dimensionCandidates(elements: Map, fkColumns: Set<string>, measures: Set<string>, keyColumns: Set<string>, rename?: globalThis.Map<string, string>): string[] {
  const names = Object.entries(elements)
    .filter(([n, e]) => isMap(e) && e.type !== "cds.Association" && e.type !== "cds.Composition" && !measures.has(n) && PLAIN_NAME.test(n) && !isMeasureElement(e))
    .map(([n]) => n);
  const column = (n: string) => rename?.get(n) ?? n;
  const rank = (n: string): number => {
    const e = elements[n] as Map;
    if (fkColumns.has(column(n))) return 0;
    if (e.key === true || keyColumns.has(column(n))) return 1;
    if (e.type === undefined || e.type === "cds.String") return 2;
    return 3;
  };
  return names.map((n, i) => ({ n, r: rank(n), i })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.n);
}

/** Source of a view: the single FROM entity, or the left-most entity of a join. Unions have no single source. */
function viewSourceName(def: Map | undefined): string | undefined {
  const query = def && isMap(def.query) ? def.query : undefined;
  if (!query || !isMap(query.SELECT)) return undefined;
  let from: unknown = query.SELECT.from;
  for (let depth = 0; depth < 8 && isMap(from); depth++) {
    if (Array.isArray(from.ref)) {
      const last = from.ref[from.ref.length - 1];
      return typeof last === "string" ? last : isMap(last) && typeof last.id === "string" ? last.id : undefined;
    }
    if (Array.isArray(from.args) && from.args.length) { from = from.args[0]; continue; }
    if (isMap(from.SELECT)) { from = from.SELECT.from; continue; }
    return undefined;
  }
  return undefined;
}

// ── Audit ─────────────────────────────────────────────────────────────────────

const VIEW_TYPES = ["views", "local-tables", "remote-tables"] as const;
const TARGET_TYPES = ["analytic-models", "views"] as const;

export async function auditModelData(adapter: AuditAdapter, options: ModelAuditOptions): Promise<ModelAuditResult> {
  const findings: AuditFinding[] = [];
  const skipped: AuditSkip[] = [];
  const add = (severity: AuditSeverity, code: string, message: string, details: Record<string, unknown>) => findings.push({ severity, code, message, details });
  const skip = (check: string, target: string, reason: string) => skipped.push({ check, target, reason });

  const spaceId = options.spaceId;
  const name = options.technicalName;
  const tolerance = Math.max(0, options.tolerance ?? AUDIT_DEFAULTS.tolerance);
  const maxDimensions = Math.min(AUDIT_LIMITS.maxDimensions, Math.max(1, Math.floor(options.maxDimensions ?? AUDIT_DEFAULTS.maxDimensions)));
  const userFilter: AuditFilter | undefined = options.filter?.trim() ? { kind: "raw", expression: options.filter.trim() } : undefined;

  // 1. Target definition and kind.
  let targetDef: AuditDefinition | undefined;
  try {
    targetDef = await adapter.readDefinition(spaceId, name, TARGET_TYPES);
    if (!targetDef) skip("metadata", name, "Definition not found as analytic model or view; measures/dimensions come from parameters or consumption $metadata.");
  } catch (e) {
    skip("metadata", name, `Definition not readable: ${skipReason(e)}`);
  }
  const am = isAnalyticModel(targetDef, name);
  let kind: AuditObjectKind = am ? "analytic-model" : targetDef ? "view" : "unknown";
  let targetEndpoint: AuditEndpoint = am ? "analytical" : "relational";
  let describedFields: AuditFieldInfo | undefined;
  if (!targetDef && adapter.describeFields) {
    // No CSN: an analytical $metadata means an Analytic Model (or analytical dataset), else use relational.
    describedFields = await adapter.describeFields({ spaceId, name, endpoint: "analytical" }).catch(() => undefined);
    if (describedFields && (describedFields.measures.length || describedFields.dimensions.length)) { targetEndpoint = "analytical"; kind = "analytic-model"; }
    else describedFields = await adapter.describeFields({ spaceId, name, endpoint: "relational" }).catch(() => undefined);
  }
  const target: AuditTarget = { spaceId, name, endpoint: targetEndpoint };
  const targetMain = targetDef ? mainDefinition(targetDef.payload, name) : undefined;

  // 2. Source.
  let sourceName = options.sourceName?.trim() || undefined;
  const sourceAuto = !sourceName;
  if (!sourceName && targetDef) {
    sourceName = am ? analyticModelSourceNames(targetDef.payload, name).facts[0] : viewSourceName(targetMain);
  }
  if (sourceName === name) sourceName = undefined;
  const sourceTarget: AuditTarget | undefined = sourceName ? { spaceId, name: sourceName, endpoint: "relational" } : undefined;
  let sourceDef: Map | undefined;
  if (sourceName) {
    if (!OBJECT_NAME.test(sourceName)) {
      skip("metadata", sourceName, "Source is not a plain technical name in this Space (shared/cross-space source); its definition was not read.");
    } else {
      try {
        const def = await adapter.readDefinition(spaceId, sourceName, VIEW_TYPES);
        sourceDef = def ? mainDefinition(def.payload, sourceName) : undefined;
        if (!def) skip("metadata", sourceName, "Source definition not found as view or table in this Space.");
      } catch (e) {
        skip("metadata", sourceName, `Source definition not readable: ${skipReason(e)}`);
      }
    }
  }

  // 3. Measures.
  let measureSpecs: MeasureSpec[];
  const measuresAuto = !options.measures?.length;
  const discovered = am && targetDef ? analyticModelMeasures(targetDef.payload, name) : viewMeasures(targetMain);
  if (!measuresAuto) {
    const mapping = new globalThis.Map(discovered.map((m) => [m.name, m.sourceColumn]));
    measureSpecs = options.measures!.map((m) => ({ name: m, sourceColumn: mapping.get(m) ?? m }));
  } else {
    measureSpecs = discovered;
    if (!measureSpecs.length) {
      const fields = describedFields ?? (adapter.describeFields ? await adapter.describeFields(target).catch(() => undefined) : undefined);
      describedFields = fields;
      measureSpecs = (fields?.measures ?? []).map((m) => ({ name: m, sourceColumn: m }));
    }
  }
  const invalidMeasures = measureSpecs.filter((m) => !PLAIN_NAME.test(m.name) || !PLAIN_NAME.test(m.sourceColumn));
  for (const m of invalidMeasures) skip("measures", m.name, "Not a plain column name; not audited.");
  measureSpecs = measureSpecs.filter((m) => !invalidMeasures.includes(m)).slice(0, AUDIT_LIMITS.maxMeasures);
  const measures = measureSpecs.map((m) => m.name);
  if (!measures.length) skip("measures", name, "No summable measures found (pass measures explicitly). Total, fan-out and repeated-measure checks were skipped.");

  // 4. Associations: on the view itself, or on the fact source of an Analytic Model.
  const hostIsTarget = !am && associationsOf(targetMain).length > 0;
  const assocHostDef = hostIsTarget ? targetMain : sourceDef;
  const assocHost: AuditTarget | undefined = hostIsTarget ? (targetEndpoint === "relational" ? target : undefined) : sourceTarget;
  const associations = associationsOf(assocHostDef).slice(0, AUDIT_LIMITS.maxAssociations);
  const fkColumns = new Set(associations.flatMap((a) => a.pairs.map((p) => p.local)));

  // 5. Dimensions.
  let dimensions: string[];
  const dimensionsAuto = !options.dimensions?.length;
  if (!dimensionsAuto) {
    dimensions = options.dimensions!.filter((d) => {
      if (PLAIN_NAME.test(d)) return true;
      skip("dimensions", d, "Not a plain column name; not audited.");
      return false;
    });
  } else if (targetMain) {
    const rename = am && targetDef ? analyticModelAttributeColumns(targetDef.payload, name) : undefined;
    const sourceKeys = new Set(Object.entries(elementsOf(sourceDef)).filter(([, e]) => isMap(e) && e.key === true).map(([n]) => n));
    dimensions = dimensionCandidates(elementsOf(targetMain), fkColumns, new Set(measures), sourceKeys, rename);
  } else {
    const fields = describedFields ?? (adapter.describeFields ? await adapter.describeFields(target).catch(() => undefined) : undefined);
    dimensions = (fields?.dimensions ?? []).filter((d) => PLAIN_NAME.test(d) && !measures.includes(d));
  }
  if (dimensions.length > maxDimensions) {
    skip("dimensions", dimensions.slice(maxDimensions).join(", "), `Not audited: max_dimensions=${maxDimensions}.`);
    dimensions = dimensions.slice(0, maxDimensions);
  }

  // (a) Totals and source reconciliation.
  const totals: Record<string, MeasureTotal> = {};
  for (const m of measures) totals[m] = { target: null, source: null, diff: null, diff_pct: null };
  let targetTotals: Record<string, number> | undefined;
  if (measures.length) {
    try {
      const res = await adapter.aggregate(target, { groupBy: [], measures, filter: userFilter, top: 1 });
      targetTotals = {};
      for (const m of measures) {
        const v = sumColumn(res.rows, m);
        if (v !== undefined) { targetTotals[m] = v; totals[m].target = round(v); }
      }
    } catch (e) {
      skip("totals", name, `Target totals not readable: ${skipReason(e)}`);
    }
  }
  if (!sourceTarget) {
    skip(AUDIT_CODES.sourceTotalMismatch, name, sourceAuto
      ? (targetDef ? "No single source found in the definition (union, missing fact source or shared source); pass source_name." : "Source unknown: definition not readable; pass source_name.")
      : "source_name equals the audited object.");
  } else if (measures.length && targetTotals) {
    try {
      const res = await adapter.aggregate(sourceTarget, { groupBy: [], measures: measureSpecs.map((m) => m.sourceColumn), filter: userFilter, top: 1 });
      for (const spec of measureSpecs) {
        const s = sumColumn(res.rows, spec.sourceColumn);
        const t = targetTotals[spec.name];
        if (s === undefined) { skip(AUDIT_CODES.sourceTotalMismatch, `${sourceTarget.name}.${spec.sourceColumn}`, "Column missing in the source result."); continue; }
        totals[spec.name].source = round(s);
        if (t === undefined) continue;
        const diff = t - s;
        totals[spec.name].diff = round(diff);
        totals[spec.name].diff_pct = pct(diff, s);
        if (Math.abs(diff) > tolerance) {
          add("error", AUDIT_CODES.sourceTotalMismatch,
            `Total of measure '${spec.name}' in '${name}' (${round(t)}) differs from source '${sourceTarget.name}'${spec.sourceColumn !== spec.name ? ` column '${spec.sourceColumn}'` : ""} (${round(s)}) by ${round(diff)}${totals[spec.name].diff_pct !== null ? ` (${totals[spec.name].diff_pct}%)` : ""}.`,
            { measure: spec.name, source_column: spec.sourceColumn, target: round(t), source: round(s), diff: round(diff), diff_pct: totals[spec.name].diff_pct, tolerance,
              hint: diff > 0 ? "Target is higher: a join/association fan-out or duplicated union branch multiplies rows." : "Target is lower: an inner join, filter or missing union branch drops rows." });
        }
      }
    } catch (e) {
      skip(AUDIT_CODES.sourceTotalMismatch, sourceTarget.name, `Source not readable via OData: ${skipReason(e)}${userFilter ? " (the filter may reference columns the source does not have)" : ""}`);
    }
  }

  // (b) Fan-out and (c) empty-vs-NULL per dimension (one grouped query each).
  for (const dim of dimensions) {
    let res: AuditRows;
    try {
      res = await adapter.aggregate(target, { groupBy: [dim], measures, filter: userFilter, top: AUDIT_LIMITS.maxGroups });
    } catch (e) {
      skip(AUDIT_CODES.dimensionFanout, `${name}.${dim}`, `Grouped query failed: ${skipReason(e)}`);
      continue;
    }
    const values = res.rows.map((r) => r[dim]);
    const nullRows = values.filter((v) => v === null || v === undefined).length;
    const emptyRows = values.filter((v) => v === "").length;
    if (nullRows > 0 && emptyRows > 0) {
      add("warning", AUDIT_CODES.emptyVsNullSplit,
        `Dimension '${dim}' of '${name}' has both empty-string ('') and NULL members: drilldowns show two separate blank rows.`,
        { dimension: dim, null_groups: nullRows, empty_groups: emptyRows,
          ...(measures.length ? { measure_values: Object.fromEntries(measures.map((m) => [m, {
            null: round(sumColumn(res.rows.filter((r) => r[dim] === null || r[dim] === undefined), m) ?? 0),
            empty: round(sumColumn(res.rows.filter((r) => r[dim] === ""), m) ?? 0),
          }])) } : {}),
          hint: "Typical for a UNION where one branch maps '' and another NULL (or a CSV upload storing ''). Normalize with COALESCE/NULLIF (e.g. NULLIF(col, '')) in the view." });
    }
    if (!measures.length || !targetTotals) continue;
    if (res.truncated || res.rows.length >= AUDIT_LIMITS.maxGroups) {
      skip(AUDIT_CODES.dimensionFanout, `${name}.${dim}`, `More than ${AUDIT_LIMITS.maxGroups} members; the group sum would be incomplete.`);
      continue;
    }
    for (const m of measures) {
      const total = targetTotals[m];
      const groups = sumColumn(res.rows, m);
      if (total === undefined || groups === undefined) continue;
      const diff = groups - total;
      if (Math.abs(diff) <= tolerance) continue;
      const factor = total !== 0 ? round(groups / total, 4) : null;
      const inflated = diff > 0;
      add(inflated ? "error" : "warning", AUDIT_CODES.dimensionFanout,
        inflated
          ? `Measure '${m}' grouped by '${dim}' sums to ${round(groups)}, but the total of '${name}' is ${round(total)} (+${round(diff)}${factor !== null ? `, factor ${factor}` : ""}): rows are double counted per '${dim}' member.`
          : `Measure '${m}' grouped by '${dim}' sums to ${round(groups)}, less than the total ${round(total)} (${round(diff)}): some rows do not appear under any '${dim}' member.`,
        { dimension: dim, measure: m, total: round(total), sum_of_groups: round(groups), diff: round(diff), diff_pct: pct(diff, total), factor, groups: res.rows.length, tolerance,
          hint: inflated
            ? "Check the association/join behind this dimension: the dimension view has duplicate keys or the join is not on the complete (compound) key."
            : "Check exception aggregation, non-cumulative measures or an inner join on this dimension that drops rows." });
    }
  }

  // (d) Association NULL keys and orphans.
  const associationNames = associations.map((a) => a.name);
  if (associations.length && !assocHost) {
    skip(AUDIT_CODES.associationNullKeys, associationNames.join(", "), "No row-level (relational) object to check the foreign keys on.");
  }
  if (assocHost) {
    let totalRows: number | undefined;
    try {
      totalRows = await adapter.count(assocHost, userFilter);
    } catch (e) {
      skip(AUDIT_CODES.associationNullKeys, assocHost.name, `Row count not readable: ${skipReason(e)}`);
    }
    if (totalRows !== undefined) {
      for (const assoc of associations) {
        for (const { local } of assoc.pairs) {
          let nulls: number | undefined;
          let empties: number | undefined;
          try {
            nulls = await adapter.count(assocHost, andFilter(userFilter, { kind: "isNull", column: local }));
          } catch (e) {
            skip(AUDIT_CODES.associationNullKeys, `${assocHost.name}.${local}`, skipReason(e));
            continue;
          }
          // '' is only valid for string columns; a 400 means the column is not a string - count NULL only.
          try { empties = await adapter.count(assocHost, andFilter(userFilter, { kind: "isEmpty", column: local })); } catch { empties = undefined; }
          const missing = (nulls ?? 0) + (empties ?? 0);
          if (missing > 0) {
            add("warning", AUDIT_CODES.associationNullKeys,
              `${missing} of ${totalRows} rows (${pct(missing, totalRows) ?? 0}%) of '${assocHost.name}' have an empty foreign key '${local}' for association '${assoc.name}' -> '${assoc.target}': dimension attributes and texts stay empty for them.`,
              { association: assoc.name, target: assoc.target, column: local, rows: totalRows, null_rows: nulls ?? 0, empty_rows: empties ?? null, pct: pct(missing, totalRows) });
          }
        }
      }
    }
    for (const assoc of associations) await checkOrphans(adapter, assocHost, assoc, userFilter, add, skip);
  }

  // (e) Repeated helper measures on row-level records.
  const rowObject: AuditTarget | undefined = targetEndpoint === "relational" && kind !== "unknown" ? target : sourceTarget ?? (targetEndpoint === "relational" ? target : undefined);
  if (measures.length) {
    if (!rowObject) {
      skip(AUDIT_CODES.repeatedMeasure, name, "No row-level (relational) object: Analytic Models return aggregated data only and the source is unknown.");
    } else {
      const columns = rowObject === target ? measures : measureSpecs.map((m) => m.sourceColumn);
      try {
        const res = await adapter.rows(rowObject, { columns, filter: userFilter, top: AUDIT_LIMITS.sampleRows });
        columns.forEach((col, i) => {
          const r = repeatedValue(res.rows, col);
          if (!r) return;
          add("warning", AUDIT_CODES.repeatedMeasure,
            `Measure '${measures[i]}'${col !== measures[i] ? ` (source column '${col}')` : ""}: the value ${r.value} repeats on ${r.count} of ${r.nonZero} non-zero sampled rows of '${rowObject.name}'. If it is a pre-aggregated (header/total) value, summing it inflates the result by a factor of up to ${r.count}.`,
            { measure: measures[i], column: col, object: rowObject.name, value: r.value, repeated_rows: r.count, non_zero_rows: r.nonZero, distinct_values: r.distinct,
              share: round(r.count / r.nonZero, 4), sampled_rows: res.rows.length,
              hint: "Use the value only once per document (e.g. on one item, or as a non-cumulative/MAX measure), or distribute it across rows." });
        });
      } catch (e) {
        skip(AUDIT_CODES.repeatedMeasure, rowObject.name, `Row sample not readable: ${skipReason(e)}`);
      }
    }
  }

  const count = (s: AuditSeverity) => findings.filter((f) => f.severity === s).length;
  const errors = count("error");
  const warnings = count("warning");
  return {
    status: errors ? "errors" : warnings ? "warnings" : "ok",
    object: { space_id: spaceId, technical_name: name, kind },
    source: sourceName ? { technical_name: sourceName, auto_detected: sourceAuto } : null,
    summary: { errors, warnings, info: count("info"), measures_checked: measures.length, dimensions_checked: dimensions.length, skipped: skipped.length },
    totals,
    findings,
    skipped,
    audited: { measures, dimensions, associations: associationNames, measures_auto_detected: measuresAuto, dimensions_auto_detected: dimensionsAuto },
    note: "Read-only data audit through the consumption APIs with the current user's authorizations (data access controls apply). " +
      `Totals are compared with an absolute tolerance of ${tolerance}. Checks that could not run are listed in skipped[] with the reason.`,
  };
}

/** Most frequent non-zero value of a column if it looks like a repeated (pre-aggregated) helper value. */
export function repeatedValue(rows: AuditRow[], column: string): { value: number; count: number; nonZero: number; distinct: number } | undefined {
  const counts = new globalThis.Map<number, number>();
  let nonZero = 0;
  for (const r of rows) {
    const n = toNumber(r[column]);
    if (n === undefined || n === 0) continue;
    nonZero++;
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  if (nonZero < AUDIT_LIMITS.repeatMinRows) return undefined;
  let value = 0;
  let count = 0;
  for (const [v, c] of counts) if (c > count) { value = v; count = c; }
  // +-1 is a counter measure (one per row), not a pre-aggregated value.
  if (count < AUDIT_LIMITS.repeatMinRows || Math.abs(value) === 1) return undefined;
  const share = count / nonZero;
  const distinctRatio = counts.size / nonZero;
  if (share < AUDIT_LIMITS.repeatMinShare && distinctRatio > AUDIT_LIMITS.repeatMaxDistinctRatio) return undefined;
  return { value, count, nonZero, distinct: counts.size };
}

async function checkOrphans(
  adapter: AuditAdapter, host: AuditTarget, assoc: AssociationSpec, userFilter: AuditFilter | undefined,
  add: (severity: AuditSeverity, code: string, message: string, details: Record<string, unknown>) => void,
  skip: (check: string, target: string, reason: string) => void,
): Promise<void> {
  const code = AUDIT_CODES.associationOrphanKeys;
  if (!OBJECT_NAME.test(assoc.target)) {
    skip(code, assoc.target, "Target is not a plain technical name in this Space (shared/cross-space or generated time dimension); master data not checked.");
    return;
  }
  const locals = assoc.pairs.map((p) => p.local);
  let distinct: AuditRows;
  try {
    distinct = await adapter.aggregate(host, { groupBy: locals, measures: [], filter: userFilter, top: AUDIT_LIMITS.maxDistinctKeys });
  } catch (e) {
    skip(code, `${host.name} (${locals.join(", ")})`, `Distinct foreign keys not readable: ${skipReason(e)}`);
    return;
  }
  const tuples = distinct.rows
    .map((r) => assoc.pairs.map((p) => r[p.local]))
    .filter((t) => t.every((v) => v !== null && v !== undefined && v !== "" && (typeof v === "string" || typeof v === "number" || typeof v === "boolean"))) as (string | number | boolean)[][];
  if (!tuples.length) return;
  const dim: AuditTarget = { spaceId: host.spaceId, name: assoc.target, endpoint: "relational" };
  const remotes = assoc.pairs.map((p) => p.remote);
  const keyOf = (values: unknown[]) => JSON.stringify(values.map((v) => String(v)));
  const found = new Set<string>();
  try {
    for (let i = 0; i < tuples.length; i += AUDIT_LIMITS.orphanChunk) {
      const chunk = tuples.slice(i, i + AUDIT_LIMITS.orphanChunk);
      const filter: AuditFilter = { kind: "or", items: chunk.map((t) => ({ kind: "equals", values: Object.fromEntries(remotes.map((r, j) => [r, t[j]])) })) };
      const res = await adapter.rows(dim, { columns: remotes, filter, top: AUDIT_LIMITS.orphanChunk * 50 });
      for (const row of res.rows) found.add(keyOf(remotes.map((r) => row[r])));
    }
  } catch (e) {
    skip(code, assoc.target, `Dimension master data not readable via OData: ${skipReason(e)}`);
    return;
  }
  const orphans = tuples.filter((t) => !found.has(keyOf(t)));
  if (!orphans.length) return;
  const sample = orphans.slice(0, 20).map((t) => (t.length === 1 ? t[0] : Object.fromEntries(locals.map((l, j) => [l, t[j]]))));
  add("warning", code,
    `${orphans.length} of ${tuples.length} distinct foreign key value(s) of association '${assoc.name}' in '${host.name}' have no member in dimension '${assoc.target}'${distinct.truncated || distinct.rows.length >= AUDIT_LIMITS.maxDistinctKeys ? ` (first ${AUDIT_LIMITS.maxDistinctKeys} distinct values checked)` : ""}: their dimension attributes and texts stay empty.`,
    { association: assoc.name, target: assoc.target, columns: locals, target_keys: remotes, orphan_values: orphans.length, distinct_values: tuples.length, sample,
      partial: distinct.truncated || distinct.rows.length >= AUDIT_LIMITS.maxDistinctKeys,
      hint: "Load the missing master data, or check key formatting (leading zeros, case, trailing blanks) and the compound key mapping of the association." });
}
