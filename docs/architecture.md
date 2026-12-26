# Architecture and Datasphere modeling guide

This document explains how the server is built and how it talks to SAP Datasphere. It also collects the modeling rules that matter when you create objects through the CLI. The full CSN handbook lives in [`cli-knowledge/`](../cli-knowledge/README.md); this page keeps the rules you need most often.

- [System overview](#system-overview)
- [Two access paths, one identity](#two-access-paths-one-identity)
- [Request context, tenants and caching](#request-context-tenants-and-caching)
- [Safeguard layers](#safeguard-layers)
- [The CLI bridge](#the-cli-bridge)
- [Modeling guide](#modeling-guide)
- [Folders](#folders)
- [Create, then query](#create-then-query)
- [Deterministic object copies (`prepare_object_copy`)](#deterministic-object-copies-prepare_object_copy)
- [Counts and metrics semantics](#counts-and-metrics-semantics)
- [Design decisions](#design-decisions)

## System overview

```mermaid
flowchart LR
  subgraph Clients
    C1["MCP client (stdio)"]
    C2["MCP clients over HTTP (IAS token / API key)"]
  end
  subgraph Server["sap-datasphere-interactive-mcp"]
    T["Transport: stdio | stateless Streamable HTTP"]
    A["Client auth (HTTP): OIDC / API keys → profile → scopes"]
    X["Request context: tenant, principal, policy, requestId"]
    P["Safeguards: tenant ceiling ∧ scopes ∧ route/identity"]
    R["REST / OData client (timeouts, retries, caches)"]
    L["CLI runner (guarded argv, temp secrets, fair queue)"]
    V["Token store: token file (stdio) / encrypted vault (per-user)"]
    U["Audit (stderr / file)"]
  end
  DSP["SAP Datasphere tenant(s)"]
  C1 --> T
  C2 --> T --> A --> X --> P
  P --> R --> DSP
  P --> L --> DSP
  R --> V
  L --> V
  X --> U
```

Main modules in `src/`:

| Module | Responsibility |
|---|---|
| `index.ts`, `http-server.ts`, `http.ts` | Entry point, stdio or Express 5 HTTP transport, REST timeouts/retries |
| `tools.ts`, `tool-runtime.ts`, `tool-policy.ts` | Tool registration (`createMcpServer()`), per-call context and audit, tool → scope matrix |
| `context.ts`, `tenants.ts`, `tenant-registry.ts` | AsyncLocalStorage request context, `.env` tenant and `tenants.json` registry |
| `auth/`, `server-config.ts`, `rate-limit.ts` | OIDC/API key verification, role profiles, HTTP server settings, rate limits |
| `oauth.ts`, `oauth-code.ts`, `oauth-facade.ts`, `token-vault.ts` | Local login and token refresh, server-side per-user Authorization Code flow, optional OAuth AS facade with DCR, AES-256-GCM vault |
| `catalog.ts`, `datasphere.ts`, `odata.ts` | Consumption catalog, analytical/relational OData, typed parameters, paging |
| `monitoring.ts`, `connections.ts` | Tasks, replication flow, connections, certificates and SCIM REST APIs |
| `cli.ts`, `cli-extended.ts`, `cli-cache.ts`, `policy.ts` | CLI discovery and spawn, approved command matrix, private CLI home, safeguards |
| `object-ops.ts`, `object-tools.ts`, `object-safeguard.ts`, `am-validate.ts`, `view-validate.ts`, `model-audit.ts`, `model-audit-adapter.ts` | `update_object`, `read_object`, deploy status, CSV check, preview view, analytic model & view validation (`warn`/`strict`/`off`), `audit_model_data` |
| `folders.ts`, `tables.ts`, `object-transform.ts`, `replication-guard.ts` | Folder tools, table inventory, `prepare_object_copy`, delta interval guard |
| `cache.ts`, `audit.ts` | Partitioned TTL caches, structured audit events with redaction |

## Two access paths, one identity

| Path | Used for | API |
|---|---|---|
| **Consumption** | Reading rows and metadata, catalog search, counts | `…/api/v1/datasphere/consumption/…` (catalog, analytical and relational OData) |
| **Design time / administration** | Creating, updating, reading definitions; folders; connections; extended admin commands | Official `datasphere` CLI, which calls `/dwaas-core/api/v1/…` (discovery-driven) |
| **Monitoring** | Task logs, replication flows, consent, connections, certificates, users | `/dwaas-core/api/v1|v2/…` REST and SCIM on `DSP_API_URL` |

All three use the **same Interactive Usage token** of the logged-in user. The CLI never logs in by itself; the MCP hands it a short-lived secrets file. Consequences:

- `objects <type> read` returns the **definition**, never data rows. Rows come from `query_relational_entity` / `query_analytical_model`.
- Consumption tools only see objects that are **deployed and exposed** for consumption. "Not in the catalog" does not mean "does not exist"; check with `datasphere_cli_run` (`objects <type> list`) or `list_table_names`.
- **Nobody writes table rows:** neither the CLI, nor a documented REST API, nor this MCP. Load data with flows, a database user with an SQL client, or the Data Builder CSV upload.

## Request context, tenants and caching

- Every tool call runs inside a request context (`AsyncLocalStorage`) with tenant, principal, effective policy and request ID. There is no module-global token or policy state.
- Tenants come from `.env` (`default`) and/or `tenants.json`. Each tenant has its own policy ceiling, token file, CLI home and identity mode (`shared` or `per-user`).
- Tokens: stdio uses a token file per tenant. Per-user HTTP tenants use the vault slot `tenant|principal`. Refresh is single-flight per slot.
- Caches (metadata 15 min, query results 2 min, CLI reads 5 min) are keyed by **tenant + principal**, so results filtered by Data Access Controls never leak between users. Every write through the MCP and `clear_cache` invalidate them. A fetch started before an invalidation cannot repopulate the cache.
- REST calls have a per-attempt timeout (`DSP_HTTP_TIMEOUT_SECONDS`) and retry idempotent requests on 429/502/503/504. Control POSTs are never retried.
- `next_link` values are validated (same origin as the tenant, consumption path of the same Space/asset, no user info or fragment) to prevent SSRF.

## Safeguard layers

Every operation passes these gates in order. Each gate can only narrow access, never widen it.

1. **Tenant ceiling** — `DSP_ALLOW_READ/WRITE/DELETE/EXTENDED_CLI`, `DSP_ALLOWED_WRITE_SPACES`, read/write/protected prefixes (or `policy.*` in `tenants.json`).
2. **User scopes** (HTTP) — from the IAS group or API key profile. The aggregated `/multi/mcp` route and shared identities over HTTP are always read-only.
3. **Command allowlist** — `datasphere_cli_run` accepts only known command/option combinations (see the [tool reference](tool-reference.md#datasphere_cli_run)).
4. **Payload checks** — create/update payloads are parsed, every object name is checked (including replication flow targets), unknown sections are rejected, and the CLI receives a private snapshot of the checked JSON.
5. **Domain guards** — delta interval guard for replication flows (`DSP_MIN_DELTA_INTERVAL_SECONDS`), analytic model validation (`DSP_AM_VALIDATION`), `confirm_overwrite` for `update_object`, the consent check before task chain runs.
6. **SAP authorization** — scoped roles, Data Access Controls and consent of the user remain the final authority.

Writes are checked **before** authentication and before anything reaches the tenant. Matching is case-sensitive. `ABZ*` and `ABZ` are equivalent prefixes.

## The CLI bridge

1. A CLI-based tool refreshes the user's access token if necessary, so that it outlives the command's timeout.
2. The runner validates permissions, command, options and target Space, and snapshots the payload.
3. It writes a temporary `secrets.json` (mode 0600; default content `tenantUrl` + `access_token` only) into a per-call directory (mode 0700).
4. It spawns `node …/@sap/datasphere-cli/terminal.js` without a shell. The CLI gets the normalized argv plus the injected `--host` and `--secrets-file`, and `HOME`/`USERPROFILE` point to a **private CLI home** (`DSP_CLI_HOME`). The CLI prefers a cached `~/.@sap/datasphere-cli/.cache/secrets.json` over `--secrets-file`. The private home, whose cached secrets are deleted before each call, prevents a stale global `datasphere login` from causing 401 errors.
5. stdin is closed. If the CLI prints an interactive prompt (`? Provide a value for option …`), it is stopped immediately and the result contains `interactive_prompt`.
6. If the CLI reports an outdated local cache, the runner runs `config cache init` once and retries.
7. Output is UTF-8 decoded, redacted, truncated if huge, and CLI notices are separated into `cli_notices`. The per-call directory is removed in `finally`.
8. Successful read-only results are cached. Writes clear the cache of the affected tenant.

Parallelism is bounded by a fair queue (per user, per tenant, global). On Windows, the runner prefers `node …\node_modules\@sap\datasphere-cli\terminal.js`; set `DSP_CLI_PATH` if auto-detection fails.

## Modeling guide

### General CSN rules

1. **One object per payload.** Create dependencies first (tables → views → analytic models).
2. **Root key per type.** Tables, views, analytic models and Business Builder objects use `definitions` (`kind: entity`). Other types use their own root key and `kind`:

   | CLI type | Root key | `kind` |
   |---|---|---|
   | `replication-flows` | `replicationflows` | `sap.dis.replicationflow` |
   | `transformation-flows` | `transformationflows` | `sap.dis.transformationflow` |
   | `data-flows` | `dataflows` | `sap.dis.dataflow` |
   | `task-chains` | `taskchains` | `sap.dwc.taskChain` |

   A wrong root key fails with `FailedToObtainObjectName`. `--technical-name` does not fix it, because the name is always read from the payload.
3. **Type detection by annotations.** The API chooses the object kind from markers such as `@ObjectModel.modelingPattern`, `@DataWarehouse.editorType` and `businessLayerDefinitions`.
4. Technical names and Space IDs are **case-sensitive**. Write payload files as UTF-8 **without BOM**.
5. `create` and `update` **deploy by default**. Pass `--no-deploy` (or `no_deploy: true`) to save only.
6. `create` is not an upsert. `update` needs `--technical-name` equal to the payload name; `update_object` adds an existence check and an optional upsert.
7. After every write, read the object back (`read_object`, `get_object_deploy_status`) instead of trusting the save message.

### Semantic annotations (modeling patterns)

| `@ObjectModel.modelingPattern` | CLI type | Meaning |
|---|---|---|
| `DATA_STRUCTURE` | `local-tables` or `views` | Table (no `query`) or relational view (with `query`) |
| `ANALYTICAL_FACT` | `views` | Fact view that exposes measures |
| `ANALYTICAL_DIMENSION` | `views` | Dimension view |
| `ANALYTICAL_CUBE` alone | `views` | Cube **view**, not an analytic model |
| `ANALYTICAL_CUBE` + `@DataWarehouse.editorType: DWCQueryModelEditor` + `businessLayerDefinitions` | `analytic-models` | Analytic model (all three markers required) |

Add `@ObjectModel.supportedCapabilities` to match (e.g. `ANALYTICAL_PROVIDER`, `DATA_STRUCTURE`, `ANALYTICAL_DIMENSION`). `@DataWarehouse.consumption.external: true` exposes an object to the consumption APIs. Without it, catalog and OData tools cannot see the object.

### Local tables

- Pattern `DATA_STRUCTURE`, `elements` with `key`, `notNull`, `type`, `length` / `precision` / `scale`; no `query`.
- Local tables are **not readable** through the consumption API (HTTP 403, even with `consumption.external`). To inspect them, use `prepare_table_preview_view` to build an exposed SQL view, then query or count that view.
- Rows are loaded by flows or the Data Builder CSV upload. The CSV uploader stores **empty strings as NULL**; see [troubleshooting.md](troubleshooting.md#csv-empty-strings-become-null).

### Views

- **A view must have a CSN `query` block.** `@DataWarehouse.sqlEditor.query` is only a display annotation for the SQL editor. A view with only that annotation deploys (`status: Deployed`) and serves a correct `$metadata`, but returns **0 rows forever** (relational endpoint: HTTP 500) without any error. You cannot add a `query` to such a shell with `update`; delete and recreate it.
- **`cast` declares a type, it does not convert.** A top-level `cast` changes `elements`/`$metadata`, but the data passes through unchanged. Convert with functions (`TO_INTEGER`, `TO_DECIMAL`, `LEFT`, …) or nest the cast in an expression.
- Input parameters: reference them as `param: true` or bare `":P"`. `{"val": ":P"}` deploys but fails at read time with HTTP 500.
- **Graphical views** (`GRAPHICALVIEWBUILDER`) without `editorSettings.uiModel` deploy and can be queried, but the Data Builder canvas stays empty. `datasphere_cli_run` warns about this. Clone a complete `uiModel` from a UI-built view; partial models can cause join mapping errors in the UI. `read_object` hides `editorSettings` by default, so pass `omit_editor_settings: false` when you need them for an update.

### Fact views, measures and associations

- **A measure needs two annotations:** `@AnalyticsDetails.measureType: { "#": "BASE" }` classifies the column as a measure, and `@Aggregation.default` says how to aggregate it. With the aggregation alone, the view deploys, but every analytic model on it reports `Measure "<COL>" does not exist in fact source`.
- **Dimensions reach an analytic model through an association on the fact view**, never through a join in the model. Three pieces must line up on the fact view:
  1. the foreign key column with `@ObjectModel.foreignKey.association`;
  2. the association element (`type: cds.Association`, `on`, `target`);
  3. the `mixin` in the query, where the `on` side uses `["$projection", "<FK>"]`, plus the association in the projection columns.
- A wrong `on` condition or a fan-out join silently **inflates** measures; deployment still succeeds. Compare totals before and after.
- Removing a fact column that an analytic model still references fails with `422 NOT_MODIFY_IN_USE`. Update the model first, then the view.

### Analytic models

- Required markers: `modelingPattern: ANALYTICAL_CUBE`; `supportedCapabilities` with `ANALYTICAL_PROVIDER` and `_DWC_AM_EDITABLE_DIMENSION_NAMES`; `@DataWarehouse.editorType: DWCQueryModelEditor`; `@DataWarehouse.hanaCatalog.viewType: CALCULATION_VIEW`; a top-level `businessLayerDefinitions` with `factSources`, `attributes` and `measures`.
- Dimension associations are re-declared in the model as `<assoc>∞<dimensionSourceKey>`. The separator is **U+221E (∞)**, so read and write files as UTF-8.
- **Every dimension needs a mapping attribute** (`usedForDimensionSourceKey`). Without it, queries work but the Data Builder reports "no mapping attribute found for dimension" / "Invalid Analytic Model".
- **Compound keys:** a dimension with several key columns needs `@ObjectModel.representativeKey`, and every key must be mapped in the association `on` condition and exposed as an attribute (typical case: a controlling area or chart of accounts key next to the main key).
- **Time dimensions:** the generated `SAP.TIME.VIEW_DIMENSION_DAY` needs a `cds.Date` column. Calendar week and month are attributes of the DAY dimension.
- **An analytic model cannot create measures.** Measures must be `FactSourceMeasure`s mapped to columns that are already measures in the fact view. Two measures on the same column are rejected, so MIN and MAX of one amount need two view columns. Derived measures belong in the view. Restricted measures and filter variables are supported; calculated measures need a UI template.
- `COUNT_DISTINCT` on a numeric column returns the row count. Unused standard variables block deployment; prefer filter variables.
- Auxiliary measures stay visible in the OData `$metadata`. `validate_analytic_model` lists them.
- The CLI saves and deploys models that the Data Builder rejects. Run `validate_analytic_model` before every create/update (automatic with `DSP_AM_VALIDATION` and `update_object`). Protect models that were fixed by hand in the Data Builder with `DSP_PROTECTED_OBJECT_PREFIXES`.

### Replication flows

- Root `replicationflows`, `kind: sap.dis.replicationflow`. Harvest a working read export rather than inventing connector metadata. Details: [`cli-knowledge/csn-structure/F-replication-flow-definition-format.md`](../cli-knowledge/csn-structure/F-replication-flow-definition-format.md).
- **Delta interval guard:** a `deltaCheckInterval` of `0` means continuous extraction from the source system. Create/update is rejected when a delta task has an interval below `DSP_MIN_DELTA_INTERVAL_SECONDS` (default 3600), a non-numeric or missing interval, or a `deltaLoadTrigger` other than `ON_DELTA_INTERVAL`. Nested intervals in task and flow settings are checked too. `control_replication_flow` `start`/`resume` and `control_replication_flow_object` `resume-object`/`restart-object` re-read the definition (uncached) and apply the same rule. `pause`, `stop` and `pause-object` are never blocked.
- `INITIAL_AND_DELTA` needs Delta Capture on source and target; otherwise the save fails with HTTP 400.
- **Target tables flagged `metadata.isNew: true` are not created by a CLI save.** The MCP warns before the save, and afterwards checks which targets exist (`post_checks.replication_targets`).
- Write prefixes and protected prefixes also apply to nested target table names.

### Task chains

- Task identifiers use the plural object type as `applicationId` (e.g. `TRANSFORMATION_FLOWS` × `EXECUTE`, `VIEWS` × `PERSIST`).
- Fan-out works; fan-in fails at deployment, so keep chains sequential.
- Running a chain needs a scoped role with *Data Integration* on the Space (Space membership alone is not enough) and the user's **consent**, which only the user can give in the Data Integration Monitor / profile settings.

## Folders

Folders are managed through the official CLI commands from the tenant discovery document:

| CLI command | REST endpoint |
|---|---|
| `objects folders list` | `GET /dwaas-core/api/v1/spaces/{space}/folders` |
| `objects folders read` | `GET /dwaas-core/api/v1/spaces/{space}/folders/{technicalName}` |
| `objects folders create` | `POST /dwaas-core/api/v1/spaces/{space}/folders` |
| `objects folders update` | `PUT /dwaas-core/api/v1/spaces/{space}/folders/{technicalName}` |
| `objects folders delete` | `DELETE /dwaas-core/api/v1/spaces/{space}/folders/{technicalName}` |
| `objects <type> move-to-folder` | `POST /dwaas-core/api/v1/spaces/{space}/<type>/{technicalName}/move-to-folder?folder=<Folder_…>` |

Rules:

- Technical name: `Folder_` + exactly 8 uppercase letters (A–Z, no digits), unique in the Space. Business name: at most 60 characters.
- Create payload: `{"Folder_ABCDEFGH": {"_kind": "sap.repo.folder", "_folderProperties": {"name": "Project A"}}}`. For a subfolder, add `"parent": "Folder_PARENTXX"` to `_folderProperties`.
- `move-to-folder` without `--folder` moves the object to the Space root. A move changes only the folder: the definition stays identical, there is no redeploy, and no flow is started.
- The assignment is visible in every export under `<root>.<object>._meta.dependencies.folderAssignment`. It is changed by `move-to-folder`, not by editing `_meta`.
- Confirmed live (2.3.1): an `update` with a `folderAssignment` keeps the folder; an `update` without `_meta` leaves the assignment unchanged; a `create` with a `folderAssignment` to a folder that does not exist is saved **without an error**, and the folder is `null` afterwards.
- `move-to-folder` exists for `remote-tables`, `local-tables`, `er-models`, `views`, `task-chains`, `data-flows`, `replication-flows`, `transformation-flows`, `business-entities`, `ontologies` and `folders`. **Analytic models, fact models and other types have no move command.** For them, `update_object` with `folder` sets `folderAssignment` and the read-back reports whether SAP kept it; otherwise use the Data Builder's *Move to Folder* action.
- The MCP keeps its own CLI cache home with the current discovery document. A global CLI with an older cache may not show `objects folders` at all.

## Create, then query

One interactive login covers both halves:

1. `login_interactive` (once).
2. Build the CSN using [`cli-knowledge/csn-structure/`](../cli-knowledge/csn-structure/) and [`cli-knowledge/examples/`](../cli-knowledge/examples/README.md).
3. `datasphere_cli_run` with e.g. `["objects","views","create","--space","MY_SPACE","--file-path","view.json"]` and `working_directory` set to the payload folder. Over HTTP, use `--input` with inline JSON or a path inside `DSP_HTTP_WORKSPACE`.
4. Verify: `read_object` / `get_object_deploy_status`.
5. Find it: `search_catalog` or `get_space_assets` (only if exposed).
6. Read data: `list_relational_entities` → `get_relational_metadata` → `query_relational_entity`, or `get_analytical_fields` → `query_analytical_model`.

Reasons why a query can look empty are listed in [troubleshooting.md](troubleshooting.md#a-query-returns-no-rows).

## Deterministic object copies (`prepare_object_copy`)

`prepare_object_copy` is a local, pure transformation of `local-tables` and `replication-flows` exports. It does not read files, access the tenant, create folders, save or deploy.

Workflow:

1. Read the source with `datasphere_cli_run` (`objects <type> read --space … --technical-name …`) or `read_object`.
2. Pass the JSON export (not the runner envelope) as `payload`.
3. Review `changes`, `path_results`, `warnings` and the returned `payload`.
4. Only on explicit request, submit it with `objects <type> create` (or `update_object` / `update --technical-name` for an existing target).
5. Read back the saved object, including the folder.

Profiles and paths:

- Tables: rename keys under `/definitions`; replace labels and enclosing-object references. Column names and types are never touched.
- Replication flows: rename `/replicationflows` and `/definitions`; replace flow labels/descriptions, source connection IDs, task target names/business names, definition labels, delta entity references and SELECT source references. Connector metadata is not invented or rewritten.
- `rename_key_paths` / `replace_value_paths` **replace** the default lists when supplied (also an empty list). Paths use `/` segments, `*` for one level, JSON Pointer escaping (`~1` = `/`, `~0` = `~`). Prototype-related segments are rejected.
- Replacements are literal, case-sensitive and sequential (`A→B` then `B→C` turns `A` into `C`). Empty search strings are rejected.
- Renames are planned per container first. Duplicate resulting keys fail instead of overwriting. The target name is derived from `source_name`, never from the first exported definition.
- Missing paths warn by default. `strict_paths: true` rejects any configured path without matches.
- `matches` counts containers/leaves visited; `changes` lists only actual modifications.

Folder actions: `preserve` (default), `assign` (requires `Folder_…`; only a syntax check, not an existence check), `remove` (deletes only `folderAssignment`). Replication flows use `replicationflows.<target>._meta.dependencies`; nested tables keep their assignments unless `folder.target_tables` lists their **transformed** names. Every assignment returns `tenant_status: "not_verified"`. Use `move_objects_to_folder` after creation for a verified move.

The result `status: "PREPARED"`, `tenant_modified: false` is not a claim of creation or deployment. Write prefixes and the delta interval guard (as `DELTA INTERVAL` warnings) are checked; Space, write switch and SAP validation are checked when the payload is actually submitted.

## Counts and metrics semantics

- `count_relational_entity` returns the server's `@odata.count` for an **exposed** entity, after authorization and filtering. It is not necessarily a physical table count.
- A missing count is **unavailable, never zero**. Timeouts and HTTP errors are errors.
- Replication UI metrics (initial operation, cumulative operation, delta record count, partitions) are **not** exposed by the documented status and task log APIs, including the v2 extended task log. `deltaloadCount` and `completedInitialLoadCount` are not record counts. A current status is not a historical metric.
- Counts of unpublished local tables require a preview view (`prepare_table_preview_view`).
- To support further metrics, the endpoint, its read-only semantics and its object authorization must be verified first. Provide sanitized network captures (method, path, payload, response), never cookies, `Authorization` headers or raw HAR files. The MCP offers no arbitrary-URL OAuth proxy.

## Design decisions

These decisions come from the multi-user redesign (2.0.0) and still hold in 2.3.1:

- **One codebase, two transports.** stdio stays the backward-compatible single-user mode; HTTP is stateless (a fresh MCP server per request, no sessions).
- **Two identity layers.** Layer A: MCP client → server (IAS/OIDC, API keys, optional XSUAA scopes). Layer B: server → Datasphere (per-user Interactive Usage token, Authorization Code with PKCE, bound to the MCP principal by email).
- **Tenant selection:** pinned routes `/t/<tenant>/mcp` for writes; the optional aggregated `/multi/mcp` with a mandatory `tenant` argument is read-only. This prevents writes to the wrong system. In stdio with several tenants, state-changing tools need an explicit `tenant`.
- **Shared identities are read-only over HTTP.** Writes require per-user identities, so Datasphere audits the real user.
- **The CLI gets only an access token.** Only the server refreshes, so the CLI can never rotate a refresh token that the vault still holds.
- **One instance.** Refresh single-flight, nonces, limits and queues are per process.
- **Consent is never granted by the server.** It is checked per user before task chain runs.
- **Not implemented:** SAML 2.0 bearer assertion as an alternative per-user flow (open whether its tokens cover the design-time APIs and the CLI), and replacing the CLI process with direct REST calls.
