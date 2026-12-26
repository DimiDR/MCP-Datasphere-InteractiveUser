import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

Object.assign(process.env, {
  DSP_OAUTH_CLIENT_ID: "test", DSP_OAUTH_AUTHORIZE_URL: "https://example.invalid/authorize",
  DSP_OAUTH_TOKEN_URL: "https://example.invalid/token", DSP_TENANT_URL: "https://example.invalid",
  DSP_ACCESS_TOKEN: "", DSP_ALLOWED_OBJECT_PREFIXES: "", DSP_SPACE_ID: "", DSP_ASSET_ID: "",
});
const { config } = await import("../dist/config.js");
const { parsePolicy } = await import("../dist/policy.js");
const { clearCache } = await import("../dist/cache.js");
const { formatODataLiteral, buildParameterizedEntityPath, validateNextLink } = await import("../dist/odata.js");
const { parseAnalyticalMetadata, searchCatalog, CATALOG_PAGE_SIZE } = await import("../dist/catalog.js");
const { queryAnalyticalModel, queryRelationalEntity, getRelationalMetadataForEntity } = await import("../dist/datasphere.js");

const TENANT = "https://example.invalid";
const REL = "/api/v1/datasphere/consumption/relational";
const ANA = "/api/v1/datasphere/consumption/analytical";
const NASTY = "a#b?c%d'e f/g&h";
const NASTY_LITERAL = "'a%23b%3Fc%25d''e%20f%2Fg%26h'";

const ANALYTICAL_METADATA = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx" Version="4.0"><edmx:DataServices>
<Schema xmlns="http://docs.oasis-open.org/odata/ns/edm" Namespace="NS">
  <EntityType Name="SALESType"><Property Name="REGION" Type="Edm.String"/><Property Name="AMOUNT" Type="Edm.Decimal"/></EntityType>
  <EntityType Name="SALESParameters">
    <Key><PropertyRef Name="P_TEXT"/><PropertyRef Name="P_YEAR"/><PropertyRef Name="P_FLAG"/><PropertyRef Name="P_DATE"/></Key>
    <Property Name="P_TEXT" Type="Edm.String" Nullable="false" MaxLength="40"/>
    <Property Name="P_YEAR" Type="Edm.Int32" Nullable="false"/>
    <Property Name="P_FLAG" Type="Edm.Boolean"/>
    <Property Name="P_DATE" Type="Edm.Date"/>
    <NavigationProperty Name="Set" Type="Collection(NS.SALESType)"/>
  </EntityType>
  <EntityContainer Name="EC">
    <EntitySet Name="SALES_ROWS" EntityType="NS.SALESType"/>
    <EntitySet Name="SALES" EntityType="NS.SALESParameters"/>
  </EntityContainer>
</Schema></edmx:DataServices></edmx:Edmx>`;

const RELATIONAL_METADATA = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx" Version="4.0"><edmx:DataServices>
<Schema xmlns="http://docs.oasis-open.org/odata/ns/edm" Namespace="REL">
  <EntityType Name="V_PLAINType">
    <Key><PropertyRef Name="ID"/></Key>
    <Property Name="ID" Type="Edm.Int64" Nullable="false"/>
    <Property Name="NAME" Type="Edm.String" MaxLength="80"/>
    <Property Name="AMOUNT" Type="Edm.Decimal" Precision="17" Scale="3"/>
    <Property Name="RATE" Type="Edm.Decimal" Precision="34" Scale="variable"/>
  </EntityType>
  <EntityType Name="V_PARAMParameters">
    <Key><PropertyRef Name="P_TEXT"/><PropertyRef Name="P_NUM"/><PropertyRef Name="P_TS"/></Key>
    <Property Name="P_TEXT" Type="Edm.String" Nullable="false" MaxLength="20"/>
    <Property Name="P_NUM" Type="Edm.Int32" Nullable="false" DefaultValue="10"/>
    <Property Name="P_TS" Type="Edm.DateTimeOffset" Nullable="false"/>
    <NavigationProperty Name="Set" Type="Collection(REL.V_PARAMType)"/>
  </EntityType>
  <EntityType Name="V_PARAMType">
    <Property Name="REGION" Type="Edm.String" MaxLength="10"/>
    <Property Name="QTY" Type="Edm.Int32"/>
  </EntityType>
  <EntityContainer Name="EC">
    <EntitySet Name="V_PLAIN" EntityType="REL.V_PLAINType"/>
    <EntitySet Name="V_PARAM" EntityType="REL.V_PARAMParameters"/>
  </EntityContainer>
</Schema></edmx:DataServices></edmx:Edmx>`;

let directory;
const original = {};
let calls = [];
let dataResponse;

function installFetch(handler) {
  globalThis.fetch = async (raw, init) => {
    const url = new URL(String(raw));
    calls.push(url);
    return handler(url, init);
  };
}

function defaultHandler(url) {
  if (url.pathname.endsWith("/$metadata")) {
    const xml = url.pathname.startsWith(ANA) ? ANALYTICAL_METADATA : RELATIONAL_METADATA;
    return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
  }
  return new Response(JSON.stringify(dataResponse), { status: 200 });
}

before(() => {
  Object.assign(original, { policy: config.policy, tokenFile: config.tokenFile, fetch: globalThis.fetch });
  directory = mkdtempSync(join(tmpdir(), "dsp-odata-"));
  config.tokenFile = join(directory, "token.json");
  writeFileSync(config.tokenFile, JSON.stringify({ access_token: "test", expires_at: Date.now() + 3600000 }));
  config.policy = parsePolicy({});
});
after(() => {
  config.policy = original.policy;
  config.tokenFile = original.tokenFile;
  globalThis.fetch = original.fetch;
  rmSync(directory, { recursive: true, force: true });
});
beforeEach(() => {
  clearCache();
  calls = [];
  config.policy = parsePolicy({});
  dataResponse = { value: [{ REGION: "ROW_MARKER_1" }] };
  installFetch(defaultHandler);
});

// ── 2.1 typed + encoded literals ─────────────────────────────────────────

test("literals: strings quoted with doubled quotes and URL-encoded (#, ?, %, ', space, /, &)", () => {
  assert.equal(formatODataLiteral("P", NASTY, "Edm.String"), NASTY_LITERAL);
  assert.equal(formatODataLiteral("P", NASTY), NASTY_LITERAL);
  assert.equal(formatODataLiteral("P", "x", "Edm.Binary"), "'x'");
  assert.equal(formatODataLiteral("P", 2024, "Edm.String"), "'2024'");
  for (const ch of ["#", "?", "%", " ", "/", "&"]) {
    const literal = formatODataLiteral("P", `v${ch}w`, "Edm.String");
    assert.ok(!literal.includes(`v${ch}w`), ch);
    assert.equal(decodeURIComponent(literal), `'v${ch}w'`);
  }
});

test("literals: numeric, Boolean, Date, DateTimeOffset, TimeOfDay, Guid are unquoted and validated", () => {
  const ok = [
    ["Edm.Int16", 7, "7"], ["Edm.Int32", "2024", "2024"], ["Edm.Int64", "-9007199254740993", "-9007199254740993"],
    ["Edm.Byte", 255, "255"], ["Edm.SByte", -3, "-3"], ["Edm.Decimal", "12.50", "12.50"], ["Edm.Double", 1.5e3, "1500"],
    ["Edm.Single", "-INF", "-INF"], ["Edm.Boolean", true, "true"], ["Edm.Boolean", "false", "false"],
    ["Edm.Date", "2024-12-31", "2024-12-31"], ["Edm.DateTimeOffset", "2024-01-02T03:04:05+01:00", "2024-01-02T03%3A04%3A05%2B01%3A00"],
    ["Edm.TimeOfDay", "13:45:00", "13%3A45%3A00"], ["Edm.Guid", "0050568d-393c-1ed4-9d97-e65f0f3fcc23", "0050568d-393c-1ed4-9d97-e65f0f3fcc23"],
  ];
  for (const [type, value, expected] of ok) assert.equal(formatODataLiteral("P", value, type), expected, type);
  const bad = [
    ["Edm.Int32", "1)/Other"], ["Edm.Int32", "1.5"], ["Edm.Int32", "12 or 1 eq 1"], ["Edm.Decimal", "1,5"],
    ["Edm.Boolean", "yes"], ["Edm.Date", "2024-1-1"], ["Edm.DateTimeOffset", "2024-01-02"], ["Edm.Guid", "not-a-guid"],
    ["Edm.Int32", Number.NaN], ["Edm.Int64", "#1"],
  ];
  for (const [type, value] of bad) assert.throws(() => formatODataLiteral("P", value, type), /expects|valid number/, `${type} ${value}`);
  // Without a $metadata type, JS numbers/booleans stay unquoted (previous behaviour).
  assert.equal(formatODataLiteral("P", 5), "5");
  assert.equal(formatODataLiteral("P", false), "false");
});

test("parameter path encodes names and literals, never the structure", () => {
  assert.equal(
    buildParameterizedEntityPath("SALES", { P_TEXT: NASTY, P_YEAR: "2024" }, { P_TEXT: "Edm.String", P_YEAR: "Edm.Int32" }),
    `SALES(P_TEXT=${NASTY_LITERAL},P_YEAR=2024)/Set`,
  );
  assert.equal(buildParameterizedEntityPath("A B", { "P#": "x" }), "A%20B(P%23='x')/Set");
});

test("analytical query: parameters typed from $metadata, URL-encoded, correct entity set", async () => {
  const result = await queryAnalyticalModel({
    spaceId: "DEV", assetId: "SALES", select: "REGION,AMOUNT",
    parameters: { P_TEXT: NASTY, P_YEAR: "2024", P_FLAG: true, P_DATE: "2024-06-30" },
  });
  const dataCall = calls.find((u) => !u.pathname.endsWith("$metadata"));
  assert.equal(dataCall.pathname, `${ANA}/DEV/SALES/SALES(P_TEXT=${NASTY_LITERAL},P_YEAR=2024,P_FLAG=true,P_DATE=2024-06-30)/Set`);
  assert.equal(dataCall.search.includes("#"), false);
  assert.equal(dataCall.hash, "");
  assert.equal(dataCall.searchParams.get("$select"), "REGION,AMOUNT");
  assert.equal(result.entity_set, `SALES(P_TEXT=${NASTY_LITERAL},P_YEAR=2024,P_FLAG=true,P_DATE=2024-06-30)/Set`);
  await assert.rejects(() => queryAnalyticalModel({ spaceId: "DEV", assetId: "SALES", select: "A", parameters: { P_TEXT: "x", P_YEAR: "20x4", P_FLAG: true, P_DATE: "2024-06-30" } }), /expects Edm.Int32/);
  await assert.rejects(() => queryAnalyticalModel({ spaceId: "DEV", assetId: "SALES", select: "A", parameters: { P_TEXT: "x" } }), /Missing required parameters/);
  await assert.rejects(() => queryAnalyticalModel({ spaceId: "DEV", assetId: "SALES", select: "A", parameters: { P_TEXT: "x", P_YEAR: 1, P_FLAG: true, P_DATE: "2024-06-30", EVIL: "1" } }), /Unknown parameter/);
});

// ── 2.3 deduplicated output ──────────────────────────────────────────────

test("OData results carry rows once plus count, next_link and context - no raw copy", async () => {
  dataResponse = {
    "@odata.context": "$metadata#V_PLAIN", "@odata.count": 1234,
    "@odata.nextLink": "V_PLAIN?$skiptoken=abc", value: [{ NAME: "ROW_MARKER_1" }, { NAME: "ROW_MARKER_2" }],
  };
  const result = await queryRelationalEntity({ spaceId: "DEV", assetId: "VIEWS", entityName: "V_PLAIN", count: true });
  assert.equal("raw" in result, false);
  assert.equal(result.row_count, 2);
  assert.equal(result.count, 1234);
  assert.equal(result.context, "$metadata#V_PLAIN");
  assert.equal(result.next_link, `${TENANT}${REL}/DEV/VIEWS/V_PLAIN?$skiptoken=abc`);
  const json = JSON.stringify(result);
  assert.equal(json.split("ROW_MARKER_1").length - 1, 1);
  dataResponse = { value: [] };
  const empty = await queryRelationalEntity({ spaceId: "DEV", assetId: "VIEWS", entityName: "V_PLAIN", top: 1 });
  assert.equal("next_link" in empty, false);
  assert.deepEqual(empty.rows, []);
});

// ── 2.2a relational metadata ─────────────────────────────────────────────

test("get_relational_metadata returns columns, keys and input parameters", async () => {
  const plain = await getRelationalMetadataForEntity({ spaceId: "DEV", assetId: "VIEWS", entityName: "V_PLAIN" });
  assert.deepEqual(plain.keys, ["ID"]);
  assert.deepEqual(plain.parameters, []);
  assert.deepEqual(plain.columns.map((c) => c.name), ["ID", "NAME", "AMOUNT", "RATE"]);
  const amount = plain.columns.find((c) => c.name === "AMOUNT");
  assert.equal(amount.type, "Edm.Decimal");
  assert.equal(amount.precision, 17);
  assert.equal(amount.scale, 3);
  assert.equal(plain.columns.find((c) => c.name === "RATE").scale, "variable");
  assert.equal(plain.columns.find((c) => c.name === "NAME").max_length, 80);
  assert.equal(plain.columns.find((c) => c.name === "ID").nullable, false);
  assert.equal(calls.filter((u) => u.pathname === `${REL}/DEV/VIEWS/$metadata`).length, 1);

  const param = await getRelationalMetadataForEntity({ spaceId: "DEV", assetId: "VIEWS", entityName: "V_PARAM" });
  assert.equal(param.entity_type, "V_PARAMType");
  assert.deepEqual(param.columns.map((c) => c.name), ["REGION", "QTY"]);
  assert.deepEqual(param.parameters.map((p) => [p.name, p.type, p.mandatory, p.default_value]), [
    ["P_TEXT", "Edm.String", true, undefined], ["P_NUM", "Edm.Int32", false, "10"], ["P_TS", "Edm.DateTimeOffset", true, undefined],
  ]);
  assert.equal(param.query_path, "V_PARAM(P_TEXT=...,P_NUM=...,P_TS=...)/Set");
  assert.equal(calls.length, 1, "metadata is cached");
  await assert.rejects(() => getRelationalMetadataForEntity({ spaceId: "DEV", assetId: "VIEWS", entityName: "MISSING" }), /not found.*V_PLAIN/);
  await assert.rejects(() => getRelationalMetadataForEntity({ spaceId: "DEV", assetId: "VIEWS", entityName: "../X" }), /Safeguard:/);
});

test("get_relational_metadata respects read safeguards before any request", async () => {
  config.policy = parsePolicy({ DSP_ALLOW_READ_OBJECT_PREFIXES: "SOURCE_" });
  await assert.rejects(() => getRelationalMetadataForEntity({ spaceId: "DEV", assetId: "VIEWS", entityName: "V_PLAIN" }), /Safeguard:/);
  config.policy = parsePolicy({ DSP_ALLOW_READ: "false" });
  await assert.rejects(() => getRelationalMetadataForEntity({ spaceId: "DEV", assetId: "VIEWS" }), /DSP_ALLOW_READ/);
  assert.equal(calls.length, 0);
});

test("metadata parser keeps precision, scale, default values and navigation", () => {
  const meta = parseAnalyticalMetadata(RELATIONAL_METADATA);
  const params = meta.entity_types.find((t) => t.name === "V_PARAMParameters");
  assert.deepEqual(params.navigation, [{ name: "Set", type: "V_PARAMType" }]);
  assert.equal(params.properties.find((p) => p.name === "P_NUM").default_value, "10");
  assert.deepEqual(meta.parameters.map((p) => p.entity_type), ["V_PARAMParameters"]);
});

// ── 2.2b relational parameters + $apply ──────────────────────────────────

test("relational query: typed, encoded parameters build Entity(P=...)/Set; $apply is passed", async () => {
  await queryRelationalEntity({
    spaceId: "DEV", assetId: "VIEWS", entityName: "V_PARAM",
    parameters: { P_TEXT: NASTY, P_NUM: 5, P_TS: "2024-01-02T03:04:05Z" },
    apply: "groupby((REGION),aggregate(QTY with sum as QTY))", top: 10,
  });
  const dataCall = calls.find((u) => !u.pathname.endsWith("$metadata"));
  assert.equal(dataCall.pathname, `${REL}/DEV/VIEWS/V_PARAM(P_TEXT=${NASTY_LITERAL},P_NUM=5,P_TS=2024-01-02T03%3A04%3A05Z)/Set`);
  assert.equal(dataCall.searchParams.get("$apply"), "groupby((REGION),aggregate(QTY with sum as QTY))");
  assert.equal(dataCall.searchParams.get("$top"), "10");
  assert.equal(dataCall.hash, "");

  const base = { spaceId: "DEV", assetId: "VIEWS", entityName: "V_PARAM" };
  await assert.rejects(() => queryRelationalEntity({ ...base, parameters: { P_TEXT: "x" } }), /Missing required parameters: P_NUM, P_TS/);
  await assert.rejects(() => queryRelationalEntity({ ...base, parameters: { P_TEXT: "x", P_NUM: 1, P_TS: "2024-01-02T00:00:00Z", X: 1 } }), /Unknown parameter 'X'/);
  await assert.rejects(() => queryRelationalEntity({ ...base, parameters: { P_TEXT: "x", P_NUM: "1)/V_PLAIN", P_TS: "2024-01-02T00:00:00Z" } }), /expects Edm.Int32/);
  await assert.rejects(() => queryRelationalEntity({ ...base, entityName: "V_PLAIN", parameters: { A: 1 } }), /no input parameters/);
  await assert.rejects(() => queryRelationalEntity({ ...base, entityName: "V_PARAM(X)", parameters: { A: 1 } }), /Safeguard:/);
  await assert.rejects(() => queryRelationalEntity({ spaceId: "DEV", assetId: "VIEWS" }), /entity_name is required/);
});

// ── 2.2b next_link SSRF protection ───────────────────────────────────────

test("relational next_link: same tenant and asset path only, relative links resolved", async () => {
  const base = { spaceId: "DEV", assetId: "VIEWS" };
  const okAbsolute = `${TENANT}${REL}/DEV/VIEWS/V_PLAIN?$skiptoken=2`;
  await queryRelationalEntity({ ...base, nextLink: okAbsolute });
  assert.equal(calls.at(-1).toString(), okAbsolute);
  await queryRelationalEntity({ ...base, nextLink: "V_PLAIN?$skiptoken=3" });
  assert.equal(calls.at(-1).toString(), `${TENANT}${REL}/DEV/VIEWS/V_PLAIN?$skiptoken=3`);
  const made = calls.length;

  const rejected = [
    `https://evil.invalid${REL}/DEV/VIEWS/V_PLAIN?$skiptoken=2`,
    `http://example.invalid${REL}/DEV/VIEWS/V_PLAIN?$skiptoken=2`,
    `https://example.invalid:8443${REL}/DEV/VIEWS/V_PLAIN`,
    `https://example.invalid@evil.invalid${REL}/DEV/VIEWS/V_PLAIN`,
    `https://user:pw@example.invalid${REL}/DEV/VIEWS/V_PLAIN`,
    `https://example.invalid.evil.invalid${REL}/DEV/VIEWS/V_PLAIN`,
    `//evil.invalid${REL}/DEV/VIEWS/V_PLAIN`,
    `${TENANT}${REL}/DEV/OTHER/V_PLAIN?$skiptoken=2`,
    `${TENANT}${REL}/PROD/VIEWS/V_PLAIN`,
    `${TENANT}${REL}/DEV/VIEWSX/V_PLAIN`,
    `${TENANT}${REL}/DEV/VIEWS/../OTHER/V_PLAIN`,
    `${TENANT}${REL}/DEV/VIEWS/%2e%2e/OTHER/V_PLAIN`,
    "../OTHER/V_PLAIN",
    "/api/v1/datasphere/consumption/catalog/spaces",
    `${TENANT}${ANA}/DEV/VIEWS/V_PLAIN`,
    `${TENANT}${REL}/DEV/VIEWS/V_PLAIN#frag`,
    "javascript:alert(1)",
    "\\\\evil.invalid\\x",
  ];
  for (const nextLink of rejected) {
    await assert.rejects(() => queryRelationalEntity({ ...base, nextLink }), /Safeguard: next_link rejected/, nextLink);
  }
  await assert.rejects(() => queryRelationalEntity({ ...base, nextLink: okAbsolute, select: "A" }), /do not combine it with select/);
  await assert.rejects(() => queryRelationalEntity({ ...base, nextLink: okAbsolute, top: 5 }), /do not combine it with top/);
  config.policy = parsePolicy({ DSP_ALLOW_READ_OBJECT_PREFIXES: "SOURCE_" });
  await assert.rejects(() => queryRelationalEntity({ ...base, nextLink: okAbsolute }), /Safeguard:/);
  assert.equal(calls.length, made, "no request for rejected links");
});

test("analytical next_link is limited to the analytical path of the same asset", async () => {
  const ok = `${TENANT}${ANA}/DEV/SALES/SALES_ROWS?$skiptoken=5`;
  const result = await queryAnalyticalModel({ spaceId: "DEV", assetId: "SALES", nextLink: ok, top: 5 });
  assert.equal(calls.at(-1).toString(), ok);
  assert.equal(result.rows.length, 1);
  for (const bad of [`${TENANT}${REL}/DEV/SALES/SALES`, `https://evil.invalid${ANA}/DEV/SALES/X`, `http://example.invalid${ANA}/DEV/SALES/X`, `${TENANT}${ANA}/DEV/OTHER/X`]) {
    await assert.rejects(() => queryAnalyticalModel({ spaceId: "DEV", assetId: "SALES", nextLink: bad }), /Safeguard: next_link rejected/);
  }
  await assert.rejects(() => queryAnalyticalModel({ spaceId: "DEV", assetId: "SALES", nextLink: ok, filter: "X eq 1" }), /do not combine/);
});

test("validateNextLink unit cases", () => {
  const root = `${TENANT}${REL}/S/A/`;
  assert.equal(validateNextLink("E?$skiptoken=1", root, `${REL}/S/A/`).toString(), `${root}E?$skiptoken=1`);
  assert.throws(() => validateNextLink("", root, `${REL}/S/A/`), /invalid value/);
  assert.throws(() => validateNextLink("E", root, `${REL}/S/A`), /outside/);
  assert.throws(() => validateNextLink("https://example.invalid@evil.invalid/x", root, "/"), /user info|host differs/);
  assert.throws(() => validateNextLink("https://evil.invalid/x", root, "/"), /host differs/);
  assert.throws(() => validateNextLink("https://a@example.invalid/x", root, "/"), /user info/);
  assert.throws(() => validateNextLink("http://example.invalid/x", root, "/"), /protocol/);
});

// ── 2.4 search_catalog pagination ────────────────────────────────────────

const assets = (from, n) => Array.from({ length: n }, (_, i) => ({ assetId: `A${from + i}`, name: `Asset ${from + i}` }));

test("search_catalog pages via $skip and validated nextLink beyond the first 500 assets", async () => {
  installFetch((url) => {
    assert.equal(url.pathname, "/api/v1/datasphere/consumption/catalog/assets");
    const skip = Number(url.searchParams.get("$skip") ?? -1);
    if (url.searchParams.get("$skiptoken") === "p3") return new Response(JSON.stringify({ value: assets(1000, 7) }));
    if (skip === 0) return new Response(JSON.stringify({ value: assets(0, CATALOG_PAGE_SIZE) }));
    if (skip === CATALOG_PAGE_SIZE) {
      return new Response(JSON.stringify({ value: assets(500, CATALOG_PAGE_SIZE), "@odata.nextLink": "assets?$skiptoken=p3" }));
    }
    throw new Error(`unexpected ${url}`);
  });
  const result = await searchCatalog("asset 1006");
  assert.equal(calls.length, 3);
  assert.equal(calls[0].searchParams.get("$top"), String(CATALOG_PAGE_SIZE));
  assert.equal(result.scanned_assets, 1007);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.value.map((a) => a.assetId), ["A1006"]);
  const cached = await searchCatalog("A1");
  assert.equal(cached.catalog_cache_hit, true);
  assert.equal(calls.length, 3);
});

test("search_catalog stops at 10 pages / 5000 assets and reports truncated", async () => {
  installFetch((url) => {
    const skip = Number(url.searchParams.get("$skip"));
    return new Response(JSON.stringify({ value: assets(skip, CATALOG_PAGE_SIZE) }));
  });
  const result = await searchCatalog("asset");
  assert.equal(calls.length, 10);
  assert.equal(result.scanned_assets, 5000);
  assert.equal(result.truncated, true);
  assert.match(result.note, /safety limit/);
});

test("search_catalog rejects a foreign nextLink", async () => {
  installFetch(() => new Response(JSON.stringify({ value: assets(0, 3), "@odata.nextLink": "https://evil.invalid/api/v1/datasphere/consumption/catalog/assets?$skiptoken=x" })));
  await assert.rejects(() => searchCatalog("x"), /Safeguard: next_link rejected/);
  assert.equal(calls.length, 1);
});

// ── policy matrix ────────────────────────────────────────────────────────

test("policy matrix covers all 63 tools; get_relational_metadata is classified like the read tools", async () => {
  const { TOOL_SCOPES, toolMayWrite, requiredScopes } = await import("../dist/tool-policy.js");
  const { allToolNames } = await import("../dist/tools.js");
  const names = allToolNames();
  assert.equal(names.length, 63);
  assert.ok(names.includes("get_relational_metadata"));
  assert.deepEqual(Object.keys(TOOL_SCOPES).sort(), [...names].sort());
  assert.ok(names.includes("audit_model_data"));
  for (const tool of ["get_relational_metadata", "query_relational_entity", "get_analytical_fields", "query_analytical_model", "audit_model_data", "validate_view", "validate_analytic_model"]) {
    assert.equal(TOOL_SCOPES[tool], "read");
    assert.equal(toolMayWrite(tool, {}), false);
    assert.deepEqual(requiredScopes(tool, {}), ["read"]);
  }
});
