import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildTablePreviewView, compactObjectExport, deploymentInfo, interpretRepositoryStatus, parseCsv, replicationIsNewWarning, replicationTargets, validateCsvForTable,
} from "../dist/object-tools.js";

const table = {
  definitions: {
    MY_L_SEMTAG: {
      kind: "entity",
      elements: {
        GLAccount: { type: "cds.String", length: 10, key: true, notNull: true },
        ChartOfAccounts: { type: "cds.String", length: 4, key: true, notNull: true },
        IsFunctionalAreaPermitted: { type: "cds.String", length: 1 },
        ValidFrom: { type: "cds.Date" },
        Amount: { type: "cds.Decimal", precision: 5, scale: 2 },
        Qty: { type: "cds.Integer" },
      },
    },
  },
};

test("CSV parser handles quotes, escaped quotes, CRLF and BOM", () => {
  const rows = parseCsv('﻿a,b\r\n"x,1","say ""hi"""\r\n,""\n');
  assert.deepEqual(rows.map((r) => r.map((c) => c.value)), [["a", "b"], ["x,1", 'say "hi"'], ["", ""]]);
  assert.equal(rows[2][1].quoted, true);
  assert.throws(() => parseCsv('a\n"open'), /unbalanced/);
});

test("CSV check flags empty strings that the uploader stores as NULL (#20) and gives the NULL-tolerant filter", () => {
  const csv = "GLAccount,ChartOfAccounts,IsFunctionalAreaPermitted,ValidFrom,Amount,Qty\n0000400000,YCOA,,2026-01-01,1.50,3\n0000400100,YCOA,\"\",2026-01-01,2,4\n";
  const r = validateCsvForTable(table, csv);
  assert.equal(r.ok, true);
  assert.equal(r.rows, 2);
  assert.deepEqual(r.empty_string_columns, ["IsFunctionalAreaPermitted"]);
  assert.ok(r.warnings.some((w) => /stores empty strings .* as NULL.*\(IsFunctionalAreaPermitted = '' OR IsFunctionalAreaPermitted IS NULL\)/.test(w)));
  assert.equal(r.upload.supported_by_mcp, false);
  assert.match(r.upload.reason, /Neither the SAP Datasphere CLI/);
});

test("CSV check reports header, key, duplicate and type problems (#18 pre-check)", () => {
  const csv = "GLAccount,ChartOfAccounts,Extra,ValidFrom,Amount,Qty\n0000400000,,x,2026-13-01,1234.5,1.5\n0000400000,,x,01.01.2026,1,2\n1,2\n";
  const r = validateCsvForTable(table, csv);
  assert.equal(r.ok, false);
  const all = r.errors.join("\n");
  assert.match(all, /not in table MY_L_SEMTAG: Extra/);
  assert.match(all, /'ChartOfAccounts' is empty but a key/);
  assert.match(all, /'ValidFrom' = "2026-13-01" is invalid calendar date/);
  assert.match(all, /'ValidFrom' = "01.01.2026" is not a date YYYY-MM-DD/);
  assert.match(all, /'Amount' = "1234.5" is exceeds precision 5,2/);
  assert.match(all, /'Qty' = "1.5" is not an integer/);
  assert.match(all, /duplicate key/);
  assert.match(all, /Line 4: 2 values, header has 6/);
  assert.ok(r.warnings.some((w) => /IsFunctionalAreaPermitted' is missing/.test(w)));
});

test("preview view exposes a local table for consumption with NULL/EMPTY/VALUE flags (#7, #17, #24)", () => {
  const r = buildTablePreviewView(table, { viewName: "AD_H_SEMTAG_PREVIEW", nullEmptyColumns: ["IsFunctionalAreaPermitted"] });
  const payload = JSON.parse(r.payload);
  const def = payload.definitions.AD_H_SEMTAG_PREVIEW;
  assert.equal(def["@DataWarehouse.consumption.external"], true);
  assert.deepEqual(def.query.SELECT.from, { ref: ["MY_L_SEMTAG"], as: "T" });
  assert.equal(def.query.SELECT.columns.length, 7);
  assert.deepEqual(Object.keys(def.elements).slice(-1), ["IsFunctionalAreaPermitted__STATE"]);
  const flag = def.query.SELECT.columns[6];
  assert.deepEqual(flag.xpr.slice(0, 5), ["case", "when", { ref: ["T", "IsFunctionalAreaPermitted"] }, "is", "null"]);
  assert.match(def["@DataWarehouse.sqlEditor.query"], /WHEN "T"."IsFunctionalAreaPermitted" = '' THEN 'EMPTY'/);
  assert.equal(def.elements.GLAccount.key, true);
  assert.equal(buildTablePreviewView(table, { viewName: "V", nullEmptyColumns: "all-strings" }).diagnostic_columns.length, 3);
  assert.throws(() => buildTablePreviewView(table, { viewName: "MY_L_SEMTAG" }), /differ/);
  assert.throws(() => buildTablePreviewView(table, { viewName: "V", nullEmptyColumns: ["NOPE"] }), /not a column/);
  assert.throws(() => buildTablePreviewView({ definitions: { X: {} } }, { viewName: "V" }), /no elements/);
});

test("compact reads drop editorSettings; deployment info compares save and deploy dates (#10, #22)", () => {
  const exported = { definitions: { V: { elements: {} , _meta: { modificationDate: "2026-12-13T13:41:06Z", deploymentDate: "2026-12-13T13:41:18Z" } } }, editorSettings: { V: { uiModel: "x".repeat(1000) } } };
  const c = compactObjectExport(exported);
  assert.equal(c.object.editorSettings, undefined);
  assert.deepEqual(c.omitted.editorSettings.keys, ["V"]);
  assert.ok(c.original_chars > c.returned_chars + 900);
  assert.equal(compactObjectExport(exported, { omitEditorSettings: false }).object.editorSettings !== undefined, true);
  assert.deepEqual(deploymentInfo(exported), { modification_date: "2026-12-13T13:41:06.000Z", deployment_date: "2026-12-13T13:41:18.000Z", changes_not_deployed: false, never_deployed: null, dates_available: true });
  const changed = { editorSettings: { V: { uiModel: JSON.stringify({ a: "b".repeat(60), modificationDate: "2026-12-13T15:00:00Z", deploymentDate: "2026-12-13T13:00:00Z" }) } } };
  assert.equal(deploymentInfo(changed).changes_not_deployed, true);
  assert.equal(deploymentInfo({ x: { modificationDate: "2026-12-13T15:00:00Z" } }).never_deployed, true);
});

test("deployment info ignores uiModel 0 placeholders, normalizes epoch ms and reports missing dates (live CLI 2026.22)", () => {
  // Real Graphical View read: modificationDate 0 (placeholder), deploymentDate as epoch milliseconds string in uiModel.
  const ui = (o) => ({ editorSettings: { V: { uiModel: JSON.stringify({ contents: { a: { name: "V", ...o, "#objectStatus": 0 } }, pad: "p".repeat(60) }) } } });
  const real = deploymentInfo(ui({ modificationDate: 0, deploymentDate: 1778654808000 }));
  assert.equal(real.modification_date, null);
  assert.equal(real.deployment_date, new Date(1778654808000).toISOString());
  assert.equal(real.changes_not_deployed, null);
  assert.equal(real.dates_available, true);
  assert.deepEqual(deploymentInfo(ui({ modificationDate: 0, deploymentDate: 0 })), { modification_date: null, deployment_date: null, changes_not_deployed: null, never_deployed: null, dates_available: false });
  // SQL views / local tables: the CLI read export has no dates at all.
  const sqlView = { definitions: { V: { kind: "entity", elements: { ID: { type: "cds.Integer", key: true } }, _meta: { dependencies: { folderAssignment: null } } } } };
  assert.equal(deploymentInfo(sqlView).dates_available, false);
  assert.equal(deploymentInfo(sqlView).changes_not_deployed, null);
  // epoch seconds and ms are equivalent
  assert.equal(deploymentInfo({ a: { deploymentDate: "1778654808" } }).deployment_date, deploymentInfo({ a: { deploymentDate: 1778654808000 } }).deployment_date);
});

test("repository status strings of the CLI list are interpreted (observed: Deployed, LocalChangesToDeploy)", () => {
  assert.deepEqual(interpretRepositoryStatus("Deployed"), { deployed: true, changes_not_deployed: false, needs_attention: false });
  assert.deepEqual(interpretRepositoryStatus("LocalChangesToDeploy"), { deployed: true, changes_not_deployed: true, needs_attention: true });
  assert.equal(interpretRepositoryStatus("Changes to Deploy").changes_not_deployed, true);
  assert.deepEqual(interpretRepositoryStatus("NotDeployed"), { deployed: false, changes_not_deployed: true, needs_attention: true });
  assert.deepEqual(interpretRepositoryStatus("SomethingNew"), { deployed: null, changes_not_deployed: null, needs_attention: true });
  assert.deepEqual(interpretRepositoryStatus(null), { deployed: null, changes_not_deployed: null, needs_attention: null });
});

test("replication targets flagged isNew produce a warning (#1)", () => {
  const payload = { replicationflows: { RF: { contents: { replicationTasks: [{ targetObject: { name: "T1", metadata: { isNew: true } } }, { targetObject: { name: "T2", metadata: { isNew: false } } }] } } } };
  assert.deepEqual(replicationTargets(payload), [{ flow: "RF", target: "T1", is_new: true }, { flow: "RF", target: "T2", is_new: false }]);
  assert.match(replicationIsNewWarning(replicationTargets(payload)), /\(T1\).*does NOT create/);
  assert.equal(replicationIsNewWarning([{ flow: "RF", target: "T2", is_new: false }]), undefined);
});

test("replication flow object messages name objects needing attention and add v2 problem messages (#4)", async () => {
  Object.assign(process.env, {
    DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_CLIENT_SECRET: "test",
    DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
    DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
  });
  const { config } = await import("../dist/config.js");
  const m = await import("../dist/monitoring.js");
  const dir = mkdtempSync(join(tmpdir(), "dsp-rfmsg-"));
  const original = { file: config.tokenFile, fetch: globalThis.fetch, env: process.env.DSP_ACCESS_TOKEN };
  config.tokenFile = join(dir, "token.json");
  process.env.DSP_ACCESS_TOKEN = "";
  writeFileSync(config.tokenFile, JSON.stringify({ access_token: "test", expires_at: Date.now() + 3600000 }));
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/replication-flows/RF/status")) return json({ datasets: [{ source: "I_SEMTAGGLACCOUNT", target: "T1", status: "ERROR" }, { source: "I_COSTCENTER", target: "T2", status: "RETRYING" }, { source: "I_OK", target: "T3", status: "ACTIVE" }] });
    if (u.includes("/tasks/logs/DEV/objects/RF")) return json([{ logId: 7, startTime: "2026-12-13T12:00:00Z" }]);
    if (u.includes("/api/v2/tasks/logs/DEV/7")) return json({ logId: 7, objectId: "RF", spaceId: "DEV", children: [{ messages: [{ severity: "ERROR", text: "No key fields existing for CDS view I_SEMTAGGLACCOUNT" }, { severity: "INFO", text: "x" }] }] });
    if (u.includes("/tasks/logs/DEV/7")) return json({ logId: 7, objectId: "RF", status: "RUNNING", messages: [{ severity: "INFO", text: "running" }] });
    return new Response("{}", { status: 404 });
  };
  try {
    const r = await m.getReplicationFlowObjectMessages("DEV", "RF");
    assert.deepEqual(r.objects_needing_attention.map((o) => o.source), ["I_SEMTAGGLACCOUNT", "I_COSTCENTER"]);
    assert.match(r.objects_needing_attention[0].where_to_look, /Object log/);
    assert.deepEqual(r.latest_run_v2_problem_messages.map((x) => x.text), ["No key fields existing for CDS view I_SEMTAGGLACCOUNT"]);
  } finally {
    config.tokenFile = original.file;
    globalThis.fetch = original.fetch;
    if (original.env === undefined) delete process.env.DSP_ACCESS_TOKEN; else process.env.DSP_ACCESS_TOKEN = original.env;
    rmSync(dir, { recursive: true, force: true });
  }
});
