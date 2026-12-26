# Getting started

This guide covers installation, OAuth setup, the local (stdio) and server (HTTP) modes, MCP client configuration and the complete list of environment variables for version 2.3.1.

- [Requirements](#requirements)
- [Installation](#installation)
- [Create the OAuth client in Datasphere](#create-the-oauth-client-in-datasphere)
- [Local mode (stdio)](#local-mode-stdio)
- [Several tenants (tenantsjson)](#several-tenants-tenantsjson)
- [Server mode (HTTP, multi-user)](#server-mode-http-multi-user)
- [MCP client configuration](#mcp-client-configuration)
- [Environment variable reference](#environment-variable-reference)
- [First steps after login](#first-steps-after-login)

## Requirements

- Node.js 22 or later.
- An SAP Datasphere OAuth client with **Purpose = Interactive Usage** and grant type **Authorization Code**.
- Optional: the official CLI `@sap/datasphere-cli` (`npm install -g @sap/datasphere-cli`). It is needed for design-time work: `datasphere_cli_run`, folders, `update_object`, `read_object`, `list_table_names` and the other CLI-based tools. The consumption tools (catalog, OData queries) work without it.

## Installation

```bash
git clone <repository-url> sap-datasphere-interactive-mcp
cd sap-datasphere-interactive-mcp
cp .env.example .env        # Windows: copy .env.example .env
# fill in DSP_TENANT_URL and DSP_OAUTH_*
npm install
npm run build
```

`npm run build` compiles `src/` to `dist/`. The entry point is `dist/index.js`. The server reads `.env` from its install directory. Variables in the process environment take precedence over `.env`. Restart the server after every change.

## Create the OAuth client in Datasphere

In SAP Datasphere, open **System → Administration → App Integration → OAuth Clients → Add**:

| Field | Value |
|---|---|
| Purpose | Interactive Usage |
| Authorization grant | Authorization Code |
| Redirect URI | Local: `http://localhost:8080/callback` (must equal `DSP_OAUTH_REDIRECT_URI`). Server: `<DSP_PUBLIC_URL>/callback` |
| Refresh token validity | Default 30 days. After it expires, the user has to log in again |

Copy **Client ID**, **Client Secret**, **Authorization URL** and **Token URL** into `.env`:

```dotenv
DSP_TENANT_URL=https://my-tenant.eu10.hcs.cloud.sap
DSP_OAUTH_CLIENT_ID=<client-id>
DSP_OAUTH_CLIENT_SECRET=<client-secret>
DSP_OAUTH_AUTHORIZE_URL=https://my-tenant.authentication.eu10.hana.ondemand.com/oauth/authorize
DSP_OAUTH_TOKEN_URL=https://my-tenant.authentication.eu10.hana.ondemand.com/oauth/token
DSP_OAUTH_REDIRECT_URI=http://localhost:8080/callback
```

`DSP_TENANT_URL` is the Datasphere host (`*.hcs.cloud.sap`), **not** the authentication host (`*.authentication.*`).

Do not use a Technical User (client credentials) client here. This server always acts with the identity of the user who logged in.

## Local mode (stdio)

This is the default mode: one user, one process, started by the MCP client.

### Login flow

1. Call the tool `login_interactive`, or run `npm run login` beforehand without starting the MCP client.
2. The server starts a temporary callback listener on `DSP_OAUTH_REDIRECT_URI` and opens the browser at the authorization URL.
3. You complete the IdP/SSO login. The browser is redirected to the callback with `?code=…`.
4. The server exchanges the code for tokens and stores them in `DSP_TOKEN_FILE` (default `<install-root>/.token.json`, mode `0600` where supported).
5. Later calls refresh the access token automatically through the refresh token. Parallel calls share one refresh (single-flight).

`login_interactive` accepts `open_browser` (default `true`) and `timeout_seconds` (30–900, default 300). `npm run login` waits up to `LOGIN_TIMEOUT_SECONDS` (default 900) and logs in to `LOGIN_TENANT` (default: the default tenant).

The CLI tools reuse this token. Do **not** run `datasphere login` at the same time: it uses the same `localhost:8080` callback.

### Token file

| `DSP_TOKEN_FILE` | Behavior |
|---|---|
| unset | `<install-root>/.token.json` |
| absolute path | That file. Use one path per process if several processes share an install directory |
| relative path | Resolved against the install root |
| `none` | Memory only, no file read or write (typical when tokens are injected via environment) |

### Importing existing tokens

Set `DSP_ACCESS_TOKEN` and optionally `DSP_REFRESH_TOKEN` and restart. No browser callback is needed. The access token must belong to the configured tenant and the refresh token to the configured OAuth client.

- Changed environment tokens replace the token file once. A hash of the imported pair prevents re-importing an old (possibly rotated) refresh token on later restarts.
- JWT expiry is read from `exp` with a 60-second safety margin. This is not signature validation. For opaque tokens, set `DSP_ACCESS_TOKEN_EXPIRES_AT` (ISO date-time). An unknown expiry is treated as expired and needs a refresh token.
- `logout` suppresses re-import for the running process. Remove the environment tokens when you switch back to browser login.

Tokens and the token file are secrets. Never commit or share them.

## Several tenants (tenants.json)

A single user can work with several Datasphere tenants from one stdio process. Copy `tenants.example.json` to `tenants.json`, or point `DSP_TENANTS_FILE` to the file. Containers without a file mount can pass the document inline in `DSP_TENANTS_JSON`.

```json
{
  "defaultTenant": "dev",
  "tenants": [
    {
      "id": "dev",
      "tenantUrl": "https://my-dev-tenant.eu10.hcs.cloud.sap",
      "defaultSpaceId": "MY_SPACE",
      "oauth": {
        "clientId": "<interactive-usage-client-id>",
        "clientSecretRef": "env:DSP_DEV_CLIENT_SECRET",
        "authorizeUrl": "https://my-dev-tenant.authentication.eu10.hana.ondemand.com/oauth/authorize",
        "tokenUrl": "https://my-dev-tenant.authentication.eu10.hana.ondemand.com/oauth/token",
        "redirectUri": "http://localhost:8080/callback"
      },
      "policy": {
        "allowWrite": true,
        "writeSpaces": ["MY_SPACE"],
        "writeObjectPrefixes": ["Z_MCP_"],
        "protectedObjectPrefixes": ["Z_MCP_FIXED_"]
      },
      "identity": { "mode": "shared" }
    }
  ]
}
```

| Key | Meaning |
|---|---|
| `id` | Lowercase letters, digits, `-` and `_`, at most 32 characters |
| `tenantUrl`, `apiUrl` | `https://` only. `apiUrl` (optional) is the host of the monitoring REST APIs |
| `tenantId`, `defaultSpaceId`, `defaultAssetId` | Optional, same meaning as `DSP_TENANT_ID`, `DSP_SPACE_ID`, `DSP_ASSET_ID` |
| `oauth.clientId`, `authorizeUrl`, `tokenUrl`, `redirectUri`, `pkce` | Interactive Usage client |
| `oauth.clientSecretRef` | Secret **reference** only: `env:NAME`, `file:path` (relative to `tenants.json`) or `vcap:<service>/<key>`. Inline keys such as `clientSecret`, `password` or `refresh_token` stop the server at startup |
| `policy.allowRead` / `allowWrite` / `allowDelete` / `allowExtendedCli` | Tenant ceiling. Defaults: `true` / `false` / `false` / `false` |
| `policy.writeSpaces`, `writeObjectPrefixes`, `readObjectPrefixes`, `protectedObjectPrefixes` | Same rules as the matching `DSP_*` variables |
| `identity.mode` | `shared` (one token per tenant) or `per-user` (HTTP only, every user connects their own account) |
| `tokenFile` | Token file for the shared identity (default `<root>/.token.<id>.json`, `none` = memory only) |
| `cliHome` | CLI home template (`global` = the user's global CLI cache) |

Behavior:

- If `DSP_TENANT_URL` is set, the `.env` tenant is also registered, with the id `default`. Without `DSP_TENANT_URL`, the server runs from `tenants.json` alone.
- The file is validated strictly at startup: unknown keys, non-HTTPS URLs and invalid Space IDs or prefixes all prevent startup.
- With more than one tenant, every tool gets an optional `tenant` argument. Reads fall back to the default tenant (`DSP_DEFAULT_TENANT`, else `defaultTenant` from the file). Tools that can change tenant state **require** an explicit `tenant`.
- `list_tenants` shows all configured tenants, their safeguards and whether you are connected.
- Login per tenant: `LOGIN_TENANT=<id> npm run login`.

## Server mode (HTTP, multi-user)

```bash
DSP_TRANSPORT=http-streamable npm start     # or: npm run start:http
```

The HTTP server is stateless Streamable HTTP (Express 5, Helmet) with these routes:

| Route | Purpose |
|---|---|
| `POST /mcp` | MCP for the default tenant |
| `POST /t/<tenant>/mcp` | MCP pinned to one tenant (no `tenant` argument, writes possible) |
| `POST /multi/mcp` | Optional (`DSP_MULTI_ROUTE=true`): all tenants, mandatory `tenant` argument, read-only tools only |
| `GET /connect`, `GET /callback` | Personal Datasphere login (only if a tenant is `per-user`) |
| `GET /health` | Health check without authentication |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 metadata when OIDC and `DSP_PUBLIC_URL` are set. `authorization_servers` is the OIDC issuer, or this server when `DSP_OAUTH_FACADE=true` |
| `GET /.well-known/oauth-authorization-server` (alias `openid-configuration`), `POST /oauth/register`, `GET /oauth/authorize`, `GET /oauth/callback`, `POST /oauth/token` | Optional OAuth AS facade with Dynamic Client Registration (`DSP_OAUTH_FACADE=true`) |

HTTP **refuses to start without client authentication**. Configure IAS/OIDC (`DSP_OIDC_ISSUER` + `DSP_OIDC_AUDIENCE`), API keys (`DSP_API_KEYS`), or both. Effective rights are always *tenant ceiling* ∧ *user role* ∧ *the user's own Datasphere authorizations*.

### Per-user login flow (identity mode `per-user`)

1. A tool call without a stored token returns `RECONNECT_REQUIRED: … Call login_interactive …`.
2. `login_interactive` returns a personal, single-use connect link. It is valid for `DSP_CONNECT_TICKET_TTL_MINUTES` (default 10). The server never opens a browser itself.
3. The user opens the link: `/connect` → Datasphere login (usually SSO when Datasphere and the MCP use the same IAS) → `/callback`.
4. The server exchanges the code (PKCE S256, encrypted state) and checks that the Datasphere user matches the MCP user (email, `DSP_CONNECT_IDENTITY_CHECK`). It then stores the tokens in the encrypted vault.
5. From then on, all calls of that user run with the user's own token. `logout` removes only the user's own vault entry.

Register `<DSP_PUBLIC_URL>/callback` as redirect URI at the Interactive Usage client of every `per-user` tenant. Setup of IAS, roles, the vault, Docker and BTP is covered in [multi-user-operations.md](multi-user-operations.md).

## MCP client configuration

All local clients start the same command: `node <install-dir>/dist/index.js`. Set the working directory to the install directory so that `.env` and `.token.json` are found. Reload or restart the client after every build or `.env` change.

### Claude Desktop

`claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`):

```json
{
  "mcpServers": {
    "sap-datasphere-interactive": {
      "command": "node",
      "args": ["/path/to/sap-datasphere-interactive-mcp/dist/index.js"],
      "cwd": "/path/to/sap-datasphere-interactive-mcp"
    }
  }
}
```

### Claude Code

```bash
claude mcp add sap-datasphere-interactive -- node /path/to/sap-datasphere-interactive-mcp/dist/index.js
```

### Cursor

`~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project):

```json
{
  "mcpServers": {
    "sap-datasphere-interactive": {
      "type": "stdio",
      "command": "node",
      "args": ["C:\\path\\to\\sap-datasphere-interactive-mcp\\dist\\index.js"],
      "cwd": "C:\\path\\to\\sap-datasphere-interactive-mcp",
      "timeout": 120,
      "disabled": false
    }
  }
}
```

### VS Code

`.vscode/mcp.json` in the workspace (or the user-level MCP configuration):

```json
{
  "servers": {
    "sap-datasphere-interactive": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/sap-datasphere-interactive-mcp/dist/index.js"],
      "cwd": "/path/to/sap-datasphere-interactive-mcp"
    }
  }
}
```

### Remote HTTP server

Clients with Streamable HTTP support connect to `https://mcp.example.com/mcp` (or `/t/<tenant>/mcp`) and send the IAS token or an API key as `Authorization: Bearer <token>`. Clients with OAuth support discover IAS through `/.well-known/oauth-protected-resource`.

```json
{
  "mcpServers": {
    "sap-datasphere-interactive": {
      "type": "http",
      "url": "https://mcp.example.com/t/dev/mcp",
      "headers": { "Authorization": "Bearer <api-key-or-token>" }
    }
  }
}
```

### Side by side with other Datasphere MCP servers

You can register this server next to a Technical User (client credentials) MCP server for the same tenant. Use separate OAuth clients, and keep Interactive Usage credentials only in this server's `.env`.

## Environment variable reference

Every variable is optional unless marked as required. Invalid boolean values (anything other than exactly `true`/`false`) and out-of-range numbers stop the server at startup.

### Tenant and OAuth (`.env` tenant)

| Variable | Default | Description |
|---|---|---|
| `DSP_TENANT_URL` | – | Datasphere host `https://<tenant>.<region>.hcs.cloud.sap`. If set, the `.env` tenant (`default`) exists and the `DSP_OAUTH_*` values below become required |
| `DSP_TENANT_ID` | empty | Optional tenant ID (informational) |
| `DSP_API_URL` | `DSP_TENANT_URL` | Host for the Tasks / Replication Flow / Connections REST APIs. Set it if monitoring calls return 404 (SAP documents `https://<tenant>.api.<region-host>` in some landscapes) |
| `DSP_OAUTH_CLIENT_ID` | – (required with `DSP_TENANT_URL`) | Interactive Usage client ID |
| `DSP_OAUTH_CLIENT_SECRET` | – (required with `DSP_TENANT_URL`) | Client secret |
| `DSP_OAUTH_AUTHORIZE_URL` | – (required with `DSP_TENANT_URL`) | `…/oauth/authorize` |
| `DSP_OAUTH_TOKEN_URL` | – (required with `DSP_TENANT_URL`) | `…/oauth/token` |
| `DSP_OAUTH_REDIRECT_URI` | `http://localhost:8080/callback` | Local callback. Must match the OAuth client exactly |
| `DSP_OAUTH_PKCE` | `true` (anything except `false`) | PKCE (S256) for the server-side per-user connect flow of the `.env` tenant (`oauth.pkce` in `tenants.json`) |
| `DSP_ACCESS_TOKEN` | empty | Import an access token instead of browser login |
| `DSP_REFRESH_TOKEN` | empty | Import a refresh token |
| `DSP_ACCESS_TOKEN_EXPIRES_AT` | empty | ISO date-time expiry for opaque access tokens |
| `DSP_TOKEN_FILE` | `<install-root>/.token.json` | Token persistence path. `none` = memory only |
| `DSP_SPACE_ID` | empty | Default Space for tools that accept an optional `space_id` |
| `DSP_ASSET_ID` | empty | Default asset for the analytical tools and `warm_cache` |
| `LOGIN_TENANT` | default tenant | `npm run login` only: tenant to log in to |
| `LOGIN_TIMEOUT_SECONDS` | `900` | `npm run login` only: wait time for the browser callback |

### Multiple tenants

| Variable | Default | Description |
|---|---|---|
| `DSP_TENANTS_FILE` | `<install-root>/tenants.json` if present | Path to the tenant registry |
| `DSP_TENANTS_JSON` | empty | Same document inline. Set either this or `DSP_TENANTS_FILE` |
| `DSP_DEFAULT_TENANT` | `defaultTenant` from the file, else `default` | Tenant used when a call has no `tenant` argument |

### Safeguards (default read-only)

These variables define the ceiling of the `.env` tenant. In `tenants.json` the matching `policy.*` keys apply per tenant. The safeguards apply on top of SAP authorizations, not instead of them.

| Variable | Default | Description |
|---|---|---|
| `DSP_ALLOW_READ` | `true` | CLI reads, catalog, metadata and OData queries (including cache hits) |
| `DSP_ALLOW_WRITE` | `false` | Object create/update (including deployment), folder create/move, connection create/edit, task chain and replication flow control |
| `DSP_ALLOW_DELETE` | `false` | Object deletion, independent of `DSP_ALLOW_WRITE` |
| `DSP_ALLOW_EXTENDED_CLI` | `false` | Unlocks the 123 extended CLI commands (users, roles, dbusers, Space lifecycle, marketplace, tasks, job-status, workload, …). Writes and deletes still need `DSP_ALLOW_WRITE` / `DSP_ALLOW_DELETE`. Over HTTP the `admin` role is required. `login`, `logout`, `config` and `help` stay blocked |
| `DSP_ALLOWED_WRITE_SPACES` | empty | Exact, case-sensitive Space IDs for writes and deletes, comma-separated, no wildcards. Empty allows none |
| `DSP_ALLOW_WRITE_OBJECT_PREFIXES` | empty | Case-sensitive name prefixes for create/update/delete/move (`ABZ*` and `ABZ` are equivalent). Every name in a payload, including replication flow targets, must match. Empty = no name restriction |
| `DSP_ALLOW_READ_OBJECT_PREFIXES` | empty | Independent prefixes for object reads, lists, catalog/search, metadata and queries. Write prefixes do not grant read access |
| `DSP_PROTECTED_OBJECT_PREFIXES` | empty | Objects that are **never** created, updated, deleted or moved, e.g. models fixed by hand in the Data Builder. Checked against `--technical-name` and every name in a payload, including replication flow target tables |
| `DSP_AM_VALIDATION` | `warn` | Local Analytic Model validation on `objects analytic-models create/update` through `datasphere_cli_run`: `warn` (findings in `warnings[]`), `block` (reject before the CLI runs) or `off`. `update_object` always validates unless `validate: false` |
| `DSP_VIEW_VALIDATION` | `warn` | Local view checks (`validate_view`: uiModel connector geometry, compound/representative keys of dimensions, NULL foreign keys) on `objects views create/update` through `datasphere_cli_run` and in `update_object`: `warn` (findings in `warnings[]`), `strict` (connector offset/stub, unreadable uiModel, missing/invalid representative key or compound key sequence and NULL association keys block before anything is sent; other findings stay warnings) or `off`. Unknown values mean `warn` |
| `DSP_MIN_DELTA_INTERVAL_SECONDS` | `3600` | Minimum replication flow delta interval (0–86400) for create/update and for start/resume. `0` disables the guard |
| `DSP_ALLOWED_OBJECT_PREFIXES` | – | **Removed.** A non-empty value stops startup. Move the value to the read/write prefix variables |

Example:

```dotenv
DSP_ALLOW_WRITE=true
DSP_ALLOWED_WRITE_SPACES=DEV_SPACE,TEST_SPACE
DSP_ALLOW_WRITE_OBJECT_PREFIXES=Z_MCP_
DSP_ALLOW_READ_OBJECT_PREFIXES=Z_MCP_,SOURCE_
DSP_PROTECTED_OBJECT_PREFIXES=Z_MCP_FIXED_
```

### Datasphere CLI

| Variable | Default | Description |
|---|---|---|
| `DSP_CLI_PATH` | auto-detect | Path to `terminal.js` of `@sap/datasphere-cli` (or `datasphere.cmd` / the `datasphere` binary) |
| `DSP_CLI_TIMEOUT_SECONDS` | `120` | Default timeout per CLI call, clamped to 30–600 |
| `DSP_CLI_HOME` | `~/.dsp-mcp-datasphere/cli-home/<id>` | Private CLI cache home per tenant/client/token file. `global` = share the user's global CLI cache (not recommended) |
| `DSP_CLI_HOME_MODE` | `shared` (stdio) | `per-call` = temporary HOME per call. Always per-call over HTTP |
| `DSP_CLI_SECRETS_MODE` | `access-token` | Content of the temporary CLI secrets file: `access-token` (`tenantUrl` + `access_token` only) or `full` (stdio only, adds refresh token and client fields) |
| `DSP_CLI_CONCURRENCY` | `4` | Global limit of parallel CLI processes |
| `DSP_CLI_TENANT_CONCURRENCY` | `DSP_CLI_CONCURRENCY` | Parallel CLI processes per tenant |
| `DSP_CLI_USER_CONCURRENCY` | `2` | Parallel CLI processes per user |
| `DSP_CLI_CACHE_ENABLED` | `true` | Cache successful read-only CLI results |
| `DSP_CLI_CACHE_TTL_MS` | `300000` | TTL of the CLI read cache (5 min) |

### HTTP robustness and caches

| Variable | Default | Description |
|---|---|---|
| `DSP_HTTP_TIMEOUT_SECONDS` | `120` | Per-attempt timeout for REST/OData requests (1–600) |
| `DSP_HTTP_RETRIES` | `2` | Retries for GET/HEAD on connection errors and 429/502/503/504, honoring `Retry-After` (0–5). POST control actions are never retried |
| `DSP_PARALLEL_REQUESTS` | `12` | Parallel requests in `get_space_runs_in_window` (1–32) |
| `DSP_CACHE_ENABLED` | `true` | Metadata/service document/catalog cache |
| `DSP_CACHE_TTL_MS` | `900000` | TTL of the metadata cache (15 min) |
| `DSP_QUERY_CACHE_ENABLED` | `true` | Cache for identical OData query URLs |
| `DSP_QUERY_CACHE_TTL_MS` | `120000` | TTL of the query cache (2 min) |

Cache keys always include the tenant and the user, so results filtered by Data Access Controls never leak between users.

### Server mode (HTTP)

| Variable | Default | Description |
|---|---|---|
| `DSP_TRANSPORT` | `stdio` | `stdio` or `http-streamable` (`http` is accepted as an alias) |
| `DSP_HTTP_ADDR` | `127.0.0.1:8080` | Bind address `host:port` (containers: `0.0.0.0:8080`) |
| `DSP_PUBLIC_URL` | – | External base URL for connect links, the OAuth callback and resource metadata. Must be `https://` for per-user tenants |
| `DSP_ALLOW_INSECURE_PUBLIC_URL` | `false` | Allows an `http://` public URL (local tests only) |
| `DSP_TRUST_PROXY` | `0` | Number of trusted reverse proxies for client IPs (Cloud Foundry gorouter: `1`) |
| `DSP_ALLOWED_ORIGINS` | empty | Browser origins allowed to call MCP routes. Empty = requests with an `Origin` header are rejected (DNS rebinding protection) |
| `DSP_MULTI_ROUTE` | `false` | Enables the aggregated read-only route `/multi/mcp` |
| `DSP_HTTP_MAX_BODY_BYTES` | `1048576` | Request body limit |
| `DSP_HTTP_WORKSPACE` | unset | Server directory for `working_directory` / `--file-path`. Unset = server file paths are disabled over HTTP; inline `--input` always works |
| `DSP_RATE_LIMIT_PER_MINUTE` | `0` | Requests per minute per user on MCP routes (`0` = off) |
| `DSP_CONNECT_RATE_LIMIT_PER_MINUTE` | `20` | Requests per minute per IP on `/connect` and `/callback` |
| `DSP_AUDIT` | `off` (stdio), `stderr` (HTTP) | `off`, `stderr`, `file` or `both` |
| `DSP_AUDIT_FILE` | – | JSON-Lines audit file (required for `file`/`both`) |

### Client authentication (HTTP)

| Variable | Default | Description |
|---|---|---|
| `DSP_OIDC_ISSUER` | – | IAS/OIDC issuer, `https://` required |
| `DSP_OIDC_AUDIENCE` | – (required with issuer) | Expected audience (client ID of the IAS application) |
| `DSP_OIDC_JWKS_URI` | discovered | JWKS endpoint override |
| `DSP_OIDC_ALGORITHMS` | `RS256,ES256` | Accepted signature algorithms |
| `DSP_OIDC_CLOCK_TOLERANCE_SECONDS` | `30` | Clock skew tolerance (0–300) |
| `DSP_OIDC_ROLE_CLAIM` | `groups` | Claim that carries the IAS groups |
| `DSP_OIDC_ROLE_MAP` | empty | `GROUP:profile,…` with the profiles `viewer`, `operator`, `developer`, `admin` |
| `DSP_OIDC_SCOPE_CLAIM` | `scope` | Claim with direct scopes (XSUAA style) |
| `DSP_OIDC_SCOPE_PREFIX` | empty | Prefix stripped from scopes, e.g. `<xsappname>.` |
| `DSP_OIDC_DEFAULT_PROFILE` | none (403) | Profile for authenticated users without a mapped group |
| `DSP_OIDC_VCAP_SERVICE` | – | BTP: take issuer and audience from the bound IAS (`identity`) or XSUAA service. An `xsuaa` binding also derives JWKS `<url>/token_keys`, issuer `<url>/oauth/token` and scope prefix `<xsappname>.` unless overridden |
| `DSP_OIDC_ALLOW_INSECURE_ISSUER` | `false` | Allows a non-HTTPS issuer (tests only) |
| `DSP_API_KEYS` | empty | `key:profile[:name],…`, keys of at least 32 characters `[A-Za-z0-9_-]` |
| `DSP_API_KEYS_REF` | – | Same value as a secret reference (`env:`, `file:`, `vcap:`) |
| `DSP_OAUTH_FACADE` | `false` | Advertise this server as an OAuth AS with DCR. Requires `DSP_PUBLIC_URL`, OIDC, upstream credentials and an encryption key |
| `DSP_OAUTH_FACADE_UPSTREAM` | auto | `ias` or `xsuaa` (otherwise detected from VCAP / issuer URL) |
| `DSP_OAUTH_UPSTREAM_CLIENT_ID` | VCAP `clientid` or `DSP_OIDC_AUDIENCE` | Confidential client used to talk to the upstream IdP |
| `DSP_OAUTH_UPSTREAM_CLIENT_SECRET_REF` | VCAP `clientsecret` | Secret reference for the upstream client (`env:` / `file:` / `vcap:`) |
| `DSP_OAUTH_UPSTREAM_AUTHORIZE_URL` / `_TOKEN_URL` / `_SCOPE` | IdP defaults | Optional upstream endpoint and scope overrides |
| `DSP_OAUTH_FACADE_TOKEN_FIELD` | `access_token` | Upstream field mapped to `access_token` for MCP clients (`access_token` or `id_token`) |
| `DSP_OAUTH_FACADE_KEY` / `_REF` | `DSP_VAULT_KEY` derive | 32-byte key for sealed DCR client IDs and authorize state |
| `DSP_OAUTH_FACADE_LOOPBACK_ONLY` | `false` | Restrict DCR redirect URIs to loopback HTTP |

### Per-user identity and token vault (HTTP)

| Variable | Default | Description |
|---|---|---|
| `DSP_VAULT` | `file` | `file` (encrypted, needs a key) or `memory` (users reconnect after a restart) |
| `DSP_VAULT_DIR` | `<install-root>/.vault` | Directory of the file vault |
| `DSP_VAULT_KEY` | – | 32-byte key, base64. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` |
| `DSP_VAULT_KEY_FILE` | – | Key from a file |
| `DSP_VAULT_KEY_REF` | – | Key as a secret reference, e.g. `vcap:dsp-mcp-secrets/vaultKey` |
| `DSP_VAULT_KEY_PREVIOUS` | – | Old keys for rotation (decrypt only, comma-separated) |
| `DSP_CONNECT_IDENTITY_CHECK` | `email` | `email` = the Datasphere user must match the MCP user's email. `off` disables the check |
| `DSP_CONNECT_TICKET_TTL_MINUTES` | `10` | Validity of the personal connect link (1–60) |

## First steps after login

Consumption (no CLI needed):

1. `login_interactive`
2. `test_connection` or `search_catalog`
3. `get_analytical_fields` → `query_analytical_model`, or `list_relational_entities` → `get_relational_metadata` → `query_relational_entity`

Design time (CLI required):

1. `datasphere_cli_status`
2. `datasphere_cli_run` with `["spaces","list"]`
3. `list_table_names`, `read_object`, `list_folders`, …

Quality loop for modelling changes (the server also sends this as `instructions` to every MCP client):

1. After creating or updating a view or Analytic Model: `validate_view` / `validate_analytic_model` (with `space_id`), fix the findings.
2. After deployment: `audit_model_data` with `space_id` and `technical_name` (source, measures and dimensions are detected automatically). Fix `errors`, explain or fix `warnings`; `skipped[]` lists checks that could not run (e.g. source not exposed for consumption).
3. Optional for operators: `DSP_VIEW_VALIDATION=strict` blocks definite view/layout bugs before anything is written.

Continue with the [tool reference](tool-reference.md) and the [architecture and modeling guide](architecture.md).
