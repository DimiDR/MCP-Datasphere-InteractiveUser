import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_CLIENT_SECRET: "test",
  DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
});

async function withEnv(routes, fn) {
  const { config } = await import("../dist/config.js");
  const directory = mkdtempSync(join(tmpdir(), "dsp-consent-"));
  const original = { file: config.tokenFile, policy: config.policy, fetch: globalThis.fetch, env: process.env.DSP_ACCESS_TOKEN };
  config.tokenFile = join(directory, "token.json");
  process.env.DSP_ACCESS_TOKEN = "";
  writeFileSync(config.tokenFile, JSON.stringify({ access_token: "test", expires_at: Date.now() + 3600000 }));
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? "GET" });
    for (const [pattern, handler] of routes) {
      if (String(url).includes(pattern)) return handler(options);
    }
    return new Response("{}", { status: 404 });
  };
  try {
    await fn(calls, config);
  } finally {
    config.tokenFile = original.file;
    config.policy = original.policy;
    globalThis.fetch = original.fetch;
    if (original.env === undefined) delete process.env.DSP_ACCESS_TOKEN; else process.env.DSP_ACCESS_TOKEN = original.env;
    rmSync(directory, { recursive: true, force: true });
  }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("consent check reports given / missing / expired and never posts", async () => {
  const m = await import("../dist/monitoring.js");
  for (const [status, ok] of [["CONSENT_GIVEN", true], ["NO_CONSENT", false], ["CONSENT_EXPIRED", false]]) {
    await withEnv([["/tasks/consent", () => json({ status })]], async (calls) => {
      const r = await m.getTaskConsent();
      assert.equal(r.status, status);
      assert.equal(r.consent_ok, ok);
      if (!ok) assert.match(r.message, /Authorized Consent Settings/);
      assert.ok(calls.every((c) => c.method === "GET"));
    });
  }
});

test("run_task_chain is blocked before the POST when consent is missing", async () => {
  const m = await import("../dist/monitoring.js");
  const { parsePolicy } = await import("../dist/policy.js");
  await withEnv([
    ["/tasks/consent", () => json({ status: "NO_CONSENT" })],
    ["/tasks/chains/", () => json({ logId: 1 })],
  ], async (calls, config) => {
    config.policy = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });
    await assert.rejects(() => m.runTaskChain("DEV", "CHAIN"), /blocked before starting.*not authorized/s);
    await assert.rejects(() => m.retryTaskChain("DEV", "CHAIN"), /blocked before starting/);
    assert.ok(!calls.some((c) => c.method === "POST"), "no POST may be sent");
  });
});

test("run_task_chain proceeds when consent is given", async () => {
  const m = await import("../dist/monitoring.js");
  const { parsePolicy } = await import("../dist/policy.js");
  await withEnv([
    ["/tasks/consent", () => json({ status: "CONSENT_GIVEN" })],
    ["/tasks/chains/", () => json({ logId: 42 })],
  ], async (calls, config) => {
    config.policy = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });
    const r = await m.runTaskChain("DEV", "CHAIN");
    assert.equal(r.consent.status, "CONSENT_GIVEN");
    assert.ok(calls.some((c) => c.method === "POST"));
  });
});

test("replication flow status 500 without any run is reported as NEVER_RUN", async () => {
  const m = await import("../dist/monitoring.js");
  await withEnv([
    ["/replication-flows/RF_NEW/status", () => new Response(JSON.stringify({ message: "Cannot read properties of undefined (reading '0')", runStatus: "REPLICATIONFLOW_FETCH_STATUS_FAILED" }), { status: 500 })],
    ["/replicationflows", () => json([{ technicalName: "RF_NEW" }])],
    ["/tasks/logs/DEV/objects/RF_NEW", () => json([])],
  ], async () => {
    const r = await m.getReplicationFlowStatus("DEV", "RF_NEW");
    assert.equal(r.never_run, true);
    assert.equal(r.status.status, "NEVER_RUN");
  });
});

test("replication flow status 500 with existing runs or unknown flow stays an error", async () => {
  const m = await import("../dist/monitoring.js");
  await withEnv([
    ["/replication-flows/RF_OLD/status", () => new Response(JSON.stringify({ runStatus: "REPLICATIONFLOW_FETCH_STATUS_FAILED" }), { status: 500 })],
    ["/replicationflows", () => json([{ technicalName: "RF_OLD" }])],
    ["/tasks/logs/DEV/objects/RF_OLD", () => json([{ logId: 5 }])],
  ], async () => {
    await assert.rejects(() => m.getReplicationFlowStatus("DEV", "RF_OLD"), /Request failed \(500\)/);
  });
  await withEnv([
    ["/replication-flows/RF_MISSING/status", () => new Response(JSON.stringify({ runStatus: "REPLICATIONFLOW_FETCH_STATUS_FAILED" }), { status: 500 })],
    ["/replicationflows", () => json([{ technicalName: "OTHER" }])],
    ["/tasks/logs/DEV/objects/RF_MISSING", () => json([])],
  ], async () => {
    await assert.rejects(() => m.getReplicationFlowStatus("DEV", "RF_MISSING"), /was not found/);
  });
  await withEnv([
    ["/replication-flows/RF_X/status", () => new Response("forbidden", { status: 403 })],
  ], async () => {
    await assert.rejects(() => m.getReplicationFlowStatus("DEV", "RF_X"), /Request failed \(403\)/);
  });
});

test("replication flow object messages combine dataset status and run messages", async () => {
  const m = await import("../dist/monitoring.js");
  await withEnv([
    ["/replication-flows/RF/status", () => json({ status: "FAILED", datasets: [{ source: "I_X", target: "T", status: "ERROR", loadType: "Initial and Delta" }] })],
    ["/tasks/logs/DEV/objects/RF", () => json([{ logId: 2, startTime: "2026-12-10T12:00:00Z" }, { logId: 1, startTime: "2026-12-10T10:00:00Z" }])],
    ["/tasks/logs/DEV/2", () => json({ logId: 2, objectId: "RF", status: "FAILED", messages: [{ severity: "INFO", text: "started" }, { severity: "ERROR", text: "boom" }] })],
    ["/tasks/logs/DEV/1", () => json({ logId: 1, objectId: "RF", status: "COMPLETED", messages: [{ severity: "INFO", text: "ok" }] })],
  ], async () => {
    const r = await m.getReplicationFlowObjectMessages("DEV", "RF");
    assert.equal(r.objects[0].status, "ERROR");
    assert.deepEqual(r.runs.map((x) => x.log_id), [2, 1]);
    assert.equal(r.runs[0].problem_messages[0].text, "boom");
    assert.equal(r.runs[1].problem_messages.length, 0);
    const one = await m.getReplicationFlowObjectMessages("DEV", "RF", { logId: "1" });
    assert.deepEqual(one.runs.map((x) => x.log_id), [1]);
  });
});
