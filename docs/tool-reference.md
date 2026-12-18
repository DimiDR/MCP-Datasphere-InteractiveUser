# Tool reference

Version 2.3.1 registers **61 tools**; the unreleased version adds `validate_view` and `audit_model_data` (**63 tools**). This page lists every tool with its purpose, its parameters and a short example. Parameter names, types, limits and defaults are taken from the tool registrations in `src/tools.ts`, and scopes from `src/tool-policy.ts`.

Conventions:

- **Scope** is the user right a caller needs over HTTP (`read`, `write`, `delete`, `connections`, `task-run`, `admin`; see [multi-user-operations.md](multi-user-operations.md#roles-and-scopes)). In stdio, scopes are not checked, but the tenant safeguards (`DSP_ALLOW_*`, write Spaces, prefixes) apply in both modes.
- "–" in the default column means no default value. Ranges such as `1–500` are enforced by the input schema.
- With several tenants configured, every tool also accepts an optional `tenant` argument (see [getting-started.md](getting-started.md#several-tenants-tenantsjson)). It is mandatory for tools that can change tenant state, and on the `/multi/mcp` route.
- `space_id` / `asset_id` marked as optional fall back to `DSP_SPACE_ID` / `DSP_ASSET_ID` (or `defaultSpaceId` / `defaultAssetId` of the tenant).
- All results are compact JSON. Errors are returned as `isError: true` with a message, never as an empty result.
- On `initialize` the server sends `instructions` (`SERVER_INSTRUCTIONS` in `src/tools.ts`) to every client: validate views/Analytic Models after create/update and fix findings, run `audit_model_data` after deployment, and the optional `DSP_VIEW_VALIDATION=strict` mode. The view/AM write and validation tools repeat this as a `WORKFLOW:` hint in their descriptions.

Contents:

1. [Session, tenants and cache](#1-session-tenants-and-cache)
2. [Discovery and read](#2-discovery-and-read)
3. [Create and update / upsert](#3-create-and-update--upsert)
4. [Analytic models, views and pre-deploy validation](#4-analytic-models-views-and-pre-deploy-validation)
5. [Local tables, CSV and preview helpers](#5-local-tables-csv-and-preview-helpers)
6. [Monitoring and diagnosis](#6-monitoring-and-diagnosis)
7. [Connections](#7-connections)
8. [Spaces and folders](#8-spaces-and-folders)
9. [Tenant administration](#9-tenant-administration)

---

## 1. Session, tenants and cache

### `auth_status`
Scope `read`. Shows the token status (authenticated, expiry, refresh token present), tenant, client ID, redirect URI, identity mode, the effective safeguard policy and cache statistics. No parameters.

### `login_interactive`
Scope `read`. OAuth Authorization Code login (Interactive Usage). In stdio it opens the browser, listens on `DSP_OAUTH_REDIRECT_URI` and stores the token in `DSP_TOKEN_FILE`. Over HTTP on a `per-user` tenant, it returns a personal, single-use connect link instead. Call it whenever a tool reports `RECONNECT_REQUIRED`.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `open_browser` | boolean | no | `true` | Open the browser (stdio only) |
| `timeout_seconds` | integer 30–900 | no | `300` | Wait time for the callback (stdio only) |

### `logout`
Scope `read`. Deletes the stored token (the token file, or the user's vault entry over HTTP) and clears the user's cache. A shared token cannot be removed over HTTP. No parameters.

### `clear_cache`
Scope `read`. Clears the in-memory TTL caches (metadata, service documents, catalog lists, query results, CLI reads). In stdio everything is cleared; over HTTP only the caller's own tenant/user partition. No parameters.

### `warm_cache`
Scope `read`. Preloads analytical metadata and service documents for faster first queries.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id` | string | no | `DSP_SPACE_ID` | Space |
| `asset_ids` | string[] | no | `[DSP_ASSET_ID]` | Assets to warm |

### `test_connection`
Scope `read`. Verifies the token and that the consumption catalog API can be reached. No parameters.

### `get_current_user`
Scope `read`. Decodes the JWT claims of the current access token (user name, email, expiry). No signature validation. No parameters.

### `list_tenants`
Scope `read`. Lists the configured tenants (id, URL, identity mode, default Space, safeguard ceiling, whether you are connected). Contains no secrets. No parameters.

---

## 2. Discovery and read

### Catalog

#### `get_space_assets`
Scope `read`. Lists the consumption assets of a Space.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id` | string | yes | – | Space |
| `top` | integer 1–500 | no | `50` | Page size |
| `skip` | integer ≥ 0 | no | `0` | Offset |
| `filter`, `orderby`, `select` | string | no | – | OData options |
| `count` | boolean | no | – | Request `$count` |

#### `list_catalog_assets`
Scope `read`. Lists assets across the whole consumption catalog. Parameters: `top` (1–500, default 50), `skip` (default 0), `filter`, `orderby`, `select`, `count`, as for `get_space_assets` but without `space_id`.

#### `get_asset_details`
Scope `read`. Catalog metadata of one asset. Parameters: `space_id` (string, required) and `asset_id` (string, required).

#### `search_catalog`
Scope `read`. Client-side search over the catalog assets (name, id, description, Space). It reads the catalog in pages up to a safety limit of 10 pages / 5,000 assets and reports `truncated: true` when that limit is reached.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `query` | string | yes | – | Search terms |
| `top` | integer 1–200 | no | `50` | Maximum hits |

```json
{ "query": "sales order" }
```

### Analytical consumption

#### `get_analytical_model`
Scope `read`. Service document plus parsed `$metadata`: dimensions, measures, input parameters, entity sets.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id` | string | no | `DSP_SPACE_ID` | Space |
| `asset_id` | string | no | `DSP_ASSET_ID` | Analytic model / analytical asset |
| `include_metadata` | boolean | no | `true` | Include the parsed metadata |

#### `get_analytical_fields`
Scope `read`. Compact list of `required_parameters`, `measures` and `dimensions` with names and labels. **Call it before `query_analytical_model`** to get valid field names. Parameters: `space_id` and `asset_id` (both optional).

#### `get_analytical_service`
Scope `read`. OData service document (entity sets) of an analytical asset. Parameters: `space_id` and `asset_id` (both optional).

#### `query_analytical_model`
Scope `read`. Queries analytical data. Analytic models aggregate automatically over the dimensions and measures in `select`. Without `select`, all measures and dimensions from the metadata are selected.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id`, `asset_id` | string | no | defaults | Target asset |
| `entity_set` | string | no | – | Full entity path after the asset id; omit when using `parameters` |
| `parameters` | object (string/number/boolean values) | no | – | Input parameters. Typed from `$metadata` (`Edm.String` quoted; numbers, Boolean, Date, DateTimeOffset, TimeOfDay, Guid unquoted) and URL-encoded. Pass plain values |
| `select`, `filter`, `orderby` | string | no | – | OData options |
| `apply` | string | no | – | `$apply`. May not be supported for analytic models; if it is used, `select` is ignored and the columns are the `groupby` dimensions plus aggregate aliases |
| `top` | integer 1–10000 | no | `5` | Rows |
| `skip` | integer ≥ 0 | no | – | Offset |
| `count` | boolean | no | – | Request `$count` |
| `next_link` | string | no | – | Continue paging with the `next_link` of the previous result. Other query options must then be omitted |

```json
{
  "space_id": "MY_SPACE",
  "asset_id": "MY_ANALYTIC_MODEL",
  "parameters": { "P_YEAR": "2026" },
  "select": "Region,Product,NetAmount",
  "orderby": "NetAmount desc",
  "top": 20
}
```

A `400 Unable to process parameter X: Invalid value` means the asset itself rejects that value (often an authorization-restricted or fixed variable). Retrying with other values on the same asset does not help.

### Relational consumption

#### `list_relational_entities`
Scope `read`. Lists the OData entity sets of a relational consumption asset.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id`, `asset_id` | string | no | defaults | Target asset |
| `top` | integer 1–1000 | no | `50` | Maximum entity sets |

#### `get_relational_metadata`
Scope `read`. Columns (name, type, nullable, max length / precision / scale), keys and input parameters (name, type, default, mandatory) of an entity from `$metadata`.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id`, `asset_id` | string | no | defaults | Target asset |
| `entity_name` | string | no | `asset_id` | Entity set from `list_relational_entities` |

#### `query_relational_entity`
Scope `read`. Row-level query of a relational entity.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id`, `asset_id` | string | no | defaults | Target asset |
| `entity_name` | string | yes, unless `next_link` | – | Entity set |
| `parameters` | object | no | – | Input parameters of a parameterized view (path `Entity(P=...)/Set`) |
| `select`, `filter`, `orderby` | string | no | – | OData options |
| `apply` | string | no | – | `$apply`, e.g. `groupby((REGION),aggregate(AMOUNT with sum as AMOUNT))` |
| `top` | integer 1–50000 | no | `100` | Rows |
| `skip` | integer ≥ 0 | no | – | Offset |
| `count` | boolean | no | – | Request `$count` |
| `next_link` | string | no | – | Paging (same tenant, Space and asset only) |

```json
{ "space_id": "MY_SPACE", "asset_id": "MY_VIEW", "entity_name": "MY_VIEW", "filter": "Status eq 'OPEN'", "top": 50 }
```

#### `count_relational_entity`
Scope `read`. Fresh server-side row count with `$count=true&$top=0`; no rows are downloaded and nothing is cached. The count refers to the exposed entity after authorization and filtering, not necessarily to a physical table.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id`, `asset_id` | string | no | defaults | Target asset |
| `entity_name` | string | yes | – | Entity set |
| `filter` | string | no | – | `$filter` |
| `timeout_seconds` | integer 1–600 | no | `120` | Client wait time (does not cancel backend work) |

The result contains `availability`, `observed_at`, `scope` and `cache_hit: false`. A missing or invalid count returns `availability: unavailable`; zero is reported only if the backend explicitly returns zero. Integers beyond JavaScript's safe range are returned as decimal strings.

```json
{ "space_id": "MY_SPACE", "asset_id": "MY_VIEW", "entity_name": "MY_VIEW", "filter": "ChangeType eq 'I'" }
```

### Design-time inventory and reads (CLI)

#### `list_table_names`
Scope `read`. **First choice** for technical table names, including tables that are not exposed for consumption. Enumerates `local-tables` and `remote-tables` through the guarded CLI, across all accessible Spaces when `space_id` is omitted. Paginated: keep calling with `next_skip` while `has_more=true`. Failures are errors, never an empty inventory. Views and models are excluded.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id` | string | no | all Spaces | Technical Space ID |
| `table_type` | `all` \| `local-tables` \| `remote-tables` | no | `all` | Table type |
| `top` | integer 1–200 | no | `100` | Names per page |
| `skip` | integer ≥ 0 | no | `0` | Offset (`next_skip`) |

#### `read_object`
Scope `read`. Reads an object definition (`objects <type> read`) in compact form. `editorSettings` (graphical view `uiModel`, often 0.3–1.5 MB) are omitted by default and replaced by their size. If the result is still longer than `max_chars`, only a structural summary is returned. Includes the modification and deployment dates found in the export (ISO timestamps; placeholders such as `modificationDate: 0` are ignored; SQL views and local tables have none, `dates_available: false`).

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `object_type` | enum (CLI object type, see below) | yes | – | e.g. `views`, `local-tables`, `analytic-models` |
| `space_id` | string | yes | – | Space |
| `technical_name` | string | yes | – | Object |
| `omit_editor_settings` | boolean | no | `true` | Use `false` when you need the export as an update payload for graphical views |
| `omit_sections` | string[] (≤ 10) | no | – | Further top-level sections to drop, e.g. `businessLayerDefinitions` |
| `max_chars` | integer 1000–2000000 | no | `200000` | Output limit |

CLI object types: `remote-tables`, `local-tables`, `logical-tables`, `packages`, `views`, `analytic-models`, `er-models`, `data-flows`, `replication-flows`, `transformation-flows`, `task-chains`, `data-access-controls`, `business-entities`, `fact-models`, `consumption-models`, `intelligent-lookups`, `contexts`, `types`, `ontologies`, `services`, `folders`.

```json
{ "object_type": "views", "space_id": "MY_SPACE", "technical_name": "MY_VIEW" }
```

#### `search_api_discovery`
Scope `read`. Searches the tenant's API discovery document (`GET /dwaas-core/api/v1/discovery`) for paths, operation summaries and schema names that match a case-insensitive regex. Returns API metadata only.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `pattern` | string (1–200) | yes | – | Regex, e.g. `replication\|metric` |
| `schema` | string | no | – | Exact schema name to return in full |
| `max_results` | integer 1–500 | no | `100` | Maximum hits |

---

## 3. Create and update / upsert

Design-time changes go through the official `datasphere` CLI. Only **two** generic tools talk to the CLI directly (`datasphere_cli_status`, `datasphere_cli_run`). The convenience tools in this guide (`update_object`, `read_object`, folders, CLI connections, `list_table_names`) use the same guarded runner internally. Consumption tools never call the CLI.

### `datasphere_cli_status`
Scope `read`. Checks whether the CLI is installed (path, version), whether the MCP token can drive it, and the CLI cache settings (saved vs. configured host; a mismatch is a warning). Use it before `datasphere_cli_run`. No parameters.

### `datasphere_cli_run`
Scope `read` at tool level. Write and delete commands additionally need `write` / `delete`, connection writes `write` + `connections`, and extended commands `admin`. Runs **one** approved CLI command, passed as argv after `datasphere`.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `args` | string[] (≥ 1) | yes | – | CLI tokens after `datasphere` |
| `working_directory` | string | no | MCP install root | cwd for `--file-path` payloads. Over HTTP only inside `DSP_HTTP_WORKSPACE` |
| `timeout_seconds` | integer 30–600 | no | `DSP_CLI_TIMEOUT_SECONDS` (120) | Timeout |

Approved commands:

| Command | Operation | Accepted options |
|---|---|---|
| `objects <type> list` | read | `--space`, `--technical-names`, `--filter`, `--select`, `--top`, `--skip` |
| `objects <type> read` | read | `--space`, `--technical-name`, `--accept` |
| `objects <type> create` | write | `--space`, `--file-path` \| `--input`, `--custom-validation-options`, `--save-anyway`, `--allow-missing-dependencies`, `--no-deploy` (**no** `--technical-name`) |
| `objects <type> update` | write | as create, plus **required** `--technical-name` |
| `objects <type> delete` | delete | `--space`, `--technical-name`, `--force`, `--delete-anyway` |
| `objects <type> move-to-folder` | write | `--space`, `--technical-name`, optional `--folder` (omit = Space root) |
| `spaces list` / `spaces read` | read | `spaces read`: `--space`, `--no-space-definition` |
| `spaces connections list/get/validate` | read | `--space`, `--name`, `--top`, `--skip` |
| `spaces connections create/edit` | write + connections | `--space`, `--name` / `--type-id`, `--file-path` only |
| Extended commands (123) | per command | Only with `DSP_ALLOW_EXTENDED_CLI=true`; options exactly as in the CLI discovery |

Rules:

- `--space` (or `-y`) is required for everything except `spaces list`. Only documented long options are accepted. Duplicates, unknown options, tenant/credential overrides and ambiguous short flags are rejected, not silently dropped.
- A list returns one page (CLI default `--top 25`). Use explicit `--top`/`--skip`. `tables` is not a CLI object type: use `local-tables` / `remote-tables` or `list_table_names`.
- `create` is not an upsert. `update` requires `--technical-name`, and the payload must define the same name. Prefer `update_object`.
- Create/update payloads (exactly one `--file-path` or `--input`) are parsed, checked against every safeguard and handed to the CLI as a private snapshot. All object names, including replication flow targets, must match the write prefixes and must not be protected.
- `objects analytic-models create/update` payloads are validated locally (`DSP_AM_VALIDATION`). Replication flow targets flagged `isNew` produce a warning before the save and a `post_checks.replication_targets` result after it.
- Graphical views without `editorSettings.uiModel` produce a warning (the Data Builder canvas stays empty).
- `objects views create/update` payloads get the `validate_view` checks (`DSP_VIEW_VALIDATION=warn|strict|off`, default `warn`). `warn` adds the findings to `warnings[]`; `strict` rejects the command **before the CLI runs** when a blocking finding is present (see [Strict view validation](#strict-view-validation-dsp_view_validationstrict)); `off` skips the checks.
- A missing required option of an extended command is rejected immediately instead of hanging on an interactive CLI prompt. If the CLI still prompts, it is stopped and the result contains `interactive_prompt`.
- `login`, `logout`, `config` and `help` are always blocked.
- Output is UTF-8 decoded, token-like values are redacted, and very large output is truncated (2,000,000 characters). CLI notices such as "Your local CLI installation is outdated" are moved to `cli_notices`.

```json
{ "args": ["objects", "views", "list", "--space", "MY_SPACE", "--top", "100"] }
```

```json
{ "args": ["objects", "views", "create", "--space", "MY_SPACE", "--file-path", "view.json"], "working_directory": "/path/to/payloads" }
```

### `update_object`
Scope `write`. Changes an **existing** object non-interactively with `objects <type> update --technical-name <name>` (PUT `…/{technicalName}`). It never deletes.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `object_type` | enum (CLI object types except `folders`) | yes | – | e.g. `views`, `local-tables`, `analytic-models`, `replication-flows` |
| `space_id` | string | yes | – | Space (must be in the write Spaces) |
| `technical_name` | string | yes | – | Existing object. The payload must define exactly this name |
| `payload` | string (JSON) | yes | – | Complete object export (e.g. from `read_object` with `omit_editor_settings: false`, adapted) |
| `confirm_overwrite` | boolean | yes | – | Must be `true`. Confirms that the user asked to overwrite this object |
| `upsert` | boolean | no | `false` | Create the object if it does not exist (otherwise: error, nothing changed) |
| `no_deploy` | boolean | no | `false` | Save without deployment (`--no-deploy`) |
| `validate` | boolean | no | `true` | Analytic models: run the `validate_analytic_model` checks first (blocks on errors). Views: run the `validate_view` checks (warnings in `warnings[]` and `view_validation`; with `DSP_VIEW_VALIDATION=strict` blocking findings return `ok: false`, `blocked_by_validation: true`, `blocking_codes` and nothing is sent; `validate: false` does not bypass strict) |
| `allow_validation_errors` | boolean | no | `false` | Send even if the validation reports errors |
| `folder` | `Folder_XXXXXXXX` | no | – | Sets `_meta.dependencies.folderAssignment`. The read-back shows whether SAP kept it. Without `folder` (and without `_meta` in the payload) the current folder assignment stays unchanged |

Sequence: safeguards (write switch, Space, prefixes, protected prefixes) → payload name check → existence check (or create with `upsert`) → analytic model validation (blocks on errors) / view validation (`DSP_VIEW_VALIDATION`: `strict` blocks, `warn` warns, `off` skips) → save → read-back with `before`/`after`, folder result and replication target check.

`before` and `after` contain the repository status of the CLI list (`status`: `Deployed`, or `LocalChangesToDeploy` = saved but not deployed, e.g. with `no_deploy`), `changes_not_deployed` derived from it, and `modification_date`/`deployment_date`/`dates_available` from the export. SQL views and local tables carry no timestamps (`dates_available: false`). Confirmed live: `confirm_overwrite` missing or `false` is rejected; an update with `folder` keeps the folder; `upsert: true` creates new views including the folder.

```json
{
  "object_type": "views",
  "space_id": "MY_SPACE",
  "technical_name": "Z_MCP_SALES_VIEW",
  "payload": "{\"definitions\":{\"Z_MCP_SALES_VIEW\":{ … }}}",
  "confirm_overwrite": true
}
```

### `prepare_object_copy`
Scope `read`. Local, pure transformation of a previously read `local-tables` or `replication-flows` export into a copy or update payload. It makes no tenant reads or writes and no file writes. For details see [architecture.md](architecture.md#deterministic-object-copies-prepare_object_copy).

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `payload` | string | yes | – | JSON object export (not a CLI result envelope) |
| `object_type` | `local-tables` \| `replication-flows` | yes | – | Profile |
| `source_name` | string | yes | – | Main source object; the target name is derived from it |
| `replacements` | `{search, replacement}[]` | yes | – | Literal, case-sensitive, applied in order |
| `rename_key_paths` | string[] | no | profile default | Replaces the default rename paths |
| `replace_value_paths` | string[] | no | profile default | Replaces the default value paths |
| `strict_paths` | boolean | no | `false` | Reject any configured path without matches |
| `folder` | `{action: preserve\|assign\|remove, id?, target_tables?}` | no | `preserve` | Folder metadata action |

```json
{
  "object_type": "local-tables",
  "source_name": "Z_SRC_ORDERS",
  "payload": "{\"definitions\":{\"Z_SRC_ORDERS\":{\"@EndUserText.label\":\"Orders\"}}}",
  "replacements": [{ "search": "SRC", "replacement": "TGT" }],
  "folder": { "action": "assign", "id": "Folder_ABCDEFGH" }
}
```

---

## 4. Analytic models, views and pre-deploy validation

The CLI has no validate command, and it saves and deploys analytic models that the Data Builder later rejects. The MCP therefore validates them locally:

- **Automatically** on `objects analytic-models create/update` via `datasphere_cli_run`, controlled by `DSP_AM_VALIDATION` (`warn` = findings in `warnings[]`, `block` = reject before the CLI runs, `off`). This check covers only the payload; source views are not read.
- **Before `update_object`** (blocking, including source checks) unless `validate: false`.
- **On demand** with `validate_analytic_model`.

### `validate_analytic_model`
Scope `read`. Design-time validation of an analytic model. Read-only. Returns errors and warnings with JSON path and a concrete fix.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `payload` | string (JSON) | no* | – | Model JSON (`definitions` + `businessLayerDefinitions`) |
| `space_id` | string | no* | – | Space of the model; also used to read the sources |
| `technical_name` | string | no* | – | Read the saved model from `space_id` when no payload is given |
| `source_space_id` | string | no | `space_id` | Space of the fact/dimension sources |
| `fetch_sources` | boolean | no | `true` when a Space is known | Read source definitions (views, then local/remote tables) |

\* Pass `payload`, or `space_id` + `technical_name`, or both.

Checks (see [architecture.md](architecture.md#analytic-models) for the modeling rules behind them):

- Analytic model type markers.
- Every dimension has a mapping attribute (`usedForDimensionSourceKey`; otherwise the Data Builder reports "no mapping attribute found for dimension"), and foreign key text/annotations are present.
- Dimensions with compound keys have `@ObjectModel.representativeKey`. Every key is mapped in the association `on` condition and exposed as an attribute (e.g. a controlling area or chart of accounts key). Duplicated attributes of models built in the Data Builder (`<key>_<dimension>`, `duplicated: true`) are resolved to the fact column via `attributeMapping`, so they do not raise `AM_ASSOCIATION_COLUMN_MISSING` / `AM_COMPOUND_KEY_MAPPING_ATTRIBUTE_MISSING`.
- Association column types match.
- Generated time dimensions: `SAP.TIME.VIEW_DIMENSION_DAY` needs a `cds.Date` column. CALWEEK and CALMONTH are attributes of the DAY dimension (the CALWEEK rule is a documented heuristic).
- Measures exist and are measures in the fact source; no column is mapped twice.
- Dimension attributes, hierarchy levels and variables reference existing columns.
- Lists auxiliary measures. They remain visible in the OData `$metadata`.
- Association names: `associationSteps` must name the `cds.Association` of the fact view exactly (e.g. `_PostingDay`, not `"_" + <FK column>`). If the name does not exist but another association on the same column/target does, `AM_ASSOCIATION_NAME_MISMATCH` (warning) names it.
- `AM_FACT_ASSOCIATION_UNUSED` (warning): the fact view has an association to a dimension (foreign key annotation or dimension target) or a generated time dimension that the model does not use.
- `AM_DIMENSION_TEXT_NOT_LINKED` (warning): a dimension has a text-like association that no key references via `@ObjectModel.text.association`, or (compound key) the text association is not on the representative key.

```json
{ "space_id": "MY_SPACE", "technical_name": "Z_MCP_AM_SALES" }
```

### `validate_view`
Scope `read`. Design-time check of a view payload (SQL or Graphical View) before create/update, or of a saved view. Read-only. All findings are **warnings** (or info) with JSON path and fix. The same checks run automatically on `objects views create/update` through `datasphere_cli_run` and in `update_object` for views (`DSP_VIEW_VALIDATION=warn|strict|off`); only in `strict` mode do the blocking codes below stop the write. Run it after every view create/update, and `audit_model_data` after deployment.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `payload` | string (JSON) | no* | – | View JSON (`definitions` + optional `editorSettings`). A single MCP read envelope (`{"object": {...}}`) or CLI result envelope (`{"stdout": "<JSON>"}`) is unwrapped (info `VIEW_PAYLOAD_UNWRAPPED`) |
| `space_id` | string | no* | – | Space to read the saved view from |
| `technical_name` | string | no* | – | View to read when no payload is given; main definition of the payload |

\* Pass `payload`, or `space_id` + `technical_name`.

| Code | Check |
|---|---|
| `VIEW_UI_CONNECTOR_OFFSET` | A uiModel connector (`AssociationSymbol`) starts more than 40 px away from the right edge of its source symbol (EntitySymbol ~160 px, OutputSymbol ~140 px, Join/Union/Projection/Filter/Calculated/Aggregation ~48 px). Typical when a generator always adds `x + 160` |
| `VIEW_UI_CONNECTOR_STUB` | A connector line is shorter than 20 px |
| `VIEW_UI_MODEL_UNREADABLE` | `editorSettings.<view>.uiModel` is not valid JSON |
| `VIEW_DIMENSION_REPRESENTATIVE_KEY_MISSING` / `_INVALID` | Dimension with a compound key has no (or a non-key) `@ObjectModel.representativeKey` |
| `VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_MISSING` / `_INVALID` | `@DataWarehouse.compoundKeySequence` missing, not exactly the keys, or representative key not last |
| `VIEW_UI_REPRESENTATIVE_KEY_MISMATCH` / `VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH` | Output node of the uiModel disagrees with the CSN. The Output node's `compoundKeySequence` normally lists only the non-representative keys (by element id); that, or the full CSN sequence, is consistent |
| `VIEW_PAYLOAD` | No `definitions` found (also after unwrapping an `object` / `stdout` envelope); nothing was checked |
| `VIEW_ASSOCIATION_KEY_NULL_CONSTANT` | A union branch or projection sets a foreign key column of an association to `{"val": null}`; the association finds no match there |
| `VIEW_UI_ASSOCIATIONS_NOT_DRAWN` (info) | Graphical View associations are not drawn as boxes on the canvas; they appear as the up-right arrow badge at the Output node and in the Properties panel. Not an error |

```json
{ "space_id": "MY_SPACE", "technical_name": "SALES_H_PRODUCT" }
```

#### Strict view validation (`DSP_VIEW_VALIDATION=strict`)

| Mode | `datasphere_cli_run` `objects views create/update` | `update_object` (views) |
|---|---|---|
| `warn` (default) | Findings in `warnings[]`; the view is sent | Findings in `warnings[]` / `view_validation`; the view is saved |
| `strict` | Blocking finding → error before the CLI is spawned, nothing is sent | Blocking finding → `ok: false`, `blocked_by_validation: true`, `blocking_codes`, nothing is sent (also with `validate: false`) |
| `off` | No view checks | No view checks |

Blocking codes in strict mode (`STRICT_BLOCKING_CODES` in `src/view-validate.ts`): `VIEW_UI_CONNECTOR_OFFSET`, `VIEW_UI_CONNECTOR_STUB`, `VIEW_UI_MODEL_UNREADABLE`, `VIEW_DIMENSION_REPRESENTATIVE_KEY_MISSING`, `VIEW_DIMENSION_REPRESENTATIVE_KEY_INVALID`, `VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_MISSING`, `VIEW_DIMENSION_COMPOUND_KEY_SEQUENCE_INVALID`, `VIEW_ASSOCIATION_KEY_NULL_CONSTANT`. All other findings (`VIEW_UI_ASSOCIATIONS_NOT_DRAWN`, `VIEW_UI_REPRESENTATIVE_KEY_MISMATCH`, `VIEW_UI_COMPOUND_KEY_SEQUENCE_MISMATCH`, `VIEW_PAYLOAD`, ...) stay non-blocking warnings/info. The error lists the blocking codes with path and fix, and names `DSP_VIEW_VALIDATION=warn` as the operator override. Unknown values mean `warn`.

### `audit_model_data`
Scope `read`. Read-only **data** audit of a deployed Analytic Model or consumption view. It complements the design-time checks (`validate_view`, `validate_analytic_model`): those check the definition, this checks the numbers the deployed object returns. Run it after deploying an Analytic Model or consumption view.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id` | string | yes | – | Space of the audited object |
| `technical_name` | string | yes | – | Analytic Model or consumption view (exposed for consumption) |
| `source_name` | string | no | auto | Source view for the total reconciliation (relational consumption). Default: first fact source of the Analytic Model, or the `FROM` entity of the view (left-most entity of a join; unions have no single source) |
| `measures` | string[] (max 20) | no | auto | Default: base fact-source measures of the model (not auxiliary, not restricted/calculated; AM measure → mapped source column), or the summable measures of the view (`@AnalyticsDetails.measureType` / `@Aggregation.default: SUM`, else numeric non-key, non-foreign-key columns). Falls back to the consumption `$metadata` |
| `dimensions` | string[] (max 25) | no | auto | Default: association foreign key columns first, then key columns, then other attributes; capped by `max_dimensions` |
| `filter` | string | no | – | OData `$filter` applied to every query (target, source, counts, samples), e.g. `CALYEAR eq '2025'` |
| `max_dimensions` | integer 1–25 | no | `8` | Dimensions audited; the rest is listed in `skipped[]` |
| `tolerance` | number ≥ 0 | no | `0.01` | Absolute tolerance for total comparisons |

With several tenants the usual optional `tenant` argument is added automatically (read tool: default tenant when omitted).

| Code | Severity | Check |
|---|---|---|
| `AUDIT_SOURCE_TOTAL_MISMATCH` | error | Total of a measure in the object differs from the source by more than `tolerance`; `details` has `target`, `source`, `diff` (target − source) and `diff_pct` |
| `AUDIT_DIMENSION_FANOUT` | error / warning | The sum over the members of one dimension differs from the overall total: higher = double counting (dimension with duplicate keys, join not on the full key; error with `factor`), lower = rows not assigned to any member (warning) |
| `AUDIT_EMPTY_VS_NULL_SPLIT` | warning | A dimension has both `''` and `NULL` members (two blank rows in drilldowns; typical for unions) |
| `AUDIT_ASSOCIATION_NULL_KEYS` | warning | Rows with a `NULL` or `''` foreign key of an association (count and percentage) |
| `AUDIT_ASSOCIATION_ORPHAN_KEYS` | warning | Distinct foreign key values (or compound key tuples) without a member in the target dimension view; sample of up to 20 values |
| `AUDIT_REPEATED_MEASURE_WARNING` | warning | In a row sample (1000 rows) the same non-zero value repeats on ≥ 4 rows and on ≥ 50 % of the non-zero rows (or with a distinct-value ratio ≤ 10 %): a pre-aggregated helper value that inflates by up to that factor when summed. `±1` (counter measures) is ignored |

How it queries: Analytic Models through the analytical consumption API (aggregation via `$select`), views, sources and dimension views through the relational consumption API (`$apply` `groupby`/`aggregate`, `$count`, `$select`/`$filter`). Associations are taken from the view itself, or for an Analytic Model from its fact source. Definitions are read with the guarded CLI read. All reads use the current user's authorizations and the read safeguards.

Graceful degradation: HTTP 400 (unsupported query, e.g. `$apply` or a filter column the source does not have), 403, 404, objects not exposed for consumption, missing CSN or too many dimension members never fail the audit; each affected check is listed in `skipped[]` as `{ check, target, reason }`.

Result: `status` (`ok` | `warnings` | `errors`), `object` (`space_id`, `technical_name`, `kind`: `analytic-model` | `view` | `unknown`), `source` (`technical_name`, `auto_detected`, or `null`), `summary` (`errors`, `warnings`, `info`, `measures_checked`, `dimensions_checked`, `skipped`), `totals` (per measure `target`, `source`, `diff`, `diff_pct`), `findings[]` (`severity`, `code`, `message`, `details`), `skipped[]` and `audited` (measures, dimensions, associations actually used).

```json
{ "space_id": "SPACE_A", "technical_name": "SALES_AM" }
```

```json
{ "space_id": "SPACE_A", "technical_name": "SALES_VIEW", "source_name": "SALES_TABLE_VIEW", "dimensions": ["PRODUCT_ID", "REGION"], "filter": "CALYEAR eq '2025'", "tolerance": 0.5 }
```

---

## 5. Local tables, CSV and preview helpers

Local tables cannot be read through the consumption API, and neither the CLI nor a documented REST API writes rows into them. These helpers cover the gap without bypassing SAP.

### `validate_csv_for_local_table`
Scope `read`. Checks a CSV file against a local table definition **before** the manual Data Builder upload:

- header vs. columns, required and key columns, duplicate keys;
- types: integer, decimal precision/scale, date `YYYY-MM-DD`, timestamp, boolean, string length;
- empty cells. The SAP CSV uploader stores empty strings (also quoted `""`) as **NULL**. Affected columns are listed together with the NULL-tolerant filter `(X = '' OR X IS NULL)`.

`result.upload` describes the UI steps and alternatives.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `csv` | string | one of `csv` / `file_path` | – | CSV content, header row first |
| `file_path` | string | one of `csv` / `file_path` | – | Local CSV file (stdio only) |
| `delimiter` | single character | no | `,` | Field delimiter |
| `table_definition` | string (JSON) | no* | – | Output of `objects local-tables read` |
| `space_id`, `technical_name` | string | no* | – | Read the table definition with the CLI instead |

\* Pass `table_definition`, or `space_id` + `technical_name`.

```json
{ "space_id": "MY_SPACE", "technical_name": "Z_MCP_ORDERS", "csv": "ID,STATUS,AMOUNT\n1,OPEN,10.50\n2,,7.00" }
```

### `prepare_table_preview_view`
Scope `read`. Builds locally, without saving anything, the JSON of a SQL view that selects all columns of a local table and is exposed for consumption. Optional `<COL>__STATE` columns (`NULL` / `EMPTY` / `VALUE`) distinguish NULL from empty strings. Create the view explicitly afterwards with `datasphere_cli_run` (`objects views create`) in the same Space. Then use `count_relational_entity` / `query_relational_entity` on the view.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `view_name` | string | yes | – | Technical name of the new view (must match the write prefixes when it is created) |
| `table_definition` | string (JSON) | no* | – | Output of `objects local-tables read` |
| `space_id`, `technical_name` | string | no* | – | Read the table definition with the CLI instead |
| `null_empty_columns` | string[] (≤ 50) \| `"all-strings"` | no | – | Columns that get NULL/EMPTY/VALUE flags |
| `label` | string (≤ 120) | no | – | Business name of the view |

```json
{ "view_name": "Z_MCP_ORDERS_PREVIEW", "space_id": "MY_SPACE", "technical_name": "Z_MCP_ORDERS", "null_empty_columns": "all-strings" }
```

---

## 6. Monitoring and diagnosis

The monitoring tools use the Tasks, Replication Flow and Connections REST APIs on `DSP_API_URL` (default `DSP_TENANT_URL`). SAP requires matching scoped roles on the Space, e.g. *Data Warehouse Data Integration* (read for logs, update for control).

### Deploy status

#### `get_object_deploy_status`
Scope `read`. Design-time vs. runtime check for up to 25 objects of one type. Returns per object:

- `exists` and `status`: the repository status from `objects <type> list --select technicalName,status`. Observed values: `Deployed` and `LocalChangesToDeploy` (saved, not deployed).
- `deployed`, `needs_attention`, `changes_not_deployed`: derived from the status (`Deployed` → deployed, nothing pending; `LocalChangesToDeploy` → deployed with pending changes). Unknown values set only `needs_attention: true`.
- `modification_date`, `deployment_date` (ISO), `dates_available`, `never_deployed`: from the saved definition when `include_dates` is on. The CLI list offers only `technicalName` and `status`; SQL views and local tables have no timestamps (`dates_available: false`), graphical views may carry them in the `uiModel`. Placeholders such as `modificationDate: 0` are ignored. Dates fill `changes_not_deployed` only when the list has no status.

With read prefixes active (`DSP_ALLOW_READ_OBJECT_PREFIXES`) the list runs without `--select`, so no status is returned (`note_status`). Unsaved editor drafts are invisible to every API.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id` | string | yes | – | Space |
| `object_type` | enum (CLI object type) | yes | – | e.g. `views` |
| `technical_names` | string[] (1–25) | yes | – | Objects |
| `include_dates` | boolean | no | `true` | Read every object for its dates |

```json
{ "space_id": "MY_SPACE", "object_type": "views", "technical_names": ["Z_MCP_SALES_VIEW"] }
```

### Task logs

#### `get_task_log_history`
Scope `read`. Run history (task logs) of one object, e.g. a task chain, a view persistence or a flow. Parameters: `space_id` (required) and `object_id` (required, technical name).

#### `get_task_log`
Scope `read`. Details of one run by log ID. It does not contain replication object metrics.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id` | string | yes | – | Space |
| `log_id` | string \| integer | yes | – | Log ID |
| `detail` | `status` \| `details` \| `extended` | no | `details` | `status` only, messages + child nodes, or all message details |

#### `get_task_log_v2`
Scope `read`. Reads a run through `GET /dwaas-core/api/v2/tasks/logs/{space}/{logId}` with the extended media type (headers and messages). It does not infer record counts or UI partition metrics; missing counts are not zero. Read prefixes apply to the owning object and its child logs, and secret fields are masked. Parameters: `space_id` (required) and `log_id` (required, non-negative integer or string).

#### `get_space_runs_in_window`
Scope `read`. Overview of all runs in a Space within a time window ("what failed today?"). It lists the Space's objects (or uses `object_ids`), reads their task log histories in parallel (`DSP_PARALLEL_REQUESTS`), and returns status counts, parent task chains and the non-INFO messages of problem runs. The run user is omitted. At most 31 days and 2,000 objects.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id` | string | yes | – | Space |
| `date` | `YYYY-MM-DD` | no | today | One local day in `time_zone` (not together with `from`/`to`) |
| `from`, `to` | ISO 8601 | no | local midnight / now | Window |
| `time_zone` | IANA zone | no | `Europe/Berlin` | Zone for `date` and output times |
| `object_types` | (`replication-flows` \| `task-chains` \| `transformation-flows` \| `data-flows`)[] | no | replication-flows, task-chains | Types to enumerate |
| `object_ids` | string[] | no | – | Only these objects (skips enumeration) |
| `statuses` | string[] | no | – | Return only runs with these statuses; `status_counts` always covers all runs |
| `details` | `none` \| `problems` \| `all` | no | `problems` | Which runs get extended logs |
| `max_runs` | integer 1–1000 | no | `200` | Maximum runs returned (newest first) |
| `include_csv` | boolean | no | – | Add a semicolon-separated CSV string |

Runs reported as `RUNNING` with an end time are flagged with `RUNNING_WITH_END_TIME`.

```json
{ "space_id": "MY_SPACE", "statuses": ["FAILED"] }
```

### Replication flows

#### `list_replication_flows`
Scope `read`. Lists the replication flows of a Space. Parameter: `space_id` (required).

#### `get_replication_flow_status`
Scope `read`. Run status of one flow. Parameters: `space_id` and `technical_name` (both required). A never-run flow (the SAP status endpoint fails with HTTP 500) is reported as `status: NEVER_RUN`.

#### `get_replication_flow_run_details`
Scope `read`. Extended task messages of one run plus the **current** flow/dataset status. Current status is not a historical metric. Delta record counts are explicitly unavailable; `deltaloadCount` is never interpreted as a record count. Parameters: `space_id` and `log_id` (both required).

#### `get_replication_flow_object_messages`
Scope `read`. Diagnosis per replication object (dataset). Returns:

- `objects_needing_attention`: objects in ERROR/RETRYING/FAILED, with where to look in the Monitor and typical causes;
- messages of recent runs (WARNING/ERROR separated);
- `latest_run_v2_problem_messages`, from the v2 task log including child logs.

The Monitor's per-object "Object log" is not available through documented APIs.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id` | string | yes | – | Space |
| `technical_name` | string | yes | – | Replication flow |
| `log_id` | numeric string | no | – | Only this run |
| `max_runs` | integer 1–20 | no | `5` | Recent runs to inspect |

#### `control_replication_flow`
Scope `task-run`. Write-gated. Starts, pauses, resumes or stops a flow. `start`/`resume` first read the current definition (uncached) and are **blocked** if a delta task has `deltaCheckInterval` below `DSP_MIN_DELTA_INTERVAL_SECONDS`. If the definition cannot be read, the action is blocked as well (fail closed). `pause`/`stop` are never blocked.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `space_id` | string | yes | Space (must be in the write Spaces) |
| `technical_name` | string | yes | Flow |
| `action` | `start` \| `pause` \| `resume` \| `stop` | yes | Action |

#### `control_replication_flow_object`
Scope `task-run`. Write-gated. Pauses, resumes or restarts one replication object. `resume-object`/`restart-object` run the same delta interval preflight.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `space_id` | string | yes | Space |
| `technical_name` | string | yes | Flow |
| `object_name` | string | yes | Replication object |
| `action` | `pause-object` \| `resume-object` \| `restart-object` | yes | Action |

### Task chains and consent

The control tools need `DSP_ALLOW_WRITE=true`, the Space in `DSP_ALLOWED_WRITE_SPACES` and a name that matches the write prefixes (if set). SAP additionally requires *Data Warehouse Data Integration* (update) and authorized consent. Failed control POSTs are not retried; the error says that the action may have been executed.

#### `get_task_consent`
Scope `read`. Checks whether the logged-in user has authorized SAP to run task chains and scheduled tasks on their behalf. Returns `CONSENT_GIVEN`, `NO_CONSENT` or `CONSENT_EXPIRED`. It never grants or revokes consent. No parameters.

#### `run_task_chain`
Scope `task-run`. Starts a task chain and returns the new `logId` (follow up with `get_task_log`). It checks consent first.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `space_id` | string | yes | Space |
| `task_chain` | string | yes | Task chain |
| `input_parameters` | object (string values) | no | Only for chains with input parameters |

#### `retry_task_chain`
Scope `task-run`. Retries the last run (only if it FAILED or was CANCELED). It checks consent first. Parameters: `space_id` and `task_chain`.

#### `cancel_task_chain`
Scope `task-run`. Cancels a running chain. Parameters: `space_id` and `log_id` (string or integer).

---

## 7. Connections

Two families exist: REST (`list_connections`, `get_connection`, `validate_connection`) and CLI (`cli_*`). Credential-like fields are always masked in the output.

| Tool | Scope | Parameters | Purpose |
|---|---|---|---|
| `list_connections` | read | `space_id` | List the connections of a Space (REST) |
| `get_connection` | read | `space_id`, `connection_name` | Read one definition (SAP returns it without credentials) |
| `validate_connection` | read | `space_id`, `connection_name` | SAP's live connectivity check; changes nothing |
| `cli_list_connections` | read | `space_id`, `top` (1–500, default 100), `skip` | `spaces connections list` |
| `cli_get_connection` | read | `space_id`, `connection_name` | `spaces connections get` |
| `cli_validate_connection` | read | `space_id`, `connection_name` | `spaces connections validate` |
| `cli_create_connection` | connections | `space_id`, `type_id`, `file_path` | `spaces connections create` |
| `cli_edit_connection` | connections | `space_id`, `connection_name`, `file_path` | `spaces connections edit` |

Write rules for `cli_create_connection` / `cli_edit_connection`:

- `DSP_ALLOW_WRITE=true`, the Space in the write Spaces, and a payload name that matches the write prefixes.
- The definition, **including credentials**, is read only from `file_path`, never inline. It is snapshotted before the CLI runs and never echoed.
- For edit, a `name` in the payload must equal `connection_name`.
- Deleting connections is only possible as an extended command (`spaces connections delete`, admin, delete switch).

Supported `type_id` values: `ABAP`, `ADL`, `ATHENA`, `AZURESQL`, `BIGQUERY`, `CDI`, `CONFLUENT`, `GCS`, `GENERICJDBC`, `GENERICHTTP`, `HANA`, `HDFS`, `HDLDB`, `HDL_FILES`, `REDSHIFT`, `KAFKA`, `MSSQL`, `ODATA`, `ORACLEDB`, `S3`, `SAPBWMODELTRANSFER`, `SAPBW`, `SAPECC`, `SAPSF`, `SAPS4HANACLOUD`, `SAPS4HANAOP`, `SFTP`, `SNOWFLAKE`, `SIGNAVIO`, `ONELAKE`, `WASB`, `MYSQL`.

```json
{ "space_id": "MY_SPACE", "type_id": "ODATA", "file_path": "connections/my-odata.json" }
```

---

## 8. Spaces and folders

### `list_spaces`
Scope `read`. Lists the Spaces from the consumption catalog. Parameter: `include_details` (boolean, default `false`, returns the full Space objects).

### `get_space_info`
Scope `read`. One Space from the consumption catalog. Parameter: `space_id` (required).

### `list_folders`
Scope `read`. Lists the Data Builder / repository folders of a Space with technical name (`Folder_XXXXXXXX`), business name and full folder path (`objects folders list`). Parameter: `space_id` (required).

### `create_folder`
Scope `write`. Creates a folder, optionally nested (`objects folders create`). It is idempotent for an existing technical name and verifies the result through the list. Requires `DSP_ALLOW_WRITE=true` and the Space in the write Spaces. Folder names are exempt from object prefixes.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id` | string | yes | – | Space |
| `business_name` | string 1–60 | yes | – | Display name |
| `technical_name` | `Folder_` + 8 uppercase letters (no digits) | no | derived from `business_name` | Technical name |
| `parent_folder` | `Folder_XXXXXXXX` | no | Space root | Parent folder |

```json
{ "space_id": "MY_SPACE", "business_name": "Sales", "technical_name": "Folder_SALESABC" }
```

### `move_objects_to_folder`
Scope `write`. Moves objects or folders into a folder, or to the Space root (`objects <type> move-to-folder`). It changes only the repository folder: no save, no redeploy, no run. Write switch, write Spaces and write prefixes (for the moved objects) apply, and protected objects are refused. Prefixes and `DSP_PROTECTED_OBJECT_PREFIXES` are checked for all objects before the first CLI call (including the read-only folder/type lookups); folder technical names in `objects` are exempt from the prefix check. Returns per-object results; `isError` is set if any move failed.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `space_id` | string | yes | – | Space |
| `folder` | `Folder_XXXXXXXX` | no | Space root | Target folder |
| `objects` | `{technical_name, type?}[]` (1–100) | yes | – | Objects. `type` is detected by listing when omitted |

Movable types: `remote-tables`, `local-tables`, `er-models`, `views`, `task-chains`, `data-flows`, `replication-flows`, `transformation-flows`, `business-entities`, `ontologies`, `folders`. Analytic models, fact models and other types have no CLI move; see [known-limitations.md](known-limitations.md#folders).

```json
{ "space_id": "MY_SPACE", "folder": "Folder_SALESABC", "objects": [{ "technical_name": "Z_MCP_SALES_VIEW", "type": "views" }] }
```

---

## 9. Tenant administration

These tools return tenant-wide or personal data and need the `admin` scope over HTTP. SAP additionally requires the matching global roles.

| Tool | Parameters | Purpose |
|---|---|---|
| `list_certificates` | – | TLS server certificates uploaded to the tenant (needs e.g. DW Administrator) |
| `list_users` | `filter` (SCIM syntax), `start_index` (≥ 1), `count` (1–500, default 50), `sort_by`, `sort_order` (`ascending` \| `descending`) | Tenant users and roles via SCIM 2.0 (personal data) |
| `get_user` | `user_id` (SCIM ID from `list_users`) | One user via SCIM 2.0 |

```json
{ "filter": "emails.value co \"@example.com\"", "count": 20 }
```

The extended CLI commands (`users`, `global-roles`, `scoped-roles`, `dbusers`, Space lifecycle, `marketplace`, `tasks`, `job-status`, `workload`, …) are available through `datasphere_cli_run` when `DSP_ALLOW_EXTENDED_CLI=true`. See [section 3](#datasphere_cli_run).
