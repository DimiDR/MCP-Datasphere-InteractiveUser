import { assertOperation, assertObjectName } from "./policy.js";
import { currentCacheScope, currentPolicy, currentTenant } from "./context.js";
import { analyticalDataUrlFor } from "./tenants.js";
import {
  fetchAnalyticalService,
  getAnalyticalMetadata,
  getRelationalMetadata,
  type ParsedAnalyticalMetadata,
} from "./catalog.js";
import {
  absoluteNextLink,
  buildParameterizedEntityPath,
  requireSpaceAsset,
  validateNextLink,
  type ParameterValue,
} from "./odata.js";
import { cacheKey, getCacheStats, metadataCache, queryCache } from "./cache.js";
import { dspFetch } from "./http.js";
import { getValidAccessToken } from "./oauth.js";

type DspJson = Record<string, unknown>;

export type QueryResult = {
  url: string;
  status: number;
  row_count: number;
  rows: unknown[];
  count?: number;
  entity_set?: string;
  /** Absolute @odata.nextLink; pass it as next_link to fetch the next page. */
  next_link?: string;
  /** @odata.context of the response. */
  context?: string;
  cache_hit?: boolean;
  auto_select_used?: boolean;
};

type QueryOptions = {
  spaceId?: string;
  assetId?: string;
  entitySet?: string;
  parameters?: Record<string, ParameterValue>;
  select?: string;
  filter?: string;
  apply?: string;
  orderby?: string;
  top?: number;
  skip?: number;
  count?: boolean;
  nextLink?: string;
};

/** Parameter definition of a parameterized entity set from $metadata (OData V4 `XParameters` entity type). */
function parameterDefinition(meta: ParsedAnalyticalMetadata, entitySetName?: string) {
  const set = entitySetName ? meta.entity_sets.find((es) => es.name === entitySetName) : undefined;
  const byType = set ? meta.parameters.find((p) => p.entity_type === set.entity_type) : undefined;
  return byType ?? (entitySetName ? undefined : meta.parameters[0]);
}

/** Check parameter names against $metadata and return the EDM type per parameter. */
function checkParameters(
  params: Record<string, ParameterValue>,
  def: ReturnType<typeof parameterDefinition>,
): Record<string, string | undefined> {
  if (!def) return {};
  const allowed = new Set(def.names);
  const missing = def.names.filter((name) => !(name in params));
  if (missing.length > 0) {
    throw new Error(`Missing required parameters: ${missing.join(", ")}. Expected: ${def.names.join(", ")}.`);
  }
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown parameter '${key}'. Expected one of: ${def.names.join(", ")}.`);
    }
  }
  return Object.fromEntries(def.properties.map((p) => [p.name, p.type]));
}

export async function resolveAnalyticalEntitySet(
  spaceId: string,
  assetId: string,
  options?: { entitySet?: string; parameters?: Record<string, ParameterValue> },
): Promise<string> {
  if (options?.entitySet?.trim()) {
    return options.entitySet.trim();
  }
  const params = options?.parameters;
  if (!params || Object.keys(params).length === 0) {
    return assetId;
  }

  const meta = await getAnalyticalMetadata(spaceId, assetId);
  // The parameterized entity set is the one whose type is the XParameters entity type.
  const def = parameterDefinition(meta);
  const setName = (def && meta.entity_sets.find((es) => es.entity_type === def.entity_type)?.name) ?? meta.entity_sets[0]?.name;
  if (!setName) {
    throw new Error(
      `Asset '${assetId}' requires parameters but no entity set was found in $metadata. Pass entity_set explicitly.`,
    );
  }
  const types = checkParameters(params, def);
  const paramType = def ? meta.entity_types.find((et) => et.name === def.entity_type) : undefined;
  const navigation = paramType?.navigation.find((n) => n.name === "Set")?.name ?? paramType?.navigation[0]?.name ?? "Set";
  return buildParameterizedEntityPath(setName, params, types, navigation);
}

/**
 * Turn a raw INA/OData error body into an actionable message. The raw SAP text alone
 * ("Unable to process parameter CALYEAR: Invalid value.") looks like a client-side
 * formatting bug, but it usually is not — it commonly means the *asset itself* has an
 * authorization-restricted or fixed-value input parameter (e.g. a BW/HANA variable tied to
 * an analytic privilege) that rejects any ad-hoc value regardless of syntax. Repeating the
 * same request with a different value will not help; a different asset or a check with the
 * space owner is required.
 */
function enrichODataError(status: number, url: string, rawText: string): string {
  const base = `OData query failed (${status}) for ${url}: ${rawText.slice(0, 800)}`;
  const paramMatch = rawText.match(/Unable to process parameter (\w+)/i);
  if (status === 400 && paramMatch) {
    return (
      `${base}\n\n` +
      `Diagnosis: the backend rejected the value for parameter '${paramMatch[1]}' before running the query. ` +
      `This is almost always a restriction on the asset itself (an authorization-scoped or fixed-value ` +
      `BW/HANA input parameter), not a malformed request - trying a different value for the same parameter ` +
      `on the same asset will usually fail the same way. Next steps: 1) re-run get_analytical_fields on a ` +
      `different asset_id in this space and check whether it accepts the same parameter, 2) confirm with the ` +
      `Datasphere/BW space owner which values '${paramMatch[1]}' actually allows for this asset.`
    );
  }
  if (status === 400 && /MaxResultRecords/i.test(rawText)) {
    return (
      `${base}\n\n` +
      `Diagnosis: the query returned more rows than the INA engine allows without aggregation. ` +
      `Add a $filter to narrow the result set, or use $apply with groupby/aggregate (see query_analytical_model docs).`
    );
  }
  return base;
}

async function runODataQuery(url: URL): Promise<QueryResult> {
  const key = cacheKey(currentCacheScope(), ["query", url.toString()]);
  const { value, cache_hit } = await queryCache.getOrFetch(key, async () => {
    const accessToken = await getValidAccessToken();
    const res = await dspFetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        "Accept-Language": "en",
      },
    });

    const text = await res.text();
    let json: { value?: unknown[]; "@odata.count"?: number; [k: string]: unknown };
    try {
      json = JSON.parse(text) as { value?: unknown[]; "@odata.count"?: number };
    } catch {
      throw new Error(`Non-JSON response (${res.status}): ${text.slice(0, 500)}`);
    }

    if (!res.ok) {
      throw new Error(enrichODataError(res.status, url.toString(), text));
    }

    // Rows once, plus the structured OData control information (no second raw copy of `value`).
    const rows = Array.isArray(json.value) ? json.value : [];
    const result: QueryResult = {
      url: url.toString(),
      status: res.status,
      row_count: rows.length,
      count: json["@odata.count"],
      rows,
    };
    const next = absoluteNextLink(json["@odata.nextLink"], url.toString());
    if (next) result.next_link = next;
    if (typeof json["@odata.context"] === "string") result.context = json["@odata.context"];
    return result;
  });

  return { ...value, cache_hit };
}

/**
 * Build a safe default $select string from metadata:
 * - All measures (numeric Edm.Decimal / Int fields tagged as measure)
 * - If no annotated measures found, fall back to all Edm.Decimal properties (INA models often
 *   don't tag measures with Analytics.Measure annotation but use Decimal type)
 * - Key dimension text attributes (_VENDOR, _MATERIAL etc. – prefixed with _)
 * - The plain dimension keys themselves (VENDOR, MATERIAL …)
 * This avoids the INA MaxResultRecords limit that fires when ALL dimensions are selected.
 */
async function buildAutoSelect(spaceId: string, assetId: string): Promise<string | undefined> {
  try {
    const meta = await getAnalyticalMetadata(spaceId, assetId);
    // Pick the main (non-parameter) entity type
    const mainType = meta.entity_types.find((et) => !/Parameters$/i.test(et.name));
    if (!mainType) return undefined;

    const fields: string[] = [];

    // Annotated measures first
    for (const m of mainType.measures) {
      fields.push(m.name);
    }

    // Fallback: if no annotated measures, use all Edm.Decimal properties as numeric KPIs
    if (mainType.measures.length === 0) {
      for (const p of mainType.properties) {
        if (p.type === "Edm.Decimal" || p.type === "Edm.Int32" || p.type === "Edm.Int64") {
          fields.push(p.name);
        }
      }
    }

    // Dimension names + their text companion (_DIMENSION)
    for (const d of mainType.dimensions) {
      fields.push(d.name);
      // Include the text attribute if present in properties
      const textField = `_${d.name}`;
      if (mainType.properties.some((p) => p.name === textField)) {
        fields.push(textField);
      }
    }

    // Remove duplicates, keep order
    const unique = [...new Set(fields)];
    return unique.length > 0 ? unique.join(",") : undefined;
  } catch {
    return undefined;
  }
}

/** Query options that are already contained in an @odata.nextLink. */
function assertNoQueryOptionsWithNextLink(options: Record<string, unknown>): void {
  const given = Object.entries(options).filter(([, v]) => v !== undefined && v !== null && v !== "" &&
    !(typeof v === "object" && Object.keys(v as object).length === 0));
  if (given.length) {
    throw new Error(`next_link already contains all query options; do not combine it with ${given.map(([k]) => k).join(", ")}.`);
  }
}

export async function queryAnalyticalModel(options?: QueryOptions): Promise<QueryResult> {
  assertOperation(currentPolicy(), "read");
  const { spaceId, assetId } = requireSpaceAsset(
    options?.spaceId,
    options?.assetId,
    currentTenant(),
  );
  assertObjectName(currentPolicy(), assetId, "read");
  const base = analyticalDataUrlFor(currentTenant(), spaceId, assetId);

  if (options?.nextLink) {
    assertNoQueryOptionsWithNextLink({
      entity_set: options.entitySet, parameters: options.parameters, select: options.select, filter: options.filter,
      apply: options.apply, orderby: options.orderby, skip: options.skip, count: options.count,
    });
    const url = validateNextLink(options.nextLink, `${base}/`, new URL(`${base}/`).pathname);
    return runODataQuery(url);
  }

  const entitySet = await resolveAnalyticalEntitySet(spaceId, assetId, {
    entitySet: options?.entitySet,
    parameters: options?.parameters,
  });
  const top = options?.top ?? 5;

  // If no $select is given and no $apply is given, build an auto-select from metadata
  // to avoid the INA MaxResultRecords limit (selecting ALL dimensions explodes row counts).
  let selectToUse = options?.select;
  if (!selectToUse && !options?.apply) {
    selectToUse = await buildAutoSelect(spaceId, assetId);
  }

  const url = new URL(`${base}/${entitySet}`);
  if (!url.href.startsWith(`${base}/`)) throw new Error("Safeguard: entity_set must stay inside the selected asset.");
  url.searchParams.set("$top", String(top));
  if (options?.skip != null) url.searchParams.set("$skip", String(options.skip));
  // When $apply is present, omit $select (INA ignores aliases in $apply when $select is combined)
  if (selectToUse && !options?.apply) url.searchParams.set("$select", selectToUse);
  if (options?.filter) url.searchParams.set("$filter", options.filter);
  if (options?.apply) url.searchParams.set("$apply", options.apply);
  if (options?.orderby) url.searchParams.set("$orderby", options.orderby);
  if (options?.count) url.searchParams.set("$count", "true");

  const result = await runODataQuery(url);
  return { ...result, entity_set: entitySet, auto_select_used: !options?.select && !!selectToUse };
}

/** Return all measures and dimensions for an analytical asset – use this to find valid field names. */
export async function getAnalyticalFields(options?: {
  spaceId?: string;
  assetId?: string;
}): Promise<DspJson> {
  assertOperation(currentPolicy(), "read");
  const { spaceId, assetId } = requireSpaceAsset(
    options?.spaceId,
    options?.assetId,
    currentTenant(),
  );
  assertObjectName(currentPolicy(), assetId, "read");
  const meta = await getAnalyticalMetadata(spaceId, assetId);
  const mainType = meta.entity_types.find((et) => !/Parameters$/i.test(et.name));
  const paramType = meta.entity_types.find((et) => /Parameters$/i.test(et.name));

  // If no annotated measures, fall back to Decimal/Int properties
  let measures = mainType?.measures ?? [];
  let measuresSource = "annotated";
  if (measures.length === 0 && mainType) {
    measures = mainType.properties
      .filter(
        (p) => p.type === "Edm.Decimal" || p.type === "Edm.Int32" || p.type === "Edm.Int64",
      )
      .map((p) => ({ name: p.name, type: p.type }));
    measuresSource = "inferred_from_decimal_type";
  }

  return {
    space_id: spaceId,
    asset_id: assetId,
    required_parameters: paramType?.keys ?? [],
    parameters: meta.parameters,
    measures,
    measures_source: measuresSource,
    dimensions: mainType?.dimensions ?? [],
    note: "Use measure/dimension 'name' values in $select and $orderby. Use 'required_parameters' keys as input parameters.",
  };
}

export async function getAnalyticalServiceDocument(options?: {
  spaceId?: string;
  assetId?: string;
}): Promise<unknown> {
  assertOperation(currentPolicy(), "read");
  const { spaceId, assetId } = requireSpaceAsset(
    options?.spaceId,
    options?.assetId,
    currentTenant(),
  );
  assertObjectName(currentPolicy(), assetId, "read");
  return fetchAnalyticalService(spaceId, assetId);
}

export async function listRelationalEntities(options?: {
  spaceId?: string;
  assetId?: string;
  top?: number;
}): Promise<DspJson> {
  assertOperation(currentPolicy(), "read");
  const { spaceId, assetId } = requireSpaceAsset(
    options?.spaceId,
    options?.assetId,
    currentTenant(),
  );
  assertObjectName(currentPolicy(), assetId, "read");
  const path = `/api/v1/datasphere/consumption/relational/${encodeURIComponent(spaceId)}/${encodeURIComponent(assetId)}/`;
  const key = cacheKey(currentCacheScope(), ["relational", "service", spaceId, assetId]);
  const doc = (
    await metadataCache.getOrFetch(key, async () => {
      const accessToken = await getValidAccessToken();
      const url = `${currentTenant().tenantUrl.replace(/\/$/, "")}${path}`;
      const res = await dspFetch(url, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
          "Accept-Language": "en",
        },
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`Relational service document failed (${res.status}): ${text.slice(0, 800)}`);
      }
      return JSON.parse(text) as DspJson;
    })
  ).value;
  const entities = Array.isArray(doc.value) ? doc.value : [];
  const limit = options?.top ?? 50;
  return {
    space_id: spaceId,
    asset_id: assetId,
    entities: entities.slice(0, limit),
    entity_count: Math.min(entities.length, limit),
    total_entities: entities.length,
    metadata_url: `${path}$metadata`,
  };
}

function relationalServiceRoot(spaceId: string, assetId: string): string {
  return `${currentTenant().tenantUrl.replace(/\/$/, "")}/api/v1/datasphere/consumption/relational/${encodeURIComponent(spaceId)}/${encodeURIComponent(assetId)}/`;
}

const ENTITY_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;

/** Columns, keys and input parameters of one relational entity set from parsed $metadata. */
export function describeRelationalEntity(meta: ParsedAnalyticalMetadata, entityName: string) {
  const set = meta.entity_sets.find((es) => es.name === entityName);
  if (!set) {
    const names = meta.entity_sets.map((es) => es.name).slice(0, 50);
    throw new Error(`Entity set '${entityName}' not found in $metadata. Available: ${names.join(", ") || "(none)"}.`);
  }
  const setType = meta.entity_types.find((et) => et.name === set.entity_type);
  const paramDef = meta.parameters.find((p) => p.entity_type === set.entity_type);
  // Parameterized views: the set's type holds the parameters (keys); rows come via the navigation (usually "Set").
  const nav = paramDef ? (setType?.navigation.find((n) => n.name === "Set") ?? setType?.navigation[0]) : undefined;
  const rowType = nav ? meta.entity_types.find((et) => et.name === nav.type) : setType;
  const column = (p: ParsedAnalyticalMetadata["entity_types"][number]["properties"][number]) => ({
    name: p.name,
    type: p.type,
    nullable: p.nullable,
    max_length: p.max_length,
    precision: p.precision,
    scale: p.scale,
  });
  const parameters = (paramDef?.properties ?? [])
    .filter((p) => paramDef!.names.includes(p.name))
    .map((p) => ({
      name: p.name,
      type: p.type,
      nullable: p.nullable,
      max_length: p.max_length,
      precision: p.precision,
      scale: p.scale,
      default_value: p.default_value,
      // Parameters are key segments of the entity path: without a default they must always be passed.
      mandatory: p.default_value === undefined,
    }));
  return {
    entity_name: entityName,
    entity_type: rowType?.name ?? set.entity_type,
    columns: (rowType?.properties ?? []).map(column),
    keys: rowType?.keys ?? [],
    parameters,
    parameter_entity_type: paramDef?.entity_type,
    navigation: nav?.name,
    query_path: paramDef
      ? `${entityName}(${paramDef.names.map((n) => `${n}=...`).join(",")})/${nav?.name ?? "Set"}`
      : entityName,
  };
}

/** Relational $metadata of one entity: columns (type, nullable, length/precision/scale), keys, input parameters. */
export async function getRelationalMetadataForEntity(options: {
  spaceId?: string;
  assetId?: string;
  entityName?: string;
}): Promise<DspJson> {
  assertOperation(currentPolicy(), "read");
  const { spaceId, assetId } = requireSpaceAsset(options.spaceId, options.assetId, currentTenant());
  assertObjectName(currentPolicy(), assetId, "read");
  const entityName = options.entityName?.trim() || assetId;
  if (!ENTITY_NAME.test(entityName)) {
    throw new Error("Safeguard: invalid entity_name; use an entity set from list_relational_entities.");
  }
  const meta = await getRelationalMetadata(spaceId, assetId);
  return {
    space_id: spaceId,
    asset_id: assetId,
    ...describeRelationalEntity(meta, entityName),
    entity_sets: meta.entity_sets.map((es) => es.name),
    note: "Pass 'parameters' with these names to query_relational_entity (typed from $metadata, URL-encoded).",
  };
}

export async function queryRelationalEntity(options: {
  spaceId?: string;
  assetId?: string;
  entityName?: string;
  parameters?: Record<string, ParameterValue>;
  select?: string;
  filter?: string;
  apply?: string;
  orderby?: string;
  top?: number;
  skip?: number;
  count?: boolean;
  nextLink?: string;
}): Promise<QueryResult> {
  assertOperation(currentPolicy(), "read");
  const { spaceId, assetId } = requireSpaceAsset(
    options.spaceId,
    options.assetId,
    currentTenant(),
  );
  assertObjectName(currentPolicy(), assetId, "read");
  const serviceRoot = relationalServiceRoot(spaceId, assetId);

  if (options.nextLink) {
    assertNoQueryOptionsWithNextLink({
      parameters: options.parameters, select: options.select, filter: options.filter, apply: options.apply,
      orderby: options.orderby, top: options.top, skip: options.skip, count: options.count,
    });
    // Relative links resolve against the asset's service root; the result must stay below it.
    const url = validateNextLink(options.nextLink, serviceRoot, new URL(serviceRoot).pathname);
    const result = await runODataQuery(url);
    return options.entityName ? { ...result, entity_set: options.entityName } : result;
  }

  const entityName = options.entityName ?? "";
  if (!entityName) throw new Error("entity_name is required (or pass next_link from a previous result).");
  let entityPath = encodeURIComponent(entityName);
  if (options.parameters && Object.keys(options.parameters).length > 0) {
    if (!ENTITY_NAME.test(entityName)) {
      throw new Error("Safeguard: invalid entity_name; use an entity set from list_relational_entities.");
    }
    const meta = await getRelationalMetadata(spaceId, assetId);
    const info = describeRelationalEntity(meta, entityName);
    if (!info.parameter_entity_type) {
      throw new Error(`Entity '${entityName}' has no input parameters in $metadata; omit 'parameters'.`);
    }
    const types = checkParameters(options.parameters, parameterDefinition(meta, entityName));
    entityPath = buildParameterizedEntityPath(entityName, options.parameters, types, info.navigation ?? "Set");
  }
  const url = new URL(`${serviceRoot}${entityPath}`);
  if (!url.href.startsWith(serviceRoot) || url.href === serviceRoot) {
    throw new Error("Safeguard: entity_name must stay inside the selected asset.");
  }
  url.searchParams.set("$top", String(options.top ?? 100));
  if (options.skip != null) url.searchParams.set("$skip", String(options.skip));
  if (options.select) url.searchParams.set("$select", options.select);
  if (options.filter) url.searchParams.set("$filter", options.filter);
  if (options.apply) url.searchParams.set("$apply", options.apply);
  if (options.orderby) url.searchParams.set("$orderby", options.orderby);
  if (options.count) url.searchParams.set("$count", "true");

  const result = await runODataQuery(url);
  return { ...result, entity_set: entityName };
}

/** Fresh server-side count; never download rows or substitute a page length for a missing count. */
export async function countRelationalEntity(options: {
  spaceId?: string;
  assetId?: string;
  entityName: string;
  filter?: string;
  timeoutSeconds?: number;
}) {
  assertOperation(currentPolicy(), "read");
  const { spaceId, assetId } = requireSpaceAsset(options.spaceId, options.assetId, currentTenant());
  assertObjectName(currentPolicy(), assetId, "read");
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(options.entityName)) {
    throw new Error("Safeguard: invalid entity_name; use an entity set from list_relational_entities.");
  }
  const timeout = options.timeoutSeconds ?? 120;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600) {
    throw new Error("timeout_seconds must be an integer between 1 and 600.");
  }
  const url = new URL(`${currentTenant().tenantUrl.replace(/\/$/, "")}/api/v1/datasphere/consumption/relational/${encodeURIComponent(spaceId)}/${encodeURIComponent(assetId)}/${encodeURIComponent(options.entityName)}`);
  url.searchParams.set("$top", "0");
  url.searchParams.set("$count", "true");
  if (options.filter) url.searchParams.set("$filter", options.filter);
  const token = await getValidAccessToken();
  const res = await dspFetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Accept-Language": "en" },
    timeoutMs: timeout * 1000,
    redirect: "error",
  });
  // Do not echo backend bodies (they can contain data or credentials).
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Relational count failed (${res.status}). The asset must be exposed for relational consumption and accessible to the current user.`);
  }
  const data = await res.json() as DspJson;
  const value = data?.["@odata.count"];
  let count: number | string | undefined;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) count = value;
  else if (typeof value === "string" && /^\d+$/.test(value)) {
    const integer = BigInt(value);
    count = integer <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(integer) : integer.toString();
  }
  return {
    space_id: spaceId, asset_id: assetId, entity_name: options.entityName,
    url: url.toString(), observed_at: new Date().toISOString(),
    scope: "authorized_relational_entity_after_filter", filter: options.filter ?? null,
    availability: count === undefined ? "unavailable" : "available",
    ...(count === undefined
      ? { reason: "The server did not return a valid exact @odata.count. Missing is not zero; unsafe numeric counts are rejected." }
      : { count }),
    cache_hit: false,
  };
}

/** Preload metadata/service docs for default or given assets (warms metadata cache). */
export async function warmCache(options?: {
  spaceId?: string;
  assetIds?: string[];
}): Promise<DspJson> {
  assertOperation(currentPolicy(), "read");
  const spaceId = options?.spaceId?.trim() || currentTenant().spaceId;
  if (!spaceId) {
    throw new Error("Provide space_id or set DSP_SPACE_ID in .env.");
  }
  const assetIds =
    options?.assetIds?.length
      ? options.assetIds
      : currentTenant().assetId
        ? [currentTenant().assetId]
        : [];

  const warmed: string[] = [];
  await Promise.all(
    assetIds.map(async (assetId) => {
      await Promise.all([
        fetchAnalyticalService(spaceId, assetId),
        getAnalyticalMetadata(spaceId, assetId),
      ]);
      warmed.push(`${spaceId}/${assetId}`);
    }),
  );

  return {
    ok: true,
    space_id: spaceId,
    warmed_assets: warmed,
    cache: getCacheStats(),
  };
}
