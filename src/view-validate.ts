/**
 * Local design-time checks of view payloads (CLI `objects views create/update`, `update_object`, `validate_view`).
 *
 * The SAP CLI deploys views that later show warnings or wrong results in the Data Builder. This module checks
 * rules documented in cli-knowledge/csn-structure/E-object-definition-formats.md (E.2.3, E.2.3a, E.2.3b) as a pure
 * function with the same finding format as am-validate.ts:
 * - Graphical View uiModel geometry: connector lines (AssociationSymbol) that start away from their source node or
 *   are only a few pixels long ("stub connector lines", typical when a generator always adds x + 160);
 * - dimension views with a compound key: @ObjectModel.representativeKey and @DataWarehouse.compoundKeySequence in
 *   the CSN and on the Output node of the uiModel;
 * - association foreign key columns that a union branch / projection sets to a NULL constant.
 * Findings are warnings or info. With DSP_VIEW_VALIDATION=strict the definite bugs in STRICT_BLOCKING_CODES block
 * the write before anything is sent (shared by datasphere_cli_run and update_object); all other findings never block.
 * Malformed input never throws.
 */

import { parseOnCondition, type Finding, type Severity } from "./am-validate.js";

type Map = Record<string, unknown>;
const isMap = (v: unknown): v is Map => v !== null && typeof v === "object" && !Array.isArray(v);
const enumValue = (v: unknown): string | undefined => (isMap(v) && typeof v["#"] === "string" ? v["#"] : typeof v === "string" ? v : undefined);
const refValue = (v: unknown): string | undefined => (isMap(v) && typeof v["="] === "string" ? v["="] : typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** Approximate rendered widths of Data Builder symbols (px) when the symbol has no explicit width. */
export const SYMBOL_WIDTHS: Record<string, number> = {
  EntitySymbol: 160,
  OutputSymbol: 140,
  FilterSymbol: 48,
  CalculatedSymbol: 48,
  RenameSymbol: 48,
  JoinSymbol: 48,
  UnionSymbol: 48,
  AggregationSymbol: 48,
};
/** Allowed distance between a connector start and the right edge of its source symbol (px). */
export const CONNECTOR_START_TOLERANCE = 40;
/** Connector lines shorter than this (px) are reported as stubs. */
export const CONNECTOR_MIN_LENGTH = 20;
const MAX_CONNECTOR_FINDINGS = 15;

export type ViewValidation = {
  view: string | null;
  views_checked: string[];
  warning_count: number;
  errors: Finding[];
  warnings: Finding[];
  info: Finding[];
  note: string;
};

type Point = { x: number; y: number };

/** Parse AssociationSymbol points: "x1,y1 x2,y2", [{x,y}], [[x,y]] or a JSON string of these. Never throws. */
export function parseConnectorPoints(points: unknown): Point[] {
  if (typeof points === "string") {
    const s = points.trim();
    if (s.startsWith("[")) {
      try { return parseConnectorPoints(JSON.parse(s)); } catch { return []; }
    }
    const out: Point[] = [];
    for (const pair of s.split(/\s+/)) {
      const [x, y] = pair.split(",").map((p) => num(p));
      if (x !== undefined && y !== undefined) out.push({ x, y });
    }
    return out;
  }
  if (Array.isArray(points)) {
    const out: Point[] = [];
    for (const p of points) {
      const x = isMap(p) ? num(p.x) : Array.isArray(p) ? num(p[0]) : undefined;
      const y = isMap(p) ? num(p.y) : Array.isArray(p) ? num(p[1]) : undefined;
      if (x !== undefined && y !== undefined) out.push({ x, y });
    }
    return out;
  }
  return [];
}

/** uiModel (object or JSON string) -> map of id -> object ("contents"). Undefined when it cannot be read. */
export function uiModelContents(uiModel: unknown): Map | undefined {
  let model = uiModel;
  if (typeof model === "string") {
    if (!model.trim()) return undefined;
    try { model = JSON.parse(model); } catch { return undefined; }
  }
  if (!isMap(model)) return undefined;
  if (isMap(model.contents)) return model.contents;
  return model;
}

const shortClass = (o: unknown): string => (isMap(o) && typeof o.classDefinition === "string" ? o.classDefinition.split(".").pop() ?? "" : "");

function isDimensionView(def: Map, output: Map | undefined): boolean {
  if (enumValue(def["@ObjectModel.modelingPattern"]) === "ANALYTICAL_DIMENSION") return true;
  if (enumValue(def["@Analytics.dataCategory"]) === "DIMENSION") return true;
  for (const v of [def.semanticUsage, def["@DataWarehouse.semanticUsage"], output?.semanticUsage, output?.dataCategory]) {
    const s = enumValue(v);
    if (s && /^dimension$/i.test(s)) return true;
  }
  return false;
}

function keyElements(def: Map): string[] {
  const elements = isMap(def.elements) ? def.elements : {};
  return Object.entries(elements)
    .filter(([, e]) => isMap(e) && e.key === true && e.type !== "cds.Association" && e.type !== "cds.Composition")
    .map(([name]) => name);
}

/** uiModel values may be element ids, names, {"=": name} or {name}; resolve them to element names. */
function resolveName(v: unknown, contents: Map): string | undefined {
  const raw = refValue(v) ?? (isMap(v) && typeof v.name === "string" ? v.name : undefined);
  if (raw === undefined) return undefined;
  const target = contents[raw];
  return isMap(target) && typeof target.name === "string" ? target.name : raw;
}

function resolveSequence(v: unknown, contents: Map): string[] | undefined {
  let value = v;
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return undefined;
    if (s.startsWith("[")) { try { value = JSON.parse(s); } catch { return undefined; } }
    else value = s.split(/[\s,;]+/).filter(Boolean);
  }
  if (isMap(value)) {
    // Observed export shape: { "<element-id>": { "name": "<Key>" }, ... } - resolve the id via contents, else the value.
    return Object.entries(value)
      .map(([id, x]) => (isMap(contents[id]) && typeof (contents[id] as Map).name === "string" ? (contents[id] as Map).name as string : resolveName(x, contents) ?? resolveName(id, contents)))
      .filter((x): x is string => !!x);
  }
  if (!Array.isArray(value)) return undefined;
  return value.map((x) => resolveName(x, contents)).filter((x): x is string => !!x);
}

function sequenceOf(def: Map): string[] | undefined {
  const raw = def["@DataWarehouse.compoundKeySequence"];
  if (!Array.isArray(raw)) return undefined;
  return raw.map((x) => refValue(x)).filter((x): x is string => !!x);
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function isNullConstant(col: unknown): boolean {
  if (!isMap(col)) return false;
  if ("val" in col && col.val === null) return true;
  if (Array.isArray(col.xpr) && col.xpr.length === 1) return isNullConstant(col.xpr[0]) || col.xpr[0] === "null";
  if (typeof col.func === "string" && /^(cast|to_[a-z]+)$/i.test(col.func) && Array.isArray(col.args) && col.args.length >= 1) return isNullConstant(col.args[0]);
  return false;
}

type Branch = { select: Map; path: string; branch: number | null };

/** All SELECT blocks of a query: plain SELECT, SET (union) args and nested sub-selects in from. */
function selectBlocks(query: unknown, path: string, branch: number | null, out: Branch[], depth = 0): void {
  if (!isMap(query) || depth > 8) return;
  if (isMap(query.SELECT)) {
    out.push({ select: query.SELECT, path: `${path}/SELECT`, branch });
    const from = query.SELECT.from;
    if (isMap(from)) selectBlocks(from, `${path}/SELECT/from`, branch, out, depth + 1);
  }
  if (isMap(query.SET) && Array.isArray(query.SET.args)) {
    query.SET.args.forEach((arg, i) => selectBlocks(arg, `${path}/SET/args/${i}`, branch ?? i, out, depth + 1));
  }
}

function columnName(col: unknown, index: number, positional: string[] | undefined): string | undefined {
  if (!isMap(col)) return typeof col === "string" ? col : undefined;
  if (typeof col.as === "string") return col.as;
  if (Array.isArray(col.ref) && typeof col.ref[col.ref.length - 1] === "string") return col.ref[col.ref.length - 1] as string;
  return positional?.[index];
}

/**
 * Unwraps result envelopes that wrap a view export: an MCP read result ({..., "object": {definitions, ...}}, object
 * also as JSON string) and a CLI result ({..., "stdout": "<JSON export>"}). At most three levels; anything else is
 * returned unchanged. `via` names the unwrapped path (undefined when nothing was unwrapped).
 */
export function unwrapEnvelope(payload: unknown): { payload: unknown; via?: string } {
  const parse = (v: unknown): unknown => {
    if (typeof v !== "string") return v;
    try { return JSON.parse(v.replace(/^\uFEFF/, "")); } catch { return undefined; }
  };
  let current = payload;
  const path: string[] = [];
  for (let depth = 0; depth < 3 && isMap(current) && current.definitions === undefined; depth++) {
    const key = current.object !== undefined ? "object" : typeof current.stdout === "string" ? "stdout" : undefined;
    if (!key) break;
    const next = parse(current[key]);
    if (!isMap(next)) break;
    path.push(key);
    current = next;
  }
  return path.length && isMap(current) && isMap(current.definitions) ? { payload: current, via: path.join(".") } : { payload };
}

export function validateView(payload: unknown, options: { name?: string } = {}): ViewValidation {
  const findings: Finding[] = [];
  const add = (severity: Severity, code: string, path: string, message: string, fix?: string) =>
    findings.push({ severity, code, path, message, ...(fix ? { fix } : {}) });
  const checked: string[] = [];
  let main: string | undefined;
  const finish = (): ViewValidation => {
    const errors = findings.filter((f) => f.severity === "error");
    const warnings = findings.filter((f) => f.severity === "warning");
    return {
      view: main ?? null,
      views_checked: checked,
      warning_count: warnings.length,
      errors,
      warnings,
      info: findings.filter((f) => f.severity === "info"),
      note: "Local check of the view rules documented in cli-knowledge E.2.3/E.2.3a/E.2.3b (uiModel connector geometry, compound/representative keys of dimensions, NULL constants in association key columns). Findings are warnings: they block a write only with DSP_VIEW_VALIDATION=strict (codes in STRICT_BLOCKING_CODES). It is not SAP's validator.",
    };
  };
  try {
    const unwrapped = unwrapEnvelope(payload);
    if (unwrapped.via) {
      add("info", "VIEW_PAYLOAD_UNWRAPPED", "/", `The payload was a result envelope; the view export was taken from ${unwrapped.via}.`);
      payload = unwrapped.payload;
    }
    if (!isMap(payload) || !isMap(payload.definitions)) {
      add("warning", "VIEW_PAYLOAD", "/definitions", "Payload has no definitions section; nothing was checked.", "Pass the complete JSON export (definitions + editorSettings), not the CLI result envelope.");
      return finish();
    }
    const defs = payload.definitions;
    const settings = isMap(payload.editorSettings) ? payload.editorSettings : {};
    main = options.name && isMap(defs[options.name]) ? options.name : Object.keys(defs).find((n) => isMap(defs[n]));
    for (const [name, rawDef] of Object.entries(defs)) {
      if (!isMap(rawDef) || (rawDef.kind !== undefined && rawDef.kind !== "entity")) continue;
      checked.push(name);
      const base = `/definitions/${name}`;
      const contents = isMap(settings[name]) ? uiModelContents((settings[name] as Map).uiModel) : undefined;
      const uiPath = `/editorSettings/${name}/uiModel`;
      if (isMap(settings[name]) && (settings[name] as Map).uiModel !== undefined && (settings[name] as Map).uiModel !== "" && !contents) {
        add("warning", "VIEW_UI_MODEL_UNREADABLE", uiPath, `editorSettings.${name}.uiModel is not valid JSON (or not an object); the Graphical View Builder may not open the canvas.`, "Clone a complete uiModel from `objects views read` of a UI-built view (E.2.3a).");
      }
      if (contents) checkConnectors(name, contents, uiPath, add);
      checkCompoundKey(name, rawDef, base, contents, uiPath, add);
      checkNullAssociationKeys(name, rawDef, base, add);
      if (contents && isMap(rawDef.elements) && Object.values(rawDef.elements).some((e) => isMap(e) && e.type === "cds.Association")) {
        add("info", "VIEW_UI_ASSOCIATIONS_NOT_DRAWN", uiPath, `View '${name}' has associations. The Data Builder does not draw boxes or lines for Graphical View associations on the canvas; they appear as the up-right arrow badge with a count at the Output node and in the Properties panel. Missing association boxes are not an error.`);
      }
    }
  } catch (e) {
    add("warning", "VIEW_CHECK_FAILED", "/", `View check stopped on unexpected input: ${e instanceof Error ? e.message : String(e)}`);
  }
  return finish();
}

type Add = (severity: Severity, code: string, path: string, message: string, fix?: string) => void;

function checkConnectors(view: string, contents: Map, uiPath: string, add: Add): void {
  let reported = 0;
  let suppressed = 0;
  for (const [id, sym] of Object.entries(contents)) {
    if (shortClass(sym) !== "AssociationSymbol" || !isMap(sym)) continue;
    const points = parseConnectorPoints(sym.points);
    if (points.length < 2) continue;
    const source = typeof sym.sourceSymbol === "string" ? contents[sym.sourceSymbol] : undefined;
    const target = typeof sym.targetSymbol === "string" ? contents[sym.targetSymbol] : undefined;
    const sourceClass = shortClass(source);
    const label = (o: unknown, cls: string) => `${cls || "symbol"}${isMap(o) && typeof o.name === "string" ? ` '${o.name}'` : ""}`;
    const problems: { code: string; message: string; fix: string }[] = [];
    if (isMap(source)) {
      const x = num(source.x);
      const width = num(source.width) ?? SYMBOL_WIDTHS[sourceClass];
      if (x !== undefined && width !== undefined) {
        const right = x + width;
        const dx = points[0].x - right;
        if (Math.abs(dx) > CONNECTOR_START_TOLERANCE) {
          problems.push({
            code: "VIEW_UI_CONNECTOR_OFFSET",
            message: `Connector ${id} of view '${view}' starts at x=${round(points[0].x)}, ${round(Math.abs(dx))} px ${dx > 0 ? "right" : "left"} of the right edge (x=${round(right)}) of its source ${label(source, sourceClass)} (width ~${round(width)} px). The canvas shows a cut-off/stub connector line.`,
            fix: `Start the line at the source's right edge: x + width (EntitySymbol ~160 px, OutputSymbol ~140 px, operator symbols such as Join/Union/Projection(Rename)/Filter/Calculated/Aggregation ~48 px). Generators that always add x + 160 produce this for operator nodes.`,
          });
        }
      }
    }
    let length = 0;
    for (let i = 1; i < points.length; i++) length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    if (length < CONNECTOR_MIN_LENGTH) {
      problems.push({
        code: "VIEW_UI_CONNECTOR_STUB",
        message: `Connector ${id} of view '${view}' (${label(source, sourceClass)} -> ${label(target, shortClass(target))}) is only ${round(length)} px long; it is drawn as a stub instead of a line to the target node.`,
        fix: "End the line at the target's left edge (target x) and start it at the source's right edge (source x + width); keep nodes at least ~50 px apart.",
      });
    }
    for (const p of problems) {
      if (reported >= MAX_CONNECTOR_FINDINGS) { suppressed++; continue; }
      add("warning", p.code, `${uiPath}/contents/${id}/points`, p.message, p.fix);
      reported++;
    }
  }
  if (suppressed) add("warning", "VIEW_UI_CONNECTOR_OFFSET", uiPath, `${suppressed} further connector line problem(s) in view '${view}' not listed.`);
}

const round = (n: number) => Math.round(n * 10) / 10;

function checkCompoundKey(view: string, def: Map, base: string, contents: Map | undefined, uiPath: string, add: Add): void {
  const output = contents
    ? (Object.values(contents).find((o) => shortClass(o) === "Output" && isMap(o) && o.name === view) ?? Object.values(contents).find((o) => shortClass(o) === "Output")) as Map | undefined
    : undefined;
  if (!isDimensionView(def, output)) return;
  const keys = keyElements(def);
  if (keys.length < 2) return;
  const rep = refValue(def["@ObjectModel.representativeKey"]);
  const seq = sequenceOf(def);
  const textNote = "Without it Analytic Models cannot use the dimension cleanly with its text association, and the Data Builder shows a design-time warning at the Output node.";
  if (!rep) {
    add("warning", "VIEW_DIMENSION_REPRESENTATIVE_KEY_MISSING", `${base}/@ObjectModel.representativeKey`,
      `Dimension view '${view}' has a compound key (${keys.join(", ")}) but no @ObjectModel.representativeKey. ${textNote}`,
      `Add "@ObjectModel.representativeKey": {"=": "${keys[keys.length - 1]}"} (the key that identifies the member within the other keys) and set the same Representative Key on the Output node.`);
  } else if (!keys.includes(rep)) {
    add("warning", "VIEW_DIMENSION_REPRESENTATIVE_KEY_INVALID", `${base}/@ObjectModel.representativeKey`, `Representative key '${rep}' of dimension view '${view}' is not a key element (${keys.join(", ")}).`);
  }
  const seqFix = `Add "@DataWarehouse.compoundKeySequence": [${keys.map((k) => `{"=": "${k}"}`).join(", ")}] (all key columns, representative key last) and the same sequence on the Output node.`;
  if (!seq) {
    add("warning", "VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_MISSING", `${base}/@DataWarehouse.compoundKeySequence`,
      `Dimension view '${view}' has a compound key (${keys.join(", ")}) but no @DataWarehouse.compoundKeySequence. The Data Builder expects the key order for compound keys and shows a design-time warning at the Output node.`, seqFix);
  } else if (seq.length !== keys.length || !keys.every((k) => seq.includes(k))) {
    add("warning", "VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_INVALID", `${base}/@DataWarehouse.compoundKeySequence`,
      `@DataWarehouse.compoundKeySequence of '${view}' (${seq.join(", ")}) does not list exactly the key columns (${keys.join(", ")}).`, seqFix);
  } else if (rep && seq[seq.length - 1] !== rep) {
    add("warning", "VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_INVALID", `${base}/@DataWarehouse.compoundKeySequence`,
      `The representative key '${rep}' of '${view}' should be the last entry of @DataWarehouse.compoundKeySequence (${seq.join(", ")}).`, seqFix);
  }
  if (!contents || !output) return;
  const uiRep = resolveName(output.representativeKey, contents);
  const uiSeq = resolveSequence(output.compoundKeySequence, contents);
  if (rep && uiRep !== rep) {
    add("warning", "VIEW_UI_REPRESENTATIVE_KEY_MISMATCH", `${uiPath}/Output/representativeKey`,
      `The Output node of '${view}' in the uiModel has representativeKey ${uiRep ? `'${uiRep}'` : "unset"}, the CSN has '${rep}'. Saving from the Data Builder may drop or change the representative key.`,
      `Set representativeKey on the Output node of the uiModel to '${rep}' (or to the id of that element), like a UI-built dimension.`);
  }
  // The Data Builder stores only the non-representative keys (in order) in the Output node's compoundKeySequence and
  // the representative key separately in representativeKey; some exports list the full sequence. Both are consistent.
  const uiSeqOk = !!uiSeq && (sameList(uiSeq, seq ?? []) || (!!rep && sameList(uiSeq, (seq ?? []).filter((k) => k !== rep))));
  if (seq && !uiSeqOk) {
    add("warning", "VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH", `${uiPath}/Output/compoundKeySequence`,
      `The Output node of '${view}' in the uiModel has compoundKeySequence ${uiSeq?.length ? `(${uiSeq.join(", ")})` : "unset"}, the CSN has (${seq.join(", ")}).`,
      `Keep compoundKeySequence on the Output node consistent with @DataWarehouse.compoundKeySequence: like a UI-built dimension, list the non-representative keys in CSN order (${seq.filter((k) => k !== rep).join(", ")}) as { "<element id>": { "name": "<key>" } } and keep the representative key in representativeKey.`);
  }
}

function checkNullAssociationKeys(view: string, def: Map, base: string, add: Add): void {
  const elements = isMap(def.elements) ? def.elements : {};
  /** FK column -> associations using it */
  const fk = new globalThis.Map<string, string[]>();
  for (const [name, e] of Object.entries(elements)) {
    if (!isMap(e) || e.type !== "cds.Association") continue;
    for (const p of parseOnCondition(e.on, name)) fk.set(p.local, [...(fk.get(p.local) ?? []), name]);
  }
  if (!fk.size) return;
  const blocks: Branch[] = [];
  selectBlocks(def.query, `${base}/query`, null, blocks);
  const positional = Object.entries(elements).filter(([, e]) => !isMap(e) || e.type !== "cds.Association").map(([n]) => n);
  const seen = new Set<string>();
  for (const b of blocks) {
    const columns = Array.isArray(b.select.columns) ? b.select.columns : [];
    const usable = columns.length === positional.length ? positional : undefined;
    columns.forEach((col, i) => {
      if (!isNullConstant(col)) return;
      const name = columnName(col, i, usable);
      if (!name || !fk.has(name)) return;
      const id = `${b.path}\u0000${name}`;
      if (seen.has(id)) return;
      seen.add(id);
      const assocs = fk.get(name)!.join(", ");
      const where = b.branch !== null ? `union branch ${b.branch + 1}` : "the projection";
      add("warning", "VIEW_ASSOCIATION_KEY_NULL_CONSTANT", `${b.path}/columns/${i}`,
        `Column '${name}' of view '${view}' is a foreign key of association ${assocs} but ${where} sets it to the constant NULL. The association finds no match for ${b.branch !== null ? "the rows of this branch" : "any row"} (dimension attributes and texts stay empty).`,
        `Map a real column (or a constant key value that exists in the target) to '${name}' in ${where}, or remove the association if this branch has no dimension reference.`);
    });
  }
}

/** Format findings as warning lines for CLI results (errors and warnings only). */
export function viewFindingLines(result: ViewValidation, limit = 20): string[] {
  return [...result.errors, ...result.warnings].slice(0, limit).map((f) => `View validation ${f.severity} [${f.code}] ${f.path}: ${f.message}${f.fix ? ` Fix: ${f.fix}` : ""}`);
}

// ── DSP_VIEW_VALIDATION=warn|strict|off ───────────────────────────────────

export type ViewValidationMode = "warn" | "strict" | "off";

/**
 * DSP_VIEW_VALIDATION: warn (default) | strict | off. warn attaches findings as warnings; strict additionally blocks
 * create/update before anything is sent when a STRICT_BLOCKING_CODES finding is present; off skips the checks.
 * Unknown values mean warn (never block by accident).
 */
export function viewValidationMode(env: NodeJS.ProcessEnv = process.env): ViewValidationMode {
  const raw = env.DSP_VIEW_VALIDATION?.trim().toLowerCase();
  return raw === "off" ? "off" : raw === "strict" ? "strict" : "warn";
}

/**
 * Finding codes that are definite view/layout bugs and block a write in strict mode. Everything else
 * (e.g. VIEW_UI_ASSOCIATIONS_NOT_DRAWN, VIEW_UI_REPRESENTATIVE_KEY_MISMATCH, VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH,
 * VIEW_PAYLOAD) stays a non-blocking warning/info even in strict mode.
 */
export const STRICT_BLOCKING_CODES: ReadonlySet<string> = new Set([
  "VIEW_UI_CONNECTOR_OFFSET",
  "VIEW_UI_CONNECTOR_STUB",
  "VIEW_UI_MODEL_UNREADABLE",
  "VIEW_DIMENSION_REPRESENTATIVE_KEY_MISSING",
  "VIEW_DIMENSION_REPRESENTATIVE_KEY_INVALID",
  "VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_MISSING",
  "VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_INVALID",
  "VIEW_ASSOCIATION_KEY_NULL_CONSTANT",
]);

/** Errors and warnings of a validation whose code blocks in strict mode. */
export function strictBlockingFindings(result: ViewValidation): Finding[] {
  return [...result.errors, ...result.warnings].filter((f) => STRICT_BLOCKING_CODES.has(f.code));
}

/** Error message for a write blocked by DSP_VIEW_VALIDATION=strict: codes, paths, fixes and the override. */
export function formatStrictBlockError(result: ViewValidation, blocking: Finding[] = strictBlockingFindings(result), limit = 20): string {
  const codes = [...new Set(blocking.map((f) => f.code))];
  const lines = blocking.slice(0, limit).map((f) => `- [${f.code}] ${f.path}: ${f.message}${f.fix ? ` Fix: ${f.fix}` : ""}`);
  const more = blocking.length > limit ? [`- ... ${blocking.length - limit} more blocking finding(s).`] : [];
  return [
    `Safeguard: view validation failed (DSP_VIEW_VALIDATION=strict) for ${result.view ? `view '${result.view}'` : "the view payload"}; nothing was sent to SAP Datasphere.`,
    `Blocking codes: ${codes.join(", ")}.`,
    ...lines,
    ...more,
    "Fix the payload (see Fix above; run validate_view for the full report) and retry. An operator can set DSP_VIEW_VALIDATION=warn to send it with warnings only.",
  ].join("\n");
}
