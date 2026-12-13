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
const write = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "AD_MCP" });
const guarded = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOW_DELETE: "true", DSP_ALLOWED_WRITE_SPACES: "AD_MCP", DSP_PROTECTED_OBJECT_PREFIXES: "LIEKEN_" });
config.policy = write;

const view = (name, extra = {}) => ({ definitions: { [name]: { kind: "entity", "@EndUserText.label": name, elements: { ID: { type: "cds.String", length: 10, key: true } }, ...extra } } });
const setState = (state) => { writeFileSync(join(work, "state.json"), JSON.stringify(state)); rmSync(join(work, "calls.log"), { force: true }); clearCache(); };
const calls = () => existsSync(join(work, "calls.log")) ? readFileSync(join(work, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const actions = () => calls().map((c) => `${c.args[1]} ${c.args[2]}${c.args.includes("--technical-name") ? " " + c.args[c.args.indexOf("--technical-name") + 1] : ""}`);
process.on("exit", () => rmSync(work, { recursive: true, force: true }));

// ── Limitations #2/#3/#23: update with --technical-name ───────────────────

test("update accepts --technical-name and requires it (CLI: PUT .../{technicalName}, otherwise interactive prompt)", () => {
  for (const type of ["views", "local-tables", "analytic-models", "replication-flows", "task-chains"]) {
    const args = ["objects", type, "update", "--space", "AD_MCP", "--technical-name", "X_A", "--file-path", "x.json", "--no-deploy"];
    assert.deepEqual(authorizeCli(write, args), args);
    assert.throws(() => authorizeCli(write, ["objects", type, "update", "--space", "AD_MCP", "--file-path", "x.json"]), /requires --technical-name.*prompts interactively/);
  }
  assert.throws(() => authorizeCli(write, ["objects", "views", "update", "--space", "AD_MCP", "--technical-name", "../X", "--input", "{}"]), /invalid --technical-name/);
  assert.throws(() => authorizeCli(write, ["objects", "views", "update", "--space", "OTHER", "--technical-name", "X", "--input", "{}"]), /DSP_ALLOWED_WRITE_SPACES/);
  assert.throws(() => authorizeCli(parsePolicy({}), ["objects", "views", "update", "--space", "AD_MCP", "--technical-name", "X", "--input", "{}"]), /write disabled/);
  // create keeps rejecting --technical-name, now with an actionable hint.
  assert.throws(() => authorizeCli(write, ["objects", "views", "create", "--space", "AD_MCP", "--technical-name", "X", "--input", "{}"]), /create takes the object name from the payload.*update/);
  const prefixed = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "AD_MCP", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "EON_" });
  authorizeCli(prefixed, ["objects", "views", "update", "--space", "AD_MCP", "--technical-name", "EON_V", "--input", "{}"]);
  assert.throws(() => authorizeCli(prefixed, ["objects", "views", "update", "--space", "AD_MCP", "--technical-name", "OTHER", "--input", "{}"]), /PREFIXES/);
  // Folder updates use the folder name pattern.
  authorizeCli(write, ["objects", "folders", "update", "--space", "AD_MCP", "--technical-name", "Folder_ABCDEFGH", "--input", "{}"]);
  assert.throws(() => authorizeCli(write, ["objects", "folders", "update", "--space", "AD_MCP", "--technical-name", "X", "--input", "{}"]), /invalid --technical-name/);
});

test("update payload must define exactly the --technical-name object (no overwrite under a wrong name)", () => {
  const args = (name, payload, type = "views") => authorizeCli(write, ["objects", type, "update", "--space", "AD_MCP", "--technical-name", name, "--input", JSON.stringify(payload)]);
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
  assert.deepEqual(guarded.protectedObjectPrefixes, ["LIEKEN_"]);
  assert.deepEqual(parsePolicy({}).protectedObjectPrefixes, []);
  assert.throws(() => parsePolicy({ DSP_PROTECTED_OBJECT_PREFIXES: "*" }));
  for (const action of ["update", "delete", "move-to-folder"]) {
    const extra = action === "update" ? ["--input", JSON.stringify(view("LIEKEN_R_AM"))] : [];
    assert.throws(() => authorizeCli(guarded, ["objects", "views", action, "--space", "AD_MCP", "--technical-name", "LIEKEN_R_AM", ...extra]), /protected by DSP_PROTECTED_OBJECT_PREFIXES/);
  }
  authorizeCli(guarded, ["objects", "views", "read", "--space", "AD_MCP", "--technical-name", "LIEKEN_R_AM"]);
  const create = (payload, type = "views") => checkedObjectPayload(guarded, authorizeCli(guarded, ["objects", type, "create", "--space", "AD_MCP", "--input", JSON.stringify(payload)]), process.cwd());
  assert.throws(() => create(view("LIEKEN_H_X")), /protected/);
  assert.ok(create(view("AD_X")));
  const rf = { replicationflows: { AD_RF: { kind: "sap.dis.replicationflow", contents: { replicationTasks: [{ name: "t", loadType: "INITIAL_ONLY", targetObject: { name: "LIEKEN_L_T" } }] } } } };
  assert.deepEqual(payloadObjectNames(rf).sort(), ["AD_RF", "LIEKEN_L_T"]);
  assert.throws(() => create(rf, "replication-flows"), /'LIEKEN_L_T' is protected/);
});

test("tenants.json policy.protectedObjectPrefixes maps to the protection list", async () => {
  const { buildTenant } = await import("../dist/tenant-registry.js");
  const tenant = buildTenant({
    id: "t1", tenantUrl: "https://t1.example.invalid",
    oauth: { clientId: "c", clientSecretRef: "env:X", authorizeUrl: "https://t1.example.invalid/a", tokenUrl: "https://t1.example.invalid/t" },
    policy: { allowWrite: true, writeSpaces: ["DEV"], protectedObjectPrefixes: ["LIEKEN_"] },
  }, work);
  assert.deepEqual(tenant.policy.protectedObjectPrefixes, ["LIEKEN_"]);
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
  const args = (p) => ["objects", "analytic-models", "create", "--space", "AD_MCP", "--input", JSON.stringify(p)];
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
    "replication-flows create": { stdout: "Saved and deployed 'RF_A' in 'AD_MCP'" },
    "local-tables list": { stdout: [{ technicalName: "T_EXISTS" }] },
  });
  const r = await datasphereCliRun({ args: ["objects", "replication-flows", "create", "--space", "AD_MCP", "--input", JSON.stringify(rfPayload)] });
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => /metadata.isNew: true \(T_EXISTS, T_MISSING\)/.test(w)));
  assert.deepEqual(r.post_checks.replication_targets.missing, ["T_MISSING"]);
  assert.ok(r.warnings.some((w) => /T_MISSING do not exist/.test(w)));
  assert.deepEqual(actions(), ["replication-flows create", "local-tables list"]);
});

// ── update_object end-to-end against the fake CLI ─────────────────────────

const base = { objectType: "views", spaceId: "AD_MCP", technicalName: "V_A", payload: JSON.stringify(view("V_A")), confirmOverwrite: true };

test("update_object needs confirm_overwrite and a matching payload before any CLI call", async () => {
  setState({});
  await assert.rejects(() => ops.updateObject({ ...base, confirmOverwrite: false }), /confirm_overwrite: true/);
  await assert.rejects(() => ops.updateObject({ ...base, payload: JSON.stringify(view("V_B")) }), /not defined in the payload root/);
  await assert.rejects(() => ops.updateObject({ ...base, spaceId: "OTHER" }), /DSP_ALLOWED_WRITE_SPACES/);
  await assert.rejects(() => ops.updateObject({ ...base, objectType: "folders" }), /Unsupported object_type/);
  config.policy = guarded;
  try {
    await assert.rejects(() => ops.updateObject({ ...base, technicalName: "LIEKEN_V", payload: JSON.stringify(view("LIEKEN_V")) }), /protected/);
  } finally { config.policy = write; }
  assert.deepEqual(calls(), []);
});

test("update_object reads, updates with --technical-name and reads back (#2, #23)", async () => {
  setState({
    "views read V_A": { stdout: view("V_A", { _meta: { modificationDate: "2026-12-13T13:41:06Z", deploymentDate: "2026-12-13T13:41:18Z" } }) },
    "views update V_A": { stdout: "Saved and deployed 'V_A' in 'AD_MCP'" },
  });
  const r = await ops.updateObject({ ...base, noDeploy: true, folder: "Folder_LIEKENRE" });
  assert.equal(r.ok, true);
  assert.equal(r.operation, "update");
  assert.deepEqual(actions(), ["views read V_A", "views update V_A", "views read V_A"]);
  const update = calls()[1];
  assert.ok(update.args.includes("--no-deploy"));
  assert.ok(update.args.includes("--file-path"), "payload goes through the checked snapshot");
  assert.equal(update.payload.definitions.V_A._meta.dependencies.folderAssignment, "Folder_LIEKENRE");
  assert.equal(r.before.deployment_date, "2026-12-13T13:41:18Z");
  assert.ok(r.warnings.some((w) => /Folder_LIEKENRE was sent.*read-back shows no folder/.test(w)));
});

test("update_object refuses missing objects unless upsert, then uses create (#3)", async () => {
  setState({ "views read V_A": { stderr: "Failed to read the JSON definition of an object", code: 1 }, "views create": { stdout: "Saved" } });
  await assert.rejects(() => ops.updateObject(base), /does not exist.*upsert: true/);
  assert.deepEqual(actions(), ["views read V_A"]);
  setState({ "views read V_A": { stderr: "Failed to read the JSON definition of an object", code: 1 }, "views create": { stdout: "Saved" } });
  const r = await ops.updateObject({ ...base, upsert: true });
  assert.equal(r.operation, "create");
  assert.deepEqual(actions(), ["views read V_A", "views create", "views read V_A"]);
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
  const r = await ops.readObject({ objectType: "views", spaceId: "AD_MCP", technicalName: "V_G" });
  assert.equal(r.object.editorSettings, undefined);
  assert.ok(r.omitted.editorSettings.chars > 5000);
  assert.ok(r.returned_chars < 500);
  assert.equal(r.deployment.changes_not_deployed, true);
  const summary = await ops.readObject({ objectType: "views", spaceId: "AD_MCP", technicalName: "V_G", omitEditorSettings: false, maxChars: 1000 });
  assert.ok(summary.summary.definitions.V_G.elements.includes("ID"));
  const status = await ops.objectDeployStatus({ spaceId: "AD_MCP", objectType: "views", technicalNames: ["V_G", "V_NONE"] });
  assert.equal(status.objects[0].status, "Changes to Deploy");
  assert.equal(status.objects[0].needs_attention, true);
  assert.equal(status.objects[0].changes_not_deployed, true);
  assert.equal(status.objects[1].exists, false);
  const list = calls().find((c) => c.args[2] === "list");
  assert.deepEqual(list.args.slice(list.args.indexOf("--select"), list.args.indexOf("--select") + 2), ["--select", "technicalName,status"]);
});
