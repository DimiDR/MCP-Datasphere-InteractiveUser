# Development

How to build, test and release the server.

## Build and run

```bash
npm install
npm run build          # tsc: src/ → dist/
npm start              # node dist/index.js (stdio)
npm run start:http     # node dist/index.js --transport=http-streamable
npm run dev            # tsx src/index.ts (no build step)
npm run login          # tsx src/cli-login.ts: write the token file without starting the MCP
```

Requirements: Node.js 22 or later. TypeScript and `tsx` are dev dependencies.

## Tests

```bash
npm test               # build + all offline tests (node --test)
npm run test:http      # HTTP transport and per-user identity only
npm run test:tenants   # tenant registry and request context only
```

The suite contains 244 tests in `scripts/*.test.mjs`. They run **offline**: the CLI is replaced by a fake process, and HTTP is mocked or served locally. They make no tenant changes. Coverage includes:

| Test file | Area |
|---|---|
| `policy.test.mjs`, `read-policy.test.mjs` | Safeguards, CLI command allowlist, read prefixes |
| `cli-wrapper.test.mjs`, `cli-extended.test.mjs`, `cli-cache.test.mjs` | CLI runner, extended commands and required options, private CLI home |
| `odata.test.mjs`, `counts.test.mjs`, `tables.test.mjs` | OData parameters/paging, counts, table inventory |
| `monitoring.test.mjs`, `consent-rf.test.mjs`, `replication-guard.test.mjs` | Monitoring tools, consent, replication flow guard, HTTP retry/timeout |
| `folders.test.mjs`, `connections.test.mjs`, `object-transform.test.mjs` | Folders, CLI connections, `prepare_object_copy` |
| `object-update.test.mjs`, `am-validate.test.mjs`, `object-tools.test.mjs` | `update_object`, analytic model validation, CSV check, preview view, `read_object` |
| `view-validate.test.mjs`, `model-audit.test.mjs` | `validate_view` (`warn`/`strict`/`off`), `audit_model_data`, MCP `SERVER_INSTRUCTIONS` |
| `oauth.test.mjs`, `oauth-facade.test.mjs`, `context.test.mjs`, `tenants.test.mjs`, `http.test.mjs`, `peruser.test.mjs` | Tokens, OAuth AS facade/DCR, request context, tenants, HTTP auth/routes, per-user vault and isolation |

`npx tsx scripts/smoke-cli.ts` is a manual, **read-only** check against a real tenant (requires a valid login).

## Adding or changing a tool

1. Register the tool in `src/tools.ts` with `server.tool(name, description, zodShape, handler)`. Other forms fail at startup.
2. Add the tool to `TOOL_SCOPES` in `src/tool-policy.ts`. A test fails for tools without an entry, and an unknown tool fails closed at runtime.
3. Route all tenant access through the existing clients (`datasphere.ts`, `monitoring.ts`, `datasphereCliRun`) so that safeguards, caching and audit apply.
4. Write offline tests.
5. Update [tool-reference.md](tool-reference.md), the variable list in [getting-started.md](getting-started.md#environment-variable-reference) and `.env.example` when variables change, and [CHANGELOG.md](CHANGELOG.md).

## Release checklist

1. Bump the version in `package.json`, `package-lock.json`, `SERVER_VERSION` (`src/tools.ts`) and `mta.yaml`.
2. Add a `CHANGELOG.md` entry (Keep a Changelog format).
3. `npm test` passes.
4. Review the docs for new tools, parameters and variables.
5. Tag the release. Rebuild and restart clients so that new tools are discovered.

CI (`.github/workflows/ci.yml`) runs `npm ci`, `npm test` and a Docker build without the CLI.
