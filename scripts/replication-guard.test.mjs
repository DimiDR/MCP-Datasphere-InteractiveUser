import { test } from "node:test";
import assert from "node:assert/strict";
import { replicationDeltaViolations, assertReplicationDelta, minDeltaIntervalSeconds } from "../dist/replication-guard.js";
import { checkedObjectPayload } from "../dist/object-safeguard.js";
import { authorizeCli, parsePolicy } from "../dist/policy.js";
import { dspFetch, Semaphore } from "../dist/http.js";

const flow = (tasks, extra = {}) => ({
  replicationflows: {
    RF_TEST: {
      kind: "sap.dis.replicationflow",
      contents: { deltaLoadTrigger: "ON_DELTA_INTERVAL", replicationTasks: tasks, ...extra },
      targets: {},
    },
  },
});
const task = (fields) => ({ name: "t1", loadType: "REPLICATE", sourceObject: { name: "/CDS/X" }, targetObject: { name: "T_X" }, ...fields });

test("delta interval 0, too short, missing or non-numeric is rejected; hourly and initial-only are accepted", () => {
  assert.deepEqual(replicationDeltaViolations(flow([task({ deltaCheckInterval: 3600 })]), 3600), []);
  assert.deepEqual(replicationDeltaViolations(flow([task({ deltaCheckInterval: "7200" })]), 3600), []);
  assert.deepEqual(replicationDeltaViolations(flow([task({ loadType: "INITIAL_ONLY" })]), 3600), []);
  const zero = replicationDeltaViolations(flow([task({ deltaCheckInterval: 0 })]), 3600);
  assert.equal(zero.length, 1);
  assert.match(zero[0].problem, /continuous/);
  assert.equal(replicationDeltaViolations(flow([task({ deltaCheckInterval: 600 })]), 3600).length, 1);
  assert.match(replicationDeltaViolations(flow([task({})]), 3600)[0].problem, /missing/);
  assert.match(replicationDeltaViolations(flow([task({ deltaCheckInterval: "soon" })]), 3600)[0].problem, /non-numeric/);
  // Nested settings are inspected too, and unknown triggers on delta flows are rejected.
  assert.equal(replicationDeltaViolations(flow([task({ deltaCheckInterval: 3600 })], { replicationTaskSetting: { deltaCheckInterval: 0 } }), 3600).length, 1);
  assert.match(replicationDeltaViolations(flow([task({ deltaCheckInterval: 3600 })], { deltaLoadTrigger: "REALTIME" }), 3600)[0].problem, /trigger/);
  // A flow-level default satisfies tasks without their own interval.
  assert.deepEqual(replicationDeltaViolations(flow([task({})], { replicationTaskSetting: { deltaCheckInterval: 3600 } }), 3600), []);
  // 0 disables the guard.
  assert.deepEqual(replicationDeltaViolations(flow([task({ deltaCheckInterval: 0 })]), 0), []);
  assert.throws(() => assertReplicationDelta(flow([task({ deltaCheckInterval: 0 })]), "create", 3600), /Safeguard: create blocked.*\n- RF_TEST/);
});

test("minimum is configurable and malformed values fail closed", () => {
  assert.equal(minDeltaIntervalSeconds({}), 3600);
  assert.equal(minDeltaIntervalSeconds({ DSP_MIN_DELTA_INTERVAL_SECONDS: "900" }), 900);
  assert.equal(minDeltaIntervalSeconds({ DSP_MIN_DELTA_INTERVAL_SECONDS: "0" }), 0);
  for (const bad of ["-1", "1.5", "abc", "100000"]) {
    assert.throws(() => minDeltaIntervalSeconds({ DSP_MIN_DELTA_INTERVAL_SECONDS: bad }), /DSP_MIN_DELTA_INTERVAL_SECONDS/);
  }
});

test("replication flow create/update is checked even without write name prefixes", () => {
  const policy = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });
  for (const action of ["create", "update"]) {
    const name = action === "update" ? ["--technical-name", "RF_TEST"] : [];
    const bad = authorizeCli(policy, ["objects", "replication-flows", action, "--space", "DEV", ...name, "--input", JSON.stringify(flow([task({ deltaCheckInterval: 0 })]))]);
    assert.throws(() => checkedObjectPayload(policy, bad, process.cwd()), /delta interval too short/);
    const good = flow([task({ deltaCheckInterval: 3600 })]);
    const args = authorizeCli(policy, ["objects", "replication-flows", action, "--space", "DEV", ...name, "--input", JSON.stringify(good)]);
    assert.deepEqual(JSON.parse(checkedObjectPayload(policy, args, process.cwd())), good);
  }
  // Other object types without prefixes are untouched (no snapshot).
  const view = authorizeCli(policy, ["objects", "views", "create", "--space", "DEV", "--input", "{}"]);
  assert.equal(checkedObjectPayload(policy, view, process.cwd()), undefined);
});

test("dspFetch retries idempotent GETs on 503, never POSTs, and does not retry timeouts", async () => {
  const original = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response("x", { status: calls < 3 ? 503 : 200, headers: { "retry-after": "0" } }); };
    assert.equal((await dspFetch("https://example.invalid/a")).status, 200);
    assert.equal(calls, 3);
    calls = 0;
    assert.equal((await dspFetch("https://example.invalid/a", { method: "POST" })).status, 503);
    assert.equal(calls, 1);
    calls = 0;
    globalThis.fetch = async () => { calls++; throw new DOMException("slow", "TimeoutError"); };
    await assert.rejects(() => dspFetch("https://example.invalid/a"), { name: "TimeoutError" });
    assert.equal(calls, 1);
    calls = 0;
    globalThis.fetch = async () => { calls++; if (calls === 1) throw new TypeError("fetch failed"); return new Response("{}"); };
    assert.equal((await dspFetch("https://example.invalid/a")).status, 200);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
  }
});

test("semaphore never exceeds its limit", async () => {
  const slots = new Semaphore(2);
  let active = 0, peak = 0;
  await Promise.all(Array.from({ length: 10 }, () => slots.run(async () => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
  })));
  assert.equal(peak, 2);
});
