import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseConnectorPoints, uiModelContents, unwrapEnvelope, validateView, viewFindingLines,
  viewValidationMode, STRICT_BLOCKING_CODES, strictBlockingFindings, formatStrictBlockError,
} from "../dist/view-validate.js";

const codes = (r) => r.warnings.map((w) => w.code).sort();
const example = (name) => JSON.parse(readFileSync(new URL(`../cli-knowledge/examples/${name}`, import.meta.url), "utf8"));

// ── uiModel geometry ──────────────────────────────────────────────────────

/** Graphical view SALES_V_ORDERS: entity -> projection (RenameSymbol) -> output, with configurable connector starts. */
function graphical({ projectionLineStart = 248, entityLineStart = 160, projectionLineEnd = 400, asString = true, extra = {} } = {}) {
  const contents = {
    model: { classDefinition: "sap.cdw.querybuilder.Model", name: "SALES_V_ORDERS", output: "out" },
    out: { classDefinition: "sap.cdw.querybuilder.Output", name: "SALES_V_ORDERS" },
    sym_out: { classDefinition: "sap.cdw.querybuilder.ui.OutputSymbol", x: 400, y: 0, width: 140, height: 40, object: "out" },
    sym_ent: { classDefinition: "sap.cdw.querybuilder.ui.EntitySymbol", name: "Entity Symbol 1", x: 0, y: 0, width: 160, object: "e1" },
    sym_prj: { classDefinition: "sap.cdw.querybuilder.ui.RenameSymbol", x: 200, y: 0, object: "p1" },
    line1: { classDefinition: "sap.cdw.querybuilder.ui.AssociationSymbol", points: `${entityLineStart},20 200,20`, sourceSymbol: "sym_ent", targetSymbol: "sym_prj" },
    line2: { classDefinition: "sap.cdw.querybuilder.ui.AssociationSymbol", points: `${projectionLineStart},20 ${projectionLineEnd},20`, sourceSymbol: "sym_prj", targetSymbol: "sym_out" },
    ...extra,
  };
  const uiModel = { contents };
  return {
    definitions: {
      SALES_V_ORDERS: {
        kind: "entity",
        elements: { OrderID: { type: "cds.String", length: 10, key: true } },
        query: { SELECT: { from: { ref: ["SALES_R_ORDERS"] }, columns: [{ ref: ["OrderID"] }] } },
      },
    },
    editorSettings: { SALES_V_ORDERS: { editor: { lastModifier: "GRAPHICALVIEWBUILDER" }, uiModel: asString ? JSON.stringify(uiModel) : uiModel } },
  };
}

test("correct connector geometry (entity 160 px, operator ~48 px) produces no warnings, also as object uiModel", () => {
  assert.deepEqual(validateView(graphical()).warnings, []);
  assert.deepEqual(validateView(graphical({ asString: false })).warnings, []);
  assert.deepEqual(validateView(graphical({ projectionLineStart: 250 })).warnings, [], "48-50 px operator width is tolerated");
});

test("connector starting ~100 px right of an operator node (generator used x + 160) is a stub connector warning", () => {
  const r = validateView(graphical({ projectionLineStart: 360 }));
  const w = r.warnings.find((x) => x.code === "VIEW_UI_CONNECTOR_OFFSET");
  assert.ok(w, JSON.stringify(r.warnings));
  assert.match(w.message, /line2.*x=360, 112 px right of the right edge \(x=248\).*RenameSymbol/);
  assert.match(w.fix, /x \+ 160/);
  assert.equal(w.path, "/editorSettings/SALES_V_ORDERS/uiModel/contents/line2/points");
  assert.equal(r.errors.length, 0);
});

test("very short connector lines are reported as stubs", () => {
  const r = validateView(graphical({ projectionLineEnd: 258 }));
  assert.deepEqual(codes(r), ["VIEW_UI_CONNECTOR_STUB"]);
  assert.match(r.warnings[0].message, /only 10 px long/);
});

test("entity symbols use their explicit width; a connector starting far left of the entity edge is flagged", () => {
  assert.deepEqual(codes(validateView(graphical({ entityLineStart: 60 }))), ["VIEW_UI_CONNECTOR_OFFSET"]);
});

test("malformed uiModel never throws: invalid JSON, odd points, missing symbols", () => {
  const bad = graphical();
  bad.editorSettings.SALES_V_ORDERS.uiModel = "{not json";
  assert.deepEqual(codes(validateView(bad)), ["VIEW_UI_MODEL_UNREADABLE"]);
  const odd = graphical({ extra: {
    l3: { classDefinition: "sap.cdw.querybuilder.ui.AssociationSymbol", points: "abc", sourceSymbol: "nope" },
    l4: { classDefinition: "sap.cdw.querybuilder.ui.AssociationSymbol", points: 42 },
    l5: { classDefinition: "sap.cdw.querybuilder.ui.AssociationSymbol", points: [{ x: 0, y: 0 }, { x: 100, y: 0 }], sourceSymbol: "missing" },
    l6: null,
  } });
  assert.deepEqual(validateView(odd).warnings, []);
  for (const payload of [null, 1, "x", [], { definitions: null }, { definitions: { V: { kind: "entity", elements: null } }, editorSettings: { V: { uiModel: 5 } } }, { definitions: { V: { query: { SET: { args: "x" } } } } }]) {
    assert.doesNotThrow(() => validateView(payload));
  }
  assert.equal(validateView(null).warnings[0].code, "VIEW_PAYLOAD");
  assert.deepEqual(parseConnectorPoints("1,2 3,4"), [{ x: 1, y: 2 }, { x: 3, y: 4 }]);
  assert.deepEqual(parseConnectorPoints("[[1,2],{\"x\":3,\"y\":4}]"), [{ x: 1, y: 2 }, { x: 3, y: 4 }]);
  assert.deepEqual(parseConnectorPoints("[broken"), []);
  assert.equal(uiModelContents("  "), undefined);
});

test("bundled knowledge examples do not throw", () => {
  for (const f of ["view-graphical-complex.json", "view-graphical-join.json", "view-dimension.json", "view-fact.json", "view-cube.json", "view-relational.json"]) {
    assert.doesNotThrow(() => validateView(example(f)));
  }
  assert.deepEqual(validateView(example("view-dimension.json")).warnings, []);
});

test("associations on a Graphical View are reported as info (not drawn on the canvas), never as a warning", () => {
  const p = graphical();
  p.definitions.SALES_V_ORDERS.elements._Product = { type: "cds.Association", target: "SALES_H_PRODUCT", on: [{ ref: ["OrderID"] }, "=", { ref: ["_Product", "OrderID"] }] };
  const r = validateView(p);
  assert.deepEqual(r.warnings, []);
  assert.ok(r.info.some((i) => i.code === "VIEW_UI_ASSOCIATIONS_NOT_DRAWN" && /up-right arrow badge/.test(i.message)));
});

// ── Compound / representative key of dimensions ───────────────────────────

function dimension({ rep = true, seq = true, pattern = "modelingPattern", ui = undefined } = {}) {
  const def = {
    kind: "entity",
    elements: {
      ControllingArea: { type: "cds.String", length: 4, key: true },
      CostCenter: { type: "cds.String", length: 10, key: true },
      CostCenterName: { type: "cds.String", length: 40 },
    },
  };
  if (pattern === "modelingPattern") def["@ObjectModel.modelingPattern"] = { "#": "ANALYTICAL_DIMENSION" };
  if (pattern === "dataCategory") def["@Analytics.dataCategory"] = { "#": "DIMENSION" };
  if (rep) def["@ObjectModel.representativeKey"] = { "=": "CostCenter" };
  if (seq) def["@DataWarehouse.compoundKeySequence"] = [{ "=": "ControllingArea" }, { "=": "CostCenter" }];
  const payload = { definitions: { SALES_H_COSTCENTER: def } };
  if (ui) {
    const contents = {
      out: { classDefinition: "sap.cdw.querybuilder.Output", name: "SALES_H_COSTCENTER", ...ui },
      el1: { classDefinition: "sap.cdw.querybuilder.Element", name: "ControllingArea" },
      el2: { classDefinition: "sap.cdw.querybuilder.Element", name: "CostCenter" },
    };
    payload.editorSettings = { SALES_H_COSTCENTER: { uiModel: JSON.stringify({ contents }) } };
  }
  return payload;
}

test("compound-key dimension with representative key and key sequence (CSN + uiModel by id or name) is clean", () => {
  assert.deepEqual(validateView(dimension()).warnings, []);
  assert.deepEqual(validateView(dimension({ ui: { representativeKey: "el2", compoundKeySequence: ["el1", "el2"] } })).warnings, []);
  assert.deepEqual(validateView(dimension({ ui: { representativeKey: "CostCenter", compoundKeySequence: "ControllingArea,CostCenter" } })).warnings, []);
});

test("compound-key dimension without representative key / key sequence warns (all dimension markers)", () => {
  for (const pattern of ["modelingPattern", "dataCategory"]) {
    const r = validateView(dimension({ rep: false, seq: false, pattern }));
    assert.deepEqual(codes(r), ["VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_MISSING", "VIEW_DIMENSION_REPRESENTATIVE_KEY_MISSING"]);
    assert.match(r.warnings.find((w) => w.code === "VIEW_DIMENSION_REPRESENTATIVE_KEY_MISSING").message, /text association.*design-time warning at the Output/);
    assert.match(r.warnings.find((w) => w.code === "VIEW_DIMENSION_REPRESENTATIVE_KEY_MISSING").fix, /"=": "CostCenter"/);
    assert.equal(r.errors.length, 0, "warnings only");
  }
  const semantic = dimension({ rep: false, seq: false, pattern: "none", ui: { semanticUsage: "Dimension" } });
  assert.ok(codes(validateView(semantic)).includes("VIEW_DIMENSION_REPRESENTATIVE_KEY_MISSING"));
});

test("non-dimensions and single-key dimensions are not checked for compound keys", () => {
  assert.deepEqual(validateView(dimension({ rep: false, seq: false, pattern: "none" })).warnings, []);
  const single = dimension({ rep: false, seq: false });
  single.definitions.SALES_H_COSTCENTER.elements.ControllingArea.key = false;
  assert.deepEqual(validateView(single).warnings, []);
});

test("representative key / key sequence inconsistent with the key or the uiModel Output node", () => {
  const badRep = dimension();
  badRep.definitions.SALES_H_COSTCENTER["@ObjectModel.representativeKey"] = { "=": "CostCenterName" };
  assert.ok(codes(validateView(badRep)).includes("VIEW_DIMENSION_REPRESENTATIVE_KEY_INVALID"));
  const badSeq = dimension();
  badSeq.definitions.SALES_H_COSTCENTER["@DataWarehouse.compoundKeySequence"] = [{ "=": "CostCenter" }];
  assert.deepEqual(codes(validateView(badSeq)), ["VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_INVALID"]);
  const order = dimension();
  order.definitions.SALES_H_COSTCENTER["@DataWarehouse.compoundKeySequence"] = [{ "=": "CostCenter" }, { "=": "ControllingArea" }];
  assert.match(validateView(order).warnings[0].message, /should be the last entry/);
  const ui = validateView(dimension({ ui: { compoundKeySequence: ["el2", "el1"] } }));
  assert.deepEqual(codes(ui), ["VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH", "VIEW_UI_REPRESENTATIVE_KEY_MISMATCH"]);
  assert.doesNotThrow(() => validateView(dimension({ ui: { representativeKey: { weird: true }, compoundKeySequence: "[broken" } })));
});

/** Observed Data Builder shape: Output.compoundKeySequence lists only the non-representative keys, keyed by element id. */
function observedDimension(keys, rep, uiSeqKeys, csnSeq = keys) {
  const elements = {};
  const contents = {};
  keys.forEach((k, i) => { elements[k] = { type: "cds.String", length: 10, key: true }; contents[`id-${i}`] = { classDefinition: "sap.cdw.querybuilder.Element", name: k }; });
  elements.Name = { type: "cds.String", length: 40 };
  const idOf = (k) => `id-${keys.indexOf(k)}`;
  contents.out = {
    classDefinition: "sap.cdw.querybuilder.Output",
    name: "SALES_H_DIM",
    representativeKey: idOf(rep),
    compoundKeySequence: Object.fromEntries(uiSeqKeys.map((k) => [idOf(k), { name: k }])),
  };
  return {
    definitions: {
      SALES_H_DIM: {
        kind: "entity",
        "@ObjectModel.modelingPattern": { "#": "ANALYTICAL_DIMENSION" },
        "@ObjectModel.representativeKey": { "=": rep },
        "@DataWarehouse.compoundKeySequence": csnSeq.map((k) => ({ "=": k })),
        elements,
      },
    },
    editorSettings: { SALES_H_DIM: { uiModel: JSON.stringify({ contents }) } },
  };
}

test("uiModel compoundKeySequence without the representative key (observed 2-key and 3-key shapes) is consistent", () => {
  assert.deepEqual(validateView(observedDimension(["ControllingArea", "CostCenter"], "CostCenter", ["ControllingArea"])).warnings, []);
  assert.deepEqual(validateView(observedDimension(["A", "B", "C"], "C", ["A", "B"])).warnings, []);
  // Full sequence incl. the representative key is accepted as well.
  assert.deepEqual(validateView(observedDimension(["A", "B", "C"], "C", ["A", "B", "C"])).warnings, []);
  // Element ids resolve via contents even when the value name is missing.
  const noName = observedDimension(["A", "B", "C"], "C", ["A", "B"]);
  const ui = JSON.parse(noName.editorSettings.SALES_H_DIM.uiModel);
  ui.contents.out.compoundKeySequence = { "id-0": {}, "id-1": {} };
  noName.editorSettings.SALES_H_DIM.uiModel = JSON.stringify(ui);
  assert.deepEqual(validateView(noName).warnings, []);
});

test("uiModel compoundKeySequence with different columns or order still warns", () => {
  const order = validateView(observedDimension(["A", "B", "C"], "C", ["B", "A"]));
  assert.deepEqual(codes(order), ["VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH"]);
  assert.match(order.warnings[0].message, /\(B, A\).*\(A, B, C\)/);
  assert.match(order.warnings[0].fix, /\(A, B\)/);
  assert.deepEqual(codes(validateView(observedDimension(["A", "B", "C"], "C", ["A"]))), ["VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH"]);
  assert.deepEqual(codes(validateView(observedDimension(["A", "B", "C"], "C", ["A", "C"]))), ["VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH"]);
  assert.deepEqual(codes(validateView(observedDimension(["ControllingArea", "CostCenter"], "CostCenter", ["CostCenter"]))), ["VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH"]);
});

// ── Result envelopes ──────────────────────────────────────────────────────

test("MCP read envelope and CLI result envelope are unwrapped; other payloads still report VIEW_PAYLOAD", () => {
  const view = observedDimension(["A", "B", "C"], "C", ["A", "B"]);
  const broken = observedDimension(["A", "B", "C"], "C", ["B", "A"]);
  const mcp = validateView({ space_id: "SPACE_A", object_type: "views", technical_name: "SALES_H_DIM", object: view });
  assert.deepEqual(mcp.warnings, []);
  assert.equal(mcp.view, "SALES_H_DIM");
  assert.ok(mcp.info.some((i) => i.code === "VIEW_PAYLOAD_UNWRAPPED" && /object/.test(i.message)));
  assert.deepEqual(codes(validateView({ object: JSON.stringify(broken) })), ["VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH"]);
  const cli = validateView({ ok: true, exitCode: 0, stdout: JSON.stringify(broken), stderr: "" });
  assert.deepEqual(codes(cli), ["VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH"]);
  assert.equal(unwrapEnvelope({ object: { stdout: JSON.stringify(view) } }).via, "object.stdout");
  assert.equal(unwrapEnvelope(view).via, undefined);
  for (const bad of [{ object: "not json" }, { stdout: "plain text" }, { object: { foo: 1 } }, { space_id: "SPACE_A" }]) {
    assert.deepEqual(codes(validateView(bad)), ["VIEW_PAYLOAD"]);
  }
});

// ── NULL constants in association key columns ─────────────────────────────

function unionView(nullInBranch2 = true, alias = true) {
  const fk = (b) => (nullInBranch2 && b === 2 ? { val: null, ...(alias ? { as: "ProductID" } : {}) } : { ref: ["ProductID"] });
  return {
    definitions: {
      SALES_V_UNION: {
        kind: "entity",
        elements: {
          OrderID: { type: "cds.String", length: 10, key: true },
          ProductID: { type: "cds.String", length: 18, "@ObjectModel.foreignKey.association": { "=": "_Product" } },
          _Product: { type: "cds.Association", target: "SALES_H_PRODUCT", on: [{ ref: ["ProductID"] }, "=", { ref: ["_Product", "ProductID"] }] },
        },
        query: { SET: { op: "union", all: true, args: [
          { SELECT: { from: { ref: ["SALES_R_ORDERS"] }, columns: [{ ref: ["OrderID"] }, fk(1)] } },
          { SELECT: { from: { ref: ["SALES_R_RETURNS"] }, columns: [{ ref: ["OrderID"] }, fk(2)] } },
        ] } },
      },
    },
  };
}

test("union branch that sets an association FK column to NULL warns (aliased and positional columns)", () => {
  const r = validateView(unionView());
  const w = r.warnings.find((x) => x.code === "VIEW_ASSOCIATION_KEY_NULL_CONSTANT");
  assert.ok(w);
  assert.match(w.message, /'ProductID'.*association _Product.*union branch 2.*constant NULL/);
  assert.equal(w.path, "/definitions/SALES_V_UNION/query/SET/args/1/SELECT/columns/1");
  assert.ok(codes(validateView(unionView(true, false))).includes("VIEW_ASSOCIATION_KEY_NULL_CONSTANT"));
  assert.deepEqual(validateView(unionView(false)).warnings, []);
});

test("projection with a NULL FK column warns; NULL in non-FK columns and casts of real columns do not", () => {
  const p = unionView(false);
  const def = p.definitions.SALES_V_UNION;
  def.query = { SELECT: { from: { ref: ["SALES_R_ORDERS"] }, columns: [{ ref: ["OrderID"] }, { func: "CAST", args: [{ val: null }], as: "ProductID" }] } };
  assert.match(validateView(p).warnings[0].message, /the projection.*any row/);
  def.query.SELECT.columns = [{ val: null, as: "OrderID" }, { ref: ["ProductID"], cast: { type: "cds.String" } }];
  assert.deepEqual(validateView(p).warnings, []);
});

test("finding lines for CLI warnings carry code, path and fix", () => {
  const lines = viewFindingLines(validateView(unionView()));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^View validation warning \[VIEW_ASSOCIATION_KEY_NULL_CONSTANT\] \/definitions\/SALES_V_UNION.* Fix: /);
});

// ── DSP_VIEW_VALIDATION=warn|strict|off ───────────────────────────────────

test("DSP_VIEW_VALIDATION parsing: warn (default), strict, off; unknown values mean warn", () => {
  assert.equal(viewValidationMode({}), "warn");
  assert.equal(viewValidationMode({ DSP_VIEW_VALIDATION: "" }), "warn");
  assert.equal(viewValidationMode({ DSP_VIEW_VALIDATION: "warn" }), "warn");
  assert.equal(viewValidationMode({ DSP_VIEW_VALIDATION: "strict" }), "strict");
  assert.equal(viewValidationMode({ DSP_VIEW_VALIDATION: " STRICT " }), "strict");
  assert.equal(viewValidationMode({ DSP_VIEW_VALIDATION: "off" }), "off");
  assert.equal(viewValidationMode({ DSP_VIEW_VALIDATION: "block" }), "warn");
});

test("strict blocking codes are exactly the definite view/layout bugs", () => {
  assert.deepEqual([...STRICT_BLOCKING_CODES].sort(), [
    "VIEW_ASSOCIATION_KEY_NULL_CONSTANT",
    "VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_INVALID",
    "VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_MISSING",
    "VIEW_DIMENSION_REPRESENTATIVE_KEY_INVALID",
    "VIEW_DIMENSION_REPRESENTATIVE_KEY_MISSING",
    "VIEW_UI_CONNECTOR_OFFSET",
    "VIEW_UI_CONNECTOR_STUB",
    "VIEW_UI_MODEL_UNREADABLE",
  ]);
  for (const code of ["VIEW_UI_ASSOCIATIONS_NOT_DRAWN", "VIEW_UI_REPRESENTATIVE_KEY_MISMATCH", "VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH", "VIEW_PAYLOAD", "VIEW_PAYLOAD_UNWRAPPED", "VIEW_CHECK_FAILED"]) {
    assert.equal(STRICT_BLOCKING_CODES.has(code), false, code);
  }
});

test("strictBlockingFindings: blocking codes from real validations; UI mismatches and info never block", () => {
  const blockingCodes = (p) => strictBlockingFindings(validateView(p)).map((f) => f.code).sort();
  assert.deepEqual(blockingCodes(unionView()), ["VIEW_ASSOCIATION_KEY_NULL_CONSTANT"]);
  assert.deepEqual(blockingCodes(graphical({ projectionLineStart: 360 })), ["VIEW_UI_CONNECTOR_OFFSET"]);
  assert.deepEqual(blockingCodes(graphical({ projectionLineEnd: 258 })), ["VIEW_UI_CONNECTOR_STUB"]);
  assert.deepEqual(blockingCodes(dimension({ rep: false, seq: false })), ["VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_MISSING", "VIEW_DIMENSION_REPRESENTATIVE_KEY_MISSING"]);
  const unreadable = graphical();
  unreadable.editorSettings.SALES_V_ORDERS.uiModel = "{not json";
  assert.deepEqual(blockingCodes(unreadable), ["VIEW_UI_MODEL_UNREADABLE"]);
  // Non-blocking: uiModel Output node mismatches (warnings) and associations not drawn (info).
  const mismatch = validateView(dimension({ ui: { compoundKeySequence: ["el2", "el1"] } }));
  assert.equal(mismatch.warning_count, 2);
  assert.deepEqual(strictBlockingFindings(mismatch), []);
  const drawn = graphical();
  drawn.definitions.SALES_V_ORDERS.elements._Product = { type: "cds.Association", target: "SALES_H_PRODUCT", on: [{ ref: ["OrderID"] }, "=", { ref: ["_Product", "OrderID"] }] };
  assert.deepEqual(strictBlockingFindings(validateView(drawn)), []);
  assert.deepEqual(strictBlockingFindings(validateView({ nothing: true })), [], "VIEW_PAYLOAD does not block");
});

test("formatStrictBlockError lists codes, paths, fixes and the DSP_VIEW_VALIDATION=warn override", () => {
  const result = validateView(unionView());
  const message = formatStrictBlockError(result);
  assert.match(message, /^Safeguard: view validation failed \(DSP_VIEW_VALIDATION=strict\) for view 'SALES_V_UNION'; nothing was sent/);
  assert.match(message, /Blocking codes: VIEW_ASSOCIATION_KEY_NULL_CONSTANT\./);
  assert.match(message, /- \[VIEW_ASSOCIATION_KEY_NULL_CONSTANT\] \/definitions\/SALES_V_UNION\/query\/SET\/args\/1\/SELECT\/columns\/1: .* Fix: /);
  assert.match(message, /validate_view/);
  assert.match(message, /DSP_VIEW_VALIDATION=warn/);
  const many = { ...result, warnings: Array.from({ length: 25 }, () => result.warnings[0]) };
  assert.match(formatStrictBlockError(many, undefined, 20), /5 more blocking finding/);
});
