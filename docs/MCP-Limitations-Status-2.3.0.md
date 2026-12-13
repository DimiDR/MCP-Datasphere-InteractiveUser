# Status of the 24 MCP limitations (Praxistest, 13.12.2026) – release 2.3.0 (updated 2.3.1)

Source: `internal project test report MCP-Limitations.md`.
Status: **CLOSED** = solved in the MCP; **PARTIAL** = improved in the MCP, a remainder is SAP-side or heuristic;
**SAP-SIDE** = needs an SAP Datasphere API/CLI/tenant capability that does not exist (documented, not hacked);
**OPEN** = solvable in the MCP but not part of this release.

| # | Topic | Status | What changed / why not |
|---|---|---|---|
| 1 | RF with new targets (`isNew: true`) silently creates no tables | PARTIAL | SAP behaviour unchanged. The MCP now warns before the save and, after a successful `create`/`update`, lists which target tables do not exist (`post_checks.replication_targets`, also in `update_object`). `src/object-tools.ts`, `src/object-ops.ts`, `src/cli.ts` |
| 2 | `update` impossible (`--technical-name` rejected / interactive prompt) | CLOSED | `update` accepts and requires `--technical-name` (CLI `PUT …/{technicalName}`); payload must define the same name, always snapshotted; new tool `update_object` (`confirm_overwrite`). `src/policy.ts`, `src/object-safeguard.ts`, `src/object-ops.ts`, `src/tools.ts` |
| 3 | `create` as upsert | CLOSED | `update_object` with `upsert: true` (create if missing, update otherwise); failure hint on `Failed to create an object`. `src/object-ops.ts`, `src/cli-cache.ts` |
| 4 | RF per-object log (ERROR/RETRYING) | PARTIAL | `objects_needing_attention` + v2 task-log problem messages incl. child logs. The Monitor "Object log" is not in the documented APIs (SAP-side). `src/monitoring.ts` |
| 5 | Source CDS views/columns of a connection | SAP-SIDE | No CLI command (discovery 2026.10/2026.24) and no documented REST API browses remote containers/columns. |
| 6 | Load type "Initial Only" for RF | SAP-SIDE | No verified RF enum value/template in the tenant; the docs forbid guessing. The delta guard already accepts INITIAL/INITIAL_ONLY once a harvested template exists. |
| 7 | Count landing (local) tables | PARTIAL | Consumption API does not serve local tables (SAP). `prepare_table_preview_view` builds a consumable SQL view payload. `src/object-tools.ts` |
| 8 | Move analytic model to folder | PARTIAL | No CLI `move-to-folder` for AMs (SAP). Actionable guidance in safeguard/tool; `update_object` with `folder` sets `folderAssignment` and verifies via read-back (live 2.3.1: kept on update; an update without `_meta` keeps the folder; a non-existent folder in a create payload is silently dropped by SAP). `src/policy.ts`, `src/folders.ts`, `src/object-ops.ts` |
| 9 | Graphical view uiModel builder | OPEN | MCP-feasible (generator), not in this release; existing missing-uiModel warning remains. |
| 10 | Large object reads (uiModel) | CLOSED | `read_object` omits `editorSettings` (size reported), optional sections, summary fallback. `src/object-ops.ts`, `src/object-tools.ts` |
| 11 | Design-time validation (AM, graphical views) | PARTIAL | AM: `validate_analytic_model` + automatic check on CLI create/update (`DSP_AM_VALIDATION`). Graphical view canvas validation still not available (no SAP validate command). `src/am-validate.ts` |
| 12 | Representative keys, AM mapping attributes (ChartOfAccounts, ControllingArea), CALWEEK on PostingDateSQL | CLOSED | Detected before deploy: compound key without representative key, unmapped keys, missing mapping attributes, DAY time dimension needs `cds.Date`, CALWEEK belongs to VIEW_DIMENSION_DAY (CALWEEK rule is a documented heuristic). `src/am-validate.ts` |
| 13 | `I_SEMTAGGLACCOUNT` (no key fields) / no remote table import | SAP-SIDE | Source CDS view / connection capability. Messages are now surfaced by #4 if present in the task log. |
| 14 | `I_COSTCENTER` column SEGMENT missing (no source schema discovery) | SAP-SIDE | No source schema API (see #5); errors surfaced by #4. |
| 15 | 403 on a view of another Space not exposed for consumption | SAP-SIDE | Authorization/exposure by design. |
| 16 | Graphical Union view | OPEN | See #9. |
| 17 | Content of a new local table (403) | PARTIAL | See #7 (`prepare_table_preview_view`). |
| 18 | Write rows into local tables (CSV upload) | SAP-SIDE | Neither the CLI nor a documented REST API writes local table data. New `validate_csv_for_local_table` pre-checks files for the UI upload. `src/object-tools.ts` |
| 19 | Auxiliary measures still in `$metadata` | SAP-SIDE | OData behaviour. `validate_analytic_model` lists auxiliary measures. |
| 20 | CSV empty strings become NULL | PARTIAL | SAP uploader behaviour, now documented and detected: CSV check names affected columns and the NULL-tolerant filter; preview view `__STATE` flags. |
| 21 | AMs created via CLI fail Data Builder validation | PARTIAL | Known error classes are blocked before the save (`update_object`) or warned (`datasphere_cli_run`); duplicated attributes of UI-built models are resolved (no false positives, 2.3.1); `DSP_PROTECTED_OBJECT_PREFIXES` prevents overwriting UI-fixed AMs. Not SAP's validator. |
| 22 | Design-time vs runtime state | PARTIAL | `get_object_deploy_status`: repository status of the CLI list (live: `Deployed`, `LocalChangesToDeploy` = saved but not deployed) with `changes_not_deployed` derived from it (2.3.1). The CLI list only offers `technicalName,status` and SQL views/local tables carry no timestamps (`dates_available: false`); Graphical Views may have them in the uiModel. Unsaved editor drafts are invisible to every API (SAP-side). |
| 23 | Update existing view (retest) | CLOSED | Same fix as #2. |
| 24 | Check local table directly (NULL vs empty) | PARTIAL | `prepare_table_preview_view` with NULL/EMPTY/VALUE columns; direct reads remain SAP-side. |

Totals: CLOSED 5, PARTIAL 10, SAP-SIDE 7, OPEN 2.
