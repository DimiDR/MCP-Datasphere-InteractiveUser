# Changelog

All notable changes to the SAP Datasphere Interactive Usage MCP are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Entries before 1.4.0 were reconstructed from the Git history.
The package version stayed at 1.3.0 during that period, so those entries are grouped by date.

## [Unreleased]

### Added
- **OAuth Authorization Server facade with Dynamic Client Registration** (`DSP_OAUTH_FACADE=true`, default off): HTTP MCP clients that only know the MCP URL can discover this server, register via RFC 7591, and complete authorization_code + PKCE. The facade proxies IAS or XSUAA, stores short-lived opaque authorization codes in process memory, and returns the upstream token. XSUAA VCAP bindings auto-derive OIDC issuer, JWKS URI and scope prefix.
- **`audit_model_data`** (scope `read`, 63 tools): read-only data audit of a deployed Analytic Model or consumption
  view. Reconciles measure totals with the source view (`AUDIT_SOURCE_TOTAL_MISMATCH`, diff and %), checks dimension
  fan-out / double counting (`AUDIT_DIMENSION_FANOUT`), `''` vs `NULL` members (`AUDIT_EMPTY_VS_NULL_SPLIT`),
  association foreign keys that are empty or missing in the dimension master data (`AUDIT_ASSOCIATION_NULL_KEYS`,
  `AUDIT_ASSOCIATION_ORPHAN_KEYS`) and repeated pre-aggregated helper values (`AUDIT_REPEATED_MEASURE_WARNING`).
  Source, measures and dimensions are auto-detected from the definition; `filter`, `max_dimensions` (default 8,
  1–25) and `tolerance` (default 0.01). HTTP 400/403/404 and missing metadata degrade into `skipped[]`. The tenant
  access is behind an injectable `AuditAdapter` (`src/model-audit.ts`, real adapter in `src/model-audit-adapter.ts`).
- **MCP server instructions** (`SERVER_INSTRUCTIONS`): every client receives the validate → deploy → audit workflow on
  `initialize`; `datasphere_cli_run`, `update_object`, `validate_view`, `validate_analytic_model` and
  `audit_model_data` carry matching `WORKFLOW:` hints.
- **`DSP_VIEW_VALIDATION=strict`**: blocks `objects views create/update` (before the CLI is spawned) and
  `update_object` for views (before the write, also with `validate: false`) when a definite view/layout bug is found
  (`STRICT_BLOCKING_CODES`: connector offset/stub, unreadable uiModel, missing/invalid representative key or compound
  key sequence, NULL association keys). UI mismatch warnings and info never block. Shared helpers
  `viewValidationMode`, `strictBlockingFindings` and `formatStrictBlockError` in `src/view-validate.ts`.

### Changed
- `update_object` now honours `DSP_VIEW_VALIDATION=off` for views (previously the view checks always ran unless
  `validate: false`).
- **`validate_view`** (scope `read`, 62 tools): local design-time check of a view payload or a saved view. Warnings
  only, never blocks. Checks Graphical View `uiModel` connector lines that start away from the source node or are
  stubs (`VIEW_UI_CONNECTOR_OFFSET`, `VIEW_UI_CONNECTOR_STUB`; operator symbols are ~48 px wide, not 160), compound-key
  dimensions without `@ObjectModel.representativeKey` / `@DataWarehouse.compoundKeySequence` or inconsistent with the
  uiModel Output node (`VIEW_DIMENSION_*`, `VIEW_UI_*_MISMATCH`), and association foreign key columns set to
  `{"val": null}` in a union branch or projection (`VIEW_ASSOCIATION_KEY_NULL_CONSTANT`). Info: Graphical View
  associations are shown as a badge at the Output node, not as boxes on the canvas. The uiModel Output node stores
  `representativeKey` separately and `compoundKeySequence` as only the non-representative keys keyed by element id;
  this shape (and a full sequence) counts as consistent. A payload wrapped in an MCP read envelope (`object`) or a
  CLI result envelope (`stdout` with JSON) is unwrapped (info `VIEW_PAYLOAD_UNWRAPPED`).
- The view checks also run as warnings on `objects views create/update` through `datasphere_cli_run`
  (`DSP_VIEW_VALIDATION=warn|off`, default `warn`) and in `update_object` for views (`view_validation`).
- **`validate_analytic_model`** (with sources): `AM_ASSOCIATION_NAME_MISMATCH` when `associationSteps` names an
  association that does not exist on the fact view but a differently named one on the same column/target does (names
  are not `"_" + <FK column>`), `AM_FACT_ASSOCIATION_UNUSED` for dimension/time associations of the fact view the model
  does not use, and `AM_DIMENSION_TEXT_NOT_LINKED` for text associations that are not linked on the (representative)
  key. All three are warnings.

### Documentation
- `tool-reference.md` (`audit_model_data`, strict view validation, server instructions), `getting-started.md`,
  `README.md`, `cli-knowledge/logic/workflows.md` (quality loop) and E.2.3b (strict mode).
- `cli-knowledge` E.2.3b (dimension keys, NULL foreign keys, association badge, uiModel connector geometry), E.3.1
  (exact association names) and `validated-findings.md`.

### Documentation
- `docs/` restructured into product documentation: `README.md` (index), `getting-started.md`,
  `tool-reference.md`, `architecture.md`, `multi-user-operations.md`, `known-limitations.md`,
  `troubleshooting.md` and `development.md`. The former ad-hoc notes (CLI bridge, counts, create-then-query,
  Cursor setup, interactive login, knowledge base map, object preparation, folder analysis, multi-user plan
  and operations guide, limitation status) were merged into these guides and removed. No code changes.

## [2.3.1] - 2026-12-13

Fixes from the live test of the 2.3.0 features against a sandbox tenant (CLI 2026.22). 61 tools.

### Fixed
- **`get_object_deploy_status` / `update_object`: real status values.** The CLI list returns `Deployed` and
  `LocalChangesToDeploy` (saved, not deployed; e.g. after `--no-deploy`), not "Changes to Deploy". `deployed`,
  `needs_attention` and `changes_not_deployed` are now derived from the status (unknown values: only
  `needs_attention`). `update_object` additionally reports the repository status in `before`/`after` (one list query
  before and one after the save).
- **No more bogus timestamps.** The CLI list only knows the fields `technicalName` and `status`; the read export of
  SQL views and local tables contains no modification/deployment dates. New field `dates_available`. Placeholders
  `modificationDate: 0` in the `uiModel` were previously treated as a date (`Date.parse("0")` = year 2000, resulting in
  `changes_not_deployed: false`); they are now ignored, and epoch values are returned as ISO timestamps.
- **`validate_analytic_model`: no false positives for models built in the Data Builder.** The association of an
  analytic model refers to model elements; duplicated attributes (e.g. `<key>_<dimension>`, `duplicated: true`) point
  to the fact column via `attributeMapping`. These names are now resolved instead of reporting
  `AM_ASSOCIATION_COLUMN_MISSING` / `AM_COMPOUND_KEY_MAPPING_ATTRIBUTE_MISSING`.
- **`move_objects_to_folder`** checks the write prefixes and `DSP_PROTECTED_OBJECT_PREFIXES` for all objects before the
  first CLI call (previously folder/type lookups ran first; nothing was written then either).
- CLI failure hints: the notice "installation is outdated … to update" triggered the `update` hint on a failed `read`.
  Command-specific hints now check the CLI command and ignore the outdated notice.

### Confirmed live (no change needed)
- `update_object`: rejected without `confirm_overwrite` or with `confirm_overwrite: false`; an update with `folder` keeps
  the folder; an update without `_meta` leaves the folder assignment unchanged; `upsert: true` creates new views
  including the folder.
- `prepare_table_preview_view`: the generated view deploys and is readable through the consumption API.
- `create` with a `folderAssignment` to a non-existent folder is saved by SAP without an error; the folder is `null`
  afterwards. Folder technical names: `Folder_` + 8 uppercase letters (no digits).
- Tests: 177.

## [2.3.0] - 2026-12-13

Updating existing objects (`update`), Analytic Model validation before deployment, and diagnostic tools.
Closes or improves items of a field test of 24 MCP limitations (status: [known-limitations.md](known-limitations.md)). 61 tools.

### Fixed
- **`update` for all object types** (views, local tables, analytic models, replication flows, task chains, …; #2, #23):
  `objects <type> update` now accepts and requires `--technical-name`. The CLI calls `PUT …/{technicalName}`
  (a required path parameter in the discovery document). Previously the safeguard rejected the option
  (`unsupported option --technical-name`), and without it the CLI prompted interactively. A missing option is now
  rejected immediately with a clear message.
- Safeguards for `update`: the payload must contain exactly the object `--technical-name` in its root (`definitions`,
  `replicationflows`, …), so nothing can be overwritten under a wrong name. The payload is always checked and passed to
  the CLI as a snapshot. Write switch, write Spaces and write prefixes apply unchanged; deletion stays locked.
- `create` with `--technical-name`, and a failed `create` on an existing object, now point to `update` / `update_object` (#3).

### Added
- **`update_object`** (scope `write`; #2, #3, #23): changes an existing object non-interactively. It requires
  `confirm_overwrite: true` and checks that the object exists (otherwise an error, or `create` with `upsert: true`)
  and that the payload defines the same name. Options: `no_deploy`, and `folder`, which sets
  `_meta.dependencies.folderAssignment`; the read-back reports whether SAP kept it (#8). Analytic models are validated
  first; errors block the save unless `allow_validation_errors`. The result includes the before/after modification and
  deployment dates.
- **`validate_analytic_model`** (scope `read`; #11, #12, #21): local design-time check of the `cli-knowledge` rules
  E.2.2 and E.3.0–E.3.2, optionally against the fact/dimension sources read via the CLI. It checks:
  - a mapping attribute per dimension (`usedForDimensionSourceKey`, "no mapping attribute found for dimension") and FK texts/annotations;
  - a representative key for compound keys; every dimension key mapped in the association `on` condition and exposed as an attribute;
  - join types;
  - generated time dimensions (`SAP.TIME.VIEW_DIMENSION_DAY` needs a `cds.Date` column; CALWEEK/CALMONTH are DAY attributes);
  - measures exist and are measures in the fact source; no column mapped twice;
  - hierarchy levels and variables.
  It lists auxiliary measures (#19). Findings carry a path and a concrete fix.
- **Automatic analytic model check** in `datasphere_cli_run` for `objects analytic-models create/update`
  (`DSP_AM_VALIDATION=warn|block|off`, default `warn`: findings in `warnings[]`).
- **`DSP_PROTECTED_OBJECT_PREFIXES`** (`tenants.json`: `policy.protectedObjectPrefixes`): objects with these prefixes are
  never created, updated, deleted or moved. Checked for `--technical-name` and every name in the payload, including
  replication flow target tables. Protects e.g. analytic models fixed by hand in the Data Builder (#21).
- **Replication flows, target tables with `metadata.isNew: true`** (#1): warning before the save. After a successful
  `create`/`update`, the MCP checks via `objects local-tables list` whether the targets exist
  (`post_checks.replication_targets`; missing tables are reported as a warning with a remedy).
- **`read_object`** (scope `read`, #10): compact read without `editorSettings` (uiModel, 0.3–1.5 MB). Further sections can
  be omitted, and oversized results fall back to a structural summary. Includes modification/deployment dates.
- **`get_object_deploy_status`** (scope `read`, #22): repository status (`--select technicalName,status`) plus
  `modificationDate`/`deploymentDate` and `changes_not_deployed` for up to 25 objects.
- **`validate_csv_for_local_table`** (scope `read`; #18, #20): CSV pre-check against the table definition. It checks
  header, required/key columns, duplicate keys, types (including decimal precision/scale, date `YYYY-MM-DD`, string
  length) and empty values. The CSV upload stores empty strings (also `""`) as **NULL**; affected columns are reported
  with the NULL-tolerant filter `(X = '' OR X IS NULL)`. The MCP cannot upload rows: neither the CLI (discovery
  2026.10/2026.24) nor a documented REST API writes local table content. The result names the UI steps and alternatives.
- **`prepare_table_preview_view`** (scope `read`; #7, #17, #24): builds locally the JSON payload of a SQL view over a
  local table that is exposed for consumption, optionally with `<COLUMN>__STATE` (NULL/EMPTY/VALUE). Creating it remains
  an explicit `create`.
- `get_replication_flow_object_messages` (#4): `objects_needing_attention` (objects in ERROR/RETRYING/FAILED, with where to
  look in the Monitor and typical causes) and `latest_run_v2_problem_messages` from the v2 task log, including child
  logs. The Monitor's object log remains unavailable through documented APIs.
- `move_objects_to_folder` / `move-to-folder` for types without a CLI move (analytic models, fact models): clear guidance
  (`folderAssignment` in the create payload, or `update_object` with `folder`) instead of "not found" (#8).
- Tests: `scripts/object-update.test.mjs` (policy, protected prefixes, end-to-end against a fake CLI without a tenant),
  `scripts/am-validate.test.mjs`, `scripts/object-tools.test.mjs`. 170 tests.

### Changed
- Tests that authorized `update` without `--technical-name` were adjusted, because the real CLI cannot run that
  non-interactively. Documentation and `.env.example` updated.

### Deliberately not implemented (SAP-side)
- Writing rows into local tables (#18); listing source objects/columns of a connection (#5, #14); the Monitor's object
  log (#4); the "Initial Only" load type enum without a verified template (#6); CDS views without keys (#13); HTTP 403
  on unshared views of other Spaces (#15); auxiliary measures in `$metadata` (#19); unsaved editor drafts (#22).
- A generator for graphical view `uiModel`, including unions (#9, #16): feasible in the MCP, but not part of this release.

## [2.2.1] - 2026-12-12

Fix: no more 90-second hang when a CLI command lacks a required option. 55 tools.

### Fixed
- When a CLI command lacked a required option (e.g. `tasks logs list` without `--objectname`), the SAP CLI prompted on
  stdin (`? Provide a value for option --objectname`) and hung until the timeout (90 s).

### Added
- **Static required option check** (`requiredOptions` / `requiredAnyOf` in `src/cli-extended.ts`). 112 of the 123
  extended commands have required options, derived from the required path/query parameters and required bodies of
  discovery 2026.24: 103 with `requiredOptions`, 48 with the either/or group `--file-path` or `--input`. A missing value is
  rejected before the CLI starts: `Missing required option(s) for 'tasks logs list': --objectname`. `-y` and
  `--opt=value` count as given; valid calls are not rejected.
- **Runtime protection** (`src/cli.ts`): the CLI runs with stdin closed (`stdio: ignore`) and is stopped as soon as it
  prints an interactive prompt (`? Provide a value for option …`, `? … »`). The result is `ok: false` with a clear error
  and the field `interactive_prompt` (including the requested option) instead of a timeout. Timer and kill handle are
  cleaned up, and the temporary directory is removed as before.
- Tests: required options for all extended commands (missing → rejected, either/or groups, `-y`, `--opt=value`), prompt
  detection and mock child processes (abort in under 3 s instead of a timeout, stdin = EOF, timeout still effective).

## [2.2.0] - 2026-12-11

All commands of CLI discovery 2026.24 via `datasphere_cli_run`, locked behind an `.env` switch. 55 tools.

### Added
- **`DSP_ALLOW_EXTENDED_CLI`** (default `false`; `tenants.json`: `policy.allowExtendedCli`) unlocks the 123 previously
  blocked CLI commands: `users`, `global-roles`, `scoped-roles`, `dbusers`, `spaces create/save/delete/users`,
  `spaces connections delete`, `marketplace` (58 commands), `catalog data-products`, `configuration`, `tasks`
  (chains, replication-flows, logs, consent), `job-status`, `workload` and `objects packages export`. Coverage is now
  246 of 246 discovery commands (previously 123).
- Options per command taken exactly from the CLI help (discovery 2026.24, `src/cli-extended.ts`). `dbusers` and connection
  payloads only via `--file-path`. Delete commands get `--force` when the command offers it.
- Audit event `extended_cli_command` for every executed extended command.
- Tests: `scripts/cli-extended.test.mjs` (all 123 commands locked/unlocked, read/write/delete, Spaces, auth lock, HTTP
  role `admin`, `tenants.json`, audit).

### Changed
- Writing extended commands additionally need `DSP_ALLOW_WRITE=true`; deleting ones (`delete`, `remove`, `revoke`,
  `mass-delete`, `uninstall`, `leave`) need `DSP_ALLOW_DELETE=true`. Commands with a Space need it in
  `DSP_ALLOWED_WRITE_SPACES`. In HTTP mode all extended commands require the `admin` scope (plus `write`/`delete`).
- `login`, `logout`, `config` (cache/host/secrets/passcode-url) and `help` stay permanently blocked, also with
  `DSP_ALLOW_EXTENDED_CLI=true`, because the MCP manages CLI authentication itself.

## [2.1.0] - 2026-12-11

Fixes for audit findings on the CLI wrapper, the allowlist and OData. 55 tools.

### Added
- **New tool `get_relational_metadata`**: columns (name, type, nullable, max length/precision/scale), keys and input
  parameters (name, type, default, mandatory) of a relational consumption entity from `$metadata`. Scope `read`, same read
  safeguards (prefixes, `DSP_ALLOW_READ`) as `query_relational_entity`.
- `query_relational_entity`: optional `parameters` (typed, URL-encoded, path `Entity(P=...)/Set`), `apply` (`$apply`) and
  `next_link` (paging via `@odata.nextLink`); `entity_name` is optional with `next_link`.
- `query_analytical_model`: optional `next_link`.
- `datasphere_cli_run`: object types `logical-tables` and `packages` (same policy as the other types) and
  `--delete-anyway` (discovery: `deleteAnyway`) for `delete`, effective only with `DSP_ALLOW_DELETE=true`.
- CLI discovery on Linux/macOS: `datasphere` on `PATH` (symlinks resolved to `terminal.js`), `$NPM_CONFIG_PREFIX`,
  `/usr/local/lib/node_modules`, `/usr/lib/node_modules`, `/opt/homebrew/lib/node_modules`,
  `~/.npm-global/lib/node_modules`, `npm root -g`.

### Changed
- **Breaking (output format):** OData queries return the rows only once, in `rows`, plus `count`, `next_link` (absolute)
  and `context`. The full copy `raw` was removed.
- Analytical and relational parameters are typed from `$metadata` (SAP KBA 3435969): `Edm.String` and unknown types as
  `'...'` (single quotes doubled); numbers, `Edm.Boolean`, `Edm.Date`, `Edm.DateTimeOffset`, `Edm.TimeOfDay` and
  `Edm.Guid` unquoted and validated. Parameter names and values are URL-encoded. Parameter values may now also be numbers
  and booleans.
- The parameterized entity set is found via the `...Parameters` type instead of taking the first entity set.
- `search_catalog` reads the catalog page by page (`$skip`/`@odata.nextLink`) up to 10 pages / 5,000 assets and reports
  `truncated: true` when the limit is reached (previously only the first 500 assets).
- Description of `query_analytical_model.apply`: `$apply` may not be supported for analytic models (SAP KBA 3746273
  documents it for the relational API); aggregate via `$select` (dimensions + measures) instead.
- The description of `datasphere_cli_run` lists all approved commands, including `spaces connections list/get/validate/create/edit`.
- After CLI writes, only the cache of the affected tenant (all users of that tenant) is cleared over HTTP or with several
  tenants, instead of the whole cache. Single-tenant stdio still clears everything.

### Security / Safeguards
- `next_link` (relational, analytical) and `@odata.nextLink` in the catalog are validated strictly (SSRF protection):
  same origin (protocol, host, port) as the tenant URL of the request, no user info, no fragment, path below the
  consumption path of the same Space/asset. Relative links are resolved first. Other query options together with
  `next_link` are rejected.
- Typed parameter values are validated so that they cannot leave their path segment (e.g. `1)/Other`).

### Fixed
- `redact()` in the CLI wrapper: an escaping error (`[^"'\s]` meant "not backslash and not s") left tokens visible from
  the letter `s` onwards, and JSON forms such as `"refresh_token":"..."` were not masked at all. Now covers `key=value`,
  `key: value`, `"key":"value"`, `'key':'value'` (access_token, refresh_token, id_token, client_secret, password;
  case-insensitive), `Bearer`/`Basic` credentials and JWTs.
- Cache: a running fetch could repopulate an area that had just been cleared by a prefix invalidation (logout, tenant
  invalidation).

## [2.0.0] - 2026-12-11

Multi-user and multi-tenant server (phases 0, 1, 2, 3 and 5 of the multi-user redesign; SAML bearer and a REST
replacement for the CLI were deferred). Design decisions: [architecture.md](architecture.md#design-decisions).
Local stdio use keeps working unchanged with the existing `.env`.

### Added
- **Request context** (`src/context.ts`, AsyncLocalStorage): tenant, principal, effective policy and request id per call;
  no module-global token/policy state any more. Tool registration moved to a `createMcpServer()` factory (`src/tools.ts`).
- **Multiple tenants** (`tenants.json` / `DSP_TENANTS_FILE` / `DSP_TENANTS_JSON`, `src/tenant-registry.ts`): per-tenant
  policy ceiling, token file, CLI home and identity mode; secrets only as references (`env:`, `file:`, `vcap:`).
  New tool `list_tenants`; optional `tenant` argument in stdio, mandatory for state-changing tools when several tenants exist.
- **HTTP transport** (`DSP_TRANSPORT=http-streamable`, `src/http-server.ts`): stateless Streamable HTTP with Express 5 and
  Helmet; routes `/mcp`, `/t/<tenant>/mcp`, optional read-only `/multi/mcp`, `/health`, RFC 9728 metadata.
- **Client authentication** (`src/auth/`): IAS/OIDC via `jose` (issuer, audience, signature, expiry mandatory; group → profile
  mapping), API keys for automation; HTTP refuses to start without authentication.
- **Roles and tool matrix** (`src/tool-policy.ts`): profiles `viewer`, `operator`, `developer`, `admin`; scopes `read`,
  `write`, `delete`, `connections`, `task-run`, `admin`; every tool has a matrix entry (enforced by a test).
- **Per-user Datasphere identity** (`src/oauth-code.ts`, `src/token-vault.ts`): personal single-use connect link from
  `login_interactive`, server-side Authorization Code with PKCE and encrypted state, identity binding (Datasphere user must
  match the MCP user), AES-256-GCM token vault with key rotation, error code `RECONNECT_REQUIRED`.
- **Audit** (`src/audit.ts`): structured events with request id, user and tenant, central redaction; sinks stderr/file.
- **Rate limits** (`src/rate-limit.ts`): per user on MCP routes, per IP on `/connect` and `/callback`.
- **Operations**: `Dockerfile` (node:22-alpine, tini, non-root, healthcheck), `mta.yaml` (IAS application, user-provided
  secrets service, one instance), `manifest.yml`, `xs-security.json`, GitHub Actions CI, operations guide (now [multi-user-operations.md](multi-user-operations.md)).

### Changed
- **Breaking:** Node.js ≥ 22; `@modelcontextprotocol/sdk` ^1.32.2; new dependencies `express`, `jose`, `helmet`.
- **Breaking (library use):** `cacheKey(scope, parts)` requires a tenant/principal scope; `src/index.ts` is only the entry point.
- Cache keys are partitioned by tenant and principal (no cross-user leaks of Data-Access-Control-filtered results).
- Token refresh is single-flight per tenant/principal slot instead of per process.
- The CLI secrets file contains only `tenantUrl` and `access_token` by default (`DSP_CLI_SECRETS_MODE=full` restores the
  old content in stdio); the access token is refreshed up front for the command's timeout. Per-call directories are removed
  in `finally`; stale `dsp-mcp-cli-*` directories are swept at startup.
- CLI spawns use a fair queue (per user, per tenant, global).
- `create_folder` / `move_objects_to_folder` check the write safeguard before reading the tenant.

### Security / Safeguards
- A shared Datasphere identity is always read-only over HTTP; the aggregated route is read-only.
- Over HTTP, `login_interactive` never opens a browser, `logout` never removes a shared token, and server file paths
  (`working_directory`, `--file-path`) are disabled unless confined to `DSP_HTTP_WORKSPACE`.
- `Origin` validation on MCP routes (DNS rebinding), body size limit, inline secrets in `tenants.json` rejected.

### Fixed
- A memory-only token (`DSP_TOKEN_FILE=none`) is no longer dropped when it expires, so its refresh token is used.

## [1.6.0] - 2026-12-11

### Added
- **Connections via CLI** (`src/connections.ts`): `cli_list_connections`, `cli_get_connection`, `cli_validate_connection`
  (read-only) and `cli_create_connection`, `cli_edit_connection` (write). They use the official CLI commands
  `spaces connections list|get|validate|create|edit`. The REST tools `list_connections`, `get_connection` and
  `validate_connection` stay unchanged.
- **Consent check** (`get_task_consent`, `GET /dwaas-core/api/v1/tasks/consent`): read-only status
  `CONSENT_GIVEN` / `NO_CONSENT` / `CONSENT_EXPIRED` with a hint to authorize in the profile settings.
  `run_task_chain` and `retry_task_chain` check it first and refuse before the POST when consent is missing or expired.
  The MCP never grants consent.
- **Replication flow object messages** (`get_replication_flow_object_messages`): per-dataset status from the
  status endpoint plus messages of recent runs (extended task log), with WARNING/ERROR separated; optional `log_id`.

### Security / Safeguards
- `spaces connections create|edit` accept only `--file-path`, never `--input`, so credentials do not appear on the
  command line. The payload is snapshotted, checked as JSON object, checked against write prefixes, and for edit its
  `name` must equal `--name`. Deleting connections is not approved. CLI outputs are masked for credential-like fields.

### Fixed
- **Replication flow status HTTP 500 for never-run flows**: when the status endpoint fails with
  `REPLICATIONFLOW_FETCH_STATUS_FAILED` / `Cannot read properties of undefined (reading '0')`, the flow exists and it
  has no task log, `get_replication_flow_status` returns `status: NEVER_RUN` instead of the error. Other 500s stay errors.

### Known limitation
- Analytic models and fact models: the tenant discovery (2026.24) has no `move-to-folder` for them. Alternatives
  that were analyzed: a newer CLI (none available), `update` with a changed `folderAssignment` (not verified at the
  time; later offered by `update_object` with read-back), and the folder-only `move-to-folder` endpoint. The Data
  Builder UI remains the fallback. See [known-limitations.md](known-limitations.md#folders).

## [1.5.0] - 2026-12-10

### Added
- **Folder tools** (`src/folders.ts`): `list_folders`, `create_folder` (also nested via `parent_folder`)
  and `move_objects_to_folder` (into a folder or back to the Space root). They use the official CLI
  commands `objects folders list/create` and `objects <type> move-to-folder` from the tenant discovery
  document 2026.24. The globally installed CLI did not show `objects folders` because its global cache held an older
  discovery document; the MCP's private CLI home has the current one. A live test moved local tables, a replication
  flow, a transformation flow, a task chain and views into a new folder: all objects stayed `Deployed`, only
  `_meta.dependencies.folderAssignment` changed, and no run or redeploy was triggered.
- `datasphere_cli_run` accepts `objects <type> move-to-folder --space --technical-name [--folder]` as a
  write operation and the object type `folders`.

### Security / Safeguards
- Folder creates are checked for the SAP shape (`Folder_` + 8 uppercase letters, `_kind sap.repo.folder`,
  name 1-60 characters, valid parent). Moves are writes: `DSP_ALLOW_WRITE`, `DSP_ALLOWED_WRITE_SPACES`
  and write prefixes for the moved object apply. Folder names are exempt from object prefixes.

### Fixed
- CLI notice lines such as "Your local CLI installation is outdated" before the JSON output broke JSON
  parsing (e.g. `list_table_names`). They are now removed from `stdout` and returned in `cli_notices`.

## [1.4.1] - 2026-12-09

### Fixed
- **Replication flow control returned 404.** `control_replication_flow` and `control_replication_flow_object`
  called `/api/v1/datasphere/spaces/.../replication-flows/...`. They now use the discovery path
  `/dwaas-core/api/v1/spaces/.../replication-flows/...` on `DSP_TENANT_URL`, like status and list.
- **CLI 401 / “Failed to initialize the local CLI cache” caused by a stale global login.** The CLI reads
  secrets from `~/.@sap/datasphere-cli/.cache/secrets.json` before `--secrets-file`, so an old
  `datasphere login` (other OAuth client, expired refresh token) overrode the MCP token. The runner now
  starts the CLI with a private cache home (`DSP_CLI_HOME`, default `~/.dsp-mcp-datasphere/cli-home/<id>`)
  and removes the cached `secrets.json` there before every call. `DSP_CLI_HOME=global` keeps the old behavior.

### Added
- Failed CLI runs return `warnings` hints for 401 and for an outdated CLI that rejects commands as unknown.

## [1.4.0] - 2026-12-05

### Security / Safeguards
- **Replication flow delta interval guard** (`src/replication-guard.ts`). A `deltaCheckInterval` of `0`
  means continuous replication: the flow keeps extracting from the source system (e.g. S/4HANA) without pause.
  - `objects replication-flows create/update` is rejected when a delta task has an interval below
    `DSP_MIN_DELTA_INTERVAL_SECONDS` (default `3600`), a non-numeric value, no interval at all, or a
    `deltaLoadTrigger` other than `ON_DELTA_INTERVAL`. Nested intervals in task/flow settings are checked too.
    Applies independently of `DSP_ALLOW_WRITE_OBJECT_PREFIXES`.
  - `control_replication_flow` `start`/`resume` and `control_replication_flow_object`
    `resume-object`/`restart-object` read the current definition (uncached) first and are blocked by the same
    rule; an unreadable definition blocks the action (fail closed).
  - `pause`, `stop` and `pause-object` are never blocked.
  - `prepare_object_copy` reports violations as `DELTA INTERVAL` warnings.
  - `DSP_MIN_DELTA_INTERVAL_SECONDS=0` disables the guard; malformed values stop startup.

### Robustness
- All REST/OData requests now have a per-attempt timeout (`DSP_HTTP_TIMEOUT_SECONDS`, default 120 s);
  previously a hanging tenant could block a tool call indefinitely.
- GET/HEAD requests are retried on connection errors and HTTP 429/502/503/504 with exponential backoff,
  honoring `Retry-After` (`DSP_HTTP_RETRIES`, default 2). POST control actions and timeouts are never retried;
  a failed control POST reports that the action may have been executed.
- OAuth token refresh is single-flight: parallel tool calls share one refresh instead of rotating refresh tokens
  concurrently. Token endpoint calls have a 30 s timeout.
- Parallel `datasphere` CLI processes are limited (`DSP_CLI_CONCURRENCY`, default 4).
- Caches are size-bounded, and a fetch started before `clear_cache` or a mutation can no longer repopulate the cache
  with stale data.

### Performance
- Successful read-only CLI results (`objects list/read`, `spaces list/read`) are cached
  (`DSP_CLI_CACHE_ENABLED`, `DSP_CLI_CACHE_TTL_MS`, default 5 min). Every create/update/delete through the MCP and
  `clear_cache` clear the cache; safety preflights bypass it.
- `list_table_names` enumerates Spaces in parallel; `next_skip` pages are served from the CLI cache instead of
  re-running every CLI listing.
- `get_space_runs_in_window` uses 12 parallel requests by default (`DSP_PARALLEL_REQUESTS`, 1-32; was 6).
- `search_api_discovery` caches the tenant discovery document with the metadata TTL.
- `datasphere_cli_status` caches the CLI version instead of spawning `--version` on every call.
- Tool results are returned as compact JSON (about 30-40 % fewer characters/tokens).
- HTTP keep-alive pool increased to 32 connections.

### Changed
- `count_relational_entity` uses the shared HTTP timeout handling (`timeout_seconds` still applies).
- Documentation: README sections for the delta interval guard and performance settings, `.env.example`,
  `cli-knowledge/csn-structure/F-replication-flow-definition-format.md`.

### Tests
- New `scripts/replication-guard.test.mjs` (guard rules, configuration, create/update without prefixes, HTTP retry
  and timeout behavior, semaphore limit).

## 2026-12-05 - Token file
### Added
- `DSP_TOKEN_FILE` for configurable token persistence (absolute per-process path for shared multi-user installs;
  `none` keeps tokens in memory only).

## 2026-11-24 - CLI output
### Changed
- CLI output cap raised to 2,000,000 characters.

## 2026-11-13 - Replication flow structures
### Added
- `prepare_object_copy`: deterministic local preparation of local-table and replication-flow copies/updates
  (path-scoped replacements, collision checks, folder actions). See [architecture.md](architecture.md#deterministic-object-copies-prepare_object_copy).
  At that time the tenant discovery (CLI 2026.22.0) offered no folder commands, so folder assignment was only
  prepared in JSON and marked `not_verified`.
- Replication flow CLI definition format documentation and write-prefix checks for nested replication targets.

## 2026-11-10 - Table inventory
### Added
- `list_table_names`: complete design-time inventory of local and remote tables across Spaces via the guarded CLI.
- CLI cache diagnostics in `datasphere_cli_status` and one guarded `config cache init` retry.

## 2026-11-05 - Counts
### Added
- `count_relational_entity`: fresh server-side `$count` without downloading rows. See [architecture.md](architecture.md#counts-and-metrics-semantics).
- `get_replication_flow_run_details` and `get_task_log_v2`. A live test of `/dwaas-core/api/v2/tasks/logs/{space}/{logId}`
  returned only the JSON string `"COMPLETED"` with `Accept: application/json`, and full task logs (headers, messages)
  with `application/vnd.sap.datasphere.task.log.details.extended+json`, but no partition IDs or record counts. The tool
  uses the extended format; UI replication metrics remain unavailable.

## 2026-11-03 - Monitoring
### Added
- Monitoring REST tools: task logs, replication flow list/status, connections, certificates, SCIM users.
- Task chain and replication flow control tools (write-gated).
- `get_space_runs_in_window`: space-wide run overview with status counts, problem messages and CSV export;
  `RUNNING_WITH_END_TIME` status flag.
- `search_api_discovery`.
- Import of existing tokens via `DSP_ACCESS_TOKEN` / `DSP_REFRESH_TOKEN`.

## 2026-10-04 - Safeguards
### Added
- Configurable operation, Space and object prefix safeguards (`DSP_ALLOW_READ/WRITE/DELETE`,
  `DSP_ALLOWED_WRITE_SPACES`).
- Separate `DSP_ALLOW_READ_OBJECT_PREFIXES` and `DSP_ALLOW_WRITE_OBJECT_PREFIXES` (replacing
  `DSP_ALLOWED_OBJECT_PREFIXES`).

## [1.3.0] - 2026-09-04
### Added
- CLI bridge tools `datasphere_cli_status` and `datasphere_cli_run` using the MCP's Interactive Usage token.
- `cli-knowledge/` for create-then-query workflows.
- Warning for graphical views without `editorSettings.uiModel`.
- MIT License.

## [1.2.2] - 2026-09-04
### Added
- Initial release: OAuth Authorization Code login (Interactive Usage), consumption catalog, analytical and
  relational OData queries, metadata parsing, in-memory TTL caches.
