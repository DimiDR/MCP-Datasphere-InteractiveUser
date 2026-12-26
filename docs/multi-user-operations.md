# Multi-user operations

This guide explains how to run the server as a shared HTTP service for several users and several Datasphere tenants: IAS/OIDC, roles, per-user Datasphere identity, the token vault, the CLI in server mode, Docker, SAP BTP Cloud Foundry, audit and a production checklist. The basics (routes, login flow, all variables) are in [getting-started.md](getting-started.md).

> **Summary:** Local stdio use needs none of this. For a server, set `DSP_TRANSPORT=http-streamable`, use IAS as OIDC login for the MCP clients, give every tenant `identity.mode: "per-user"` so that each user connects their own Datasphere account, configure an encrypted token vault and run **one** instance.

## Operating modes

| Mode | Start | Users | Datasphere identity | Writes |
|---|---|---|---|---|
| stdio (local) | `node dist/index.js` | one | own token (`.token.json` or `.token.<tenant>.json`) | per tenant policy |
| stdio, several tenants | plus `tenants.json` | one | one token per tenant | per tenant policy; state-changing tools need `tenant` |
| HTTP, shared identity | `DSP_TRANSPORT=http-streamable`, tenant `identity.mode: "shared"` | many | **one** operator-provided token per tenant | **always blocked** (read-only) |
| HTTP, per user (recommended) | as above, tenant `identity.mode: "per-user"` | many | each user connects their own account (`/connect`) | tenant policy ∧ role ∧ Datasphere rights |

Authorization always has three gates: the **tenant ceiling** (`tenants.json` / `DSP_ALLOW_*`), the **user role** (IAS group or API key profile) and the user's own **Datasphere authorizations** (scoped roles, Data Access Controls). Roles can only narrow the ceiling, never widen it.

The server is stateless. Every POST gets a fresh MCP server instance; there are no sessions and no legacy SSE endpoint. `GET`/`DELETE` on `/mcp` return 405.

## Roles and scopes

| Profile | Scopes | Typical user |
|---|---|---|
| `viewer` | `read` | Business users, analysts |
| `operator` | `read`, `task-run` | Operations (task chains, replication flows) |
| `developer` | `read`, `write`, `connections`, `task-run` | Developers |
| `admin` | all, including `delete` and `admin` | Platform administrators |

The tool → scope matrix lives in `src/tool-policy.ts` (`TOOL_SCOPES`). A test fails if a tool has no entry. Tools without a matching scope are hidden from the user and rejected on a direct call (`Forbidden: … needs scope …`, audit event `auth_scope_denied`). `datasphere_cli_run` also checks the command:

- `create`, `update`, `move-to-folder` → `write`
- `delete` → `delete`
- `spaces connections create/edit` → `write` + `connections`
- extended CLI commands → `admin` (plus `write`/`delete` for writing/deleting commands)

The scope of every tool is listed in the [tool reference](tool-reference.md).

## Setup

### 1. Tenant registry

Create `tenants.json` as described in [getting-started.md](getting-started.md#several-tenants-tenantsjson), with `"identity": { "mode": "per-user" }` for every tenant users should write to. Store secrets only as references (`env:`, `file:`, `vcap:`). Keep `allowDelete: false`.

### 2. Datasphere OAuth client (per tenant, Datasphere administrator)

1. *System → Administration → App Integration → OAuth Clients → Add*: Purpose **Interactive Usage**, grant **Authorization Code**.
2. Redirect URI: `<DSP_PUBLIC_URL>/callback`, e.g. `https://mcp.example.com/callback`. One callback serves all tenants, because the tenant is carried in the encrypted `state`.
3. Put the client ID into `tenants.json` and the secret into your secret store. Reference it with `clientSecretRef`.
4. Choose the refresh token validity (default 30 days). After it expires, the server answers `RECONNECT_REQUIRED`.

### 3. IAS application for the MCP login (IAS administrator)

- On BTP, the simplest way is the IAS service from `mta.yaml` (service `identity`, plan `application`). Then `DSP_OIDC_VCAP_SERVICE=<instance-name>` is enough, because issuer and audience come from the binding.
- Otherwise configure it manually: `DSP_OIDC_ISSUER=https://<ias-tenant>.accounts.ondemand.com` and `DSP_OIDC_AUDIENCE=<client-id-of-the-ias-application>` (mandatory).
- Create groups, deliver them in the token (attribute `groups`) and map them:
  `DSP_OIDC_ROLE_MAP=DSP_MCP_VIEWER:viewer,DSP_MCP_OPERATOR:operator,DSP_MCP_DEVELOPER:developer,DSP_MCP_ADMIN:admin`.
- Users without a mapped group get 403, unless `DSP_OIDC_DEFAULT_PROFILE` is set.
- MCP clients send the IAS token as `Authorization: Bearer …`. Clients with OAuth support discover IAS via `/.well-known/oauth-protected-resource`.
- **XSUAA instead of IAS:** use `xs-security.json` (scopes `read` … `admin`, role templates Viewer/Operator/Developer/Admin). Point `DSP_OIDC_ISSUER`/`DSP_OIDC_AUDIENCE` to the XSUAA instance and set `DSP_OIDC_SCOPE_PREFIX=<xsappname>.`. The scopes are then taken over directly. With `DSP_OIDC_VCAP_SERVICE` on an `xsuaa` binding and no explicit overrides, the server derives `issuer=<url>/oauth/token`, `jwksUri=<url>/token_keys` and `scopePrefix=<xsappname>.`. Facade authorize/token URLs stay on `<url>`.

### 4. OAuth Authorization Server facade (optional, Dynamic Client Registration)

HTTP MCP clients that know **only the MCP URL** and have no pre-configured client credentials (for example SAP Joule) can treat this server as an OAuth 2.0 authorization server (`DSP_OAUTH_FACADE=true`, default off). Existing login behaviour is unchanged when the flag is off.

- **Discovery:** `authorization_servers` in `/.well-known/oauth-protected-resource` points at `DSP_PUBLIC_URL`. `/.well-known/oauth-authorization-server` and the alias `/.well-known/openid-configuration` publish `authorization_endpoint`, `token_endpoint` and `registration_endpoint` under `/oauth/*`.
- **DCR (`POST /oauth/register`):** issues a stateless sealed `client_id` (`dspdcr.…`) and, unless the client uses `token_endpoint_auth_method: "none"`, a `client_secret` (RFC 7591). Redirect URIs must be HTTPS or loopback HTTP; `DSP_OAUTH_FACADE_LOOPBACK_ONLY=true` accepts only loopback. Loopback redirects may differ only in port (RFC 8252 §7.3).
- **Login proxy:** `/oauth/authorize` redirects to the upstream IdP (IAS or XSUAA) with its own PKCE. `/oauth/callback` exchanges the upstream code and issues a short-lived **opaque** single-use code (120 s, stored in process memory). Upstream tokens are not placed in the client redirect URL. `/oauth/token` verifies PKCE and returns the upstream token (`DSP_OAUTH_FACADE_TOKEN_FIELD=access_token|id_token`). JWT checks in `auth/verifier.ts` stay unchanged.
- **Upstream:** `DSP_OAUTH_FACADE_UPSTREAM=ias|xsuaa` (otherwise auto-detected from the VCAP label or `DSP_OIDC_ISSUER`). Client ID/secret: `DSP_OAUTH_UPSTREAM_CLIENT_ID`, `DSP_OAUTH_UPSTREAM_CLIENT_SECRET_REF` (`env:` / `file:` / `vcap:`, never inline) or the `DSP_OIDC_VCAP_SERVICE` binding (`url`, `clientid`, `clientsecret`). Authorize/token URLs and scope have IdP defaults and can be overridden. Encryption: `DSP_OAUTH_FACADE_KEY` / `_REF`, otherwise derived from `DSP_VAULT_KEY`.
- Register **`<DSP_PUBLIC_URL>/oauth/callback`** as a redirect URI at the upstream client (Authorization Code + refresh). Startup fails closed if `DSP_PUBLIC_URL`, OIDC verification, upstream credentials or an encryption key is missing.
- `/oauth/token` 400/401 failures are audited as `oauth_facade_token` with a structured reason and without tokens or secrets.

### 5. API keys for automation

Use `DSP_API_KEYS=key:profile[:name],…` (keys of at least 32 characters) or `DSP_API_KEYS_REF=vcap:<service>/apiKeys`. API keys are meant for automation. On `per-user` tenants they cannot connect a Datasphere account while `DSP_CONNECT_IDENTITY_CHECK=email` (the default) is active, because they have no email to compare.

### 6. Token vault

- Key: `DSP_VAULT_KEY` (32 bytes, base64), `DSP_VAULT_KEY_FILE` or `DSP_VAULT_KEY_REF=vcap:…`.
- Storage: `DSP_VAULT=file` (default, directory `DSP_VAULT_DIR`, default `<install>/.vault`) or `memory` (users reconnect after a restart; the safe choice on Cloud Foundry without a volume).
- AES-256-GCM. Every ciphertext is bound to its slot `tenant|principal`, so a copied file does not decrypt in another slot. File names reveal neither tenant nor user.
- Rotation: set the new key as `DSP_VAULT_KEY` and the old one as `DSP_VAULT_KEY_PREVIOUS`. Entries are re-encrypted on the next read.
- Fail closed: without a key, the server does not start once a tenant is `per-user` (unless `DSP_VAULT=memory`).

### 7. User flow

See [Per-user login flow](getting-started.md#per-user-login-flow-identity-mode-per-user). Audit events: `connect_started`, `connect_completed`, `connect_failed`, `logout`.

Task chain consent is per user. `run_task_chain` and `retry_task_chain` check it with the caller's token. If consent is missing or expired, they stop and audit `consent_missing`. The server never grants consent on behalf of a user.

## The CLI in server mode

- Every CLI call gets its own directory (mode 0700) with a `secrets.json` (0600) that contains **only `tenantUrl` and `access_token`**: no refresh token, no client secret. It also gets a temporary HOME (a copy of the tenant template without `secrets.json`). Everything is removed in `finally`. At startup, stale `dsp-mcp-cli-*` directories older than one hour are removed.
- The access token is refreshed up front if it would not outlive the command's timeout.
- CLI discovery: `DSP_CLI_PATH` wins. Without it the server searches, in this order: `%APPDATA%\npm` (Windows), `datasphere` / `datasphere.cmd` on `PATH` (symlinks are resolved to the JS entry point), `$NPM_CONFIG_PREFIX`, `/usr/local/lib/node_modules`, `/usr/lib/node_modules`, `/opt/homebrew/lib/node_modules`, `~/.npm-global/lib/node_modules` and finally `npm root -g`. In containers, set a fixed `DSP_CLI_PATH`, e.g. `/usr/local/lib/node_modules/@sap/datasphere-cli/terminal.js`. The CLI is never started through a shell.
- After a CLI write (`create`, `update`, `delete`, `move-to-folder`), the cache of the affected tenant (all its users) is cleared over HTTP or with several tenants. Other tenants keep their caches. Single-tenant stdio clears everything.
- Fair queue: per user `DSP_CLI_USER_CONCURRENCY` (default 2), per tenant `DSP_CLI_TENANT_CONCURRENCY`, global `DSP_CLI_CONCURRENCY` (default 4).
- Server file paths (`working_directory`, `--file-path`, `file_path`) are **disabled** over HTTP unless `DSP_HTTP_WORKSPACE` is set. Then only paths inside that directory are allowed, with symlinks resolved. Inline JSON via `--input` always works. Creating or editing connections (file only) therefore needs the workspace.
- `DSP_CLI_SECRETS_MODE=full` is rejected over HTTP.

## Deployment

### Docker

```bash
docker build -t dsp-mcp .                     # includes the official CLI
# docker build --build-arg INSTALL_DATASPHERE_CLI=false -t dsp-mcp .   (without the CLI)
docker run -d --name dsp-mcp -p 8080:8080 \
  --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m \
  -v dsp-mcp-data:/data \
  -v $PWD/tenants.json:/app/tenants.json:ro \
  --env-file mcp.env dsp-mcp
```

The image uses `node:22-alpine`, `tini` as PID 1, a non-root user and a `HEALTHCHECK` on `/health`. The vault lives under `/data/vault` and the CLI template under `/data/cli-home`; temporary CLI files go to the tmpfs. Terminate TLS in front of the container (reverse proxy or gorouter). `DSP_TRUST_PROXY=1` is set in the image.

### SAP BTP Cloud Foundry

- **MTA:** `mta.yaml` (Node.js buildpack, IAS application, user-provided service `dsp-mcp-secrets`, `instances: 1`, health check `/health`). Build and deploy with `mbt build && cf deploy mta_archives/dsp-mcp_<version>.mtar`.
- **Docker image:** `manifest.yml` with `DSP_TENANTS_JSON` as a variable.
- Secrets: `cf create-user-provided-service dsp-mcp-secrets -p '{"vaultKey":"…","devClientSecret":"…","apiKeys":"…"}'`. In the configuration, reference them only as `vcap:dsp-mcp-secrets/<key>`. The same pattern works for the BTP Credential Store via its binding or a file reference.
- Cloud Foundry has no persistent disk. Use `DSP_VAULT=memory` (users reconnect after a restart), or a volume service with `DSP_VAULT=file` and `DSP_VAULT_DIR` for durable tokens.

### Why exactly one instance

Single-flight token refresh, rate limits, the CLI queue, the single-use nonces of `/connect`/`/callback` and the in-memory OAuth facade authorization codes are all **per process**. Several instances would invalidate each other's tokens when refresh tokens rotate, and would multiply the limits. Scale vertically, or run one instance per group of tenants.

## Audit

`DSP_AUDIT=stderr|file|both|off` (default: `stderr` for HTTP, `off` for stdio). For `file`/`both`, set `DSP_AUDIT_FILE` (JSON Lines, mode 0600).

Events: `server_start`, `tool_call_start`, `tool_call_end`, `auth_failed`, `auth_scope_denied`, `safety_blocked`, `rate_limited`, `token_refresh`, `connect_started`, `connect_completed`, `connect_failed`, `consent_missing`, `logout`, `extended_cli_command`, `oauth_facade_dcr`, `oauth_facade_callback`, `oauth_facade_token`. Every event carries `requestId`, `user` and `tenant`. Tokens, secrets, passwords, `Authorization` headers and JWT patterns are redacted centrally, and long values are truncated. Audit logs contain user and object names, so agree on retention and access with your data protection officer.

## Production checklist

- [ ] `DSP_TRANSPORT=http-streamable`, `DSP_PUBLIC_URL` with `https://`, TLS in front of the server
- [ ] OIDC (IAS) with audience **or** API keys configured (HTTP does not start without them)
- [ ] `DSP_OIDC_ROLE_MAP` maintained; no `DSP_OIDC_DEFAULT_PROFILE` above `viewer`
- [ ] All tenants with write access use `identity.mode: "per-user"` (shared identity is read-only over HTTP anyway)
- [ ] `allowDelete: false` (default); `writeSpaces` and `writeObjectPrefixes` set narrowly; `protectedObjectPrefixes` for hand-maintained objects
- [ ] Vault key from a secret store; rotation process documented
- [ ] Redirect URI `<DSP_PUBLIC_URL>/callback` registered at the Interactive Usage client of every per-user tenant
- [ ] Optional `DSP_OAUTH_FACADE`: enable only when MCP clients need DCR; register `<DSP_PUBLIC_URL>/oauth/callback` at the upstream IdP; set secret refs and an encryption key
- [ ] `DSP_CONNECT_IDENTITY_CHECK=email` (default) kept
- [ ] `instances: 1`
- [ ] `DSP_ALLOWED_ORIGINS` only if browser clients need it
- [ ] `DSP_RATE_LIMIT_PER_MINUTE` set (e.g. 120)
- [ ] `DSP_MULTI_ROUTE` only if needed (read-only)
- [ ] `DSP_HTTP_WORKSPACE` only if file payloads on the server are needed
- [ ] Audit sink connected, retention agreed
- [ ] Tested with two real users with different rights (caches, tokens, consent, SSO behavior)

## Known limits of the server mode

- SAML 2.0 bearer assertion (API Access client) as an alternative per-user flow is **not** implemented.
- The CLI is still started as one process per call. A direct REST implementation of the CLI commands is not part of 2.3.1.
- Whether the CLI covers every command with an access token alone (the documented minimal secrets file), and whether SSO at `/connect` works without a password prompt, must be confirmed with real users in the target tenant. As a fallback in stdio only, use `DSP_CLI_SECRETS_MODE=full`.
- `mta.yaml` and `manifest.yml` are templates. The IAS configuration (group attribute, redirect URIs of the MCP clients) depends on the landscape.
