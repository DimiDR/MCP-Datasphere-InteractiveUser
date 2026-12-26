# SAP Datasphere Interactive User MCP

MCP server for SAP Datasphere that combines Interactive Usage OAuth, the consumption catalog and analytical/relational OData with a thin bridge to the official `datasphere` CLI. Version **2.3.1**. It runs over **stdio** for a single local user or as stateless **http-streamable** for multiple users and multiple tenants.

## Operating modes

| Mode | Start | Users | Datasphere identity |
|---|---|---|---|
| **stdio** (default) | `node dist/index.js` | one | own token (`.token.json`) |
| **stdio, several tenants** | add `tenants.json` ([example](tenants.example.json)) | one | one token per tenant; tools get an optional `tenant` argument |
| **HTTP** | `DSP_TRANSPORT=http-streamable` or `npm run start:http` | many | per tenant `identity.mode`: `per-user` (users connect their own account) or `shared` (operator token, always read-only over HTTP) |

## Requirements

- Node.js 22+
- OAuth client with **Purpose = Interactive Usage** (Authorization Code)
- Optional: global `@sap/datasphere-cli` (`npm install -g @sap/datasphere-cli`) for design-time and CLI work

## Quick start

```powershell
copy .env.example .env
# Fill DSP_OAUTH_* and DSP_TENANT_URL
npm install
npm run build
```

Optional: `npm run login` writes the token file (`DSP_TOKEN_FILE`, default `.token.json`) without starting the MCP.

MCP client configuration for **stdio** (Claude Desktop, Claude Code, Cursor and VS Code examples: [docs/getting-started.md](docs/getting-started.md#mcp-client-configuration)):

```json
{
  "mcpServers": {
    "sap-datasphere-interactive": {
      "command": "node",
      "args": ["C:\\path\\to\\MCP-Datasphere-InteractiveUser\\dist\\index.js"],
      "cwd": "C:\\path\\to\\MCP-Datasphere-InteractiveUser"
    }
  }
}
```

**HTTP** (stateless Streamable HTTP: `/mcp`, `/t/<tenant>/mcp`, optional read-only `/multi/mcp`, `/health`):

```powershell
npm run start:http
```

HTTP refuses to start without client authentication: IAS/OIDC (`DSP_OIDC_ISSUER` + `DSP_OIDC_AUDIENCE`) and/or API keys (`DSP_API_KEYS`). Setup: [docs/multi-user-operations.md](docs/multi-user-operations.md).

## Main `.env` switches

The default is read-only. Set the variables in `.env` or the process environment (process environment wins), then restart the server. All variables with defaults: [docs/getting-started.md](docs/getting-started.md#environment-variable-reference) and [.env.example](.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `DSP_TENANT_URL`, `DSP_TENANT_ID` | – | Datasphere tenant (`https://<tenant>.<region>.hcs.cloud.sap`, not the authentication host) |
| `DSP_OAUTH_CLIENT_ID`, `DSP_OAUTH_CLIENT_SECRET`, `DSP_OAUTH_AUTHORIZE_URL`, `DSP_OAUTH_TOKEN_URL`, `DSP_OAUTH_REDIRECT_URI` | – | Interactive Usage OAuth client |
| `DSP_ALLOW_WRITE` | `false` | Allow object create/update (incl. deployment) and task chain / replication flow control |
| `DSP_ALLOW_DELETE` | `false` | Independently allow object deletion |
| `DSP_ALLOW_EXTENDED_CLI` | `false` | Unlock the extended CLI commands; writes/deletes still need `DSP_ALLOW_WRITE`/`DSP_ALLOW_DELETE`, HTTP needs the `admin` role |
| `DSP_ALLOWED_WRITE_SPACES` | empty | Exact, case-sensitive Space IDs allowed for write and delete; empty allows none |
| `DSP_ALLOW_READ_OBJECT_PREFIXES` / `DSP_ALLOW_WRITE_OBJECT_PREFIXES` | empty | Optional case-sensitive object-name prefixes for reads and for create/update/delete; empty means no name restriction |
| `DSP_PROTECTED_OBJECT_PREFIXES` | empty | Objects that are never created, updated, deleted or moved (e.g. models fixed by hand in the Data Builder) |
| `DSP_AM_VALIDATION` | `warn` | Local Analytic Model validation on CLI create/update: `warn`, `block` or `off` |
| `DSP_VIEW_VALIDATION` | `warn` | Local view checks (`validate_view`) on CLI views create/update and `update_object`: `warn` (warnings), `strict` (definite view/layout bugs block before the write) or `off` |
| `DSP_TRANSPORT` | `stdio` | `stdio` or `http-streamable` |

Notes: `DSP_ALLOW_READ` (default `true`) switches reads. `DSP_ALLOWED_OBJECT_PREFIXES` was replaced by the separate read and write prefix variables; a non-empty old value stops startup. For multiple tenants, per-tenant policies live in `tenants.json` (e.g. `policy.allowExtendedCli`).

## Features

| Area | What it covers |
|---|---|
| **Auth & tenants** | `login_interactive`, `test_connection`, `auth_status`, automatic token refresh; several tenants via `tenants.json` |
| **Catalog & OData** | Spaces, assets, `search_catalog`; analytical and relational `$metadata` and data queries with typed input parameters, `$select`/`$filter`/`$orderby`/`$top`/`$skip`/`$count`, `$apply` and `@odata.nextLink` paging; `count_relational_entity`; `list_table_names` (design-time table inventory) |
| **Modeling objects, folders & connections** | Design-time object CRUD via `datasphere_cli_run` (incl. `logical-tables`, `packages`), folders (`list_folders`, `create_folder`, `move_objects_to_folder`), Space connections via REST and CLI, `prepare_object_copy` |
| **Object lifecycle (2.3.0)** | `update_object` (non-interactive update of existing objects with `confirm_overwrite`, optional upsert, folder, read-back), `read_object` (compact read without `editorSettings`), `validate_analytic_model` (mapping attributes, representative/compound keys, time dimensions, measures), `get_object_deploy_status` (repository status `Deployed` / `LocalChangesToDeploy` = saved but not deployed), `validate_csv_for_local_table` (CSV pre-check incl. empty string → NULL), `prepare_table_preview_view` (consumable preview view over a local table). Replication flow saves report target tables flagged `isNew` that were not created. Status of the 24 tracked limitations: [docs/known-limitations.md](docs/known-limitations.md) |
| **Extended CLI** | All **246** commands of CLI discovery 2026.24 via `datasphere_cli_run`. The 123 commands added in 2.2.0 (`users`, `global-roles`, `scoped-roles`, `dbusers`, Space lifecycle, `marketplace`, `tasks`, `job-status`, `workload`, …) are locked unless `DSP_ALLOW_EXTENDED_CLI=true`. `login`, `logout`, `config` and `help` stay blocked. Since 2.2.1 a missing required option is rejected immediately instead of hanging on an interactive prompt |
| **Monitoring, tasks & consent** | Task logs, replication flow list/status/run details, `get_space_runs_in_window`, `get_task_consent`, connections, certificates and users (SCIM) via REST; task chain and replication flow control (needs `DSP_ALLOW_WRITE=true`). Consent is never granted by the MCP |
| **Quality loop** | Server `instructions` tell every MCP client to validate after create/update (`validate_view`, `validate_analytic_model`) and to run `audit_model_data` after deployment: read-only data audit of an Analytic Model or consumption view (totals vs source view, dimension fan-out / double counting, `''` vs NULL members, association key gaps and orphans, repeated pre-aggregated helper measures; unreadable parts end up in `skipped[]`). `DSP_VIEW_VALIDATION=strict` blocks definite view/layout bugs before the write |
| **Safeguards** | Read/write/delete switches, write Spaces, object-name prefixes, replication flow delta interval guard (`DSP_MIN_DELTA_INTERVAL_SECONDS`, default 3600), private CLI cache home (`DSP_CLI_HOME`); on top of, not instead of, SAP permissions |

There is no separate MCP tool per CLI command. Consumption tools (`login_interactive`, `search_catalog`, `query_*`, …) never call the CLI.

Typical consumption workflow:

1. `login_interactive`
2. `test_connection` / `search_catalog`
3. `get_analytical_fields` → `query_analytical_model`, or `list_relational_entities` → `get_relational_metadata` → `query_relational_entity`

## Multi-user, BTP and further documentation

Over HTTP, IAS groups map to the profiles `viewer`, `operator`, `developer`, `admin`. Effective rights are always *tenant ceiling* ∧ *user role* ∧ *the user's own Datasphere authorizations*. Per-user tokens live in an AES-256-GCM vault (`DSP_VAULT_KEY`); audit logging is configured with `DSP_AUDIT`.

Full documentation index: [docs/README.md](docs/README.md).

| Document | Topic |
|---|---|
| [docs/getting-started.md](docs/getting-started.md) | Installation, OAuth client, stdio and HTTP setup, client configuration, all environment variables |
| [docs/tool-reference.md](docs/tool-reference.md) | All 63 tools with parameters, defaults and examples |
| [docs/architecture.md](docs/architecture.md) | Architecture, safeguard layers, CLI bridge, Datasphere modeling guide (CSN, views, analytic models, folders) |
| [docs/multi-user-operations.md](docs/multi-user-operations.md) | Multi-user / multi-tenant server: IAS/OAuth clients, roles, vault, Docker (`Dockerfile`), BTP (`mta.yaml`, `manifest.yml`, `xs-security.json`), production checklist |
| [docs/known-limitations.md](docs/known-limitations.md) | Known limitations and their status |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Common errors, deploy status, CSV/NULL behavior, monitoring |
| [docs/development.md](docs/development.md) | Build, tests, release |
| [docs/CHANGELOG.md](docs/CHANGELOG.md) | Version history |
| [.env.example](.env.example) | Annotated environment template |
| [tenants.example.json](tenants.example.json) | Multi-tenant registry |
| [cli-knowledge/README.md](cli-knowledge/README.md) | CSN structures, examples, CLI handbook |

## Development and tests

```powershell
npm run build
npm test
```

`npm test` builds the project and runs the offline tests (177 tests). Details: [docs/development.md](docs/development.md). They make no tenant changes. `npx tsx scripts/smoke-cli.ts` is a manual read-only check against a real tenant.
