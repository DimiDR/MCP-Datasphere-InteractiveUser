# Troubleshooting and diagnosis

This page lists common symptoms, their causes and fixes. It starts with general diagnosis, then covers login, the CLI, queries, deploy status, CSV uploads and monitoring.

- [First diagnosis](#first-diagnosis)
- [Login and OAuth](#login-and-oauth)
- [CLI problems](#cli-problems)
- [Safeguard rejections](#safeguard-rejections)
- [A query returns no rows](#a-query-returns-no-rows)
- [Analytical query errors](#analytical-query-errors)
- [Deploy status vs. design time](#deploy-status-vs-design-time)
- [Analytic model rejected by the Data Builder](#analytic-model-rejected-by-the-data-builder)
- [CSV empty strings become NULL](#csv-empty-strings-become-null)
- [Monitoring and task logs](#monitoring-and-task-logs)
- [Server mode (HTTP)](#server-mode-http)

## First diagnosis

| Check | Tool |
|---|---|
| Token valid, which tenant, which safeguards are active | `auth_status` |
| Catalog API reachable | `test_connection` |
| Who am I (claims) | `get_current_user` |
| CLI installed, token usable by the CLI, cache host | `datasphere_cli_status` |
| Configured tenants and connection state | `list_tenants` |

Restart the MCP server (or reload it in the client) after every build or `.env` change. Environment values are read only at startup.

## Login and OAuth

| Symptom | Cause / fix |
|---|---|
| HTTP 400 on the authorize page | Redirect URI mismatch: `DSP_OAUTH_REDIRECT_URI` must equal the URI at the OAuth client exactly |
| Wrong account or tenant after login | A cached SSO session. Use a private browser window |
| A manually built authorize link fails | A `client_id` containing `\|` must be URL-encoded (`%7C`) |
| API 401 | Token expired and no refresh token, or the refresh token expired (default 30 days). Run `login_interactive` |
| Calls go to the wrong host | `DSP_TENANT_URL` must be `*.hcs.cloud.sap`, not `*.authentication.*` |
| `login_interactive` cannot bind port 8080 | Another process uses the callback port (e.g. a parallel `datasphere login`). Stop it, or change the port in both the OAuth client and `DSP_OAUTH_REDIRECT_URI` |
| `Missing DSP_OAUTH_CLIENT_SECRET` at startup | `DSP_TENANT_URL` is set but the OAuth values are incomplete |
| `DSP_ALLOWED_OBJECT_PREFIXES was replaced` at startup | Move the value to `DSP_ALLOW_WRITE_OBJECT_PREFIXES` / `DSP_ALLOW_READ_OBJECT_PREFIXES` and remove the old variable |
| `… must be exactly true or false` | Boolean variables accept only `true` or `false` |
| Imported tokens are ignored after restart | By design: a hash of the imported pair prevents re-importing a rotated refresh token. Change the environment values to import new ones |

Consumption requests use `Authorization: Bearer <token>`, `Accept: application/json` (`application/xml` for `$metadata`) and `Accept-Language: en`.

## CLI problems

| Symptom | Cause / fix |
|---|---|
| `datasphere_cli_status` cannot find the CLI | Install `@sap/datasphere-cli` globally or set `DSP_CLI_PATH` to `…/@sap/datasphere-cli/terminal.js` |
| 401 or "Failed to initialize the local CLI cache" | Usually a stale global `datasphere login`. The MCP uses a private CLI home (`DSP_CLI_HOME`) and removes cached secrets before every call; do not set `DSP_CLI_HOME=global`. Run `login_interactive` if the MCP token itself expired |
| "Your local CLI installation is outdated" | Harmless notice; it is moved to `cli_notices` and does not trigger command-specific hints (e.g. no `update` hint on a failed `read`). Update with `npm install -g @sap/datasphere-cli@latest` |
| Command rejected as unknown by the CLI | The tenant's discovery document does not offer it, or the CLI cache is old. The runner retries once after `config cache init` |
| `interactive_prompt` in the result | The CLI asked for a missing option on stdin. The call was stopped instead of hanging; add the option it asks for |
| `Missing required option(s) for '…'` | Static check of extended commands; add the option |
| Timeout | Raise `timeout_seconds` (30–600) or `DSP_CLI_TIMEOUT_SECONDS` |
| `delete` seems to do nothing | Without `--force`, the CLI prompts and defaults to no. The MCP adds `--force` for authorized deletes |
| `'tables' is not a Datasphere CLI object type` | Use `local-tables` / `remote-tables`, or `list_table_names` |
| List seems incomplete | CLI lists return one page (default 25). Use `--top`/`--skip`, or `list_table_names` with `next_skip` |
| Payload not found / JSON parse error | `--file-path` is resolved against `working_directory` (default: install root). Write files as UTF-8 without BOM. Over HTTP, use `--input` or `DSP_HTTP_WORKSPACE` |
| `FailedToObtainObjectName` | Wrong root key or missing type markers; see [architecture.md](architecture.md#general-csn-rules) |

## Safeguard rejections

Messages starting with `Safeguard:` come from the MCP, not from SAP. Nothing was sent to the tenant.

| Message (excerpt) | Fix |
|---|---|
| `write disabled by DSP_ALLOW_WRITE` | Set `DSP_ALLOW_WRITE=true` (or `policy.allowWrite`) |
| `Space 'X' is not in DSP_ALLOWED_WRITE_SPACES` | Add the exact Space ID |
| `does not match DSP_ALLOW_WRITE_OBJECT_PREFIXES` | Rename the object, or adjust the prefixes. Every name in the payload must match |
| `is protected by DSP_PROTECTED_OBJECT_PREFIXES` | Intentional. Change the object in the Data Builder or remove the prefix. `move_objects_to_folder` checks prefixes and protection for all listed objects before the first CLI call, so one protected object rejects the whole request |
| `update requires --technical-name` | Add `--technical-name <existing name>`, or use `update_object` |
| `create takes the object name from the payload` | Remove `--technical-name` from `create` |
| `delta … below DSP_MIN_DELTA_INTERVAL_SECONDS` | Set `deltaCheckInterval` ≥ the minimum (default 3600) and `deltaLoadTrigger: ON_DELTA_INTERVAL`, or use `INITIAL_ONLY` |
| `analytic model validation failed (DSP_AM_VALIDATION=block)` | Fix the findings (see `validate_analytic_model`) |
| `… can change tenant state; pass tenant explicitly` | Several tenants are configured; add the `tenant` argument |
| `Forbidden: … needs scope …` (HTTP) | The user's role lacks the scope; see [multi-user-operations.md](multi-user-operations.md#roles-and-scopes) |

## A query returns no rows

| Cause | Check / fix |
|---|---|
| Object not deployed | `get_object_deploy_status` |
| Not exposed for consumption (`@DataWarehouse.consumption.external` missing or `false`) | The CLI list shows it, the catalog does not |
| View without a CSN `query` block (only `@DataWarehouse.sqlEditor.query`) | Deploys and has valid `$metadata`, but returns 0 rows (relational: HTTP 500). Check with `read_object` that a `query` exists; delete and recreate the view |
| Local table never loaded | Neither the CLI nor the MCP inserts rows |
| Local table queried directly | HTTP 403; build a view with `prepare_table_preview_view` |
| Data Access Controls | Rows are filtered for the current user |
| Read prefixes | `DSP_ALLOW_READ_OBJECT_PREFIXES` hides non-matching assets |
| Another Space's view not shared/exposed | HTTP 403 by design |

Counts: `count_relational_entity` reports `availability: unavailable` when the backend returns no count. That means unknown, not zero.

## Analytical query errors

| Symptom | Fix |
|---|---|
| HTTP 500 with only `$top` | The model needs input parameters. Use `get_analytical_fields` (`required_parameters`), then pass `parameters` |
| `400 Unable to process parameter X: Invalid value` | The asset rejects that value (authorization-restricted or fixed variable). Other values on the same asset will not help |
| Wrong columns with `apply` | With `$apply`, `select` is ignored. Columns are the groupby dimensions plus aggregate aliases; order by the alias. Prefer `select` for analytic models |
| Paging fails | Pass `next_link` alone, without other query options, for the same tenant/Space/asset |

## Deploy status vs. design time

`create`/`update` save **and deploy** unless `--no-deploy`. A Data Builder change can be:

1. **unsaved** (an editor draft): invisible to every API;
2. **saved but not deployed**: `get_object_deploy_status` shows status `LocalChangesToDeploy` with `changes_not_deployed: true` and `needs_attention: true` (e.g. after `--no-deploy`);
3. **deployed**: status `Deployed` (`deployed: true`, `changes_not_deployed: false`). Only now do consumption queries see the change.

The status of the CLI list is authoritative. Unknown status values are reported with `needs_attention: true` only, not guessed. Modification/deployment dates are a fallback: the CLI list offers only `technicalName` and `status`, and the read export of SQL views and local tables has no timestamps (`dates_available: false`). Graphical views may carry dates in `editorSettings.uiModel`; placeholder values such as `modificationDate: 0` are ignored, real values are returned as ISO timestamps. With active read prefixes (`DSP_ALLOW_READ_OBJECT_PREFIXES`) the list runs without `--select`, so no status is available (`note_status`).

After a write through the MCP, check `get_object_deploy_status` or the read-back of `update_object` (`before`/`after` with repository status and dates) instead of trusting the save message. A deployed object can still be wrong (empty view, inflated measures); verify with a query.

## Analytic model rejected by the Data Builder

The CLI saves models that the Data Builder reports as invalid. Typical messages and their causes:

| Message | Cause |
|---|---|
| `no mapping attribute found for dimension` | Missing `usedForDimensionSourceKey` attribute |
| `Measure "X" does not exist in fact source` | Fact column lacks `@AnalyticsDetails.measureType` |
| Compound key / representative key errors | Dimension with several keys: add `@ObjectModel.representativeKey` and map every key in the association |
| Time dimension errors | `VIEW_DIMENSION_DAY` on a non-`cds.Date` column |
| Deploy blocked | Unused standard variable; prefer filter variables |

Models built in the Data Builder use duplicated attributes (e.g. `<key>_<dimension>`, `duplicated: true`) in the association `on` condition. Since 2.3.1, `validate_analytic_model` resolves them to the fact column via `attributeMapping`; an `AM_ASSOCIATION_COLUMN_MISSING` or `AM_COMPOUND_KEY_MAPPING_ATTRIBUTE_MISSING` finding for such a model therefore points to a real missing column.

Run `validate_analytic_model` (with `space_id` so that sources are read), fix the findings and update with `update_object`. If a model was fixed manually in the Data Builder, add its prefix to `DSP_PROTECTED_OBJECT_PREFIXES` so that the MCP never overwrites it.

## CSV empty strings become NULL

The Data Builder CSV upload stores empty cells, including quoted `""`, as **NULL**, not as empty strings. Filters such as `X = ''` then miss those rows.

- Before uploading, run `validate_csv_for_local_table`. It lists affected columns and also checks headers, keys, duplicates, types, decimals, dates (`YYYY-MM-DD`) and lengths.
- In views and filters, use the NULL-tolerant form `(X = '' OR X IS NULL)`, or `COALESCE(X, '')`.
- To inspect the stored state, create the view from `prepare_table_preview_view` with `null_empty_columns` and query the `<COL>__STATE` columns (`NULL` / `EMPTY` / `VALUE`).

## Monitoring and task logs

| Need | Tool |
|---|---|
| What failed today in a Space? | `get_space_runs_in_window` with `statuses: ["FAILED"]` |
| Run history of one object | `get_task_log_history` → `get_task_log` (`detail: "extended"`) |
| Child logs and backend fields of a run | `get_task_log_v2` |
| Replication flow state | `get_replication_flow_status` (never-run flows: `NEVER_RUN`) |
| Which replication objects fail and why | `get_replication_flow_object_messages` |
| Source connection problems | `validate_connection` / `cli_validate_connection` |
| Missing endpoint | `search_api_discovery` |

| Symptom | Cause / fix |
|---|---|
| Monitoring calls return 404 | The landscape uses a separate API host. Set `DSP_API_URL`; also check Space, object and log IDs |
| HTTP 403 on logs or task runs | Missing scoped role (*Data Integration*) on the Space. Space membership alone is not enough |
| `run_task_chain` refuses with a consent message | The user has to authorize task execution in Datasphere (profile settings / Data Integration Monitor). Check with `get_task_consent` |
| Control action error after a timeout | Control POSTs are not retried; the action may have run. Check the status before retrying |
| `start`/`resume` blocked | The delta interval guard read the definition and found an interval below the minimum, or could not read it |
| Replication target tables missing after a save | Targets flagged `isNew` are not created by the CLI. See `post_checks.replication_targets` |
| `RUNNING_WITH_END_TIME` | A run reported as running already has an end time; treat it as suspicious |

## Server mode (HTTP)

| Symptom | Cause / fix |
|---|---|
| Server refuses to start: "requires client authentication" | Set `DSP_OIDC_ISSUER` + `DSP_OIDC_AUDIENCE` and/or `DSP_API_KEYS` |
| "Per-user tenants need an encrypted token vault" | Set `DSP_VAULT_KEY` (or `_FILE`/`_REF`), or `DSP_VAULT=memory` |
| "DSP_PUBLIC_URL must be https://" | Per-user callbacks require HTTPS (`DSP_ALLOW_INSECURE_PUBLIC_URL=true` only for local tests) |
| `RECONNECT_REQUIRED` | Call `login_interactive` and open the personal link |
| Connect fails: user does not match | The Datasphere account differs from the MCP identity (email). Sign in with the same account |
| 401 on `/mcp` | Missing or invalid bearer token (issuer, audience, signature, expiry) |
| 403 for every user | No mapped IAS group (`DSP_OIDC_ROLE_MAP`, claim `DSP_OIDC_ROLE_CLAIM`) |
| 403 from a browser client | Origin not in `DSP_ALLOWED_ORIGINS` |
| 405 on `GET /mcp` | The stateless server accepts POST only |
| 429 | `DSP_RATE_LIMIT_PER_MINUTE` reached; honor `Retry-After` |
| `file_path` / `--file-path` rejected | Server paths are disabled without `DSP_HTTP_WORKSPACE` |
| Writes blocked on a tenant | Shared identity or the `/multi/mcp` route: always read-only |

Audit events (`DSP_AUDIT`) carry a `requestId`, which correlates client errors with server logs.
