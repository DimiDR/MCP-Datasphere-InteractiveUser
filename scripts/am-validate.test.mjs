import { test } from "node:test";
import assert from "node:assert/strict";
import { analyticModelSourceNames, parseOnCondition, validateAnalyticModel } from "../dist/am-validate.js";

const INF = "∞";
const markers = {
  kind: "entity",
  "@ObjectModel.modelingPattern": { "#": "ANALYTICAL_CUBE" },
  "@ObjectModel.supportedCapabilities": [{ "#": "ANALYTICAL_PROVIDER" }, { "#": "_DWC_AM_EDITABLE_DIMENSION_NAMES" }],
  "@DataWarehouse.editorType": { "#": "DWCQueryModelEditor" },
  "@DataWarehouse.hanaCatalog.viewType": { "#": "CALCULATION_VIEW" },
};

/** Fact JOURNAL with compound-key cost center dimension (ControllingArea + CostCenter) and a day time dimension. */
function model({ mapCompound = true, usedFor = true, timeColumn = "PostingDate", exposeArea = true } = {}) {
  const ccOn = [{ ref: ["CostCenter"] }, "=", { ref: [`_CC${INF}0`, "CostCenter"] }];
  if (mapCompound) ccOn.push("and", { ref: ["ControllingArea"] }, "=", { ref: [`_CC${INF}0`, "ControllingArea"] });
  const attributes = {
    CostCenter: { attributeType: "AnalyticModelAttributeType.FactSourceAttribute", attributeMapping: { J: { key: "CostCenter" } }, text: "CostCenter", ...(usedFor ? { usedForDimensionSourceKey: "0" } : {}) },
    [timeColumn]: { attributeType: "AnalyticModelAttributeType.FactSourceAttribute", attributeMapping: { J: { key: timeColumn } }, text: timeColumn, usedForDimensionSourceKey: "1" },
    CostCenterName: { attributeType: "AnalyticModelAttributeType.DimensionSourceAttribute", sourceKey: "0", key: "CostCenterName", text: "Cost Center" },
    CALWEEK: { attributeType: "AnalyticModelAttributeType.DimensionSourceAttribute", sourceKey: "1", key: "CALWEEK", text: "Week" },
  };
  if (exposeArea) attributes.ControllingArea = { attributeType: "AnalyticModelAttributeType.FactSourceAttribute", attributeMapping: { J: { key: "ControllingArea" } }, text: "ControllingArea" };
  const elements = Object.fromEntries(Object.keys(attributes).map((a) => [a, {}]));
  elements.CostCenter = { "@ObjectModel.foreignKey.association": { "=": `_CC${INF}0` } };
  elements[timeColumn] = { "@ObjectModel.foreignKey.association": { "=": `_DAY${INF}1` } };
  elements.Amount = {};
  elements.AmountAux = {};
  elements[`_CC${INF}0`] = { type: "cds.Association", target: "DIM_CC", on: ccOn };
  elements[`_DAY${INF}1`] = { type: "cds.Association", target: "SAP.TIME.VIEW_DIMENSION_DAY", on: [{ ref: [timeColumn] }, "=", { ref: [`_DAY${INF}1`, "DATE_SQL"] }] };
  return {
    definitions: { AM_J: { ...markers, elements } },
    businessLayerDefinitions: {
      AM_J: {
        sourceModel: {
          factSources: { J: { dataEntity: { key: "FACT_J" } } },
          dimensionSources: {
            0: { text: "CostCenter", dataEntity: { key: "DIM_CC" }, associationContexts: [{ sourceKey: "J", sourceType: "AnalyticModelSourceType.Fact", associationSteps: ["_CC"] }] },
            1: { text: timeColumn, dataEntity: { key: "SAP.TIME.VIEW_DIMENSION_DAY" }, associationContexts: [{ sourceKey: "J", sourceType: "AnalyticModelSourceType.Fact", associationSteps: ["_DAY"] }] },
          },
        },
        attributes,
        measures: {
          Amount: { measureType: "AnalyticModelMeasureType.FactSourceMeasure", measureMapping: { J: { key: "Amount" } } },
          AmountAux: { measureType: "AnalyticModelMeasureType.FactSourceMeasure", measureMapping: { J: { key: "AmountAux" } }, isAuxiliary: true },
        },
      },
    },
  };
}

function sources({ representativeKey = true, timeType = "cds.Date", auxIsMeasure = true } = {}) {
  return {
    FACT_J: {
      elements: {
        CostCenter: { type: "cds.String", length: 10 },
        ControllingArea: { type: "cds.String", length: 4 },
        PostingDate: { type: timeType, ...(timeType === "cds.String" ? { length: 8 } : {}) },
        PostingDateSQL: { type: "cds.Date" },
        Amount: { type: "cds.Decimal", "@AnalyticsDetails.measureType": { "#": "BASE" } },
        AmountAux: { type: "cds.Decimal", ...(auxIsMeasure ? { "@AnalyticsDetails.measureType": { "#": "BASE" } } : {}) },
      },
    },
    DIM_CC: {
      "@ObjectModel.modelingPattern": { "#": "ANALYTICAL_DIMENSION" },
      ...(representativeKey ? { "@ObjectModel.representativeKey": { "=": "CostCenter" } } : {}),
      elements: {
        ControllingArea: { type: "cds.String", length: 4, key: true },
        CostCenter: { type: "cds.String", length: 10, key: true },
        CostCenterName: { type: "cds.String", length: 40 },
      },
    },
    "SAP.TIME.VIEW_DIMENSION_DAY": {
      elements: { DATE_SQL: { type: "cds.Date", key: true }, CALWEEK: { type: "cds.String", length: 6 } },
    },
  };
}

const codes = (r) => r.errors.map((e) => e.code).sort();

test("a correct compound-key + time-dimension model validates clean and lists auxiliary measures", () => {
  const r = validateAnalyticModel(model(), { sources: sources() });
  assert.deepEqual(r.errors, []);
  assert.equal(r.valid, true);
  assert.deepEqual(r.auxiliary_measures, ["AmountAux"]);
  assert.deepEqual(r.checked_sources, ["DIM_CC", "FACT_J", "SAP.TIME.VIEW_DIMENSION_DAY"]);
  const cc = r.dimensions.find((d) => d.key === "0");
  assert.deepEqual(cc.dimension_keys, ["ControllingArea", "CostCenter"]);
  assert.equal(cc.representative_key, "CostCenter");
  assert.equal(cc.mapping_attribute, "CostCenter");
  assert.ok(r.info.some((i) => i.code === "AM_TIME_DIMENSION"));
  assert.deepEqual(analyticModelSourceNames(model()), { facts: ["FACT_J"], dimensions: ["DIM_CC", "SAP.TIME.VIEW_DIMENSION_DAY"] });
});

test("missing usedForDimensionSourceKey is reported like the Data Builder, with the FK attribute to fix (E.3.2)", () => {
  const r = validateAnalyticModel(model({ usedFor: false }));
  const e = r.errors.find((x) => x.code === "AM_DIMENSION_MAPPING_ATTRIBUTE_MISSING");
  assert.match(e.message, /no mapping attribute found for dimension "0"/);
  assert.match(e.fix, /"usedForDimensionSourceKey": "0".*'CostCenter'/);
  assert.equal(r.valid, false);
});

test("compound keys: representative key, unmapped key and missing mapping attribute (ControllingArea) are errors", () => {
  assert.deepEqual(codes(validateAnalyticModel(model(), { sources: sources({ representativeKey: false }) })), ["AM_DIMENSION_REPRESENTATIVE_KEY_MISSING"]);
  const unmapped = validateAnalyticModel(model({ mapCompound: false }), { sources: sources() });
  assert.ok(unmapped.errors.some((e) => e.code === "AM_COMPOUND_KEY_NOT_MAPPED" && /ControllingArea/.test(e.message)));
  const notExposed = validateAnalyticModel(model({ exposeArea: false }), { sources: sources() });
  assert.ok(notExposed.errors.some((e) => e.code === "AM_COMPOUND_KEY_MAPPING_ATTRIBUTE_MISSING" && /ControllingArea/.test(e.message)));
  const badRep = sources();
  badRep.DIM_CC["@ObjectModel.representativeKey"] = { "=": "CostCenterName" };
  assert.ok(codes(validateAnalyticModel(model(), { sources: badRep })).includes("AM_DIMENSION_REPRESENTATIVE_KEY_INVALID"));
});

test("UI-built duplicated attributes (e.g. ControllingArea_CC -> fact column ControllingArea) are resolved, no false positives", () => {
  // Shape of Data Builder models: the AM association joins from a duplicated attribute (duplicated: true,
  // usedForDimensionSourceKey) whose attributeMapping points to the fact column; the AM element name is not a fact column.
  const ui = (mappedColumn = "ControllingArea") => {
    const m = model({ exposeArea: true });
    const bl = m.businessLayerDefinitions.AM_J;
    bl.attributes.ControllingArea_CC = { text: "Controlling area", attributeMapping: { J: { key: mappedColumn } }, attributeType: "AnalyticModelAttributeType.FactSourceAttribute", duplicated: true, usedForDimensionSourceKey: "0" };
    const els = m.definitions.AM_J.elements;
    els.ControllingArea_CC = { "@UI.hidden": true };
    els[`_CC${INF}0`].on = [{ ref: ["ControllingArea_CC"] }, "=", { ref: [`_CC${INF}0`, "ControllingArea"] }, "and", { ref: ["CostCenter"] }, "=", { ref: [`_CC${INF}0`, "CostCenter"] }];
    return m;
  };
  const r = validateAnalyticModel(ui(), { sources: sources() });
  assert.deepEqual(r.errors, []);
  assert.equal(r.valid, true);
  const broken = validateAnalyticModel(ui("NO_SUCH_COLUMN"), { sources: sources() });
  assert.ok(broken.errors.some((e) => e.code === "AM_ASSOCIATION_COLUMN_MISSING" && /'NO_SUCH_COLUMN' \(AM attribute 'ControllingArea_CC'\)/.test(e.message)));
});

test("time dimension DAY must be joined from a cds.Date column (YYYYMMDD strings are rejected)", () => {
  const r = validateAnalyticModel(model(), { sources: sources({ timeType: "cds.String" }) });
  const e = r.errors.find((x) => x.code === "AM_TIME_DIMENSION_TYPE");
  assert.match(e.message, /PostingDate.*cds.String\(8\).*expected cds.Date/);
  assert.ok(r.errors.some((x) => x.code === "AM_ASSOCIATION_TYPE_MISMATCH"));
  assert.deepEqual(validateAnalyticModel(model({ timeColumn: "PostingDateSQL" }), { sources: sources({ timeType: "cds.String" }) }).errors, []);
  const unknown = model();
  unknown.businessLayerDefinitions.AM_J.sourceModel.dimensionSources[1].dataEntity.key = "SAP.TIME.VIEW_DIMENSION_CALWEEK";
  assert.ok(validateAnalyticModel(unknown).warnings.some((w) => w.code === "AM_TIME_DIMENSION_UNKNOWN" && /VIEW_DIMENSION_DAY/.test(w.message)));
});

test("measures must be measures in the fact view and not share a column; columns and markers are checked", () => {
  assert.ok(codes(validateAnalyticModel(model(), { sources: sources({ auxIsMeasure: false }) })).includes("AM_MEASURE_NOT_A_MEASURE"));
  const dup = model();
  dup.businessLayerDefinitions.AM_J.measures.AmountAux.measureMapping.J.key = "Amount";
  assert.ok(codes(validateAnalyticModel(dup)).includes("AM_MEASURE_DUPLICATE_MAPPING"));
  const missingColumn = model();
  missingColumn.businessLayerDefinitions.AM_J.attributes.CostCenterName.key = "NOPE";
  assert.ok(codes(validateAnalyticModel(missingColumn, { sources: sources() })).includes("AM_DIMENSION_ATTRIBUTE_COLUMN_MISSING"));
  const noMarkers = model();
  delete noMarkers.definitions.AM_J["@DataWarehouse.editorType"];
  noMarkers.definitions.AM_J["@ObjectModel.supportedCapabilities"] = [];
  assert.ok(validateAnalyticModel(noMarkers, { name: "AM_J" }).errors.filter((e) => e.code === "AM_MARKER").length >= 3);
  assert.equal(validateAnalyticModel({ foo: 1 }).errors[0].code, "AM_PAYLOAD");
  const noBl = model();
  delete noBl.businessLayerDefinitions;
  assert.equal(validateAnalyticModel(noBl).errors[0].code, "AM_BUSINESS_LAYER");
});

test("on-condition parsing handles ∞ aliases, $projection and bare association names", () => {
  assert.deepEqual(parseOnCondition([{ ref: ["A"] }, "=", { ref: [`_X${INF}0`, "K1"] }, "and", { ref: ["$projection", "B"] }, "=", { ref: ["_X", "K2"] }], `_X${INF}0`),
    [{ local: "A", remote: "K1" }, { local: "B", remote: "K2" }]);
  assert.deepEqual(parseOnCondition("nope", "_X"), []);
});
