# Known limitations

This page lists what the server cannot do in version 2.3.1, and why. Most limits come from SAP Datasphere itself: there is no CLI command or documented API for them. The MCP does not work around such gaps with undocumented UI endpoints. Where a partial remedy exists, it is named.

Status legend:

| Status | Meaning |
|---|---|
| **Closed** | Solved in the MCP |
| **Partial** | Improved in the MCP; a remainder is SAP-side or heuristic |
| **SAP-side** | Needs an SAP Datasphere API, CLI or tenant capability that does not exist |
| **Open** | Solvable in the MCP, but not implemented yet |

## Status overview

| # | Topic | Status | Current behavior / reason |
|---|---|---|---|
| 1 | Replication flow with new targets (`isNew: true`) silently creates no tables | Partial | SAP behavior unchanged. The MCP warns before the save and, after a successful create/update, lists missing target tables (`post_checks.replication_targets`, also in `update_object`) |
| 2 | Updating existing objects (`--technical-name` rejected / interactive prompt) | Closed | `update` requires `--technical-name` (CLI `PUT …/{technicalName}`); the payload must define the same name. New tool `update_object` with `confirm_overwrite` |
| 3 | `create` as upsert | Closed | `update_object` with `upsert: true`; a failed `create` on an existing object points to `update` |
| 4 | Per-object log of replication flows (ERROR/RETRYING) | Partial | `get_replication_flow_object_messages` returns `objects_needing_attention` and v2 task log problem messages including child logs. The Monitor's "Object log" is not in the documented APIs |
| 5 | Browse source objects/columns of a connection (e.g. CDS views of a source system) | SAP-side | No CLI command and no documented REST API browses remote containers or columns |
| 6 | Replication load type "Initial Only" | SAP-side | No verified enum value/template; values are not guessed. The delta guard accepts `INITIAL`/`INITIAL_ONLY` once a harvested template exists |
| 7 | Count rows of local (landing) tables | Partial | The consumption API does not serve local tables. `prepare_table_preview_view` builds an exposed view to count/query instead |
| 8 | Move an analytic model into a folder | Partial | No CLI `move-to-folder` for analytic models. `update_object` with `folder` sets `folderAssignment` and verifies by read-back; otherwise use the Data Builder. Confirmed live (2.3.1): the folder is kept on update, an update without `_meta` keeps the folder, and a non-existent folder in a create payload is silently dropped by SAP |
| 9 | Generate the `uiModel` of graphical views | Open | Possible in the MCP (generator), not implemented. The missing-uiModel warning remains |
| 10 | Very large object reads (uiModel) | Closed | `read_object` omits `editorSettings` (size reported), optional sections, summary fallback |
| 11 | Design-time validation (analytic models, graphical views) | Partial | Analytic models: `validate_analytic_model` plus automatic checks (`DSP_AM_VALIDATION`). Views: `validate_view` (warnings: uiModel connector geometry, compound/representative keys, NULL foreign keys in union branches), also automatic on views create/update; `DSP_VIEW_VALIDATION=strict` blocks the definite bugs. Deployed data: `audit_model_data` (totals vs source, fan-out, `''`/NULL, association keys, repeated helper values). Full canvas validation is not available (no SAP validate command) |
| 12 | Representative keys, mapping attributes of compound keys, calendar week on a date column | Closed | Detected before deploy: compound key without representative key, unmapped keys, missing mapping attributes, DAY time dimension needs `cds.Date`, CALWEEK belongs to the DAY dimension (heuristic) |
| 13 | Source CDS view without key fields / no remote table import | SAP-side | Capability of the source view or connection. Task log messages are surfaced by #4 if present |
| 14 | Missing column in a remote source (no source schema discovery) | SAP-side | No source schema API (see #5); errors are surfaced by #4 |
| 15 | HTTP 403 on a view of another Space that is not exposed for consumption | SAP-side | Authorization/exposure by design |
| 16 | Graphical union views | Open | See #9 |
| 17 | Content of a new local table (HTTP 403) | Partial | See #7 (`prepare_table_preview_view`) |
| 18 | Write rows into local tables (CSV upload) | SAP-side | Neither the CLI nor a documented REST API writes table data. `validate_csv_for_local_table` pre-checks files for the UI upload |
| 19 | Auxiliary measures still in `$metadata` | SAP-side | OData behavior; `validate_analytic_model` lists auxiliary measures |
| 20 | CSV empty strings become NULL | Partial | SAP uploader behavior, now detected: the CSV check names affected columns and the NULL-tolerant filter; the preview view has `__STATE` flags |
| 21 | Analytic models created via CLI fail Data Builder validation | Partial | Known error classes are blocked before the save (`update_object`) or warned about (`datasphere_cli_run`). Duplicated attributes of models built in the Data Builder are resolved via `attributeMapping`, so they no longer cause false positives (2.3.1). `DSP_PROTECTED_OBJECT_PREFIXES` prevents overwriting hand-fixed models. This is not SAP's validator |
| 22 | Design-time vs. runtime state | Partial | `get_object_deploy_status`: repository status of the CLI list (observed: `Deployed`, `LocalChangesToDeploy` = saved but not deployed) with `deployed`/`changes_not_deployed` derived from it (2.3.1). The CLI list only offers `technicalName,status`, and SQL views and local tables carry no timestamps (`dates_available: false`); graphical views may have them in the `uiModel`. Unsaved editor drafts are invisible to every API |
| 23 | Update an existing view | Closed | Same fix as #2 |
| 24 | Check a local table directly (NULL vs. empty) | Partial | `prepare_table_preview_view` with NULL/EMPTY/VALUE columns; direct reads remain SAP-side |

Totals: Closed 5, Partial 10, SAP-side 7, Open 2.

## Data and metrics

- **No row writes.** Tables are loaded by flows, a database user with an SQL client, or the Data Builder upload.
- **Local tables are not readable via consumption.** Use a preview view.
- **Replication metrics** (initial/cumulative operations, delta record counts, partitions) are not exposed by the documented status and task log APIs. `deltaloadCount` is not a record count, and a missing metric is not zero.
- Source-system counts, distinct-key counts, duplicate checks and grouping across unpublished objects are not implemented.
- `$apply` may not be supported for analytic models (SAP documents it for the relational API). Aggregate via `select`.

## Modeling

- Analytic model **calculated measures** and parent-child hierarchies need a UI-harvested template. Restricted measures, filter variables and leveled hierarchies work.
- **Graphical views** created without `uiModel` work at runtime, but show an empty canvas.
- Unsaved Data Builder drafts are invisible.
- **No save/deploy timestamps for SQL views and local tables.** The CLI list returns only `technicalName` and `status`, and their read export has no modification or deployment date (`dates_available: false`). Whether changes are deployed is taken from the repository status (`Deployed` / `LocalChangesToDeploy`).
- A view without a `query` block cannot be repaired with `update`; delete and recreate it.

## Folders

- Analytic models, fact models, consumption models, data access controls, intelligent lookups, contexts, types and services have **no CLI `move-to-folder`**. `move_objects_to_folder` rejects them with guidance. Whether SAP keeps a `folderAssignment` sent with `update_object` depends on the object type; the read-back reports the result.
- `create` with a `folderAssignment` to a folder that does not exist is saved by SAP **without an error**; the folder is `null` afterwards. Check the folder with `list_folders` first.
- Folder deletion is possible only through `datasphere_cli_run` with `DSP_ALLOW_DELETE=true`.

## Operations and server mode

- Consent for task chains can only be given by the user in Datasphere; the MCP only checks it.
- The CLI is spawned per call (about 1–3 s and noticeable memory each). The fair queue limits parallelism.
- One server instance only (see [multi-user-operations.md](multi-user-operations.md#why-exactly-one-instance)).
- SAML 2.0 bearer assertion as a per-user flow and a REST replacement for the CLI are not implemented.
- Over HTTP, server file paths are disabled unless `DSP_HTTP_WORKSPACE` is set. Creating or editing connections therefore needs the workspace.

See [troubleshooting.md](troubleshooting.md) for symptoms and fixes.
