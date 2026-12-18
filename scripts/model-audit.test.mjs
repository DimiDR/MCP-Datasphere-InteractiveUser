import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Offline only: every tenant access goes through an in-memory AuditAdapter (or a mocked fetch for the real adapter).
Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_CLIENT_SECRET: "test",
  DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
  DSP_ACCESS_TOKEN: "", DSP_REFRESH_TOKEN: "", DSP_TOKEN_FILE: "none",
  DSP_ALLOW_READ: "true", DSP_ALLOW_WRITE: "false", DSP_ALLOW_DELETE: "false",
  DSP_ALLOWED_WRITE_SPACES: "", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "", DSP_ALLOW_READ_OBJECT_PREFIXES: "",
});

const audit = await import("../dist/model-audit.js");
const { auditModelData, toODataFilter, relationalApply, httpStatusOf, repeatedValue, odataLiteral, AUDIT_CODES } = audit;

// ── Fixtures (generic names) ────────────────────────────────────────────────

const assoc = (target, local, remote = local) => ({ type: "cds.Association", target, on: [{ ref: [local] }, "=", { ref: [`_${target}`, remote] }] });

/** Analytic Model SALES_AM on fact source SALES_VIEW (AMOUNT -> AMOUNT, QUANTITY -> QTY, HELPER auxiliary). */
const amPayload = () => ({
  definitions: {
    SALES_AM: {
      kind: "entity",
      "@DataWarehouse.editorType": { "#": "DWCQueryModelEditor" },
      elements: {
        ORDER_ID: {}, REGION: {}, PRODUCT_ID: {}, CUSTOMER_ID: {},
        AMOUNT: { "@AnalyticsDetails.measureType": { "#": "BASE" } },
        QUANTITY: { "@AnalyticsDetails.measureType": { "#": "BASE" } },
        HELPER: { "@AnalyticsDetails.measureType": { "#": "BASE" } },
      },
    },
  },
  businessLayerDefinitions: {
    SALES_AM: {
      sourceModel: { factSources: { SALES_VIEW: { dataEntity: { key: "SALES_VIEW" } } }, dimensionSources: {} },
      attributes: Object.fromEntries(["ORDER_ID", "REGION", "PRODUCT_ID", "CUSTOMER_ID"].map((a) => [a, { attributeMapping: { SALES_VIEW: { key: a } } }])),
      measures: {
        AMOUNT: { measureType: "AnalyticModelMeasureType.FactSourceMeasure", measureMapping: { SALES_VIEW: { key: "AMOUNT" } }, isAuxiliary: false },
        QUANTITY: { measureType: "AnalyticModelMeasureType.FactSourceMeasure", measureMapping: { SALES_VIEW: { key: "QTY" } }, isAuxiliary: false },
        HELPER: { measureType: "AnalyticModelMeasureType.FactSourceMeasure", measureMapping: { SALES_VIEW: { key: "HELPER" } }, isAuxiliary: true },
        RESTRICTED: { measureType: "AnalyticModelMeasureType.RestrictedMeasure" },
      },
    },
  },
});

const salesView = () => ({
  definitions: {
    SALES_VIEW: {
      kind: "entity",
      elements: {
        ORDER_ID: { type: "cds.String", length: 10, key: true },
        REGION: { type: "cds.String", length: 4 },
        PRODUCT_ID: { type: "cds.String", length: 10 },
        CUSTOMER_ID: { type: "cds.String", length: 10 },
        AMOUNT: { type: "cds.Decimal", precision: 15, scale: 2, "@AnalyticsDetails.measureType": { "#": "BASE" }, "@Aggregation.default": { "#": "SUM" } },
        QTY: { type: "cds.Decimal", precision: 15, scale: 3, "@AnalyticsDetails.measureType": { "#": "BASE" }, "@Aggregation.default": { "#": "SUM" } },
        _DIM_PRODUCT: assoc("DIM_PRODUCT", "PRODUCT_ID"),
        _DIM_CUSTOMER: assoc("DIM_CUSTOMER", "CUSTOMER_ID"),
      },
      query: { SELECT: { from: { ref: ["SALES_TABLE"] }, columns: [{ ref: ["ORDER_ID"] }] } },
    },
  },
});

const salesRows = () => [
  { ORDER_ID: "O1", REGION: "EU", PRODUCT_ID: "P1", CUSTOMER_ID: "C1", AMOUNT: 100.5, QTY: 2 },
  { ORDER_ID: "O2", REGION: "EU", PRODUCT_ID: "P2", CUSTOMER_ID: "C2", AMOUNT: 230.25, QTY: 3 },
  { ORDER_ID: "O3", REGION: "US", PRODUCT_ID: "P1", CUSTOMER_ID: "C1", AMOUNT: 75, QTY: 5 },
  { ORDER_ID: "O4", REGION: "US", PRODUCT_ID: "P3", CUSTOMER_ID: "C3", AMOUNT: 410, QTY: 7 },
  { ORDER_ID: "O5", REGION: "APJ", PRODUCT_ID: "P2", CUSTOMER_ID: "C2", AMOUNT: 12.75, QTY: 11 },
  { ORDER_ID: "O6", REGION: "APJ", PRODUCT_ID: "P3", CUSTOMER_ID: "C3", AMOUNT: 999, QTY: 13 },
];
/** AM rows as the analytical endpoint sees them (measure QUANTITY = source QTY). */
const amRows = (rows = salesRows()) => rows.map(({ QTY, ...r }) => ({ ...r, QUANTITY: QTY }));

const dimProduct = () => [{ PRODUCT_ID: "P1", NAME: "Product 1" }, { PRODUCT_ID: "P2", NAME: "Product 2" }, { PRODUCT_ID: "P3", NAME: "Product 3" }];
const dimCustomer = () => [{ CUSTOMER_ID: "C1" }, { CUSTOMER_ID: "C2" }, { CUSTOMER_ID: "C3" }];

function httpError(status) {
  return new Error(`OData query failed (${status}) for https://example.invalid/x: backend message`);
}

/** Evaluate a structured AuditFilter on one row. Raw expressions support "COL eq 'value'". */
function matches(filter, row) {
  if (!filter) return true;
  switch (filter.kind) {
    case "raw": {
      const m = /^(\w+) eq '([^']*)'$/.exec(filter.expression);
      if (!m) throw httpError(400);
      return row[m[1]] === m[2];
    }
    case "isNull": return row[filter.column] === null || row[filter.column] === undefined;
    case "isEmpty": return row[filter.column] === "";
    case "equals": return Object.entries(filter.values).every(([k, v]) => row[k] === v);
    case "and": return filter.items.every((f) => matches(f, row));
    case "or": return filter.items.some((f) => matches(f, row));
  }
  throw new Error(`unknown filter ${filter.kind}`);
}

/**
 * In-memory adapter. entities: name -> { endpoint, rows, definition?, objectType? }. errors: name -> status (or
 * function (op, request) -> status|undefined). override(op, target, request) may return a result to simulate
 * modelling bugs the honest evaluator cannot produce (e.g. fan-out).
 */
function mockAdapter({ entities = {}, errors = {}, definitionErrors = {}, override, fields } = {}) {
  const calls = [];
  const entity = (target, op, request) => {
    calls.push({ op, name: target.name, endpoint: target.endpoint, request });
    const err = typeof errors[target.name] === "function" ? errors[target.name](op, request) : errors[target.name];
    if (err) throw httpError(err);
    const e = entities[target.name];
    if (!e || e.endpoint !== target.endpoint) throw httpError(404);
    return e;
  };
  return {
    calls,
    async readDefinition(spaceId, name, objectTypes) {
      calls.push({ op: "readDefinition", name, objectTypes });
      if (definitionErrors[name]) throw httpError(definitionErrors[name]);
      const e = entities[name];
      if (!e?.definition) return undefined;
      const objectType = e.objectType ?? (e.endpoint === "analytical" ? "analytic-models" : "views");
      return objectTypes.includes(objectType) ? { objectType, payload: e.definition } : undefined;
    },
    describeFields: fields ? async (target) => fields[`${target.name}:${target.endpoint}`] : undefined,
    async aggregate(target, request) {
      const e = entity(target, "aggregate", request);
      const o = override?.("aggregate", target, request);
      if (o) return o;
      const groups = new Map();
      for (const row of e.rows.filter((r) => matches(request.filter, r))) {
        const key = JSON.stringify(request.groupBy.map((g) => row[g] ?? null));
        const g = groups.get(key) ?? Object.fromEntries([...request.groupBy.map((c) => [c, row[c] ?? null]), ...request.measures.map((m) => [m, 0])]);
        for (const m of request.measures) g[m] += Number(row[m] ?? 0);
        groups.set(key, g);
      }
      const rows = request.groupBy.length || groups.size ? [...groups.values()] : [Object.fromEntries(request.measures.map((m) => [m, 0]))];
      return { rows: rows.slice(0, request.top), truncated: rows.length > request.top };
    },
    async rows(target, request) {
      const e = entity(target, "rows", request);
      const o = override?.("rows", target, request);
      if (o) return o;
      const rows = e.rows.filter((r) => matches(request.filter, r)).map((r) => Object.fromEntries(request.columns.map((c) => [c, r[c] ?? null])));
      return { rows: rows.slice(0, request.top), truncated: rows.length > request.top };
    },
    async count(target, filter) {
      const e = entity(target, "count", { filter });
      return e.rows.filter((r) => matches(filter, r)).length;
    },
  };
}

const amWorld = ({ am = amRows(), sales = salesRows(), products = dimProduct(), customers = dimCustomer() } = {}) => ({
  SALES_AM: { endpoint: "analytical", rows: am, definition: amPayload() },
  SALES_VIEW: { endpoint: "relational", rows: sales, definition: salesView() },
  DIM_PRODUCT: { endpoint: "relational", rows: products, definition: { definitions: { DIM_PRODUCT: { kind: "entity", elements: {} } } } },
  DIM_CUSTOMER: { endpoint: "relational", rows: customers },
});

const run = (adapter, options = {}) => auditModelData(adapter, { spaceId: "SPACE_A", technicalName: "SALES_AM", ...options });
const codes = (r) => r.findings.map((f) => f.code).sort();

// ── Clean pass and auto-discovery ──────────────────────────────────────────

test("clean Analytic Model: status ok, source/measures/dimensions auto-detected, totals reconcile", async () => {
  const adapter = mockAdapter({ entities: amWorld() });
  const r = await run(adapter);
  assert.equal(r.status, "ok", JSON.stringify(r.findings));
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.object, { space_id: "SPACE_A", technical_name: "SALES_AM", kind: "analytic-model" });
  assert.deepEqual(r.source, { technical_name: "SALES_VIEW", auto_detected: true });
  // Base fact-source measures only: auxiliary HELPER and the restricted measure are excluded.
  assert.deepEqual(r.audited.measures, ["AMOUNT", "QUANTITY"]);
  // Association FK columns first, then source keys, then other attributes.
  assert.deepEqual(r.audited.dimensions, ["PRODUCT_ID", "CUSTOMER_ID", "ORDER_ID", "REGION"]);
  assert.deepEqual(r.audited.associations, ["_DIM_PRODUCT", "_DIM_CUSTOMER"]);
  assert.equal(r.audited.measures_auto_detected, true);
  assert.deepEqual(r.totals.AMOUNT, { target: 1827.5, source: 1827.5, diff: 0, diff_pct: 0 });
  assert.deepEqual(r.totals.QUANTITY, { target: 41, source: 41, diff: 0, diff_pct: 0 });
  assert.equal(r.summary.measures_checked, 2);
  assert.equal(r.summary.dimensions_checked, 4);
  assert.equal(r.summary.errors, 0);
  // The AM measure QUANTITY is reconciled against the mapped source column QTY.
  const sourceTotal = adapter.calls.find((c) => c.op === "aggregate" && c.name === "SALES_VIEW" && c.request.groupBy.length === 0);
  assert.deepEqual(sourceTotal.request.measures, ["AMOUNT", "QTY"]);
  // AM target on the analytical endpoint, source and dimensions on the relational endpoint.
  assert.ok(adapter.calls.filter((c) => c.name === "SALES_AM" && c.op !== "readDefinition").every((c) => c.endpoint === "analytical"));
  assert.ok(adapter.calls.filter((c) => c.name !== "SALES_AM" && c.op !== "readDefinition").every((c) => c.endpoint === "relational"));
  // Read-only adapter surface only.
  assert.ok(adapter.calls.every((c) => ["readDefinition", "aggregate", "rows", "count"].includes(c.op)));
});

test("explicit source_name, measures and dimensions override auto-discovery", async () => {
  const world = amWorld();
  world.SALES_COPY = { endpoint: "relational", rows: salesRows() };
  const r = await run(mockAdapter({ entities: world }), { sourceName: "SALES_COPY", measures: ["AMOUNT"], dimensions: ["REGION"] });
  assert.deepEqual(r.source, { technical_name: "SALES_COPY", auto_detected: false });
  assert.deepEqual(r.audited.measures, ["AMOUNT"]);
  assert.deepEqual(r.audited.dimensions, ["REGION"]);
  assert.equal(r.audited.dimensions_auto_detected, false);
  assert.equal(r.status, "ok");
  assert.ok(r.skipped.some((s) => s.check === "metadata" && s.target === "SALES_COPY"), "missing source CSN is reported, not fatal");
});

test("consumption view: source from the FROM clause, measures from annotations, associations on the view itself", async () => {
  const def = salesView();
  def.definitions.SALES_CONS = { ...def.definitions.SALES_VIEW, query: { SELECT: { from: { ref: ["SALES_VIEW"] }, columns: [] } } };
  delete def.definitions.SALES_VIEW;
  const world = { ...amWorld(), SALES_CONS: { endpoint: "relational", rows: salesRows(), definition: def } };
  const adapter = mockAdapter({ entities: world });
  const r = await run(adapter, { technicalName: "SALES_CONS" });
  assert.equal(r.object.kind, "view");
  assert.deepEqual(r.source, { technical_name: "SALES_VIEW", auto_detected: true });
  assert.deepEqual(r.audited.measures, ["AMOUNT", "QTY"]);
  assert.deepEqual(r.audited.associations, ["_DIM_PRODUCT", "_DIM_CUSTOMER"]);
  assert.equal(r.status, "ok", JSON.stringify(r.findings));
  assert.ok(adapter.calls.some((c) => c.op === "count" && c.name === "SALES_CONS"), "FK checks run on the view itself");
});

test("view without measure annotations falls back to numeric non-key, non-FK columns; join source = left entity", async () => {
  const view = { definitions: { SALES_JOIN: { kind: "entity",
    elements: {
      ID: { type: "cds.Integer", key: true }, PRODUCT_ID: { type: "cds.Integer" }, NET: { type: "cds.Decimal" }, MAXV: { type: "cds.Decimal", "@Aggregation.default": { "#": "MAX" } },
      _DIM_PRODUCT: assoc("DIM_PRODUCT", "PRODUCT_ID"),
    },
    query: { SELECT: { from: { join: "left", args: [{ ref: ["SALES_VIEW"] }, { ref: ["DIM_PRODUCT"] }] }, columns: [] } } } } };
  const r = await run(mockAdapter({ entities: { SALES_JOIN: { endpoint: "relational", rows: [], definition: view } } }), { technicalName: "SALES_JOIN" });
  assert.deepEqual(r.audited.measures, ["NET"]);
  assert.equal(r.source.technical_name, "SALES_VIEW");
  assert.deepEqual(r.audited.dimensions.slice(0, 2), ["PRODUCT_ID", "ID"]);
});

test("unreadable definition: measures/dimensions from consumption $metadata, source skipped cleanly", async () => {
  const world = amWorld();
  const adapter = mockAdapter({
    entities: world,
    definitionErrors: { SALES_AM: 403 },
    fields: { "SALES_AM:analytical": { measures: ["AMOUNT"], dimensions: ["REGION", "PRODUCT_ID"] } },
  });
  const r = await run(adapter);
  assert.equal(r.object.kind, "analytic-model");
  assert.deepEqual(r.audited.measures, ["AMOUNT"]);
  assert.deepEqual(r.audited.dimensions, ["REGION", "PRODUCT_ID"]);
  assert.equal(r.source, null);
  assert.ok(r.skipped.some((s) => s.check === "metadata" && /403/.test(s.reason)));
  assert.ok(r.skipped.some((s) => s.check === AUDIT_CODES.sourceTotalMismatch && /source_name/.test(s.reason)));
  assert.ok(r.skipped.some((s) => s.check === AUDIT_CODES.repeatedMeasure), "no row-level object for an AM without source");
  assert.equal(r.totals.AMOUNT.target, 1827.5);
  assert.equal(r.totals.AMOUNT.source, null);
});

// ── (a) Source total reconciliation ────────────────────────────────────────

test("source total mismatch is an error with exact diff and percentage", async () => {
  const am = amRows();
  am.push({ ...am[0], ORDER_ID: "O1" }); // the model returns order O1 twice
  const r = await run(mockAdapter({ entities: amWorld({ am }) }), { dimensions: ["REGION"] });
  assert.equal(r.status, "errors");
  const f = r.findings.filter((x) => x.code === AUDIT_CODES.sourceTotalMismatch);
  assert.deepEqual(f.map((x) => x.details.measure), ["AMOUNT", "QUANTITY"]);
  assert.equal(f[0].severity, "error");
  assert.equal(f[0].details.diff, 100.5);
  assert.equal(f[0].details.diff_pct, 5.4993);
  assert.equal(f[1].details.source_column, "QTY");
  assert.deepEqual(r.totals.AMOUNT, { target: 1928, source: 1827.5, diff: 100.5, diff_pct: 5.4993 });
  assert.match(f[0].message, /SALES_VIEW/);
});

test("tolerance: rounding differences within tolerance are not reported", async () => {
  const am = amRows();
  am[0] = { ...am[0], AMOUNT: am[0].AMOUNT + 0.004 };
  const loose = await run(mockAdapter({ entities: amWorld({ am }) }), { dimensions: ["REGION"] });
  assert.equal(loose.status, "ok");
  assert.equal(loose.totals.AMOUNT.diff, 0.004);
  const strict = await run(mockAdapter({ entities: amWorld({ am }) }), { dimensions: ["REGION"], tolerance: 0.001 });
  assert.deepEqual(codes(strict), [AUDIT_CODES.sourceTotalMismatch]);
});

// ── (b) Dimension fan-out ──────────────────────────────────────────────────

test("dimension fan-out: group sum above the total is an error with factor; below is a warning", async () => {
  const override = (op, target, request) => {
    if (op !== "aggregate" || target.name !== "SALES_AM") return undefined;
    if (request.groupBy[0] === "PRODUCT_ID") {
      // Duplicate key in the product dimension: every P1 row counted twice.
      return { rows: [{ PRODUCT_ID: "P1", AMOUNT: 351, QUANTITY: 14 }, { PRODUCT_ID: "P2", AMOUNT: 243, QUANTITY: 14 }, { PRODUCT_ID: "P3", AMOUNT: 1409, QUANTITY: 20 }], truncated: false };
    }
    if (request.groupBy[0] === "REGION") {
      return { rows: [{ REGION: "EU", AMOUNT: 330.75, QUANTITY: 5 }, { REGION: "US", AMOUNT: 485, QUANTITY: 12 }], truncated: false };
    }
    return undefined;
  };
  const r = await run(mockAdapter({ entities: amWorld(), override }), { dimensions: ["PRODUCT_ID", "REGION"] });
  const fan = r.findings.filter((f) => f.code === AUDIT_CODES.dimensionFanout);
  const product = fan.filter((f) => f.details.dimension === "PRODUCT_ID");
  assert.deepEqual(product.map((f) => [f.severity, f.details.measure, f.details.diff]), [["error", "AMOUNT", 175.5], ["error", "QUANTITY", 7]]);
  assert.equal(product[0].details.factor, 1.096);
  assert.equal(product[0].details.sum_of_groups, 2003);
  const region = fan.filter((f) => f.details.dimension === "REGION");
  assert.deepEqual(region.map((f) => f.severity), ["warning", "warning"]);
  assert.ok(region[0].details.diff < 0);
  assert.equal(r.status, "errors");
});

test("dimension with too many members is skipped for fan-out (incomplete sum)", async () => {
  const override = (op, target, request) => (op === "aggregate" && target.name === "SALES_AM" && request.groupBy[0] === "ORDER_ID" ? { rows: [{ ORDER_ID: "O1", AMOUNT: 1 }], truncated: true } : undefined);
  const r = await run(mockAdapter({ entities: amWorld(), override }), { dimensions: ["ORDER_ID"] });
  assert.equal(r.status, "ok");
  assert.ok(r.skipped.some((s) => s.check === AUDIT_CODES.dimensionFanout && /members/.test(s.reason)));
});

// ── (c) Empty-string vs NULL ───────────────────────────────────────────────

test("dimension with both '' and NULL members is an empty-vs-NULL warning; only one kind of blank is fine", async () => {
  const am = amRows();
  am[0].REGION = "";
  am[1].REGION = null;
  const r = await run(mockAdapter({ entities: amWorld({ am }) }), { dimensions: ["REGION"] });
  const f = r.findings.filter((x) => x.code === AUDIT_CODES.emptyVsNullSplit);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, "warning");
  assert.equal(f[0].details.dimension, "REGION");
  assert.deepEqual(f[0].details.measure_values.AMOUNT, { null: 230.25, empty: 100.5 });
  assert.equal(r.status, "warnings");
  const onlyNull = amRows();
  onlyNull[0].REGION = null;
  onlyNull[1].REGION = null;
  const ok = await run(mockAdapter({ entities: amWorld({ am: onlyNull }) }), { dimensions: ["REGION"] });
  assert.deepEqual(codes(ok), []);
});

// ── (d) Association NULL keys and orphans ──────────────────────────────────

test("association foreign keys that are NULL or '' are reported with counts and percentage", async () => {
  const sales = salesRows();
  sales[0].CUSTOMER_ID = null;
  sales[1].CUSTOMER_ID = "";
  const r = await run(mockAdapter({ entities: amWorld({ sales }) }), { dimensions: ["REGION"] });
  const f = r.findings.filter((x) => x.code === AUDIT_CODES.associationNullKeys);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, "warning");
  assert.deepEqual(
    { association: f[0].details.association, target: f[0].details.target, column: f[0].details.column, rows: f[0].details.rows, null_rows: f[0].details.null_rows, empty_rows: f[0].details.empty_rows, pct: f[0].details.pct },
    { association: "_DIM_CUSTOMER", target: "DIM_CUSTOMER", column: "CUSTOMER_ID", rows: 6, null_rows: 1, empty_rows: 1, pct: 33.3333 },
  );
  assert.ok(!r.findings.some((x) => x.code === AUDIT_CODES.associationOrphanKeys), "blank keys are not orphans");
});

test("foreign key values missing in the dimension master data are orphan warnings with a sample", async () => {
  const sales = salesRows();
  sales[3].PRODUCT_ID = "P9";
  const adapter = mockAdapter({ entities: amWorld({ sales }) });
  const r = await run(adapter, { dimensions: ["REGION"] });
  const f = r.findings.filter((x) => x.code === AUDIT_CODES.associationOrphanKeys);
  assert.equal(f.length, 1);
  assert.equal(f[0].details.target, "DIM_PRODUCT");
  assert.deepEqual(f[0].details.sample, ["P9"]);
  assert.equal(f[0].details.orphan_values, 1);
  assert.equal(f[0].details.distinct_values, 4);
  const lookup = adapter.calls.find((c) => c.op === "rows" && c.name === "DIM_PRODUCT");
  assert.deepEqual(lookup.request.columns, ["PRODUCT_ID"]);
  assert.equal(lookup.request.filter.kind, "or");
});

test("compound association keys are matched as tuples", async () => {
  const view = { definitions: { ITEMS_VIEW: { kind: "entity",
    elements: {
      ID: { type: "cds.String", key: true }, AREA: { type: "cds.String" }, ACCOUNT: { type: "cds.String" }, AMOUNT: { type: "cds.Decimal", "@AnalyticsDetails.measureType": { "#": "BASE" } },
      _DIM_ACCOUNT: { type: "cds.Association", target: "DIM_ACCOUNT", on: [{ ref: ["AREA"] }, "=", { ref: ["_DIM_ACCOUNT", "AREA"] }, "and", { ref: ["ACCOUNT"] }, "=", { ref: ["_DIM_ACCOUNT", "ACCOUNT"] }] },
    },
    query: { SELECT: { from: { SET: { op: "union", args: [] } }, columns: [] } } } } };
  const rows = [
    { ID: "1", AREA: "A1", ACCOUNT: "100", AMOUNT: 5 }, { ID: "2", AREA: "A2", ACCOUNT: "100", AMOUNT: 6 }, { ID: "3", AREA: "A1", ACCOUNT: "200", AMOUNT: 7 },
  ];
  const r = await run(mockAdapter({ entities: {
    ITEMS_VIEW: { endpoint: "relational", rows, definition: view },
    DIM_ACCOUNT: { endpoint: "relational", rows: [{ AREA: "A1", ACCOUNT: "100" }, { AREA: "A1", ACCOUNT: "200" }, { AREA: "A3", ACCOUNT: "100" }] },
  } }), { technicalName: "ITEMS_VIEW", dimensions: ["AREA"] });
  const f = r.findings.find((x) => x.code === AUDIT_CODES.associationOrphanKeys);
  assert.deepEqual(f.details.sample, [{ AREA: "A2", ACCOUNT: "100" }]);
  assert.equal(r.source, null, "a union has no single source");
});

// ── (e) Repeated helper measures ───────────────────────────────────────────

test("a non-zero value repeated on many rows is a repeated-measure warning (helper sum inflation)", async () => {
  const sales = salesRows().map((r, i) => ({ ...r, QTY: i < 5 ? 250 : 3 }));
  const r = await run(mockAdapter({ entities: amWorld({ sales, am: amRows(sales) }) }), { dimensions: ["REGION"] });
  const f = r.findings.filter((x) => x.code === AUDIT_CODES.repeatedMeasure);
  assert.equal(f.length, 1);
  assert.equal(f[0].details.measure, "QUANTITY");
  assert.equal(f[0].details.column, "QTY");
  assert.equal(f[0].details.value, 250);
  assert.equal(f[0].details.repeated_rows, 5);
  assert.equal(f[0].details.object, "SALES_VIEW");
  assert.match(f[0].message, /factor of up to 5/);
});

test("repeatedValue rule: >= 4 identical non-zero rows with a high share or low distinct ratio; counters (1) and zeros ignored", () => {
  const col = (values) => values.map((v) => ({ M: v }));
  assert.equal(repeatedValue(col([10, 10, 10, 10, 2, 3]), "M").count, 4);
  assert.equal(repeatedValue(col([10, 10, 10, 1, 2, 3]), "M"), undefined, "only 3 repeats");
  assert.equal(repeatedValue(col([1, 1, 1, 1, 1, 2]), "M"), undefined, "counter measure");
  assert.equal(repeatedValue(col([0, 0, 0, 0, 0, 5]), "M"), undefined, "zeros are ignored");
  assert.equal(repeatedValue(col(["7.50", "7.50", "7.50", "7.50", null]), "M").value, 7.5, "decimal strings are parsed");
  const spread = [...Array.from({ length: 4 }, () => 42), ...Array.from({ length: 36 }, (_, i) => i + 100)];
  assert.equal(repeatedValue(col(spread), "M"), undefined, "4 of 40 with a high distinct ratio is normal data");
});

// ── Graceful degradation ───────────────────────────────────────────────────

test("HTTP 403 source and 404 dimension view degrade into skipped[], the audit still completes", async () => {
  const world = amWorld();
  delete world.DIM_PRODUCT; // 404
  const r = await run(mockAdapter({ entities: world, errors: { SALES_VIEW: (op) => (op === "aggregate" || op === "rows" ? 403 : undefined) } }), { dimensions: ["REGION"] });
  const source = r.skipped.find((s) => s.check === AUDIT_CODES.sourceTotalMismatch);
  assert.equal(source.target, "SALES_VIEW");
  assert.match(source.reason, /HTTP 403/);
  assert.ok(r.skipped.some((s) => s.check === AUDIT_CODES.associationOrphanKeys && /403/.test(s.reason)), "distinct keys on the 403 source");
  assert.ok(r.skipped.some((s) => s.check === AUDIT_CODES.repeatedMeasure && /403/.test(s.reason)));
  assert.equal(r.totals.AMOUNT.target, 1827.5);
  assert.equal(r.totals.AMOUNT.source, null);
  assert.equal(r.summary.skipped, r.skipped.length);
  assert.equal(r.status, "ok");
});

test("unreadable dimension master data (404) is skipped for the orphan check only", async () => {
  const world = amWorld();
  delete world.DIM_PRODUCT;
  const r = await run(mockAdapter({ entities: world }), { dimensions: ["REGION"] });
  const skip = r.skipped.find((s) => s.check === AUDIT_CODES.associationOrphanKeys);
  assert.equal(skip.target, "DIM_PRODUCT");
  assert.match(skip.reason, /HTTP 404/);
  assert.equal(r.status, "ok");
});

test("HTTP 400 on grouped queries, unreadable target totals and source definitions never throw", async () => {
  const errors = { SALES_AM: (op, request) => (request.groupBy?.length ? 400 : undefined) };
  const r = await run(mockAdapter({ entities: amWorld(), errors, definitionErrors: { SALES_VIEW: 404 } }));
  assert.ok(r.skipped.filter((s) => s.check === AUDIT_CODES.dimensionFanout).every((s) => /HTTP 400/.test(s.reason)));
  assert.equal(r.skipped.filter((s) => s.check === AUDIT_CODES.dimensionFanout).length, r.audited.dimensions.length);
  assert.ok(r.skipped.some((s) => s.check === "metadata" && s.target === "SALES_VIEW"));
  const total = await run(mockAdapter({ entities: amWorld(), errors: { SALES_AM: 403 } }));
  assert.ok(total.skipped.some((s) => s.check === "totals" && /403/.test(s.reason)));
  assert.equal(total.status, "ok");
  const nothing = await run(mockAdapter({}), { technicalName: "MISSING_AM" });
  assert.equal(nothing.object.kind, "unknown");
  assert.ok(nothing.skipped.some((s) => s.check === "measures"));
});

test("a filter the source cannot evaluate is skipped with a hint; a valid filter is applied to target and source", async () => {
  const r = await run(mockAdapter({ entities: amWorld() }), { dimensions: ["PRODUCT_ID"], filter: "REGION eq 'EU'" });
  assert.equal(r.totals.AMOUNT.target, 330.75);
  assert.equal(r.totals.AMOUNT.source, 330.75);
  assert.equal(r.status, "ok");
  const bad = await run(mockAdapter({ entities: amWorld(), errors: { SALES_VIEW: (op) => (op === "aggregate" ? 400 : undefined) } }), { dimensions: ["REGION"], filter: "REGION eq 'EU'" });
  assert.match(bad.skipped.find((s) => s.check === AUDIT_CODES.sourceTotalMismatch).reason, /HTTP 400.*filter/);
});

// ── max_dimensions ──────────────────────────────────────────────────────────

test("max_dimensions caps the audited dimensions (default 8, bounded 1..25) and lists the rest in skipped[]", async () => {
  const r = await run(mockAdapter({ entities: amWorld() }), { maxDimensions: 2 });
  assert.deepEqual(r.audited.dimensions, ["PRODUCT_ID", "CUSTOMER_ID"]);
  assert.equal(r.summary.dimensions_checked, 2);
  const skip = r.skipped.find((s) => s.check === "dimensions");
  assert.equal(skip.target, "ORDER_ID, REGION");
  assert.match(skip.reason, /max_dimensions=2/);
  const zero = await run(mockAdapter({ entities: amWorld() }), { maxDimensions: 0 });
  assert.equal(zero.summary.dimensions_checked, 1, "lower bound 1");
  const many = Array.from({ length: 30 }, (_, i) => `D${i}`);
  const capped = await run(mockAdapter({ entities: amWorld() }), { dimensions: many, maxDimensions: 99 });
  assert.equal(capped.summary.dimensions_checked, 25, "upper bound 25");
  assert.equal(audit.AUDIT_DEFAULTS.maxDimensions, 8);
  assert.equal(audit.AUDIT_DEFAULTS.tolerance, 0.01);
});

// ── OData translation (real adapter) ────────────────────────────────────────

test("structured filters and aggregations translate to OData", () => {
  assert.equal(toODataFilter({ kind: "isNull", column: "A" }), "A eq null");
  assert.equal(toODataFilter({ kind: "isEmpty", column: "A" }), "A eq ''");
  assert.equal(toODataFilter({ kind: "and", items: [{ kind: "raw", expression: "X eq 1 or Y eq 2" }, { kind: "isNull", column: "A" }] }), "(X eq 1 or Y eq 2) and A eq null");
  assert.equal(toODataFilter({ kind: "or", items: [{ kind: "equals", values: { A: "x'y", B: 5 } }, { kind: "equals", values: { A: "z" } }] }), "(A eq 'x''y' and B eq 5) or A eq 'z'");
  assert.equal(odataLiteral(true), "true");
  assert.equal(relationalApply([], ["M1", "M2"]), "aggregate(M1 with sum as M1,M2 with sum as M2)");
  assert.equal(relationalApply(["D"], ["M"], { kind: "raw", expression: "R eq 'EU'" }), "filter(R eq 'EU')/groupby((D),aggregate(M with sum as M))");
  assert.equal(relationalApply(["A", "B"], []), "groupby((A,B))");
  assert.throws(() => relationalApply([], []));
  assert.equal(httpStatusOf(new Error("OData query failed (403) for https://x")), 403);
  assert.equal(httpStatusOf(new Error("Relational count failed (404). The asset ...")), 404);
  assert.equal(httpStatusOf(Object.assign(new Error("x"), { status: 400 })), 400);
  assert.equal(httpStatusOf(new Error("no status")), undefined);
});

test("real adapter queries the relational consumption API with $apply, $select/$filter and $count (mocked fetch)", async () => {
  const { config } = await import("../dist/config.js");
  const { parsePolicy } = await import("../dist/policy.js");
  const { createODataAuditAdapter } = await import("../dist/model-audit-adapter.js");
  const dir = mkdtempSync(join(tmpdir(), "dsp-audit-"));
  const original = { tokenFile: config.tokenFile, policy: config.policy, fetch: globalThis.fetch };
  config.tokenFile = join(dir, "token.json");
  writeFileSync(config.tokenFile, JSON.stringify({ access_token: "test", expires_at: Date.now() + 3600000 }));
  config.policy = parsePolicy({});
  const urls = [];
  globalThis.fetch = async (raw) => {
    const url = new URL(raw);
    urls.push(url);
    if (url.pathname.endsWith("/DENIED/DENIED")) return new Response(JSON.stringify({ error: "x" }), { status: 403 });
    if (url.searchParams.get("$count") === "true") return new Response(JSON.stringify({ "@odata.count": 7, value: [] }));
    return new Response(JSON.stringify({ value: [{ D: "a", M: "1.50" }] }));
  };
  try {
    const adapter = createODataAuditAdapter();
    const target = { spaceId: "SPACE_A", name: "SALES_VIEW", endpoint: "relational" };
    const agg = await adapter.aggregate(target, { groupBy: ["D"], measures: ["M"], filter: { kind: "raw", expression: "R eq 'EU'" }, top: 100 });
    assert.deepEqual(agg.rows, [{ D: "a", M: "1.50" }]);
    assert.match(urls[0].pathname, /\/api\/v1\/datasphere\/consumption\/relational\/SPACE_A\/SALES_VIEW\/SALES_VIEW$/);
    assert.equal(urls[0].searchParams.get("$apply"), "filter(R eq 'EU')/groupby((D),aggregate(M with sum as M))");
    await adapter.rows(target, { columns: ["A", "B"], filter: { kind: "isNull", column: "A" }, top: 10 });
    assert.equal(urls[1].searchParams.get("$select"), "A,B");
    assert.equal(urls[1].searchParams.get("$filter"), "A eq null");
    assert.equal(await adapter.count(target, { kind: "isEmpty", column: "A" }), 7);
    assert.equal(urls[2].searchParams.get("$filter"), "A eq ''");
    await assert.rejects(() => adapter.rows({ ...target, endpoint: "analytical" }, { columns: ["A"], top: 1 }), /relational/);
    // A 403 from the real adapter becomes a skipped[] entry in the audit.
    const r = await auditModelData({ ...adapter, readDefinition: async () => undefined, describeFields: undefined }, { spaceId: "DENIED", technicalName: "DENIED", measures: ["M"], dimensions: [] });
    assert.ok(r.skipped.some((s) => s.check === "totals" && /403/.test(s.reason)));
  } finally {
    Object.assign(config, { tokenFile: original.tokenFile, policy: original.policy });
    globalThis.fetch = original.fetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── MCP server instructions and tool descriptions ───────────────────────────

test("SERVER_INSTRUCTIONS are sent on initialize and the audit/validation tools carry workflow hints", async () => {
  const { createMcpServer, SERVER_INSTRUCTIONS } = await import("../dist/tools.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  for (const needle of ["validate_view", "validate_analytic_model", "audit_model_data", "DSP_VIEW_VALIDATION=strict", "fan-out", "NULL", "orphan"]) {
    assert.ok(SERVER_INSTRUCTIONS.includes(needle), `instructions mention ${needle}`);
  }
  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    assert.equal(client.getInstructions(), SERVER_INSTRUCTIONS);
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    const auditTool = byName.audit_model_data;
    assert.ok(auditTool);
    assert.deepEqual(auditTool.inputSchema.required.sort(), ["space_id", "technical_name"]);
    for (const p of ["source_name", "measures", "dimensions", "filter", "max_dimensions", "tolerance"]) assert.ok(auditTool.inputSchema.properties[p], p);
    assert.equal(auditTool.inputSchema.properties.max_dimensions.maximum, 25);
    for (const name of ["audit_model_data", "validate_view", "validate_analytic_model", "update_object", "datasphere_cli_run"]) {
      assert.match(byName[name].description, /WORKFLOW/, `${name} has a workflow hint`);
    }
    assert.match(byName.validate_view.description, /audit_model_data/);
    assert.match(byName.datasphere_cli_run.description, /DSP_VIEW_VALIDATION=warn\|strict\|off/);
  } finally {
    await client.close();
  }
});
