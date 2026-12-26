import { test } from "node:test";
import assert from "node:assert/strict";

Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
  DSP_ACCESS_TOKEN: "", DSP_ALLOWED_OBJECT_PREFIXES: "",
});
const { redact, resolveDatasphereEntryWith, invalidateAfterCliWrite, detectInteractivePrompt, runCliProcess } = await import("../dist/cli.js");
const { authorizeCli, parsePolicy, objectTypes } = await import("../dist/policy.js");
const { TtlCache, cacheKey, metadataCache, queryCache, cliCache } = await import("../dist/cache.js");
const { cliArgsScopes } = await import("../dist/tool-policy.js");

// ── 1.1 redact ────────────────────────────────────────────────────────────

test("redact removes unquoted key=value secrets completely (no stop at the letter s)", () => {
  const out = redact("access_token=abcsdefXYZ123 next");
  assert.equal(out, "access_token=[REDACTED] next");
  assert.ok(!out.includes("sdefXYZ123"));
  assert.ok(!out.includes("abc"));
  for (const key of ["access_token", "refresh_token", "id_token", "client_secret", "password", "PASSWORD", "Client_Secret"]) {
    for (const sep of ["=", ": ", ":", " = "]) {
      const r = redact(`${key}${sep}sss.secret-VALUE_9 tail`);
      assert.ok(!/sss|secret-VALUE/.test(r), `${key}${sep}: ${r}`);
      assert.ok(r.endsWith(" tail"));
    }
  }
});

test("redact handles JSON and single-quoted forms", () => {
  const json = redact('{"refresh_token":"qwsertyuiop12345"}');
  assert.equal(json, '{"refresh_token":"[REDACTED]"}');
  assert.ok(!json.includes("qwsertyuiop"));
  assert.equal(redact('{"access_token": "s3cr3t s with space", "user": "a"}'), '{"access_token": "[REDACTED]", "user": "a"}');
  assert.equal(redact("{'client_secret':'sssss'}"), "{'client_secret':'[REDACTED]'}");
  assert.equal(redact('{"password": 12345, "ok": 1}'), '{"password": [REDACTED], "ok": 1}');
  assert.equal(redact('{"id_token":"a\\"b"}'), '{"id_token":"[REDACTED]"}');
  assert.equal(redact('client_secret="quoted s value" rest'), 'client_secret=[REDACTED] rest');
  const pretty = redact('{\n  "tenantUrl": "https://t.invalid",\n  "refresh_token" : "rt-sss"\n}');
  assert.ok(!pretty.includes("rt-sss"));
  assert.ok(pretty.includes("https://t.invalid"));
});

test("redact removes bearer credentials and JWTs, keeps harmless text", () => {
  const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl";
  assert.equal(redact(`token ${jwt} end`), "token [REDACTED_JWT] end");
  assert.equal(redact("authorization: Bearer xyz.sss-123"), "authorization: Bearer [REDACTED]");
  assert.equal(redact('"Authorization":"Bearer abc"'), '"Authorization":"Bearer [REDACTED]"');
  assert.equal(redact("Bearer xyz"), "Bearer [REDACTED]");
  assert.equal(redact("Authorization: Basic dXNlcjpwYXNz"), "Authorization: Basic [REDACTED]");
  assert.equal(redact("spaces list returned 3 spaces"), "spaces list returned 3 spaces");
  assert.equal(redact('{"technicalName":"PASSWORDS_TABLE","status":"ok"}'), '{"technicalName":"PASSWORDS_TABLE","status":"ok"}');
});

// ── 1.2 allowlist ─────────────────────────────────────────────────────────

test("logical-tables and packages follow the object policy", () => {
  const readOnly = parsePolicy({});
  const writer = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "ABZ" });
  const deleter = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOW_DELETE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV", DSP_ALLOW_WRITE_OBJECT_PREFIXES: "ABZ" });
  for (const type of ["logical-tables", "packages"]) {
    assert.ok(objectTypes.has(type));
    assert.deepEqual(authorizeCli(readOnly, ["objects", type, "list", "--space", "PROD", "--top", "10"]), ["objects", type, "list", "--space", "PROD", "--top", "10"]);
    authorizeCli(readOnly, ["objects", type, "read", "--space", "PROD", "--technical-name", "X"]);
    assert.throws(() => authorizeCli(readOnly, ["objects", type, "create", "--space", "DEV", "--file-path", "x.json"]), /write disabled/);
    authorizeCli(writer, ["objects", type, "create", "--space", "DEV", "--file-path", "x.json"]);
    authorizeCli(writer, ["objects", type, "update", "--space", "DEV", "--technical-name", "ABZ_A", "--file-path", "x.json"]);
    assert.throws(() => authorizeCli(writer, ["objects", type, "update", "--space", "DEV", "--file-path", "x.json"]), /requires --technical-name/);
    assert.throws(() => authorizeCli(writer, ["objects", type, "create", "--space", "PROD", "--file-path", "x.json"]), /DSP_ALLOWED_WRITE_SPACES/);
    assert.throws(() => authorizeCli(writer, ["objects", type, "delete", "--space", "DEV", "--technical-name", "ABZ_A"]), /delete disabled/);
    authorizeCli(deleter, ["objects", type, "delete", "--space", "DEV", "--technical-name", "ABZ_A"]);
    assert.throws(() => authorizeCli(deleter, ["objects", type, "delete", "--space", "DEV", "--technical-name", "OTHER"]), /PREFIXES/);
    assert.throws(() => authorizeCli(deleter, ["objects", type, "export", "--space", "DEV", "--technical-name", "ABZ_A"]), /not approved/);
    assert.deepEqual(cliArgsScopes(["objects", type, "delete"]), ["delete"]);
    assert.deepEqual(cliArgsScopes(["objects", type, "create"]), ["write"]);
  }
});

test("--delete-anyway is accepted only for delete and only when delete is allowed", () => {
  const deleter = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOW_DELETE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });
  const noDelete = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });
  const del = ["objects", "views", "delete", "--space", "DEV", "--technical-name", "V", "--force", "--delete-anyway"];
  assert.deepEqual(authorizeCli(deleter, del), del);
  assert.throws(() => authorizeCli(noDelete, del), /delete disabled/);
  assert.throws(() => authorizeCli(deleter, [...del.slice(0, 7), "--delete-anyway=true"]), /unsupported option/);
  assert.throws(() => authorizeCli(deleter, [...del.slice(0, 7), "-D"]), /unsupported option/);
  assert.throws(() => authorizeCli(deleter, [...del, "--delete-anyway"]), /duplicate/);
  assert.throws(() => authorizeCli(deleter, ["objects", "views", "update", "--space", "DEV", "--technical-name", "V", "--file-path", "v.json", "--delete-anyway"]), /unsupported option/);
  assert.throws(() => authorizeCli(deleter, ["objects", "views", "read", "--space", "DEV", "--technical-name", "V", "--delete-anyway"]), /unsupported option/);
  assert.throws(() => authorizeCli(deleter, ["spaces", "connections", "delete", "--space", "DEV", "--name", "C", "--delete-anyway"]), /not approved/);
});

// ── 1.4 CLI resolution ───────────────────────────────────────────────────

function fakeDeps({ platform = "linux", env = {}, files = {}, links = {}, npmRoot = null, home = "/home/u" } = {}) {
  let npmCalls = 0;
  const deps = {
    platform, env, homedir: home, execPath: "/usr/bin/node",
    exists: (p) => p in files || p in links,
    isFile: (p) => p in files || p in links,
    realpath: (p) => { if (p in links) return links[p]; if (p in files) return p; throw new Error("ENOENT"); },
    readHead: (p) => { if (!(p in files)) throw new Error("ENOENT"); return files[p]; },
    npmRootGlobal: () => { npmCalls++; return npmRoot; },
  };
  return { deps, npmCalls: () => npmCalls };
}

test("Linux/macOS: datasphere on PATH resolves its symlink to the JS entry", () => {
  const terminal = "/usr/local/lib/node_modules/@sap/datasphere-cli/terminal.js";
  const { deps, npmCalls } = fakeDeps({
    env: { PATH: "/usr/bin:/usr/local/bin" },
    files: { [terminal]: "#!/usr/bin/env node\n" },
    links: { "/usr/local/bin/datasphere": terminal },
  });
  assert.deepEqual(resolveDatasphereEntryWith(deps), { command: "/usr/bin/node", argsPrefix: [terminal], displayPath: terminal });
  assert.equal(npmCalls(), 0);
});

test("Linux/macOS: node shebang wrappers run via node, other wrappers directly; no shell", () => {
  const { deps } = fakeDeps({ env: { PATH: "/opt/bin" }, files: { "/opt/bin/datasphere": "#!/usr/bin/env node\nrequire('x')" } });
  assert.deepEqual(resolveDatasphereEntryWith(deps).argsPrefix, ["/opt/bin/datasphere"]);
  const sh = fakeDeps({ env: { PATH: "/opt/bin" }, files: { "/opt/bin/datasphere": "#!/bin/sh\nexec node x" } });
  assert.deepEqual(resolveDatasphereEntryWith(sh.deps), { command: "/opt/bin/datasphere", argsPrefix: [], displayPath: "/opt/bin/datasphere" });
});

test("Linux/macOS: global npm prefixes and npm root -g are searched in order", () => {
  const pkg = (root) => `${root}/@sap/datasphere-cli/terminal.js`;
  for (const root of ["/usr/local/lib/node_modules", "/usr/lib/node_modules", "/home/u/.npm-global/lib/node_modules", "/custom/lib/node_modules"]) {
    const { deps } = fakeDeps({ env: { PATH: "/usr/bin", NPM_CONFIG_PREFIX: "/custom" }, files: { [pkg(root)]: "" } });
    assert.equal(resolveDatasphereEntryWith(deps).displayPath, pkg(root));
  }
  const viaNpm = fakeDeps({ env: {}, npmRoot: "/nvm/v22/lib/node_modules", files: { [pkg("/nvm/v22/lib/node_modules")]: "" } });
  assert.equal(resolveDatasphereEntryWith(viaNpm.deps).displayPath, pkg("/nvm/v22/lib/node_modules"));
  assert.equal(viaNpm.npmCalls(), 1);
  const none = fakeDeps({ env: { PATH: "/usr/bin" } });
  assert.equal(resolveDatasphereEntryWith(none.deps), null);
});

test("explicit path (argument / DSP_CLI_PATH) wins; Windows %APPDATA% behaviour is unchanged", () => {
  const { deps } = fakeDeps({ env: { PATH: "/usr/bin" }, files: { "/x/terminal.js": "", "/usr/lib/node_modules/@sap/datasphere-cli/terminal.js": "" } });
  assert.equal(resolveDatasphereEntryWith(deps, undefined, "/x/terminal.js").displayPath, "/x/terminal.js");
  assert.equal(resolveDatasphereEntryWith(deps, "/x/terminal.js").displayPath, "/x/terminal.js");

  const appTerminal = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@sap\\datasphere-cli\\terminal.js";
  const win = fakeDeps({ platform: "win32", env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming", PATH: "C:\\Windows" }, files: { [appTerminal]: "" } });
  assert.deepEqual(resolveDatasphereEntryWith(win.deps), { command: "/usr/bin/node", argsPrefix: [appTerminal], displayPath: appTerminal });
  assert.equal(win.npmCalls(), 0);

  // datasphere.cmd shim (on PATH or via DSP_CLI_PATH) is resolved to terminal.js, never run through a shell.
  const shimDir = "D:\\nodejs";
  const shimTerminal = `${shimDir}\\node_modules\\@sap\\datasphere-cli\\terminal.js`;
  const shim = fakeDeps({
    platform: "win32", env: { APPDATA: "C:\\none", Path: `C:\\Windows;"${shimDir}"` },
    files: { [`${shimDir}\\datasphere.cmd`]: '@ECHO off\r\n"%dp0%\\node_modules\\@sap\\datasphere-cli\\terminal.js" %*', [shimTerminal]: "" },
  });
  assert.equal(resolveDatasphereEntryWith(shim.deps).displayPath, shimTerminal);
  const winNone = fakeDeps({ platform: "win32", env: { APPDATA: "C:\\none", PATH: "C:\\Windows" } });
  assert.equal(resolveDatasphereEntryWith(winNone.deps), null);
});

// ── 1.5 tenant-scoped invalidation ───────────────────────────────────────

test("CLI writes clear only the affected tenant over HTTP / multi-tenant, everything in single-tenant stdio", async () => {
  const fill = async () => {
    for (const c of [metadataCache, queryCache, cliCache]) {
      c.clear();
      for (const [tenantId, principalHash] of [["alpha", "u1"], ["alpha", "u2"], ["beta", "u1"], ["alphabet", "u1"]]) {
        await c.getOrFetch(cacheKey({ tenantId, principalHash }, ["x"]), async () => 1);
      }
    }
  };
  const tenantsOf = (c) => c.stats().keys.map((k) => k.split(":")[0]).sort();

  await fill();
  assert.equal(invalidateAfterCliWrite("alpha", { transport: "http", tenantCount: 1 }), "tenant");
  for (const c of [metadataCache, queryCache, cliCache]) assert.deepEqual(tenantsOf(c), ["alphabet", "beta"]);

  await fill();
  assert.equal(invalidateAfterCliWrite("beta", { transport: "stdio", tenantCount: 2 }), "tenant");
  for (const c of [metadataCache, queryCache, cliCache]) assert.deepEqual(tenantsOf(c), ["alpha", "alpha", "alphabet"]);

  await fill();
  assert.equal(invalidateAfterCliWrite("alpha", { transport: "stdio", tenantCount: 1 }), "all");
  for (const c of [metadataCache, queryCache, cliCache]) assert.deepEqual(tenantsOf(c), []);
});

test("a fetch running during a prefix clear does not repopulate the cleared tenant, other tenants still cache", async () => {
  const cache = new TtlCache(true, 60_000);
  let release;
  const gate = new Promise((r) => { release = r; });
  const slowA = cache.getOrFetch("a:u:k", async () => { await gate; return "stale"; });
  const slowB = cache.getOrFetch("b:u:k", async () => { await gate; return "fine"; });
  cache.clearPrefix("a:");
  release();
  assert.equal((await slowA).value, "stale");
  assert.equal((await slowB).value, "fine");
  assert.deepEqual(cache.stats().keys, ["b:u:k"]);
  // A new fetch for the cleared key starts fresh and is cached again.
  assert.equal((await cache.getOrFetch("a:u:k", async () => "fresh")).value, "fresh");
  assert.equal((await cache.getOrFetch("a:u:k", async () => "unused")).cache_hit, true);
});

// ── 2.2.0 extended CLI commands (details: cli-extended.test.mjs) ────────────

test("extended CLI commands are locked by DSP_ALLOW_EXTENDED_CLI and keep read/write/delete gating", () => {
  const locked = parsePolicy({ DSP_ALLOW_WRITE: "true", DSP_ALLOW_DELETE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });
  for (const args of [["users", "list"], ["dbusers", "list", "--space", "DEV"], ["spaces", "create", "--file-path", "s.json"], ["spaces", "connections", "delete", "--space", "DEV", "--name", "C"], ["objects", "packages", "export", "--space", "DEV", "--technical-name", "P"], ["marketplace", "providers", "list"], ["tasks", "consent", "give"]]) {
    assert.throws(() => authorizeCli(locked, args), /not approved.*DSP_ALLOW_EXTENDED_CLI=false/);
  }
  const ro = parsePolicy({ DSP_ALLOW_EXTENDED_CLI: "true" });
  const rw = parsePolicy({ DSP_ALLOW_EXTENDED_CLI: "true", DSP_ALLOW_WRITE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });
  const rwd = parsePolicy({ DSP_ALLOW_EXTENDED_CLI: "true", DSP_ALLOW_WRITE: "true", DSP_ALLOW_DELETE: "true", DSP_ALLOWED_WRITE_SPACES: "DEV" });
  assert.deepEqual(authorizeCli(ro, ["users", "list"]), ["users", "list"]);
  assert.throws(() => authorizeCli(ro, ["spaces", "create", "--file-path", "s.json"]), /write disabled by DSP_ALLOW_WRITE/);
  assert.deepEqual(authorizeCli(rw, ["spaces", "create", "--file-path", "s.json"]), ["spaces", "create", "--file-path", "s.json"]);
  assert.throws(() => authorizeCli(rw, ["spaces", "delete", "--space", "DEV"]), /delete disabled by DSP_ALLOW_DELETE/);
  assert.deepEqual(authorizeCli(rwd, ["spaces", "delete", "--space", "DEV"]), ["spaces", "delete", "--space", "DEV", "--force"]);
  assert.throws(() => authorizeCli(rwd, ["spaces", "delete", "--space", "PROD"]), /not in DSP_ALLOWED_WRITE_SPACES/);
  for (const args of [["login"], ["logout"], ["config", "secrets", "show"], ["config", "host", "set", "x"], ["config", "cache", "clean"]]) {
    assert.throws(() => authorizeCli(rwd, args), /permanently blocked/);
  }
  assert.deepEqual(cliArgsScopes(["users", "list"]), ["admin"]);
  assert.deepEqual(cliArgsScopes(["users", "delete", "--users", "A"]), ["admin", "delete"]);
  assert.deepEqual(cliArgsScopes(["tasks", "chains", "run", "--space", "DEV", "--object", "C"]), ["admin", "write"]);
});

// ── interactive prompts of the SAP CLI ─────────────────────────────────────

test("detectInteractivePrompt finds the SAP CLI prompt for a missing option and generic prompts", () => {
  const named = detectInteractivePrompt("? Provide a value for option --objectname (technical name of the object): ");
  assert.equal(named?.option, "--objectname");
  assert.match(named.prompt, /^\? Provide a value for option --objectname/);
  // ANSI colours / cursor codes around the prompt.
  assert.equal(detectInteractivePrompt("\u001b[1m\u001b[32m?\u001b[39m Provide a value for option --space: \u001b[0m")?.option, "--space");
  assert.equal(detectInteractivePrompt("Your local CLI installation is outdated.\n? Provide a value for option --role:")?.option, "--role");
  assert.deepEqual(detectInteractivePrompt("? Are you sure you want to continue \u203A ")?.option, undefined);
  assert.ok(detectInteractivePrompt("? Are you sure you want to continue \u203A "));
  assert.ok(detectInteractivePrompt("line\n? Select a thing:"));
  // Real SAP CLI login prompt (without stored secrets), with its ANSI cursor codes.
  const login = detectInteractivePrompt("Your local CLI installation is outdated.\n\u001b[?25l\u001b[2K\u001b[1G? Do you want to retrieve a temporary authentication code from https://t.invalid/passcode? \u00BB (Y/n)");
  assert.equal(login?.option, undefined);
  assert.match(login.prompt, /^\? Do you want to retrieve a temporary authentication code/);
  // Regular output is never mistaken for a prompt.
  assert.equal(detectInteractivePrompt(""), null);
  assert.equal(detectInteractivePrompt('{"value":[{"name":"why? because: yes"}]}'), null);
  assert.equal(detectInteractivePrompt('[\n  {\n    "description": "Is this ? a question:"\n  }\n]'), null);
  assert.equal(detectInteractivePrompt("Your local CLI installation is outdated. Run 'npm install'"), null);
  assert.equal(detectInteractivePrompt("Error: option '--objectname' missing\nUsage: datasphere tasks logs list"), null);
});

const childEnv = { ...process.env };
const run = (script, timeoutMs = 20_000) => runCliProcess(process.execPath, ["-e", script], { cwd: process.cwd(), timeoutMs, env: childEnv });

test("an interactive prompt on stdout stops the child in well under the timeout", async () => {
  const started = performance.now();
  const result = await run("process.stdout.write('? Provide a value for option --objectname (technical name): '); setInterval(() => {}, 1000);");
  const elapsed = performance.now() - started;
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.prompt?.option, "--objectname");
  assert.ok(elapsed < 3000, "stopped in " + Math.round(elapsed) + " ms, not after the 20 s timeout");
  assert.notEqual(result.exitCode, 0);
});

test("an interactive prompt on stderr is detected too, also when split over chunks", async () => {
  const started = performance.now();
  const result = await run("process.stderr.write('? Provide a value for '); setTimeout(() => process.stderr.write('option --role: '), 50); setInterval(() => {}, 1000);");
  assert.equal(result.prompt?.option, "--role");
  assert.ok(performance.now() - started < 3000);
});

test("stdin is closed: a child that reads it sees EOF at once instead of waiting for input", async () => {
  const started = performance.now();
  const result = await run("process.stdin.on('data', () => {}); process.stdin.on('end', () => { console.log('eof'); }); process.stdin.resume();");
  assert.equal(result.stdout.trim(), "eof");
  assert.equal(result.exitCode, 0);
  assert.equal(result.prompt, undefined);
  assert.ok(performance.now() - started < 3000);
});

test("normal output (JSON with question marks) is not aborted and keeps its exit code", async () => {
  const ok = await run("console.log(JSON.stringify({ q: '? what:', ok: true }))");
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.prompt, undefined);
  assert.deepEqual(JSON.parse(ok.stdout), { q: "? what:", ok: true });
  const failing = await run("console.error('boom'); process.exit(3)");
  assert.equal(failing.exitCode, 3);
  assert.equal(failing.stderr.trim(), "boom");
});

test("the timeout still applies to a silent child", async () => {
  const started = performance.now();
  const result = await run("setInterval(() => {}, 1000)", 300);
  assert.equal(result.timedOut, true);
  assert.equal(result.prompt, undefined);
  assert.ok(performance.now() - started < 5000);
});
