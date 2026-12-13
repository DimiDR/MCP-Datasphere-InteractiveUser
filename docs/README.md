# Documentation

Documentation for **SAP Datasphere Interactive User MCP**, version 2.3.0.

## Start here

| Document | What it covers |
|---|---|
| [getting-started.md](getting-started.md) | Installation, the OAuth client, local login (stdio), several tenants, HTTP server basics, client configuration (Claude Desktop, Claude Code, Cursor, VS Code) and **all environment variables** with defaults |
| [tool-reference.md](tool-reference.md) | All 61 MCP tools by group, with scope, parameters (type, required, default) and examples. Includes the approved commands of `datasphere_cli_run` |

## Concepts and guides

| Document | What it covers |
|---|---|
| [architecture.md](architecture.md) | System design (transports, request context, caching, safeguard layers, CLI bridge) and the Datasphere modeling guide: CSN rules, views, tables, fact views, associations, analytic models, replication flows, folders, create-then-query, object copies, count semantics, design decisions |
| [multi-user-operations.md](multi-user-operations.md) | Running a shared HTTP server: roles and scopes, IAS/XSUAA, API keys, token vault, per-user login, the CLI in server mode, Docker, SAP BTP Cloud Foundry, audit, production checklist |
| [known-limitations.md](known-limitations.md) | What the server cannot do and why (SAP-side gaps vs. open items), with the status of all tracked limitations |
| [troubleshooting.md](troubleshooting.md) | Symptoms and fixes: login, CLI, safeguard messages, empty queries, deploy status vs. design time, analytic model validation, CSV empty string/NULL behavior, monitoring and task logs, HTTP server |

## Project

| Document | What it covers |
|---|---|
| [development.md](development.md) | Build, tests, adding tools, release checklist |
| [CHANGELOG.md](CHANGELOG.md) | Version history up to 2.3.0 |

## Related files in the repository

| File | Purpose |
|---|---|
| [`../.env.example`](../.env.example) | Annotated template of all environment variables |
| [`../tenants.example.json`](../tenants.example.json) | Template of the multi-tenant registry |
| [`../cli-knowledge/README.md`](../cli-knowledge/README.md) | CLI handbook: CSN structures (`csn-structure/`), copy-ready payloads (`examples/`), command logic and pitfalls (`logic/`) |
| `../Dockerfile`, `../mta.yaml`, `../manifest.yml`, `../xs-security.json` | Deployment templates (see [multi-user-operations.md](multi-user-operations.md#deployment)) |

### Using the CLI knowledge base

Load **one** chapter or CSN section per task:

| Need | Open |
|---|---|
| Commands, auth, Spaces, tasks, pitfalls | `cli-knowledge/logic/` (start with `validated-findings.md`) |
| Copy-paste create payloads | `cli-knowledge/examples/` |
| CSN, Space, connection, marketplace and replication flow shapes | `cli-knowledge/csn-structure/` |
| When to use MCP consumption tools vs. the CLI | `cli-knowledge/logic/mcp-interop.md` |
