import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Fake CLI: answers from state.json next to it and logs every argv to calls.log. No tenant access.
const work = mkdtempSync(join(tmpdir(), "dsp-update-test-"));
const fakeCli = join(work, "fake-cli.mjs");
writeFileSync(fakeCli, `
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const dir = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const clean = []; for (let i = 0; i < args.length; i++) { if (["--host", "--secrets-file"].includes(args[i])) { i++; continue; } clean.push(args[i]); }
let payload; const f = clean.indexOf("--file-path"); if (f >= 0) { try { payload = JSON.parse(readFileSync(clean[f + 1], "utf8")); } catch {} }
appendFileSync(join(dir, "calls.log"), JSON.stringify({ args: clean, payload }) + "\\n");
const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
const name = clean[clean.indexOf("--technical-name") + 1];
const key = [clean[1], clean[2], clean.includes("--technical-name") ? name : ""].join(" ").trim();
const r = state[key] ?? state[clean[1] + " " + clean[2]] ?? { stdout: "ok" };
if (r.stdout) process.stdout.write(typeof r.stdout === "string" ? r.stdout : JSON.stringify(r.stdout));
if (r.stderr) process.stderr.write(r.stderr);
process.exit(r.code ?? 0);
`);
const tokenFile = join(work, "token.json");
writeFileSync(tokenFile, JSON.stringify({ access_token: "test", expires_at: Date.now() + 3600000 }));
Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_CLIENT_SECRET: "test",
  DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
  DSP_CLI_PATH: fakeCli, DSP_CLI_HOME: join(work, "cli-home"), DSP_TOKEN_FILE: tokenFile, DSP_ACCESS_TOKEN: "",
});

const { authorizeCli, parsePolicy } = await import("../dist/policy.js");
const { checkedObjectPayload, payloadObjectNames } = await import("../dist/object-safeguard.js");
const { cliFailureHints } = await import("../dist/cli-cache.js");
const { config } = await import("../dist/config.js");
const { objectPayloadPreChecks, datasphereCliRun } = await import("../dist/cli.js");
const ops = await import("../dist/object-ops.js");
const { clearCache } = await import("../dist/cache.js");

config.tokenFile = tokenFile;
config.cli.path = fakeCli;
const write = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "MY_SPACE" });
const guarded = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOW_DELETE: "true", DSP_ALLOWED_WRITE_SPACES: "MY_SPACE", DSP_PROTECTED_OBJECT_PREFIXES: "MY_" });
config.policy = write;

const view = (name, extra = {}) => ({ definitions: { [name]: { kind: "entity", "@EndUserText.label": name, elements: { ID: { type: "cds.String", length: 10, key: true } }, ...extra } } });
const setState = (state) => { writeFileSync(join(work, "state.json"), JSON.stringify(state)); rmSync(join(work, "calls.log"), { force: true }); clearCache(); };
const calls = () => existsSync(join(work, "calls.log")) ? readFileSync(join(work, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const actions = () => calls().map((c) => `${c.args[1]} ${c.args[2]}${c.args.includes("--technical-name") ? " " + c.args[c.args.indexOf("--technical-name") + 1] : ""}`);
process.on("exit", () => rmSync(work, { recursive: true, force: true }));

// ── Limitations #2/#3/#23: update with --technical-name ───────────────────

test("update accepts --technical-name and requires it (CLI: PUT .../{technicalName}, otherwise interactive prompt)", () => {
  for (const type of ["views", "local-tables", "analytic-models", "replication-flows", "task-chains"]) {
    const args = ["objects", type, "update", "--space", "MY_SPACE", "--technical-name", "X_A", "--file-path", "x.json", "--no-deploy"];
    assert.deepEqual(authorizeCli(write, args), args);
    assert.throws(() => authorizeCli(write, ["objects", type, "update", "--space", "MY_SPACE", "--file-path", "x.json"]), /requires --technical-name.*prompts interactively/);
  }
  assert.throws(() => authorizeCli(write, ["objects", "views", "update", "--space", "MY_SPACE", "--technical-name", "../X", "--input", "{}"]), /invalid --technical-name/);
  assert.throws(() => authorizeCli(write, ["objects", "views", "update", "--space", "OTHER", "--technical-name", "X", "--input", "{}"]), /DSP_ALLOWED_WRITE_SPACES/);
  assert.throws(() => authorizeCli(parsePolicy({}), ["objects", "views", "update", "--space", "MY_SPACE", "--technical-name", "X", "--input", "{}"]), /write disabled/);
  // create keeps rejecting --technical-name, now with an actionable hint.
  assert.throws(() => authorizeCli(write, ["objects", "views", "create", "--space", "MY_SPACE", "--technical-name", "X", "--input", "{}"]), /create takes the object name from the payload.*update/);
  const prefixed = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "MY_SPACE", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "ABC_" });
  authorizeCli(prefixed, ["objects", "views", "update", "--space", "MY_SPACE", "--technical-name", "ABC_V", "--input", "{}"]);
  assert.throws(() => authorizeCli(prefixed, ["objects", "views", "update", "--space", "MY_SPACE", "--technical-name", "OTHER", "--input", "{}"]), /PREFIXES/);
  // Folder updates use the folder name pattern.
  authorizeCli(write, ["objects", "folders", "update", "--space", "MY_SPACE", "--technical-name", "Folder_ABCDEFGH", "--input", "{}"]);
  assert.throws(() => authorizeCli(write, ["objects", "folders", "update", "--space", "MY_SPACE", "--technical-name", "X", "--input", "{}"]), /invalid --technical-name/);
});

test("update payload must define exactly the --technical-name object (no overwrite under a wrong name)", () => {
  const args = (name, payload, type = "views") => authorizeCli(write, ["objects", type, "update", "--space", "MY_SPACE", "--technical-name", name, "--input", JSON.stringify(payload)]);
  assert.deepEqual(JSON.parse(checkedObjectPayload(write, args("V_A", view("V_A")), process.cwd())), view("V_A"));
  assert.throws(() => checkedObjectPayload(write, args("V_A", view("V_B")), process.cwd()), /not defined in the payload root 'definitions' \(found: V_B\)/);
  const rf = { replicationflows: { RF_A: { kind: "sap.dis.replicationflow", contents: { replicationTasks: [] } } } };
  assert.ok(checkedObjectPayload(write, args("RF_A", rf, "replication-flows"), process.cwd()));
  assert.throws(() => checkedObjectPayload(write, args("RF_B", rf, "replication-flows"), process.cwd()), /replicationflows/);
  assert.throws(() => checkedObjectPayload(write, args("V_A", "not json"), process.cwd()));
  const folder = { Folder_ABCDEFGH: { _kind: "sap.repo.folder", _folderProperties: { name: "A" } } };
  assert.ok(checkedObjectPayload(write, args("Folder_ABCDEFGH", folder, "folders"), process.cwd()));
  assert.throws(() => checkedObjectPayload(write, args("Folder_ZZZZZZZZ", folder, "folders"), process.cwd()), /does not match the folder/);
});

test("DSP_PROTECTED_OBJECT_PREFIXES blocks update/delete/move and payloads that would write protected objects", () => {
  assert.deepEqual(guarded.protectedObjectPrefixes, ["MY_"]);
  assert.deepEqual(parsePolicy({}).protectedObjectPrefixes, []);
  assert.throws(() => parsePolicy({ DSP_PROTECTED_OBJECT_PREFIXES: "*" }));
  for (const action of ["update", "delete", "move-to-folder"]) {
    const extra = action === "update" ? ["--input", JSON.stringify(view("MY_R_AM"))] : [];
    assert.throws(() => authorizeCli(guarded, ["objects", "views", action, "--space", "MY_SPACE", "--technical-name", "MY_R_AM", ...extra]), /protected by DSP_PROTECTED_OBJECT_PREFIXES/);
  }
  authorizeCli(guarded, ["objects", "views", "read", "--space", "MY_SPACE", "--technical-name", "MY_R_AM"]);
  const create = (payload, type = "views") => checkedObjectPayload(guarded, authorizeCli(guarded, ["objects", type, "create", "--space", "MY_SPACE", "--input", JSON.stringify(payload)]), process.cwd());
  assert.throws(() => create(view("MY_H_X")), /protected/);
  assert.ok(create(view("AD_X")));
  const rf = { replicationflows: { AA_RF: { kind: "sap.dis.replicationflow", contents: { replicationTasks: [{ name: "t", loadType: "INITIAL_ONLY", targetObject: { name: "MY_L_T" } }] } } } };
  assert.deepEqual(payloadObjectNames(rf).sort(), ["AA_RF", "MY_L_T"]);
  assert.throws(() => create(rf, "replication-flows"), /'MY_L_T' is protected/);
});

test("tenants.json policy.protectedObjectPrefixes maps to the protection list", async () => {
  const { buildTenant } = await import("../dist/tenant-registry.js");
  const tenant = buildTenant({
    id: "t1", tenantUrl: "https://t1.example.invalid",
    oauth: { clientId: "c", clientSecretRef: "env:X", authorizeUrl: "https://t1.example.invalid/a", tokenUrl: "https://t1.example.invalid/t" },
    policy: { allowWrite: true, writeSpaces: ["DEV"], protectedObjectPrefixes: ["MY_"] },
  }, work);
  assert.deepEqual(tenant.policy.protectedObjectPrefixes, ["MY_"]);
});

test("failure hints explain that create is not an upsert", () => {
  const hints = cliFailureHints("", "Failed to create an object from a JSON file or input string");
  assert.ok(hints.some((h) => /not an upsert.*update --space <id> --technical-name/.test(h)));
});

// ── Pre-checks in datasphere_cli_run (#1, #11, #12, #21) ──────────────────

const amPayload = (withMapping) => ({
  definitions: {
    AM_X: {
      kind: "entity",
      "@ObjectModel.modelingPattern": { "#": "ANALYTICAL_CUBE" },
      "@ObjectModel.supportedCapabilities": [{ "#": "ANALYTICAL_PROVIDER" }, { "#": "_DWC_AM_EDITABLE_DIMENSION_NAMES" }],
      "@DataWarehouse.editorType": { "#": "DWCQueryModelEditor" },
      "@DataWarehouse.hanaCatalog.viewType": { "#": "CALCULATION_VIEW" },
      elements: {
        KUNNR: { "@ObjectModel.foreignKey.association": { "=": "_C∞0" } },
        AMOUNT: {},
        "_C∞0": { type: "cds.Association", target: "DIM_C", on: [{ ref: ["KUNNR"] }, "=", { ref: ["_C∞0", "KUNNR"] }] },
      },
    },
  },
  businessLayerDefinitions: {
    AM_X: {
      sourceModel: {
        factSources: { F: { dataEntity: { key: "FACT" } } },
        dimensionSources: { 0: { text: "KUNNR", dataEntity: { key: "DIM_C" }, associationContexts: [{ sourceKey: "F", sourceType: "AnalyticModelSourceType.Fact", associationSteps: ["_C"] }] } },
      },
      attributes: { KUNNR: { attributeType: "AnalyticModelAttributeType.FactSourceAttribute", attributeMapping: { F: { key: "KUNNR" } }, text: "KUNNR", ...(withMapping ? { usedForDimensionSourceKey: "0" } : {}) } },
      measures: { AMOUNT: { measureType: "AnalyticModelMeasureType.FactSourceMeasure", measureMapping: { F: { key: "AMOUNT" } } } },
    },
  },
});

test("analytic model create/update payloads are validated before the CLI runs (warn by default, block on request)", () => {
  const args = (p) => ["objects", "analytic-models", "create", "--space", "MY_SPACE", "--input", JSON.stringify(p)];
  const bad = objectPayloadPreChecks(args(amPayload(false)), process.cwd(), undefined);
  assert.ok(bad.warnings.some((w) => /no mapping attribute found for dimension "0"/.test(w) && /usedForDimensionSourceKey/.test(w)));
  assert.deepEqual(objectPayloadPreChecks(args(amPayload(true)), process.cwd(), undefined).warnings, []);
  process.env.DSP_AM_VALIDATION = "block";
  try {
    assert.throws(() => objectPayloadPreChecks(args(amPayload(false)), process.cwd(), undefined), /DSP_AM_VALIDATION=block/);
    process.env.DSP_AM_VALIDATION = "off";
    assert.deepEqual(objectPayloadPreChecks(args(amPayload(false)), process.cwd(), undefined).warnings, []);
    process.env.DSP_AM_VALIDATION = "maybe";
    assert.throws(() => objectPayloadPreChecks(args(amPayload(false)), process.cwd(), undefined), /must be warn, block or off/);
  } finally { delete process.env.DSP_AM_VALIDATION; }
});

const rfPayload = { replicationflows: { RF_A: { kind: "sap.dis.replicationflow", contents: { replicationTasks: [
  { name: "t1", loadType: "INITIAL_ONLY", targetObject: { name: "T_EXISTS", metadata: { isNew: true } } },
  { name: "t2", loadType: "INITIAL_ONLY", targetObject: { name: "T_MISSING", metadata: { isNew: true } } },
] } } } };

test("replication flow create warns about isNew targets and reports missing target tables after the save (#1)", async () => {
  setState({
    "replication-flows create": { stdout: "Saved and deployed 'RF_A' in 'MY_SPACE'" },
    "local-tables list": { stdout: [{ technicalName: "T_EXISTS" }] },
  });
  const r = await datasphereCliRun({ args: ["objects", "replication-flows", "create", "--space", "MY_SPACE", "--input", JSON.stringify(rfPayload)] });
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => /metadata.isNew: true \(T_EXISTS, T_MISSING\)/.test(w)));
  assert.deepEqual(r.post_checks.replication_targets.missing, ["T_MISSING"]);
  assert.ok(r.warnings.some((w) => /T_MISSING do not exist/.test(w)));
  assert.deepEqual(actions(), ["replication-flows create", "local-tables list"]);
});

// ── update_object end-to-end against the fake CLI ─────────────────────────

const base = { objectType: "views", spaceId: "MY_SPACE", technicalName: "V_A", payload: JSON.stringify(view("V_A")), confirmOverwrite: true };

test("update_object needs confirm_overwrite and a matching payload before any CLI call", async () => {
  setState({});
  await assert.rejects(() => ops.updateObject({ ...base, confirmOverwrite: false }), /confirm_overwrite: true/);
  await assert.rejects(() => ops.updateObject({ ...base, payload: JSON.stringify(view("V_B")) }), /not defined in the payload root/);
  await assert.rejects(() => ops.updateObject({ ...base, spaceId: "OTHER" }), /DSP_ALLOWED_WRITE_SPACES/);
  await assert.rejects(() => ops.updateObject({ ...base, objectType: "folders" }), /Unsupported object_type/);
  config.policy = guarded;
  try {
    await assert.rejects(() => ops.updateObject({ ...base, technicalName: "MY_V", payload: JSON.stringify(view("MY_V")) }), /protected/);
  } finally { config.policy = write; }
  assert.deepEqual(calls(), []);
});

test("move_objects_to_folder rejects protected or non-matching names before any CLI call (also no folder/type lookup)", async () => {
  const { moveObjectsToFolder } = await import("../dist/folders.js");
  setState({});
  config.policy = guarded;
  try {
    await assert.rejects(() => moveObjectsToFolder({ spaceId: "MY_SPACE", folder: "Folder_ABCDEFGH", objects: [{ technical_name: "AA_OK", type: "views" }, { technical_name: "MY_R_AM" }] }), /'MY_R_AM' is protected/);
  } finally { config.policy = write; }
  config.policy = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "MY_SPACE", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "AA_" });
  try {
    await assert.rejects(() => moveObjectsToFolder({ spaceId: "MY_SPACE", objects: [{ technical_name: "BB_X", type: "views" }] }), /DSP_ALLOW_WRITE_OBJECT_PREFIXES/);
  } finally { config.policy = write; }
  assert.deepEqual(calls(), []);
});

test("update_object reads, updates with --technical-name and reads back (#2, #23)", async () => {
  setState({
    "views read V_A": { stdout: view("V_A", { _meta: { modificationDate: "2026-12-13T13:41:06Z", deploymentDate: "2026-12-13T13:41:18Z" } }) },
    "views update V_A": { stdout: "Saved and deployed 'V_A' in 'MY_SPACE'" },
  });
  const r = await ops.updateObject({ ...base, noDeploy: true, folder: "Folder_MYFOLDER" });
  assert.equal(r.ok, true);
  assert.equal(r.operation, "update");
  assert.deepEqual(actions(), ["views read V_A", "views list", "views update V_A", "views read V_A", "views list"]);
  const update = calls()[2];
  assert.ok(update.args.includes("--no-deploy"));
  assert.ok(update.args.includes("--file-path"), "payload goes through the checked snapshot");
  assert.equal(update.payload.definitions.V_A._meta.dependencies.folderAssignment, "Folder_MYFOLDER");
  assert.equal(r.before.deployment_date, "2026-12-13T13:41:18.000Z");
  assert.ok(r.warnings.some((w) => /Folder_MYFOLDER was sent.*read-back shows no folder/.test(w)));
});

test("update_object refuses missing objects unless upsert, then uses create (#3)", async () => {
  setState({ "views read V_A": { stderr: "Failed to read the JSON definition of an object", code: 1 }, "views create": { stdout: "Saved" } });
  await assert.rejects(() => ops.updateObject(base), /does not exist.*upsert: true/);
  assert.deepEqual(actions(), ["views read V_A"]);
  setState({ "views read V_A": { stderr: "Failed to read the JSON definition of an object", code: 1 }, "views create": { stdout: "Saved" } });
  const r = await ops.updateObject({ ...base, upsert: true });
  assert.equal(r.operation, "create");
  assert.deepEqual(actions(), ["views read V_A", "views create", "views read V_A", "views list"]);
  assert.ok(!calls()[1].args.includes("--technical-name"));
});

test("update_object blocks analytic models with Data Builder validation errors (#11, #12, #21)", async () => {
  const fact = { definitions: { FACT: { kind: "entity", elements: { KUNNR: { type: "cds.String", length: 10 }, AMOUNT: { type: "cds.Decimal", "@AnalyticsDetails.measureType": { "#": "BASE" } } } } } };
  const dim = { definitions: { DIM_C: { kind: "entity", "@ObjectModel.modelingPattern": { "#": "ANALYTICAL_DIMENSION" }, elements: { KUNNR: { type: "cds.String", length: 10, key: true }, LAND1: { type: "cds.String", length: 3 } } } } };
  const state = { "analytic-models read AM_X": { stdout: amPayload(false) }, "views read FACT": { stdout: fact }, "views read DIM_C": { stdout: dim }, "analytic-models update AM_X": { stdout: "Saved" } };
  setState(state);
  const blocked = await ops.updateObject({ ...base, objectType: "analytic-models", technicalName: "AM_X", payload: JSON.stringify(amPayload(false)) });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked_by_validation, true);
  assert.ok(blocked.validation.errors.some((e) => e.code === "AM_DIMENSION_MAPPING_ATTRIBUTE_MISSING"));
  assert.ok(!actions().includes("analytic-models update AM_X"));
  setState(state);
  const ok = await ops.updateObject({ ...base, objectType: "analytic-models", technicalName: "AM_X", payload: JSON.stringify(amPayload(true)) });
  assert.equal(ok.ok, true);
  assert.equal(ok.validation.valid, true);
  assert.deepEqual(ok.validation.checked_sources, ["DIM_C", "FACT"]);
  assert.ok(actions().includes("analytic-models update AM_X"));
});

// ── read_object / get_object_deploy_status (#10, #22) ─────────────────────

test("read_object omits editorSettings and reports dates; deploy status combines list status and dates", async () => {
  const big = { ...view("V_G"), editorSettings: { V_G: { editor: { default: "GRAPHICALVIEWBUILDER" }, uiModel: JSON.stringify({ x: "y".repeat(5000), modificationDate: "2026-12-13T14:00:00Z", deploymentDate: "2026-12-13T13:00:00Z" }) } } };
  setState({ "views read V_G": { stdout: big }, "views list": { stdout: [{ technicalName: "V_G", status: "Changes to Deploy" }] } });
  const r = await ops.readObject({ objectType: "views", spaceId: "MY_SPACE", technicalName: "V_G" });
  assert.equal(r.object.editorSettings, undefined);
  assert.ok(r.omitted.editorSettings.chars > 5000);
  assert.ok(r.returned_chars < 500);
  assert.equal(r.deployment.changes_not_deployed, true);
  const summary = await ops.readObject({ objectType: "views", spaceId: "MY_SPACE", technicalName: "V_G", omitEditorSettings: false, maxChars: 1000 });
  assert.ok(summary.summary.definitions.V_G.elements.includes("ID"));
  const status = await ops.objectDeployStatus({ spaceId: "MY_SPACE", objectType: "views", technicalNames: ["V_G", "V_NONE"] });
  assert.equal(status.objects[0].status, "Changes to Deploy");
  assert.equal(status.objects[0].needs_attention, true);
  assert.equal(status.objects[0].changes_not_deployed, true);
  assert.equal(status.objects[1].exists, false);
  const list = calls().find((c) => c.args[2] === "list");
  assert.deepEqual(list.args.slice(list.args.indexOf("--select"), list.args.indexOf("--select") + 2), ["--select", "technicalName,status"]);
});

test("deploy status uses the real CLI status values; SQL views without dates still get changes_not_deployed", async () => {
  // Shapes observed live with CLI 2026.22: list rows {technicalName, status}, read export without any date field,
  // unknown names -> list [] and read "Failed to read the JSON definition of an object".
  setState({
    "views read V_SQL": { stdout: view("V_SQL", { _meta: { dependencies: { folderAssignment: "Folder_ABCDEFGH" } } }) },
    "views read V_OK": { stdout: view("V_OK") },
    "views read V_NONE": { stdout: "Failed to read the JSON definition of an object\n", code: 1 },
    "views list": { stdout: [{ technicalName: "V_SQL", status: "LocalChangesToDeploy" }, { technicalName: "V_OK", status: "Deployed" }] },
  });
  const status = await ops.objectDeployStatus({ spaceId: "MY_SPACE", objectType: "views", technicalNames: ["V_SQL", "V_OK", "V_NONE"] });
  const [sql, ok, none] = status.objects;
  assert.equal(sql.status, "LocalChangesToDeploy");
  assert.equal(sql.changes_not_deployed, true);
  assert.equal(sql.needs_attention, true);
  assert.equal(sql.dates_available, false);
  assert.equal(sql.modification_date, null);
  assert.equal(ok.status, "Deployed");
  assert.equal(ok.changes_not_deployed, false);
  assert.equal(ok.needs_attention, false);
  assert.equal(none.exists, false);
  assert.equal(none.status, null);
  assert.match(status.note, /LocalChangesToDeploy/);
});

test("update_object reports the repository status before and after the save", async () => {
  setState({
    "views read V_UPD": { stdout: view("V_UPD") },
    "views list": { stdout: [{ technicalName: "V_UPD", status: "Deployed" }] },
    "views update": { stdout: { message: "Saved 'V_UPD' in 'MY_SPACE'" } },
  });
  const r = await ops.updateObject({ objectType: "views", spaceId: "MY_SPACE", technicalName: "V_UPD", payload: JSON.stringify(view("V_UPD")), confirmOverwrite: true, noDeploy: true });
  assert.equal(r.ok, true);
  assert.equal(r.before.status, "Deployed");
  assert.equal(r.after.status, "Deployed");
  assert.equal(r.before.dates_available, false);
  assert.equal(r.before.changes_not_deployed, false);
  assert.equal(calls().filter((c) => c.args[2] === "list").length, 2);
});

test("failure hints: the outdated-CLI notice does not trigger the update hint on a failed read", () => {
  const notice = "Your local CLI installation is outdated. Run 'npm install @sap/datasphere-cli@latest [-g]' to update\n";
  const read = cliFailureHints(notice + "Failed to read the JSON definition of an object\n", "", ["objects", "views", "read", "--space", "S", "--technical-name", "X"]);
  assert.ok(!read.some((h) => /update only changes/.test(h)));
  assert.ok(read.some((h) => /harmless/.test(h)));
  const update = cliFailureHints(notice + "Failed to read the JSON definition of an object\n", "", ["objects", "views", "update", "--space", "S", "--technical-name", "X"]);
  assert.ok(update.some((h) => /update only changes/.test(h)));
  assert.ok(cliFailureHints("Failed to update an object", "").some((h) => /update only changes/.test(h)));
});

// ── View checks (uiModel geometry, compound keys, NULL FK constants): warnings only ──

const nullFkView = (name) => ({ definitions: { [name]: { kind: "entity",
  elements: {
    ID: { type: "cds.String", length: 10, key: true },
    ProductID: { type: "cds.String", length: 18 },
    _Product: { type: "cds.Association", target: "SALES_H_PRODUCT", on: [{ ref: ["ProductID"] }, "=", { ref: ["_Product", "ProductID"] }] },
  },
  query: { SELECT: { from: { ref: ["SALES_R_ORDERS"] }, columns: [{ ref: ["ID"] }, { val: null, as: "ProductID" }] } },
} } });

test("views create/update payloads get view check warnings before the CLI runs (never blocking, DSP_VIEW_VALIDATION=off)", () => {
  const args = (p) => ["objects", "views", "create", "--space", "MY_SPACE", "--input", JSON.stringify(p)];
  const r = objectPayloadPreChecks(args(nullFkView("V_A")), process.cwd(), undefined);
  assert.ok(r.warnings.some((w) => /\[VIEW_ASSOCIATION_KEY_NULL_CONSTANT\]/.test(w)));
  assert.ok(r.warnings.some((w) => /validate_view/.test(w)));
  assert.deepEqual(objectPayloadPreChecks(args(view("V_A")), process.cwd(), undefined).warnings, []);
  assert.deepEqual(objectPayloadPreChecks(["objects", "views", "create", "--space", "MY_SPACE", "--input", "{broken"], process.cwd(), undefined).warnings, []);
  process.env.DSP_VIEW_VALIDATION = "off";
  try {
    assert.deepEqual(objectPayloadPreChecks(args(nullFkView("V_A")), process.cwd(), undefined).warnings, []);
    process.env.DSP_VIEW_VALIDATION = "block";
    assert.doesNotThrow(() => objectPayloadPreChecks(args(nullFkView("V_A")), process.cwd(), undefined), "unknown values mean warn, never block");
  } finally { delete process.env.DSP_VIEW_VALIDATION; }
});

const withViewValidation = async (mode, fn) => {
  const previous = process.env.DSP_VIEW_VALIDATION;
  process.env.DSP_VIEW_VALIDATION = mode;
  try { return await fn(); } finally { if (previous === undefined) delete process.env.DSP_VIEW_VALIDATION; else process.env.DSP_VIEW_VALIDATION = previous; }
};

/** Dimension view whose uiModel Output node disagrees with the CSN: non-blocking warnings only. */
const mismatchDimension = (name) => ({ definitions: { [name]: { kind: "entity",
  "@ObjectModel.modelingPattern": { "#": "ANALYTICAL_DIMENSION" },
  "@ObjectModel.representativeKey": { "=": "ProductID" },
  "@DataWarehouse.compoundKeySequence": [{ "=": "Plant" }, { "=": "ProductID" }],
  elements: { Plant: { type: "cds.String", length: 4, key: true }, ProductID: { type: "cds.String", length: 10, key: true } },
} }, editorSettings: { [name]: { uiModel: JSON.stringify({ contents: {
  out: { classDefinition: "sap.cdw.querybuilder.Output", name, representativeKey: "Plant", compoundKeySequence: ["ProductID", "Plant"] },
} }) } } });

test("DSP_VIEW_VALIDATION=strict blocks views create/update with blocking findings before the CLI is spawned", async () => {
  const args = (p, action = "create") => ["objects", "views", action, "--space", "MY_SPACE", ...(action === "update" ? ["--technical-name", "V_A"] : []), "--input", JSON.stringify(p)];
  await withViewValidation("strict", async () => {
    for (const action of ["create", "update"]) {
      assert.throws(() => objectPayloadPreChecks(args(nullFkView("V_A"), action), process.cwd(), undefined),
        (e) => /DSP_VIEW_VALIDATION=strict/.test(e.message) && /VIEW_ASSOCIATION_KEY_NULL_CONSTANT/.test(e.message) && /DSP_VIEW_VALIDATION=warn/.test(e.message) && /nothing was sent/.test(e.message));
    }
    // Clean views and non-blocking warnings pass in strict mode (warnings are still attached).
    assert.deepEqual(objectPayloadPreChecks(args(view("V_A")), process.cwd(), undefined).warnings, []);
    const nonBlocking = objectPayloadPreChecks(args(mismatchDimension("V_A")), process.cwd(), undefined);
    assert.ok(nonBlocking.warnings.some((w) => /VIEW_UI_REPRESENTATIVE_KEY_MISMATCH/.test(w)));
    assert.ok(nonBlocking.warnings.some((w) => /DSP_VIEW_VALIDATION=strict/.test(w)));
    // End to end through the runner: rejected before the fake CLI runs (no calls.log entry).
    setState({ "views create": { stdout: "Saved" } });
    await assert.rejects(() => datasphereCliRun({ args: args(nullFkView("V_A")) }), /DSP_VIEW_VALIDATION=strict/);
    await assert.rejects(() => datasphereCliRun({ args: args(nullFkView("V_A"), "update") }), /VIEW_ASSOCIATION_KEY_NULL_CONSTANT/);
    assert.deepEqual(calls(), []);
    const ok = await datasphereCliRun({ args: args(mismatchDimension("V_A")) });
    assert.equal(ok.ok, true);
    assert.deepEqual(actions(), ["views create"]);
  });
  // warn: the same payload is sent with warnings.
  setState({ "views create": { stdout: "Saved" } });
  await withViewValidation("warn", async () => {
    const r = await datasphereCliRun({ args: args(nullFkView("V_A")) });
    assert.equal(r.ok, true);
    assert.ok(r.warnings.some((w) => /VIEW_ASSOCIATION_KEY_NULL_CONSTANT/.test(w)));
    assert.deepEqual(actions(), ["views create"]);
  });
  // off: no checks at all.
  await withViewValidation("off", async () => {
    assert.deepEqual(objectPayloadPreChecks(args(nullFkView("V_A")), process.cwd(), undefined).warnings, []);
  });
});

test("update_object in strict mode blocks before the write handler; warn mode still saves", async () => {
  setState({ "views read V_A": { stdout: nullFkView("V_A") }, "views update V_A": { stdout: "Saved" } });
  const blocked = await withViewValidation("strict", () => ops.updateObject({ ...base, payload: JSON.stringify(nullFkView("V_A")) }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.changed, false);
  assert.equal(blocked.blocked_by_validation, true);
  assert.deepEqual(blocked.blocking_codes, ["VIEW_ASSOCIATION_KEY_NULL_CONSTANT"]);
  assert.match(blocked.message, /DSP_VIEW_VALIDATION=strict.*nothing was sent/);
  assert.match(blocked.message, /DSP_VIEW_VALIDATION=warn/);
  assert.equal(blocked.view_validation.warning_count, 1);
  assert.ok(!actions().includes("views update V_A"), "no CLI update call");
  // validate: false does not bypass the operator's strict setting.
  setState({ "views read V_A": { stdout: nullFkView("V_A") }, "views update V_A": { stdout: "Saved" } });
  const bypass = await withViewValidation("strict", () => ops.updateObject({ ...base, payload: JSON.stringify(nullFkView("V_A")), validate: false }));
  assert.equal(bypass.blocked_by_validation, true);
  assert.ok(!actions().includes("views update V_A"));
  // Non-blocking warnings pass in strict mode.
  setState({ "views read V_A": { stdout: mismatchDimension("V_A") }, "views update V_A": { stdout: "Saved" } });
  const mismatch = await withViewValidation("strict", () => ops.updateObject({ ...base, payload: JSON.stringify(mismatchDimension("V_A")) }));
  assert.equal(mismatch.ok, true);
  assert.ok(actions().includes("views update V_A"));
  assert.ok(mismatch.warnings.some((w) => /VIEW_UI_REPRESENTATIVE_KEY_MISMATCH/.test(w)));
  // warn: saved with warnings.
  setState({ "views read V_A": { stdout: nullFkView("V_A") }, "views update V_A": { stdout: "Saved" } });
  const warned = await withViewValidation("warn", () => ops.updateObject({ ...base, payload: JSON.stringify(nullFkView("V_A")) }));
  assert.equal(warned.ok, true);
  assert.ok(actions().includes("views update V_A"));
  assert.ok(warned.warnings.some((w) => /VIEW_ASSOCIATION_KEY_NULL_CONSTANT/.test(w)));
  // off: skipped, saved without view warnings.
  setState({ "views read V_A": { stdout: nullFkView("V_A") }, "views update V_A": { stdout: "Saved" } });
  const off = await withViewValidation("off", () => ops.updateObject({ ...base, payload: JSON.stringify(nullFkView("V_A")) }));
  assert.equal(off.ok, true);
  assert.equal(off.view_validation, undefined);
});

test("update_object runs the view checks as warnings and still saves; validate_view reads a saved view", async () => {
  setState({ "views read V_A": { stdout: nullFkView("V_A") }, "views update V_A": { stdout: "Saved" } });
  const r = await ops.updateObject({ ...base, payload: JSON.stringify(nullFkView("V_A")) });
  assert.equal(r.ok, true);
  assert.ok(actions().includes("views update V_A"));
  assert.ok(r.warnings.some((w) => /VIEW_ASSOCIATION_KEY_NULL_CONSTANT/.test(w)));
  assert.equal(r.view_validation.warning_count, 1);
  setState({ "views read V_A": { stdout: nullFkView("V_A") } });
  const v = await ops.validateViewRemote({ spaceId: "MY_SPACE", technicalName: "V_A" });
  assert.equal(v.view, "V_A");
  assert.deepEqual(v.warnings.map((w) => w.code), ["VIEW_ASSOCIATION_KEY_NULL_CONSTANT"]);
  assert.deepEqual(actions(), ["views read V_A"]);
  const p = await ops.validateViewRemote({ payload: JSON.stringify(view("V_B")) });
  assert.deepEqual(p.warnings, []);
  await assert.rejects(() => ops.validateViewRemote({ payload: "{x" }), /valid JSON/);
  await assert.rejects(() => ops.validateViewRemote({}), /Pass payload/);
});
