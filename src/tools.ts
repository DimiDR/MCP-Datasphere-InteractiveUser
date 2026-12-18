import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { currentCacheScope, currentContext, currentPolicy, currentTenant } from "./context.js";
import { analyticalDataUrlFor, defaultTenant, listTenants } from "./tenants.js";
import {
  clearCache,
  fetchAnalyticalService,
  getAnalyticalModel,
  getAssetDetails,
  getCacheStats,
  getCurrentUserFromToken,
  getSpaceAssets,
  getSpaceInfo,
  listCatalogAssets,
  listSpaces,
  searchCatalog,
  testConnection,
} from "./catalog.js";
import {
  countRelationalEntity,
  getAnalyticalFields,
  getRelationalMetadataForEntity,
  getAnalyticalServiceDocument,
  listRelationalEntities,
  queryAnalyticalModel,
  queryRelationalEntity,
  warmCache,
} from "./datasphere.js";
import { authStatus, clearToken, currentSlot, loginInteractive, slotFor } from "./oauth.js";
import { createConnectLink } from "./oauth-code.js";
import { audit } from "./audit.js";
import { datasphereCliRun, datasphereCliStatus } from "./cli.js";
import { listTableNames, tableTypes } from "./tables.js";
import { createFolder, listFolders, moveObjectsToFolder } from "./folders.js";
import { cliCreateConnection, cliEditConnection, cliGetConnection, cliListConnections, cliValidateConnection, connectionTypeIds } from "./connections.js";
import { folderMovableTypes, objectTypes } from "./policy.js";
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { objectDeployStatus, readObject, readObjectExport, updateObject, validateAnalyticModelRemote, validateViewRemote } from "./object-ops.js";
import { buildTablePreviewView, validateCsvForTable } from "./object-tools.js";
import { auditModelData, AUDIT_DEFAULTS, AUDIT_LIMITS } from "./model-audit.js";
import { createODataAuditAdapter } from "./model-audit-adapter.js";
import { prepareObjectCopy, transformObjectTypes } from "./object-transform.js";
import {
  cancelTaskChain,
  controlReplicationFlow,
  controlReplicationFlowObject,
  getConnection,
  getReplicationFlowStatus,
  getReplicationFlowRunDetails,
  getSpaceRunsInWindow,
  getTaskLog,
  getTaskLogV2,
  getTaskLogHistory,
  getUser,
  listCertificates,
  listConnections,
  listReplicationFlows,
  listUsers,
  replicationFlowActions,
  replicationObjectActions,
  retryTaskChain,
  runDetailModes,
  runObjectTypes,
  runTaskChain,
  searchApiDiscovery,
  validateConnection,
  getTaskConsent,
  getReplicationFlowObjectMessages,
} from "./monitoring.js";

function text(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        // Compact JSON: ~30-40% fewer characters/tokens than pretty-printing, so the client model reads results faster.
        text: typeof data === "string" ? data : JSON.stringify(data),
      },
    ],
  };
}

function err(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true as const,
  };
}

/** stdio: one user, clear everything (as before). HTTP: only the caller's tenant/principal partition. */
function clearOwnCache(): void {
  if (currentContext().transport === "http") clearCache(currentCacheScope());
  else clearCache();
}

type ToolHandler = (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;
export type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: true };
type ZodShape = Record<string, z.ZodTypeAny>;

export type ServerOptions = {
  /** Wrap every tool handler (context, authorization, audit). */
  wrap?: (name: string, handler: ToolHandler) => ToolHandler;
  /** Adjust a tool's input schema (e.g. add a `tenant` parameter). */
  extendShape?: (name: string, shape: ZodShape) => ZodShape;
  /** Skip tools entirely (e.g. write tools on a read-only route). */
  include?: (name: string) => boolean;
};

export const SERVER_NAME = "sap-datasphere-interactive-mcp";
export const SERVER_VERSION = "2.3.1";

/**
 * Workflow guidance sent to every MCP client in the initialize result (`instructions`), so AI clients follow the
 * validate -> deploy -> audit loop without being told each time.
 */
export const SERVER_INSTRUCTIONS = [
  "SAP Datasphere Interactive Usage MCP. Quality workflow for modelling changes:",
  "1. After creating or updating a view (datasphere_cli_run objects views create/update, update_object), run validate_view; after creating or updating an Analytic Model, run validate_analytic_model (with space_id so the sources are read). Fix every reported error/warning before you finish.",
  "2. After deploying an Analytic Model or consumption view, run audit_model_data (read-only). It reconciles measure totals with the source view and checks dimension fan-out (double counting), empty-string vs NULL splits, association key gaps/orphans and repeated pre-aggregated helper measures. Fix errors and explain or fix warnings before you report success.",
  "3. Operators can set DSP_VIEW_VALIDATION=strict to block definite view/layout bugs (connector geometry, compound/representative keys, NULL association keys) before anything is written; DSP_VIEW_VALIDATION=warn reports them without blocking.",
  "Writes only when the user explicitly asks; read field names with get_analytical_fields / get_relational_metadata before querying.",
].join("\n");

/**
 * Route every `server.tool(name, description, shape, handler)` registration through the options.
 * All tools use exactly this four-argument form; anything else fails at startup.
 */
function instrument(server: McpServer, options: ServerOptions): void {
  const original = server.tool.bind(server) as unknown as (...args: unknown[]) => unknown;
  (server as unknown as { tool: (...args: unknown[]) => unknown }).tool = (...args: unknown[]) => {
    const [name, description, shape, handler] = args as [string, string, ZodShape, ToolHandler];
    if (args.length !== 4 || typeof name !== "string" || typeof description !== "string" ||
        typeof shape !== "object" || typeof handler !== "function") {
      throw new Error(`Tool registration for '${String(name)}' must use (name, description, shape, handler).`);
    }
    if (options.include && !options.include(name)) return undefined;
    const finalShape = options.extendShape ? options.extendShape(name, shape) : shape;
    const finalHandler = options.wrap ? options.wrap(name, handler) : handler;
    return original(name, description, finalShape, finalHandler);
  };
}

/** A fresh MCP server with all tools. stdio uses one per process; HTTP one per request (stateless). */
export function createMcpServer(options: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: SERVER_INSTRUCTIONS });
  instrument(server, options);
  registerTools(server);
  return server;
}

/** Names of all tools the server can register (used by the policy-matrix completeness test). */
export function allToolNames(): string[] {
  const names: string[] = [];
  createMcpServer({ include: (name) => { names.push(name); return false; } });
  return names;
}

function registerTools(server: McpServer): void {
  const parameterValues = z.record(z.union([z.string(), z.number(), z.boolean()]));
  const parametersSchema = parameterValues
    .optional()
    .describe(
      "Input parameters for parameterized analytical models. Keys must match $metadata (use get_analytical_fields). Values are typed from $metadata: Edm.String is quoted, numeric/Boolean/Date/DateTimeOffset/TimeOfDay/Guid are unquoted; all values are URL-encoded (pass the plain value, no quotes).",
    );
  const nextLinkSchema = z
    .string()
    .optional()
    .describe("Continue paging: the next_link (@odata.nextLink) from the previous result of this tool for the same space/asset. Must point to the same tenant and asset; other query options must then be omitted.");

  // ── Auth ──────────────────────────────────────────────────────────────────

  server.tool("auth_status", "Show Interactive User OAuth token status and configured defaults from .env.", {}, async () => {
    try {
      const tenant = currentTenant();
      return text({
        ...authStatus(),
        tenant: tenant.id,
        tenant_url: tenant.tenantUrl,
        default_space_id: tenant.spaceId || null,
        default_asset_id: tenant.assetId || null,
        default_analytical_url:
          tenant.spaceId && tenant.assetId
            ? analyticalDataUrlFor(tenant)
            : null,
        client_id: tenant.oauth.clientId,
        redirect_uri: tenant.oauth.redirectUri,
        secret_configured: tenant.oauth.secretConfigured,
        identity: tenant.identity,
        safeguard: currentPolicy(),
        cache: getCacheStats(),
      });
    } catch (e) {
      return err(e);
    }
  });

  server.tool(
    "login_interactive",
    "OAuth Authorization Code login (Interactive Usage). Local (stdio): opens browser, listens on DSP_OAUTH_REDIRECT_URI, stores token in DSP_TOKEN_FILE (default .token.json; none = memory only). Server (HTTP, per-user tenant): returns a personal connect link to open in the browser; call this when a tool reports RECONNECT_REQUIRED.",
    {
      open_browser: z.boolean().optional().describe("Open browser (default true)."),
      timeout_seconds: z.number().int().min(30).max(900).optional(),
    },
    async ({ open_browser, timeout_seconds }) => {
      try {
        if (currentContext().transport === "http") {
          // Never open a browser or a localhost listener on the server.
          if (!currentSlot().perUser) {
            throw new Error(`Tenant '${currentTenant().id}' uses a shared Datasphere token that the operator provisions (npm run login / DSP_ACCESS_TOKEN on the server). Shared tokens are read-only over HTTP.`);
          }
          const link = createConnectLink();
          return text({
            ok: true,
            action_required: "Open connect_url in your browser and sign in to SAP Datasphere with your own account. The link is personal, single-use and expires at expires_at. Then retry your request.",
            ...link,
            current: authStatus(),
          });
        }
        const result = await loginInteractive({
          openBrowser: open_browser,
          timeoutMs: (timeout_seconds ?? 300) * 1000,
        });
        return text({ ok: true, message: "Login successful.", ...result, ...authStatus() });
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool("logout", "Delete stored OAuth token (DSP_TOKEN_FILE / .token.json) and clear in-memory API cache.", {}, async () => {
    try {
      const slot = currentSlot();
      if (currentContext().transport === "http" && !slot.perUser) {
        throw new Error(`Tenant '${slot.tenant.id}' uses a shared Datasphere token; it cannot be removed over HTTP.`);
      }
      clearToken(slot);
      clearOwnCache();
      if (slot.perUser) audit({ event: "logout", requestId: currentContext().requestId, tenant: slot.tenant.id });
      return text({ ok: true, message: "Token and cache cleared." });
    } catch (e) {
      return err(e);
    }
  });

  server.tool("clear_cache", "Clear in-memory TTL cache for metadata, service documents, and catalog lists.", {}, async () => {
    clearOwnCache();
    return text({ ok: true, cache: getCacheStats() });
  });

  server.tool(
    "warm_cache",
    "Preload analytical metadata/service docs into cache for faster first queries. Uses DSP_SPACE_ID / DSP_ASSET_ID when omitted.",
    {
      space_id: z.string().optional(),
      asset_ids: z.array(z.string()).optional().describe("Assets to warm; defaults to DSP_ASSET_ID."),
    },
    async ({ space_id, asset_ids }) => {
      try {
        return text(await warmCache({ spaceId: space_id, assetIds: asset_ids }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool("test_connection", "Verify token and consumption catalog API reachability.", {}, async () => {
    try {
      return text(await testConnection());
    } catch (e) {
      return err(e);
    }
  });

  server.tool("get_current_user", "Decode JWT claims from the Interactive Usage access token.", {}, async () => {
    try {
      return text(getCurrentUserFromToken());
    } catch (e) {
      return err(e);
    }
  });

  server.tool(
    "list_tenants",
    "List the configured Datasphere tenants (id, URL, identity mode, safeguard ceiling, whether you are connected). No secrets. Use the id as the tenant argument where tools offer one.",
    {},
    async () => {
      try {
        const ctx = currentContext();
        return text({
          current_tenant: ctx.tenant.id,
          default_tenant: defaultTenant().id,
          tenants: listTenants().map((t) => {
            const status = authStatus(slotFor(t, ctx.principal));
            return {
              id: t.id,
              tenant_url: t.tenantUrl,
              api_url: t.apiUrl === t.tenantUrl ? undefined : t.apiUrl,
              identity: t.identity,
              default_space_id: t.spaceId || null,
              safeguard: t.policy,
              authenticated: status.authenticated,
              has_refresh_token: status.has_refresh_token,
            };
          }),
        });
      } catch (e) {
        return err(e);
      }
    },
  );

  // ── Catalog ─────────────────────────────────────────────────────────────

  server.tool(
    "list_spaces",
    "List spaces from the consumption catalog API.",
    {
      include_details: z.boolean().optional().describe("Return full space objects."),
    },
    async ({ include_details }) => {
      try {
        return text(await listSpaces(include_details ?? false));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_space_info",
    "Get one space from the consumption catalog.",
    { space_id: z.string() },
    async ({ space_id }) => {
      try {
        return text(await getSpaceInfo(space_id));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_space_assets",
    "List consumption assets in a space.",
    {
      space_id: z.string(),
      top: z.number().int().min(1).max(500).optional(),
      skip: z.number().int().min(0).optional(),
      filter: z.string().optional(),
      orderby: z.string().optional(),
      select: z.string().optional(),
      count: z.boolean().optional(),
    },
    async ({ space_id, top, skip, filter, orderby, select, count }) => {
      try {
        return text(await getSpaceAssets(space_id, { top, skip, filter, orderby, select, count }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "list_catalog_assets",
    "List assets across the consumption catalog.",
    {
      top: z.number().int().min(1).max(500).optional(),
      skip: z.number().int().min(0).optional(),
      filter: z.string().optional(),
      orderby: z.string().optional(),
      select: z.string().optional(),
      count: z.boolean().optional(),
    },
    async ({ top, skip, filter, orderby, select, count }) => {
      try {
        return text(await listCatalogAssets({ top, skip, filter, orderby, select, count }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_asset_details",
    "Get catalog metadata for one asset.",
    { space_id: z.string(), asset_id: z.string() },
    async ({ space_id, asset_id }) => {
      try {
        return text(await getAssetDetails(space_id, asset_id));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "search_catalog",
    "Search catalog assets by terms (client-side filter over catalog/assets, paged up to 5000 assets; truncated=true if the safety limit was reached).",
    {
      query: z.string().describe("Search terms matched against name, id, description, space."),
      top: z.number().int().min(1).max(200).optional(),
    },
    async ({ query, top }) => {
      try {
        return text(await searchCatalog(query, top ?? 50));
      } catch (e) {
        return err(e);
      }
    },
  );

  // ── Analytical ────────────────────────────────────────────────────────────

  server.tool(
    "get_analytical_model",
    "Service document + parsed $metadata: dimensions, measures, input parameters, entity sets. TIP: Use get_analytical_fields for a focused view of just measures and dimensions with their names and labels - those are the field names to use in $select/$orderby.",
    {
      space_id: z.string().optional().describe("Defaults to DSP_SPACE_ID."),
      asset_id: z.string().optional().describe("Defaults to DSP_ASSET_ID."),
      include_metadata: z.boolean().optional(),
    },
    async ({ space_id, asset_id, include_metadata }) => {
      try {
        const space = space_id || currentTenant().spaceId;
        const asset = asset_id || currentTenant().assetId;
        if (!space || !asset) {
          throw new Error("Provide space_id and asset_id or set DSP_SPACE_ID / DSP_ASSET_ID.");
        }
        return text(await getAnalyticalModel(space, asset, include_metadata ?? true));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_analytical_fields",
    "List all available measures and dimensions for an analytical asset. ALWAYS call this first before query_analytical_model to get valid field names for $select and $orderby. Returns: required_parameters (input params needed), measures (numeric KPIs like NETPRICE, ORDER_QUAN), dimensions (grouping fields like VENDOR, MATERIAL).",
    {
      space_id: z.string().optional(),
      asset_id: z.string().optional(),
    },
    async ({ space_id, asset_id }) => {
      try {
        return text(await getAnalyticalFields({ spaceId: space_id, assetId: asset_id }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_analytical_service",
    "OData service document for an analytical asset (entity sets).",
    {
      space_id: z.string().optional(),
      asset_id: z.string().optional(),
    },
    async ({ space_id, asset_id }) => {
      try {
        return text(await getAnalyticalServiceDocument({ spaceId: space_id, assetId: asset_id }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "query_analytical_model",
    "Query analytical consumption data. IMPORTANT WORKFLOW: (1) Call get_analytical_fields first to get valid measure/dimension names. (2) Always pass $select with only the fields you need (e.g. 'VENDOR,_VENDOR,NETPRICE,ORDER_QUAN') - omitting $select auto-selects all measures+dimensions from metadata. (3) Use $orderby on a measure to rank (e.g. 'NETPRICE desc'). (4) Use 'parameters' for required input params like CALYEAR and PURCH_ORG (typed from $metadata and URL-encoded). (5) Page with next_link from the result. NOTE on aggregation: analytic models aggregate automatically over the dimensions and measures in $select - this is the recommended way. $apply may not be supported for analytic models (it is documented for the relational consumption API); if it is used, 'select' is ignored server-side - the response columns are exactly the groupby dimensions plus the aggregate alias names you define inside 'apply' (e.g. apply='groupby((VENDOR),aggregate(NETPRICE with sum as TOTAL_NETPRICE))' returns rows shaped {VENDOR, TOTAL_NETPRICE}); do not also pass 'select', and use the alias name (not the raw measure name) in 'orderby' when ranking on an aggregate. NOTE on errors: a 400 'Unable to process parameter X: Invalid value' means the asset itself rejects that parameter value (often an authorization-restricted or fixed BW/HANA variable) - retrying with a different value on the SAME asset will not help; try a different asset_id in the space instead.",
    {
      space_id: z.string().optional(),
      asset_id: z.string().optional(),
      entity_set: z
        .string()
        .optional()
        .describe("Full entity path after asset id. Omit when using parameters."),
      parameters: parametersSchema,
      select: z.string().optional(),
      filter: z.string().optional(),
      apply: z
        .string()
        .optional()
        .describe("$apply. May not be supported for analytic models (SAP KBA 3746273 documents $apply for the relational consumption API); analytic models aggregate via $select (dimensions + measures). Prefer select; use apply only if the asset accepts it."),
      orderby: z.string().optional(),
      top: z.number().int().min(1).max(10000).optional(),
      skip: z.number().int().min(0).optional(),
      count: z.boolean().optional(),
      next_link: nextLinkSchema,
    },
    async ({ space_id, asset_id, entity_set, parameters, select, filter, apply, orderby, top, skip, count, next_link }) => {
      try {
        return text(
          await queryAnalyticalModel({
            spaceId: space_id,
            assetId: asset_id,
            entitySet: entity_set,
            parameters,
            select,
            filter,
            apply,
            orderby,
            top: top ?? 5,
            skip,
            count,
            nextLink: next_link,
          }),
        );
      } catch (e) {
        return err(e);
      }
    },
  );

  // ── Relational ────────────────────────────────────────────────────────────

  server.tool(
    "list_relational_entities",
    "List OData entity sets exposed by a relational consumption asset.",
    {
      space_id: z.string().optional(),
      asset_id: z.string().optional(),
      top: z.number().int().min(1).max(1000).optional(),
    },
    async ({ space_id, asset_id, top }) => {
      try {
        return text(await listRelationalEntities({ spaceId: space_id, assetId: asset_id, top }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_relational_metadata",
    "Columns (name, type, nullable, max_length/precision/scale), keys and input parameters (name, type, default, mandatory) of a relational consumption entity from its $metadata. Call before query_relational_entity to get valid $select/$filter fields and the parameters a parameterized view needs.",
    {
      space_id: z.string().optional(),
      asset_id: z.string().optional(),
      entity_name: z.string().optional().describe("Entity set name from list_relational_entities (default: asset_id)."),
    },
    async ({ space_id, asset_id, entity_name }) => {
      try {
        return text(await getRelationalMetadataForEntity({ spaceId: space_id, assetId: asset_id, entityName: entity_name }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "query_relational_entity",
    "Query row-level data from a relational consumption entity. Use get_relational_metadata for columns and input parameters. Parameterized views: pass 'parameters' (typed from $metadata, URL-encoded; path Entity(P=...)/Set). Aggregation: 'apply' ($apply, e.g. groupby((REGION),aggregate(AMOUNT with sum as AMOUNT))). Paging: pass next_link from the previous result (other query options must then be omitted).",
    {
      space_id: z.string().optional(),
      asset_id: z.string().optional(),
      entity_name: z.string().optional().describe("Entity set name from list_relational_entities. Required unless next_link is given."),
      parameters: parameterValues
        .optional()
        .describe("Input parameters of a parameterized view (names from get_relational_metadata). Pass plain values, no quotes."),
      select: z.string().optional(),
      filter: z.string().optional(),
      apply: z.string().optional().describe("$apply, e.g. groupby((A),aggregate(B with sum as B))."),
      orderby: z.string().optional(),
      top: z.number().int().min(1).max(50000).optional(),
      skip: z.number().int().min(0).optional(),
      count: z.boolean().optional(),
      next_link: nextLinkSchema,
    },
    async ({ space_id, asset_id, entity_name, parameters, select, filter, apply, orderby, top, skip, count, next_link }) => {
      try {
        return text(
          await queryRelationalEntity({
            spaceId: space_id,
            assetId: asset_id,
            entityName: entity_name,
            parameters,
            select,
            filter,
            apply,
            orderby,
            top,
            skip,
            count,
            nextLink: next_link,
          }),
        );
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "count_relational_entity",
    "Fresh server-side row count of an exposed relational consumption entity using $count=true and $top=0 (no rows downloaded). Optional filter. Respects current user authorizations; not a physical table count unless the entity represents that table. Does not support unpublished local tables or replication Metrics. Missing count is unavailable, never zero. Large exact counts may be returned as decimal strings.",
    {
      space_id: z.string().optional(),
      asset_id: z.string().optional(),
      entity_name: z.string().describe("Entity set name from list_relational_entities."),
      filter: z.string().optional(),
      timeout_seconds: z.number().int().min(1).max(600).optional(),
    },
    async ({ space_id, asset_id, entity_name, filter, timeout_seconds }) => {
      try {
        return text(await countRelationalEntity({ spaceId: space_id, assetId: asset_id, entityName: entity_name, filter, timeoutSeconds: timeout_seconds }));
      } catch (e) {
        return err(e);
      }
    },
  );

  // ── Monitoring (read-only REST: Tasks API, Replication Flow API) ──────────

  server.tool(
    "get_task_log_history",
    "Run history (task logs) of one object, e.g. a task chain, view persistence or flow, via the Tasks REST API. Use the returned logId with get_task_log for step details. Requires a scoped role with Data Warehouse Data Integration (-R------) on the Space.",
    {
      space_id: z.string(),
      object_id: z.string().describe("Technical name of the task chain / view / flow."),
    },
    async ({ space_id, object_id }) => {
      try {
        return text(await getTaskLogHistory(space_id, object_id));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_task_log",
    "Details of one task run by log ID via the Tasks REST API. detail: 'status' (status only), 'details' (default; messages and task chain child nodes), 'extended' (all message details). Does NOT include replication object Metrics / Delta Records Count. Use get_replication_flow_run_details to combine task logs with current dataset status and explicit metrics availability.",
    {
      space_id: z.string(),
      log_id: z.union([z.string(), z.number().int()]).transform(String),
      detail: z.enum(["status", "details", "extended"]).optional(),
    },
    async ({ space_id, log_id, detail }) => {
      try {
        return text(await getTaskLog(space_id, log_id, detail ?? "details"));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_task_log_v2",
    "Read a task run using the separate GET /dwaas-core/api/v2/tasks/logs/{space}/{logId} endpoint advertised as get-extended in tenant discovery. Not the v1 extended Accept format. Returns actual backend log fields; does not infer loaded records or UI partition Metrics. Missing counts are not zero. Read object restrictions apply to the owning object and child logs.",
    {
      space_id: z.string(),
      log_id: z.union([z.string(), z.number().int().nonnegative().safe()]).transform(String),
    },
    async ({ space_id, log_id }) => {
      try {
        return text(await getTaskLogV2(space_id, log_id));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "list_replication_flows",
    "List replication flows in a Space via the Replication Flow REST API (read-only).",
    { space_id: z.string() },
    async ({ space_id }) => {
      try {
        return text(await listReplicationFlows(space_id));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_replication_flow_status",
    "Run status of one replication flow via the Replication Flow REST API (read-only; start/stop/pause are not exposed).",
    {
      space_id: z.string(),
      technical_name: z.string(),
    },
    async ({ space_id, technical_name }) => {
      try {
        return text(await getReplicationFlowStatus(space_id, technical_name));
      } catch (e) {
        return err(e);
      }
    },
  );

  // ── Connections (read-only REST) ──────────────────────────────────────────

  server.tool(
    "get_replication_flow_run_details",
    "Read a replication flow run by log ID: extended task messages plus CURRENT flow/dataset status. Current status is not historical metrics for the requested log. Delta Records Count is explicitly unavailable until the UI Metrics endpoint is verified; never interpret deltaloadCount as records or missing as zero.",
    {
      space_id: z.string(),
      log_id: z.union([z.string(), z.number().int()]).transform(String),
    },
    async ({ space_id, log_id }) => {
      try {
        return text(await getReplicationFlowRunDetails(space_id, log_id));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_space_runs_in_window",
    "Overview of all task runs in a Space within a time window (e.g. 'what failed today in SP_X?'). Lists the Space's replication flows / task chains (or uses object_ids), reads each object's task log history in parallel, keeps runs overlapping the window, and returns status counts, parent task chains and the non-INFO messages of problem runs. Use this instead of calling get_task_log_history per object. Window: 'date' (one local day in time_zone) or 'from'/'to' (ISO 8601); default = today so far. Max 31 days, 2000 objects. Run user is omitted. include_csv adds a semicolon-separated CSV string.",
    {
      space_id: z.string(),
      date: z.string().optional().describe("Local calendar day YYYY-MM-DD in time_zone. Do not combine with from/to."),
      from: z.string().optional().describe("ISO 8601 start, e.g. 2026-10-30T13:00:00+01:00. Default: local midnight today."),
      to: z.string().optional().describe("ISO 8601 end. Default: now."),
      time_zone: z.string().optional().describe("IANA time zone for 'date' and local times in the output. Default Europe/Berlin."),
      object_types: z.array(z.enum(runObjectTypes)).optional()
        .describe("Object types to enumerate when object_ids is not given. Default: replication-flows, task-chains. Types other than replication-flows are listed via the datasphere CLI."),
      object_ids: z.array(z.string()).optional().describe("Check only these technical names (skips enumeration)."),
      statuses: z.array(z.string()).optional().describe("Return only runs with these statuses, e.g. ['FAILED']. status_counts always covers all runs."),
      details: z.enum(runDetailModes).optional()
        .describe("Load extended logs for messages: 'problems' (default; runs not COMPLETED/RUNNING), 'all', or 'none'."),
      max_runs: z.number().int().min(1).max(1000).optional().describe("Max runs returned (newest first). Default 200."),
      include_csv: z.boolean().optional(),
    },
    async ({ space_id, date, from, to, time_zone, object_types, object_ids, statuses, details, max_runs, include_csv }) => {
      try {
        return text(await getSpaceRunsInWindow({
          spaceId: space_id, date, from, to, timeZone: time_zone, objectTypes: object_types, objectIds: object_ids,
          statuses, details, maxRuns: max_runs, includeCsv: include_csv,
        }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "search_api_discovery",
    "Search the tenant's API discovery document (GET /dwaas-core/api/v1/discovery on DSP_TENANT_URL) for endpoint paths, operation summaries and schema names matching a regex (case-insensitive), e.g. 'replication|metric'. Pass schema to get one schema definition (e.g. 'ReplicationFlowStatus'). Returns API metadata only, no object data. Useful to locate monitoring endpoints not covered by the other tools.",
    {
      pattern: z.string().min(1).max(200),
      schema: z.string().optional().describe("Exact schema name from components.schemas to return in full."),
      max_results: z.number().int().min(1).max(500).optional(),
    },
    async ({ pattern, schema, max_results }) => {
      try {
        return text(await searchApiDiscovery({ pattern, schema, maxResults: max_results }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "list_connections",
    "List connections of a Space via the Connections REST API (read-only; credential-like fields are masked).",
    { space_id: z.string() },
    async ({ space_id }) => {
      try {
        return text(await listConnections(space_id));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_connection",
    "Read the JSON definition of one connection (SAP returns it without credentials; credential-like fields are additionally masked).",
    { space_id: z.string(), connection_name: z.string().describe("Technical name from list_connections.") },
    async ({ space_id, connection_name }) => {
      try {
        return text(await getConnection(space_id, connection_name));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "validate_connection",
    "Run SAP's live connectivity check for one connection (changes nothing). Useful when replication flows or task chains fail on a source. Requires a scoped role with Data Warehouse Connection privileges on the Space.",
    { space_id: z.string(), connection_name: z.string() },
    async ({ space_id, connection_name }) => {
      try {
        return text(await validateConnection(space_id, connection_name));
      } catch (e) {
        return err(e);
      }
    },
  );

  // ── Certificates and users (read-only REST) ───────────────────────────────

  server.tool(
    "list_certificates",
    "List TLS server certificates uploaded to the tenant (read-only). Requires a global role such as DW Administrator.",
    {},
    async () => {
      try {
        return text(await listCertificates());
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "list_users",
    "List tenant users and their roles via the SCIM 2.0 API (read-only; returns personal data). Requires a global user-administration role. filter uses SCIM syntax, e.g. 'userName eq \"JDOE\"' or 'emails.value co \"@example.com\"'.",
    {
      filter: z.string().optional(),
      start_index: z.number().int().min(1).optional(),
      count: z.number().int().min(1).max(500).optional(),
      sort_by: z.string().optional(),
      sort_order: z.enum(["ascending", "descending"]).optional(),
    },
    async ({ filter, start_index, count, sort_by, sort_order }) => {
      try {
        return text(await listUsers({ filter, startIndex: start_index, count: count ?? 50, sortBy: sort_by, sortOrder: sort_order }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_user",
    "Read one tenant user by SCIM user ID via the SCIM 2.0 API (read-only; returns personal data).",
    { user_id: z.string().describe("SCIM user ID from list_users.") },
    async ({ user_id }) => {
      try {
        return text(await getUser(user_id));
      } catch (e) {
        return err(e);
      }
    },
  );

  // ── Task chain / replication flow control (write-gated REST) ──────────────

  const controlNote =
    "WRITE: requires DSP_ALLOW_WRITE=true, the Space in DSP_ALLOWED_WRITE_SPACES and a name matching DSP_ALLOW_WRITE_OBJECT_PREFIXES (if set); SAP additionally requires Data Warehouse Data Integration (--U-----) and authorized consent. Only call when the user explicitly asks.";

  server.tool(
    "run_task_chain",
    `Start a task chain run via the Tasks REST API. Returns the new logId; follow up with get_task_log. ${controlNote}`,
    {
      space_id: z.string(),
      task_chain: z.string(),
      input_parameters: z.record(z.string()).optional().describe("Only for chains defined with input parameters."),
    },
    async ({ space_id, task_chain, input_parameters }) => {
      try {
        return text(await runTaskChain(space_id, task_chain, input_parameters));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "retry_task_chain",
    `Retry the last run of a task chain (only if it FAILED or was CANCELED). ${controlNote}`,
    { space_id: z.string(), task_chain: z.string() },
    async ({ space_id, task_chain }) => {
      try {
        return text(await retryTaskChain(space_id, task_chain));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "cancel_task_chain",
    `Cancel a running task chain by its log ID. ${controlNote}`,
    { space_id: z.string(), log_id: z.union([z.string(), z.number().int()]).transform(String) },
    async ({ space_id, log_id }) => {
      try {
        return text(await cancelTaskChain(space_id, log_id));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "control_replication_flow",
    `Start, pause, resume or stop a replication flow via the Replication Flow REST API. start/resume first read the current definition and are BLOCKED if any delta task has deltaCheckInterval below DSP_MIN_DELTA_INTERVAL_SECONDS (default 3600 s; 0 s = continuous extraction from the source). pause/stop are never blocked. ${controlNote}`,
    { space_id: z.string(), technical_name: z.string(), action: z.enum(replicationFlowActions) },
    async ({ space_id, technical_name, action }) => {
      try {
        return text(await controlReplicationFlow(space_id, technical_name, action));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "control_replication_flow_object",
    `Pause, resume or restart one replication object inside a replication flow. resume-object/restart-object are subject to the same delta interval preflight as start. ${controlNote}`,
    {
      space_id: z.string(),
      technical_name: z.string().describe("Replication flow technical name."),
      object_name: z.string().describe("Technical name of the replication object."),
      action: z.enum(replicationObjectActions),
    },
    async ({ space_id, technical_name, object_name, action }) => {
      try {
        return text(await controlReplicationFlowObject(space_id, technical_name, object_name, action));
      } catch (e) {
        return err(e);
      }
    },
  );

  // ── Design-time table inventory ──────────────────────────────────────────

  server.tool(
    "list_table_names",
    "FIRST CHOICE for listing technical table names in Datasphere, including tables not exposed for consumption. Automatically enumerates local-tables and remote-tables using the guarded official CLI, across all accessible Spaces when space_id is omitted. No separate CLI login or CLI status call needed; token refresh uses this MCP's OAuth session. Returns total_count, per-Space counts and compact rows. Output is paginated: keep calling with next_skip while has_more=true to obtain ALL names; enumeration_complete refers to backend enumeration, not to the returned page. Read-only; SAP permissions and DSP_ALLOW_READ_OBJECT_PREFIXES apply. Failures are errors, never an empty/complete inventory. Views/models are excluded.",
    {
      space_id: z.string().optional().describe("Technical Space ID; omit for all accessible Spaces."),
      table_type: z.enum(["all", ...tableTypes]).optional().describe("Default all: local and remote tables."),
      top: z.number().int().min(1).max(200).optional().describe("Returned names per page (default 100, maximum 200)."),
      skip: z.number().int().nonnegative().optional().describe("Output offset; use next_skip from the previous result (default 0)."),
    },
    async ({ space_id, table_type, top, skip }) => {
      try {
        return text(await listTableNames({ spaceId: space_id, tableType: table_type, top, skip }));
      } catch (e) {
        return err(e);
      }
    },
  );

  // ── Connections via CLI (spaces connections list/get/validate/create/edit) ──

  server.tool(
    "cli_list_connections",
    "List the connections of a Space with the official CLI command `spaces connections list` (read-only). Credential-like fields are masked. Complements the REST tool list_connections.",
    {
      space_id: z.string().min(1),
      top: z.number().int().min(1).max(500).optional().describe("Page size (default 100)."),
      skip: z.number().int().nonnegative().optional(),
    },
    async ({ space_id, top, skip }) => {
      try { return text(await cliListConnections(space_id, { top, skip })); } catch (e) { return err(e); }
    },
  );

  server.tool(
    "cli_get_connection",
    "Read one connection definition with the official CLI command `spaces connections get` (read-only). Credential-like fields are masked.",
    { space_id: z.string().min(1), connection_name: z.string().min(1) },
    async ({ space_id, connection_name }) => {
      try { return text(await cliGetConnection(space_id, connection_name)); } catch (e) { return err(e); }
    },
  );

  server.tool(
    "cli_validate_connection",
    "Run SAP's connection validation with the official CLI command `spaces connections validate` (changes nothing).",
    { space_id: z.string().min(1), connection_name: z.string().min(1) },
    async ({ space_id, connection_name }) => {
      try { return text(await cliValidateConnection(space_id, connection_name)); } catch (e) { return err(e); }
    },
  );

  server.tool(
    "cli_create_connection",
    "Create a connection with the official CLI command `spaces connections create`. WRITE: requires DSP_ALLOW_WRITE=true, the Space in DSP_ALLOWED_WRITE_SPACES and a payload name matching DSP_ALLOW_WRITE_OBJECT_PREFIXES (if set). The definition INCLUDING credentials is read only from file_path (no inline input), snapshotted before the CLI runs and never echoed. Only call when the user explicitly asks.",
    {
      space_id: z.string().min(1),
      type_id: z.enum(connectionTypeIds as unknown as [string, ...string[]]).describe("Connection type, e.g. SAPS4HANACLOUD."),
      file_path: z.string().min(1).describe("Path to the JSON connection definition file (relative to the MCP root or absolute)."),
    },
    async ({ space_id, type_id, file_path }) => {
      try { return text(await cliCreateConnection(space_id, type_id, file_path)); } catch (e) { return err(e); }
    },
  );

  server.tool(
    "cli_edit_connection",
    "Edit a connection with the official CLI command `spaces connections edit`. WRITE: same safeguards as cli_create_connection. The definition is read only from file_path; if it contains 'name', it must equal connection_name. Only call when the user explicitly asks.",
    {
      space_id: z.string().min(1),
      connection_name: z.string().min(1),
      file_path: z.string().min(1).describe("Path to the JSON connection definition file."),
    },
    async ({ space_id, connection_name, file_path }) => {
      try { return text(await cliEditConnection(space_id, connection_name, file_path)); } catch (e) { return err(e); }
    },
  );

  // ── Consent and replication flow object messages (read-only) ────────────

  server.tool(
    "get_task_consent",
    "Check whether the logged-in user has authorized SAP to run task chains / scheduled data integration tasks on their behalf (GET /dwaas-core/api/v1/tasks/consent). Read-only: never grants or revokes consent. run_task_chain and retry_task_chain run this check first and refuse when consent is missing or expired.",
    {},
    async () => {
      try { return text(await getTaskConsent()); } catch (e) { return err(e); }
    },
  );

  server.tool(
    "get_replication_flow_object_messages",
    "Read-only diagnosis of a replication flow: per-object (dataset) status from the status endpoint plus the messages of recent runs (extended task log), with WARNING/ERROR messages separated. Optionally restrict to one log_id. The per-object 'Object log' of the Data Integration Monitor is not available through the documented APIs; the result says so.",
    {
      space_id: z.string().min(1),
      technical_name: z.string().min(1).describe("Replication flow technical name."),
      log_id: z.string().regex(/^[0-9]+$/).optional().describe("Only this run."),
      max_runs: z.number().int().min(1).max(20).optional().describe("Recent runs to inspect (default 5)."),
    },
    async ({ space_id, technical_name, log_id, max_runs }) => {
      try { return text(await getReplicationFlowObjectMessages(space_id, technical_name, { logId: log_id, maxRuns: max_runs })); } catch (e) { return err(e); }
    },
  );

  // ── Folders (CLI: objects folders list/create, objects <type> move-to-folder) ──

  server.tool(
    "list_folders",
    "List the Data Builder / Repository folders of a Space with technical name (Folder_XXXXXXXX), business name and full folder path. Read-only; uses the guarded official CLI (objects folders list) with this MCP's token.",
    {
      space_id: z.string().min(1).describe("Technical Space ID."),
    },
    async ({ space_id }) => {
      try {
        const folders = await listFolders(space_id);
        return text({ space_id, count: folders.length, folders });
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "create_folder",
    "Create a folder in a Space, optionally nested under a parent folder (CLI: objects folders create). WRITE: requires DSP_ALLOW_WRITE=true and the Space in DSP_ALLOWED_WRITE_SPACES. SAP requires technical names Folder_ + 8 uppercase letters; if technical_name is omitted it is derived from business_name. Idempotent for an existing technical_name. Verifies the folder via list afterwards.",
    {
      space_id: z.string().min(1).describe("Technical Space ID."),
      business_name: z.string().min(1).max(60).describe("Folder name shown in the UI, e.g. EON."),
      technical_name: z.string().regex(/^Folder_[A-Z]{8}$/).optional().describe("Optional technical name, e.g. Folder_EONDELTA."),
      parent_folder: z.string().regex(/^Folder_[A-Z]{8}$/).optional().describe("Technical name of the parent folder for a nested folder; omit for the Space root."),
    },
    async ({ space_id, business_name, technical_name, parent_folder }) => {
      try {
        return text(await createFolder({ spaceId: space_id, businessName: business_name, technicalName: technical_name, parentFolder: parent_folder }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "move_objects_to_folder",
    "Move one or more objects (or folders) into a folder, or to the Space root when folder is omitted (CLI: objects <type> move-to-folder). Only changes the repository folder: no save, no redeploy, no run. WRITE: requires DSP_ALLOW_WRITE=true, the Space in DSP_ALLOWED_WRITE_SPACES and matching DSP_ALLOW_WRITE_OBJECT_PREFIXES. Supported types: " + folderMovableTypes.join(", ") + " (analytic models etc. have no CLI move: set _meta.dependencies.folderAssignment in the create payload, or update_object with folder). If type is omitted it is detected by listing. Returns per-object results.",
    {
      space_id: z.string().min(1).describe("Technical Space ID."),
      folder: z.string().regex(/^Folder_[A-Z]{8}$/).optional().describe("Target folder technical name; omit to move to the Space root."),
      objects: z.array(z.object({
        technical_name: z.string().min(1),
        type: z.enum(folderMovableTypes as unknown as [string, ...string[]]).optional().describe("CLI object type, e.g. local-tables; detected if omitted."),
      })).min(1).max(100),
    },
    async ({ space_id, folder, objects }) => {
      try {
        const result = await moveObjectsToFolder({
          spaceId: space_id,
          folder,
          objects: objects.map((o) => ({ technical_name: o.technical_name, type: o.type as (typeof folderMovableTypes)[number] | undefined })),
        });
        return { ...text(result), isError: (result.failed as number) > 0 ? true : undefined };
      } catch (e) {
        return err(e);
      }
    },
  );

  // ── Object lifecycle helpers (update, compact read, validation, diagnostics) ──

  const writableObjectTypes = [...objectTypes].filter((t) => t !== "folders") as [string, ...string[]];
  const loadTableDefinition = async (definition: string | undefined, spaceId: string | undefined, technicalName: string | undefined): Promise<unknown> => {
    if (definition !== undefined) {
      try { return JSON.parse(definition.replace(/^﻿/, "")); } catch { throw new Error("table_definition must be valid JSON (stdout of objects local-tables read)."); }
    }
    if (!spaceId || !technicalName) throw new Error("Pass table_definition, or space_id and technical_name of the local table.");
    const exported = await readObjectExport("local-tables", spaceId, technicalName);
    if (exported === undefined) throw new Error(`Local table '${technicalName}' was not found in Space '${spaceId}'.`);
    return exported;
  };

  server.tool(
    "update_object",
    "Change an EXISTING repository object (views, local tables, analytic models, replication flows, task chains, ...) non-interactively via the official CLI `objects <type> update --technical-name <name>` (PUT .../{technicalName}). " +
    "WRITE: DSP_ALLOW_WRITE=true, the Space in DSP_ALLOWED_WRITE_SPACES, matching DSP_ALLOW_WRITE_OBJECT_PREFIXES and not in DSP_PROTECTED_OBJECT_PREFIXES. Requires confirm_overwrite: true (overwrites the saved definition and, unless no_deploy, redeploys it). Never deletes. " +
    "Checks that the payload defines exactly technical_name, that the object exists (upsert: true creates it instead), validates analytic models before sending (blocked on Data Builder errors unless allow_validation_errors), warns on replication targets flagged isNew and verifies they exist afterwards, optionally sets folder (_meta.dependencies.folderAssignment) and reports before/after modification/deployment dates. Views are checked with the validate_view rules (DSP_VIEW_VALIDATION=warn: warnings; strict: definite bugs block before the write; off: skipped). Only call when the user explicitly asks to change the object. " +
    "WORKFLOW: before/after the update run validate_view or validate_analytic_model and fix findings; after deployment run audit_model_data to verify the data.",
    {
      object_type: z.enum(writableObjectTypes).describe("CLI object type, e.g. views, local-tables, analytic-models, replication-flows."),
      space_id: z.string().min(1),
      technical_name: z.string().min(1).describe("Existing object to overwrite; the payload must define the same name."),
      payload: z.string().min(2).describe("Complete JSON object export (e.g. from read_object with omit_editor_settings=false, adapted)."),
      confirm_overwrite: z.boolean().describe("Must be true: confirms the user asked to overwrite this object."),
      upsert: z.boolean().optional().describe("Create the object if it does not exist (default false = error)."),
      no_deploy: z.boolean().optional().describe("Save without deployment (--no-deploy)."),
      validate: z.boolean().optional().describe("Analytic models: run validate_analytic_model checks before sending (default true, blocks on errors). Views: run validate_view checks (default true; warnings, block only with DSP_VIEW_VALIDATION=strict, which validate: false cannot bypass)."),
      allow_validation_errors: z.boolean().optional().describe("Send even if the analytic model validation reports errors (default false)."),
      folder: z.string().regex(/^Folder_[A-Z]{8}$/).optional().describe("Set _meta.dependencies.folderAssignment; the read-back shows whether SAP kept it."),
    },
    async ({ object_type, space_id, technical_name, payload, confirm_overwrite, upsert, no_deploy, validate, allow_validation_errors, folder }) => {
      try {
        const result = await updateObject({
          objectType: object_type, spaceId: space_id, technicalName: technical_name, payload, confirmOverwrite: confirm_overwrite,
          upsert, noDeploy: no_deploy, validate, allowValidationErrors: allow_validation_errors, folder,
        });
        return { ...text(result), isError: result.ok === false ? true : undefined };
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "read_object",
    "Read a repository object definition (CLI objects <type> read) in compact form: editorSettings (Graphical View uiModel, often 0.3-1.5 MB) are omitted by default and replaced by their size; optional omit_sections; if still larger than max_chars only a structural summary (definitions, element names) is returned. Also returns modification/deployment dates found in the export. Read-only, same read safeguards as datasphere_cli_run. For update payloads of Graphical Views use omit_editor_settings=false.",
    {
      object_type: z.enum([...objectTypes] as [string, ...string[]]),
      space_id: z.string().min(1),
      technical_name: z.string().min(1),
      omit_editor_settings: z.boolean().optional().describe("Default true."),
      omit_sections: z.array(z.string().min(1)).max(10).optional().describe("Further top-level sections to drop, e.g. businessLayerDefinitions."),
      max_chars: z.number().int().min(1000).max(2_000_000).optional().describe("Default 200000."),
    },
    async ({ object_type, space_id, technical_name, omit_editor_settings, omit_sections, max_chars }) => {
      try {
        return text(await readObject({ objectType: object_type, spaceId: space_id, technicalName: technical_name, omitEditorSettings: omit_editor_settings, omitSections: omit_sections, maxChars: max_chars }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "validate_analytic_model",
    "Design-time validation of an Analytic Model BEFORE create/update (the CLI has no validate command and deploys models the Data Builder rejects). Checks: AM type markers; every dimension has a mapping attribute (usedForDimensionSourceKey, 'no mapping attribute found for dimension'), FK text/annotations; dimension views with compound keys have @ObjectModel.representativeKey and every key is mapped in the association with an exposed mapping attribute (e.g. ControllingArea, ChartOfAccounts); association column types; generated time dimensions (SAP.TIME.VIEW_DIMENSION_DAY needs a cds.Date column; CALWEEK/CALMONTH are DAY attributes); measures exist and are measures in the fact view, no duplicate measure columns; dimension attributes, hierarchy levels and variables reference existing columns; lists auxiliary measures. " +
    "Pass payload (JSON export) and/or space_id + technical_name (reads the deployed model). With space_id the fact/dimension sources are read read-only (views, then local/remote tables) for the source checks. Read-only; nothing is changed. Returns errors/warnings with path and fix. " +
    "WORKFLOW: run after every Analytic Model create/update and fix all errors/warnings before finishing; after deployment run audit_model_data to check totals and dimensions against the data.",
    {
      payload: z.string().optional().describe("Analytic model JSON (definitions + businessLayerDefinitions). Omit to read technical_name from space_id."),
      space_id: z.string().min(1).optional().describe("Space of the model; also used to read the sources unless source_space_id is given."),
      technical_name: z.string().min(1).optional(),
      source_space_id: z.string().min(1).optional(),
      fetch_sources: z.boolean().optional().describe("Read fact/dimension source definitions (default true when a Space is known)."),
    },
    async ({ payload, space_id, technical_name, source_space_id, fetch_sources }) => {
      try {
        return text(await validateAnalyticModelRemote({ payload, spaceId: space_id, technicalName: technical_name, sourceSpaceId: source_space_id, fetchSources: fetch_sources }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "validate_view",
    "Design-time check of a view (SQL or Graphical) BEFORE create/update, or of a saved view. Read-only. Checks: Graphical View uiModel connector lines (AssociationSymbol) that start away from the source node's right edge or are stubs (EntitySymbol ~160 px, OutputSymbol ~140 px, Join/Union/Projection/Filter/Calculated/Aggregation symbols ~48 px; typical when a generator always adds x + 160); dimension views with a compound key need @ObjectModel.representativeKey and @DataWarehouse.compoundKeySequence, consistent with representativeKey/compoundKeySequence on the uiModel Output node; association foreign key columns set to the constant NULL in a union branch or projection (the association never matches there). Info: associations of Graphical Views are not drawn as boxes on the canvas (badge at the Output node) - not an error. " +
    "Pass payload (JSON export incl. editorSettings) or space_id + technical_name (reads the saved view read-only). The same checks run automatically on objects views create/update and in update_object (DSP_VIEW_VALIDATION=warn: warnings only; strict: connector offset/stub, unreadable uiModel, missing/invalid representative key or compound key sequence and NULL association keys block the write before anything is sent; off: skipped). Returns warnings/info with path and fix. " +
    "WORKFLOW: run after every view create/update and fix all warnings before finishing; after deployment run audit_model_data on the consumption view or the Analytic Model built on it.",
    {
      payload: z.string().optional().describe("View JSON (definitions + optional editorSettings). Omit to read technical_name from space_id."),
      space_id: z.string().min(1).optional(),
      technical_name: z.string().min(1).optional().describe("View to read (and the main definition to check in the payload)."),
    },
    async ({ payload, space_id, technical_name }) => {
      try {
        return text(await validateViewRemote({ payload, spaceId: space_id, technicalName: technical_name }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "audit_model_data",
    "Read-only DATA audit of a deployed Analytic Model or consumption view (complements the design-time checks of validate_view / validate_analytic_model). Checks: " +
    "(a) AUDIT_SOURCE_TOTAL_MISMATCH - measure totals vs the source/fact view (diff and %); (b) AUDIT_DIMENSION_FANOUT - sum over the members of each dimension vs the overall total (double counting via joins/associations, or lost rows); " +
    "(c) AUDIT_EMPTY_VS_NULL_SPLIT - a dimension with both '' and NULL members (two blank rows); (d) AUDIT_ASSOCIATION_NULL_KEYS / AUDIT_ASSOCIATION_ORPHAN_KEYS - association foreign keys that are NULL/'' or missing in the dimension master data; " +
    "(e) AUDIT_REPEATED_MEASURE_WARNING - the same non-zero value repeated on many rows (pre-aggregated helper measure inflating sums). " +
    "source_name, measures and dimensions are auto-detected from the definition (fact source, base measures, association/key columns) when omitted. Uses the analytical (Analytic Models) and relational (views) consumption APIs with your authorizations; checks that cannot run (HTTP 400/403/404, not exposed for consumption, no metadata) are listed in skipped[] instead of failing. " +
    "Returns status ok|warnings|errors, totals, findings[] and skipped[]. WORKFLOW: run after deploying an Analytic Model or consumption view and fix errors before reporting success.",
    {
      space_id: z.string().min(1).describe("Space of the audited object."),
      technical_name: z.string().min(1).describe("Analytic Model or consumption view (exposed for consumption)."),
      source_name: z.string().min(1).optional().describe("Source view to reconcile totals with (relational consumption). Default: fact source of the Analytic Model / FROM source of the view."),
      measures: z.array(z.string().min(1)).max(AUDIT_LIMITS.maxMeasures).optional().describe("Measures to audit. Default: base (fact source) measures of the model / summable measures of the view."),
      dimensions: z.array(z.string().min(1)).max(AUDIT_LIMITS.maxDimensions).optional().describe("Dimensions to audit. Default: association foreign key and key columns first, capped by max_dimensions."),
      filter: z.string().min(1).max(2000).optional().describe("OData $filter applied to every query (target, source, counts), e.g. \"CALYEAR eq '2025'\"."),
      max_dimensions: z.number().int().min(1).max(AUDIT_LIMITS.maxDimensions).optional().describe(`Default ${AUDIT_DEFAULTS.maxDimensions}.`),
      tolerance: z.number().min(0).max(1e12).optional().describe(`Absolute tolerance for total comparisons (default ${AUDIT_DEFAULTS.tolerance}).`),
    },
    async ({ space_id, technical_name, source_name, measures, dimensions, filter, max_dimensions, tolerance }) => {
      try {
        return text(await auditModelData(createODataAuditAdapter(), {
          spaceId: space_id, technicalName: technical_name, sourceName: source_name, measures, dimensions, filter,
          maxDimensions: max_dimensions, tolerance,
        }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "get_object_deploy_status",
    "Design-time vs runtime check for up to 25 objects of one type: repository status from the CLI list (--select technicalName,status; observed values Deployed and LocalChangesToDeploy = saved but not deployed) with deployed/changes_not_deployed derived from it, plus modification/deployment dates where the saved definition carries them (Graphical View uiModel; SQL views and local tables have none: dates_available false). Use after changes in the Data Builder to see whether they were saved AND deployed. Unsaved editor drafts are invisible to every API. Read-only.",
    {
      space_id: z.string().min(1),
      object_type: z.enum([...objectTypes] as [string, ...string[]]),
      technical_names: z.array(z.string().min(1)).min(1).max(25),
      include_dates: z.boolean().optional().describe("Read each object for dates (default true)."),
    },
    async ({ space_id, object_type, technical_names, include_dates }) => {
      try {
        return text(await objectDeployStatus({ spaceId: space_id, objectType: object_type, technicalNames: technical_names, includeDates: include_dates }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "validate_csv_for_local_table",
    "Check a CSV file against a local table definition BEFORE the manual Data Builder upload: header vs columns, required/key columns, duplicate keys, types (integer, decimal precision/scale, date YYYY-MM-DD, timestamp, boolean, string length) and empty cells. Empty strings (also quoted \"\") are stored as NULL by the CSV uploader: affected columns are listed with the NULL-tolerant filter to use (X = '' OR X IS NULL). " +
    "This MCP cannot upload rows: neither the SAP Datasphere CLI nor a documented REST API writes local table data (result.upload explains the UI steps and alternatives). Read-only; the table definition is read with the CLI or passed in.",
    {
      csv: z.string().optional().describe("CSV content (header row first)."),
      file_path: z.string().optional().describe("Local CSV file (stdio only; absolute or relative to the server working directory)."),
      delimiter: z.string().length(1).optional().describe("Default ','."),
      table_definition: z.string().optional().describe("JSON of objects local-tables read; alternatively space_id + technical_name."),
      space_id: z.string().min(1).optional(),
      technical_name: z.string().min(1).optional(),
    },
    async ({ csv, file_path, delimiter, table_definition, space_id, technical_name }) => {
      try {
        if ((csv === undefined) === (file_path === undefined)) throw new Error("Pass exactly one of csv or file_path.");
        let content = csv;
        if (file_path !== undefined) {
          if (currentContext().transport === "http") throw new Error("file_path is not available over HTTP; pass csv content.");
          content = readFileSync(resolvePath(file_path), "utf8");
        }
        const definition = await loadTableDefinition(table_definition, space_id, technical_name);
        return text(validateCsvForTable(definition, content!, { delimiter, tableName: technical_name }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "prepare_table_preview_view",
    "Local tables are not readable through the consumption API (HTTP 403 even with @DataWarehouse.consumption.external). This tool builds - locally, without saving anything - the JSON of a SQL view that selects all columns of the table and is exposed for consumption, optionally with <COL>__STATE diagnostic columns (NULL / EMPTY / VALUE) to distinguish NULL from empty strings. " +
    "Create it explicitly afterwards in the same Space with datasphere_cli_run objects views create, then use count_relational_entity / query_relational_entity on the view. Read-only.",
    {
      view_name: z.string().min(1).describe("Technical name of the new view (must match write prefixes when it is created)."),
      table_definition: z.string().optional().describe("JSON of objects local-tables read; alternatively space_id + technical_name."),
      space_id: z.string().min(1).optional(),
      technical_name: z.string().min(1).optional(),
      null_empty_columns: z.union([z.array(z.string().min(1)).max(50), z.literal("all-strings")]).optional().describe("Columns for NULL/EMPTY/VALUE flags, or all-strings."),
      label: z.string().max(120).optional(),
    },
    async ({ view_name, table_definition, space_id, technical_name, null_empty_columns, label }) => {
      try {
        const definition = await loadTableDefinition(table_definition, space_id, technical_name);
        return text(buildTablePreviewView(definition, { viewName: view_name, tableName: technical_name, label, nullEmptyColumns: null_empty_columns }));
      } catch (e) {
        return err(e);
      }
    },
  );

  // ── CLI bridge (exactly two generic runner tools) ─────────────────────

  server.tool(
    "prepare_object_copy",
    "Locally prepare a deterministic local-table or replication-flow copy/update from a previously read JSON export. No tenant reads/writes or file writes. " +
    "Uses path-scoped sequential replacements, collision checks and metadata-preserving folder actions. Returns payload, exact changes and path match counts. " +
    "Folder IDs are technical IDs, not display paths; tenant persistence/removal is NOT verified. Explicit target_tables use transformed names and only affect definitions in this payload. " +
    "Missing optional profile paths warn; strict_paths rejects any unmatched configured path. Write name prefixes are checked, but write permission/Space and SAP validation are checked only when executing via datasphere_cli_run. " +
    "Read source exports with the guarded CLI first; then review the prepared payload and use the existing runner for explicitly requested create/update operations.",
    {
      payload: z.string().describe("JSON object export, not a CLI save/deploy message."),
      object_type: z.enum(transformObjectTypes),
      source_name: z.string().min(1),
      replacements: z.array(z.object({ search: z.string().min(1), replacement: z.string() })),
      rename_key_paths: z.array(z.string()).optional(),
      replace_value_paths: z.array(z.string()).optional(),
      strict_paths: z.boolean().optional(),
      folder: z.object({
        action: z.enum(["preserve", "assign", "remove"]),
        id: z.string().optional(),
        target_tables: z.array(z.string().min(1)).optional(),
      }).optional(),
    },
    async ({ payload, object_type, source_name, replacements, rename_key_paths, replace_value_paths, strict_paths, folder }) => {
      try {
        return text(prepareObjectCopy({
          payload, objectType: object_type, sourceName: source_name, replacements,
          renameKeyPaths: rename_key_paths, replaceValuePaths: replace_value_paths, strictPaths: strict_paths,
          folder: folder && { action: folder.action, id: folder.id, targetTables: folder.target_tables },
        }, currentPolicy()));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "datasphere_cli_status",
    "Includes read-only cache settings diagnostics (saved vs configured host; mismatch is a warning, not proof of wrong routing). " +
    "Check whether the official datasphere CLI (@sap/datasphere-cli) is installed and whether this MCP's Interactive Usage token can drive it. ONE OF ONLY TWO CLI tools — there is no MCP tool per CLI command. Use before datasphere_cli_run. Login with login_interactive (not datasphere login).",
    {},
    async () => {
      try {
        return text(await datasphereCliStatus());
      } catch (e) {
        return err(e);
      }
    },
  );

  server.tool(
    "datasphere_cli_run",
    "For technical table inventories use list_table_names FIRST. Valid CLI table types are local-tables and remote-tables, NOT tables. Object list returns only one page (default --top 25); use explicit --top/--skip and list_page.raw_count to detect the end. " +
    "Replication flows: objects replication-flows create/update uses root replicationflows and kind sap.dis.replicationflow; every delta replication task needs an explicit deltaCheckInterval (seconds) >= DSP_MIN_DELTA_INTERVAL_SECONDS (default 3600) or the command is rejected - NEVER use 0 (continuous extraction). harvest a matching working read export rather than inventing connector metadata. Write prefixes also apply to nested target table names. Structure/workflow: cli-knowledge/csn-structure/F-replication-flow-definition-format.md. " +
    "update of an EXISTING object needs --technical-name <name> (same name as in the payload; prefer the update_object tool); create is not an upsert. Analytic model create/update payloads are validated locally (DSP_AM_VALIDATION=warn|block|off, findings in warnings[]); view create/update payloads get the validate_view checks (DSP_VIEW_VALIDATION=warn|strict|off; strict blocks definite view/layout bugs before the CLI runs); WORKFLOW after view/Analytic Model writes: run validate_view / validate_analytic_model, fix findings, then audit_model_data after deployment; replication flow targets flagged isNew are checked after the save (post_checks). Run ONE approved official datasphere CLI command via argv. Approved commands (everything else is rejected): objects <type> list/read/create/update/delete (types incl. local-tables, remote-tables, logical-tables, views, analytic-models, packages, flows, task-chains, folders ...); objects <type> move-to-folder (--technical-name, optional --folder; folders: prefer list_folders/create_folder/move_objects_to_folder); spaces list/read; spaces connections list/get/validate (read) and create/edit (write + connections scope, payload only via --file-path; deleting connections is not approved; prefer the cli_*_connection tools). Explicit --space required except spaces list. Delete accepts --force and --delete-anyway (also deletes when other objects depend on it) and needs DSP_ALLOW_DELETE=true. Use long options (or -y for space). DSP_ALLOW_READ/WRITE/DELETE, DSP_ALLOWED_WRITE_SPACES (comma-separated) and optional DSP_ALLOW_WRITE_OBJECT_PREFIXES (e.g. ABZ*,HRA) are enforced before execution. Name restrictions apply to create/update payload definitions and delete technical names; all submitted objects must match. Independent DSP_ALLOW_READ_OBJECT_PREFIXES restrict object reads, lists and consumption queries; write prefixes do not grant read access. With read prefixes, spaces read and custom CLI list select are blocked. ONE OF ONLY TWO CLI tools — pass args as a string array after `datasphere`, e.g. [\"spaces\",\"list\"] or [\"objects\",\"views\",\"create\",\"--space\",\"X\",\"--file-path\",\"view.json\"]. Uses this MCP's Interactive token (temp secrets file); do not pass secrets/login. For rows use query_analytical_model / query_relational_entity. CSN shapes: cli-knowledge/csn-structure/; examples: cli-knowledge/examples/; commands/pitfalls: cli-knowledge/logic/. Graphical views need editorSettings.uiModel or the Data Builder canvas stays empty (tool returns warnings[]). Extended commands of discovery 2026.24 (users, global-roles, scoped-roles, dbusers, spaces create/save/delete/users, spaces connections delete, marketplace, catalog data-products, configuration, tasks chains/replication-flows/logs/consent, job-status, workload, objects packages export) are locked unless DSP_ALLOW_EXTENDED_CLI=true; then reads need DSP_ALLOW_READ, writes DSP_ALLOW_WRITE, deletes DSP_ALLOW_DELETE, and over HTTP the admin role. login/logout/config/help are always blocked.",
    {
      args: z
        .array(z.string())
        .min(1)
        .describe("CLI tokens after `datasphere`, e.g. [\"spaces\",\"list\"]."),
      working_directory: z
        .string()
        .optional()
        .describe("Cwd for --file-path payloads (default: MCP project root)."),
      timeout_seconds: z.number().int().min(30).max(600).optional(),
    },
    async ({ args, working_directory, timeout_seconds }) => {
      try {
        const result = await datasphereCliRun({
          args,
          workingDirectory: working_directory,
          timeoutSeconds: timeout_seconds,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result),
            },
          ],
          isError: !result.ok,
        };
      } catch (e) {
        return err(e);
      }
    },
  );
}
