import { test } from "node:test";
import assert from "node:assert/strict";
import { authorizeCli, parsePolicy, validateFolderPayload } from "../dist/policy.js";
import { checkedObjectPayload } from "../dist/object-safeguard.js";

Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_CLIENT_SECRET: "test",
  DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
});
const { parseCliJson, stripCliNotices } = await import("../dist/cli.js");
const { folderTechnicalName } = await import("../dist/folders.js");

const write = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "AD_MCP" });
const readOnly = parsePolicy({});
const prefixed = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "AD_MCP", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "EON_" });
const folder = (name, props) => JSON.stringify({ [name]: { _kind: "sap.repo.folder", _folderProperties: props } });

test("folders list is a read and needs no write permission", () => {
  authorizeCli(readOnly, ["objects", "folders", "list", "--space", "OTHER", "--top", "200"]);
});

test("move-to-folder is a write limited to allowed Spaces", () => {
  const args = ["objects", "local-tables", "move-to-folder", "--space", "AD_MCP", "--technical-name", "EON_L_KUNDE_DC", "--folder", "Folder_EONDELTA"];
  assert.deepEqual(authorizeCli(write, args), args);
  assert.throws(() => authorizeCli(readOnly, args), /write disabled/);
  assert.throws(() => authorizeCli(write, [...args.slice(0, 4), "OTHER", ...args.slice(5)]), /DSP_ALLOWED_WRITE_SPACES/);
  // Space root: --folder omitted.
  authorizeCli(write, args.slice(0, 7));
});

test("move-to-folder validates folder name, type, technical name and prefixes", () => {
  const base = ["objects", "views", "move-to-folder", "--space", "AD_MCP", "--technical-name"];
  assert.throws(() => authorizeCli(write, [...base, "V", "--folder", "EON"]), /invalid --folder/);
  assert.throws(() => authorizeCli(write, ["objects", "analytic-models", "move-to-folder", "--space", "AD_MCP", "--technical-name", "A"]), /no move-to-folder/);
  assert.throws(() => authorizeCli(write, ["objects", "views", "move-to-folder", "--space", "AD_MCP"]), /--technical-name/);
  assert.throws(() => authorizeCli(write, [...base, "V", "--file-path", "x.json"]), /unsupported option/);
  authorizeCli(prefixed, [...base, "EON_R_KUNDE_SCD2", "--folder", "Folder_EONDELTA"]);
  assert.throws(() => authorizeCli(prefixed, [...base, "AD_MCP_R_X", "--folder", "Folder_EONDELTA"]), /PREFIXES/);
  // Folders themselves are exempt from object prefixes but must follow the SAP pattern.
  authorizeCli(prefixed, ["objects", "folders", "move-to-folder", "--space", "AD_MCP", "--technical-name", "Folder_EONDELTA", "--folder", "Folder_PROJECTA"]);
  assert.throws(() => authorizeCli(prefixed, ["objects", "folders", "move-to-folder", "--space", "AD_MCP", "--technical-name", "EON"]));
});

test("folder create payloads are validated and exempt from object prefixes", () => {
  const args = (input) => authorizeCli(prefixed, ["objects", "folders", "create", "--space", "AD_MCP", "--input", input]);
  const ok = folder("Folder_EONDELTA", { name: "EON" });
  assert.equal(checkedObjectPayload(prefixed, args(ok), process.cwd()), ok);
  validateFolderPayload(folder("Folder_INBOUNDX", { name: "Inbound", parent: "Folder_EONDELTA" }));
  for (const bad of [
    folder("Folder_eon", { name: "EON" }),
    folder("Folder_EONDELTA", { name: "" }),
    folder("Folder_EONDELTA", { name: "x".repeat(61) }),
    folder("Folder_EONDELTA", { name: "EON", parent: "../X" }),
    JSON.stringify({ Folder_EONDELTA: { _kind: "entity", _folderProperties: { name: "EON" } } }),
    JSON.stringify({ Folder_EONDELTA: { _kind: "sap.repo.folder", _folderProperties: { name: "A" } }, Folder_EONDELTB: { _kind: "sap.repo.folder", _folderProperties: { name: "B" } } }),
  ]) assert.throws(() => checkedObjectPayload(prefixed, args(bad), process.cwd()));
  assert.throws(() => authorizeCli(write, ["objects", "folders", "create", "--space", "OTHER", "--input", ok]));
});

test("CLI notice lines before JSON are stripped", () => {
  const out = "Your local CLI installation is outdated. Run 'npm install @sap/datasphere-cli@latest [-g]' to update\n[{\"technicalName\":\"Folder_EONDELTA\"}]\n";
  const s = stripCliNotices(out);
  assert.deepEqual(JSON.parse(s.stdout), [{ technicalName: "Folder_EONDELTA" }]);
  assert.equal(s.notices.length, 1);
  assert.deepEqual(parseCliJson(out), [{ technicalName: "Folder_EONDELTA" }]);
  assert.deepEqual(stripCliNotices("{\"a\":1}"), { stdout: "{\"a\":1}", notices: [] });
  assert.equal(stripCliNotices("plain text").stdout, "plain text");
  assert.throws(() => parseCliJson("not json"));
});

test("folder technical names follow Folder_ + 8 uppercase letters", () => {
  assert.equal(folderTechnicalName("EON"), "Folder_EONXXXXX");
  assert.equal(folderTechnicalName("Prüfung 2026"), "Folder_PRUEFUNG");
  assert.match(folderTechnicalName("EON", ["Folder_EONXXXXX"]), /^Folder_EONXXX[A-Z]{2}$/);
  assert.notEqual(folderTechnicalName("EON", ["Folder_EONXXXXX"]), "Folder_EONXXXXX");
});
