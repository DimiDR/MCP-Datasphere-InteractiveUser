import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_CLIENT_SECRET: "test",
  DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
});

const { redactText } = await import("../dist/connections.js");
import { authorizeCli, parsePolicy } from "../dist/policy.js";
import { checkedConnectionPayload } from "../dist/object-safeguard.js";

const write = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "AD_MCP" });
const readOnly = parsePolicy({});
const prefixed = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "AD_MCP", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "EON_" });

test("spaces connections list/get/validate are reads", () => {
  authorizeCli(readOnly, ["spaces", "connections", "list", "--space", "AD_MCP", "--top", "50"]);
  authorizeCli(readOnly, ["spaces", "connections", "get", "--space", "OTHER", "--name", "S4HC_MY402021"]);
  authorizeCli(readOnly, ["spaces", "connections", "validate", "--space", "OTHER", "--name", "S4HC_MY402021"]);
  assert.throws(() => authorizeCli(readOnly, ["spaces", "connections", "get", "--space", "OTHER"]), /--name/);
});

test("spaces connections create/edit are writes limited to allowed Spaces; delete blocked", () => {
  const create = ["spaces", "connections", "create", "--space", "AD_MCP", "--type-id", "SAPS4HANACLOUD", "--file-path", "c.json"];
  assert.deepEqual(authorizeCli(write, create), create);
  assert.throws(() => authorizeCli(readOnly, create), /write disabled/);
  assert.throws(() => authorizeCli(write, ["spaces", "connections", "create", "--space", "OTHER", "--type-id", "HANA", "--file-path", "c.json"]), /DSP_ALLOWED_WRITE_SPACES/);
  assert.throws(() => authorizeCli(write, ["spaces", "connections", "create", "--space", "AD_MCP", "--type-id", "NOPE", "--file-path", "c.json"]), /unknown connection type/);
  assert.throws(() => authorizeCli(write, ["spaces", "connections", "create", "--space", "AD_MCP", "--type-id", "HANA"]), /--file-path/);
  authorizeCli(write, ["spaces", "connections", "edit", "--space", "AD_MCP", "--name", "S4HC_MY402021", "--file-path", "c.json"]);
  assert.throws(() => authorizeCli(write, ["spaces", "connections", "delete", "--space", "AD_MCP", "--name", "X"]), /not approved/);
});

test("connection payloads are never accepted inline", () => {
  assert.throws(() => authorizeCli(write, ["spaces", "connections", "create", "--space", "AD_MCP", "--type-id", "HANA", "--input", "{}"]), /command line/);
});

test("connection payload file is validated and snapshotted", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsp-conn-"));
  try {
    const ok = join(dir, "ok.json");
    writeFileSync(ok, JSON.stringify({ name: "EON_CONN", authType: "Basic", password: "x" }));
    const args = ["spaces", "connections", "create", "--space", "AD_MCP", "--type-id", "SAPS4HANACLOUD", "--file-path", ok];
    assert.equal(JSON.parse(checkedConnectionPayload(prefixed, args, dir)).name, "EON_CONN");
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ name: "OTHER_CONN" }));
    assert.throws(() => checkedConnectionPayload(prefixed, [...args.slice(0, 8), bad], dir), /PREFIXES/);
    const edit = ["spaces", "connections", "edit", "--space", "AD_MCP", "--name", "EON_CONN", "--file-path", bad];
    assert.throws(() => checkedConnectionPayload(write, edit, dir), /differs/);
    const notJson = join(dir, "nj.json");
    writeFileSync(notJson, "nope");
    assert.throws(() => checkedConnectionPayload(write, [...args.slice(0, 8), notJson], dir), /valid JSON/);
    assert.equal(checkedConnectionPayload(write, ["objects", "views", "create"], dir), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("credential-like values in CLI text output are masked", () => {
  const out = redactText('{"password":"s3cret","user":"a"} password=abc token: xyz');
  assert.ok(!out.includes("s3cret"));
  assert.ok(!out.includes("abc"));
  assert.ok(!out.includes("xyz"));
  assert.ok(out.includes('"user":"a"'));
});
