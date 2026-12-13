# Changelog

All notable changes to the SAP Datasphere Interactive Usage MCP are documented here.
Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/). Entries before 1.4.0 were reconstructed from the Git history;
the package version stayed at 1.3.0 during that period, so they are grouped by date.

## [2.3.1] - 2026-12-13

Fixes aus dem Live-Test der 2.3.0-Funktionen gegen einen Sandbox-Tenant (CLI 2026.22). 61 Tools.

### Behoben
- **`get_object_deploy_status` / `update_object`: echte Status-Werte.** Die CLI-Liste liefert `Deployed` und
  `LocalChangesToDeploy` (gespeichert, nicht deployt; z. B. nach `--no-deploy`), nicht „Changes to Deploy“. `deployed`,
  `needs_attention` und `changes_not_deployed` werden jetzt aus dem Status abgeleitet (unbekannte Werte: nur
  `needs_attention`). `update_object` meldet in `before`/`after` zusätzlich den Repository-Status (eine Listenabfrage
  vor und nach dem Speichern).
- **Keine Schein-Zeitstempel mehr.** Die CLI-Liste kennt nur die Felder `technicalName` und `status`; der Read-Export von
  SQL-Views und Local Tables enthält keine Änderungs-/Deploy-Daten. Neues Feld `dates_available`. Platzhalter
  `modificationDate: 0` im `uiModel` wurden bisher als Datum gewertet (`Date.parse("0")` = Jahr 2000, daraus
  `changes_not_deployed: false`); sie werden ignoriert, Epoch-Werte werden als ISO-Zeitstempel ausgegeben.
- **`validate_analytic_model`: keine Fehlalarme bei im Data Builder erstellten Modellen.** Die Association eines AM
  verweist auf AM-Elemente; duplizierte Attribute (z. B. `<Schlüssel>_<Dimension>`, `duplicated: true`) zeigen per
  `attributeMapping` auf die Faktspalte. Diese Namen werden jetzt aufgelöst, statt `AM_ASSOCIATION_COLUMN_MISSING` /
  `AM_COMPOUND_KEY_MAPPING_ATTRIBUTE_MISSING` zu melden.
- **`move_objects_to_folder`** prüft Schreib-Präfixe und `DSP_PROTECTED_OBJECT_PREFIXES` für alle Objekte vor dem ersten
  CLI-Aufruf (bisher liefen Ordner-/Typ-Abfragen vorher; geschrieben wurde auch damals nichts).
- CLI-Fehlerhinweise: Die Meldung „installation is outdated … to update“ löste bei einem fehlgeschlagenen `read` den
  `update`-Hinweis aus. Befehlsspezifische Hinweise prüfen jetzt den CLI-Befehl und ignorieren die Outdated-Meldung.

### Live bestätigt (keine Änderung nötig)
- `update_object`: ohne bzw. mit `confirm_overwrite: false` abgelehnt; Update mit `folder` behält den Ordner; ein Update
  ohne `_meta` lässt die Ordnerzuordnung unverändert; `upsert: true` legt neue Views samt Ordner an.
- `prepare_table_preview_view`: die erzeugte View deployt und ist über die Consumption-API lesbar.
- `create` mit `folderAssignment` auf einen nicht existierenden Ordner wird von SAP ohne Fehler gespeichert, der Ordner
  ist danach `null`. Ordner-Technical-Names: `Folder_` + 8 Großbuchstaben (keine Ziffern).
- Tests: 177.

## [2.3.0] - 2026-12-13

Bestehende Objekte ändern (`update`), Analytic-Model-Validierung vor dem Deploy und Diagnose-Werkzeuge. Schließt bzw.
verbessert Punkte aus `MCP-Limitations.md` (Praxistest, 13.12.2026). 61 Tools.

### Behoben
- **`update` für alle Objekttypen** (Views, Local Tables, Analytic Models, Replication Flows, Task Chains, …; #2, #23):
  `objects <type> update` lässt jetzt `--technical-name` zu und verlangt es. Die CLI ruft `PUT …/{technicalName}` auf
  (Discovery: Pflicht-Pfadparameter); bisher lehnte der Safeguard die Option ab (`unsupported option --technical-name`) und
  ohne sie fragte die CLI interaktiv nach. Fehlt die Option, wird sofort mit klarer Meldung abgelehnt.
- Safeguards für `update`: der Payload muss genau das Objekt `--technical-name` in seiner Wurzel (`definitions`,
  `replicationflows`, …) enthalten (kein Überschreiben unter falschem Namen), wird immer geprüft und als Snapshot an die
  CLI gegeben; Schreibschalter, Write-Spaces und Write-Präfixe gelten unverändert. Löschen bleibt unverändert gesperrt.
- `create` mit `--technical-name` und ein fehlgeschlagenes `create` auf ein bestehendes Objekt liefern jetzt einen Hinweis
  auf `update` / `update_object` (#3).

### Hinzugefügt
- **`update_object`** (Scope `write`, #2, #3, #23): ändert ein bestehendes Objekt nicht-interaktiv. Verlangt
  `confirm_overwrite: true`, prüft Existenz (sonst Fehler oder `upsert: true` → `create`), Payload-Name, optional
  `no_deploy`, `folder` (setzt `_meta.dependencies.folderAssignment`, Read-Back meldet, ob SAP ihn übernommen hat, #8),
  validiert Analytic Models vorher (blockiert bei Fehlern, außer `allow_validation_errors`) und liefert Vorher/Nachher-
  Änderungs- und Deploy-Datum.
- **`validate_analytic_model`** (Scope `read`, #11, #12, #21): lokale Design-Time-Prüfung der Regeln aus
  `cli-knowledge` E.2.2/E.3.0–E.3.2, optional gegen die per CLI gelesenen Fakt-/Dimensionsquellen: Mapping-Attribut je
  Dimension (`usedForDimensionSourceKey`, „no mapping attribute found for dimension“), FK-Texte/-Annotationen,
  Representative Key bei Compound Keys, jeder Dimensionsschlüssel im Association-`on` gemappt und als Attribut
  exponiert (z. B. `ControllingArea`, `ChartOfAccounts`), Join-Typen, generierte Zeitdimensionen
  (`SAP.TIME.VIEW_DIMENSION_DAY` braucht eine `cds.Date`-Spalte, CALWEEK/CALMONTH sind DAY-Attribute), Measures existieren
  und sind im Fakt Measures, keine doppelt gemappte Spalte, Hierarchie-Level, Variablen; listet Auxiliary Measures (#19).
  Meldungen mit Pfad und konkretem Fix.
- **Automatische AM-Prüfung** in `datasphere_cli_run` bei `objects analytic-models create/update`
  (`DSP_AM_VALIDATION=warn|block|off`, Standard `warn`: Befunde in `warnings[]`).
- **`DSP_PROTECTED_OBJECT_PREFIXES`** (tenants.json: `policy.protectedObjectPrefixes`): Objekte mit diesen Präfixen werden
  nie angelegt, geändert, gelöscht oder verschoben – geprüft für `--technical-name` und alle Namen im Payload inkl.
  Replication-Flow-Zieltabellen. Schützt z. B. im Data Builder korrigierte AMs (#21).
- **Replication Flows, Zieltabellen mit `metadata.isNew: true`** (#1): Warnung vor dem Speichern; nach erfolgreichem
  `create`/`update` prüft der MCP per `objects local-tables list`, ob die Zieltabellen existieren
  (`post_checks.replication_targets`, fehlende Tabellen als Warnung mit Abhilfe).
- **`read_object`** (Scope `read`, #10): kompakter Read ohne `editorSettings` (uiModel, 0,3–1,5 MB), optional weitere
  Sektionen weglassen, bei Überlänge nur Strukturübersicht; enthält Änderungs-/Deploy-Datum.
- **`get_object_deploy_status`** (Scope `read`, #22): Repository-Status (`--select technicalName,status`) plus
  `modificationDate`/`deploymentDate` und `changes_not_deployed` für bis zu 25 Objekte.
- **`validate_csv_for_local_table`** (Scope `read`, #18, #20): CSV-Vorprüfung gegen die Tabellendefinition (Header,
  Pflicht-/Key-Spalten, doppelte Keys, Typen inkl. Decimal-Precision/Scale, Datum `YYYY-MM-DD`, String-Länge) und
  Leerwerte: Der CSV-Upload speichert Leerstrings (auch `""`) als **NULL**; betroffene Spalten werden mit dem
  NULL-toleranten Filter `(X = '' OR X IS NULL)` gemeldet. Zeilen hochladen kann der MCP nicht: weder CLI (Discovery
  2026.10/2026.24) noch eine dokumentierte REST-API schreiben Local-Table-Inhalte; das Ergebnis nennt UI-Schritte und
  Alternativen.
- **`prepare_table_preview_view`** (Scope `read`, #7, #17, #24): erzeugt lokal den JSON-Payload einer für Consumption
  freigegebenen SQL-View über eine Local Table, optional mit `<SPALTE>__STATE` (NULL/EMPTY/VALUE). Anlegen bleibt ein
  expliziter `create`.
- `get_replication_flow_object_messages` (#4): `objects_needing_attention` (Objekte in ERROR/RETRYING/FAILED mit
  Fundstelle im Monitor und typischen Ursachen) und `latest_run_v2_problem_messages` aus dem v2-Task-Log inkl.
  Kind-Logs. Das Objekt-Log des Monitors bleibt per dokumentierter API nicht verfügbar.
- `move_objects_to_folder` / `move-to-folder` für Typen ohne CLI-Move (Analytic Models, Fact Models): klare Anleitung
  (`folderAssignment` im Create-Payload oder `update_object` mit `folder`) statt „not found“ (#8).
- Tests: `scripts/object-update.test.mjs` (Policy, Schutzpräfixe, Ende-zu-Ende gegen eine Fake-CLI ohne Tenant),
  `scripts/am-validate.test.mjs`, `scripts/object-tools.test.mjs`. 170 Tests.

### Geändert
- Tests, die `update` ohne `--technical-name` autorisierten, wurden angepasst (die echte CLI kann das nicht
  nicht-interaktiv). `docs/CLI.md`, `docs/OBJECT_PREPARATION.md`, `.env.example`, README aktualisiert. Status aller 24
  Punkte: `docs/MCP-Limitations-Status-2.3.0.md`.

### Bewusst nicht umgesetzt (SAP-seitig)
- Zeilen in Local Tables schreiben (#18), Quellobjekte/-spalten einer Verbindung auflisten (#5, #14), Objekt-Log des
  Monitors (#4), Load-Type-Enum „Initial Only“ ohne verifiziertes Template (#6), CDS-View ohne Key (#13), 403 auf nicht
  freigegebene Views anderer Spaces (#15), Auxiliary Measures im `$metadata` (#19), ungespeicherte Editor-Entwürfe (#22).
- Generator für Graphical-View-`uiModel` inkl. Union (#9, #16): MCP-seitig machbar, aber nicht Teil dieses Releases.

## [2.2.1] - 2026-12-12

Fix: kein 90-Sekunden-Hänger mehr, wenn bei einem CLI-Befehl eine Pflichtoption fehlt. 55 Tools.

### Behoben
- Fehlt einem CLI-Befehl eine Pflichtoption (z. B. `tasks logs list` ohne `--objectname`), fragt die SAP-CLI
  interaktiv auf stdin nach (`? Provide a value for option --objectname`) und hing bis zum Timeout (90 s).

### Hinzugefügt
- **Statische Pflichtoption-Prüfung** (`requiredOptions` / `requiredAnyOf` in `src/cli-extended.ts`): 112 der 123
  erweiterten Befehle haben Pflichtoptionen (abgeleitet aus den Pflicht-Pfad-/Query-Parametern und dem Pflicht-Body der
  Discovery 2026.24; 103 mit `requiredOptions`, 48 mit der Oder-Gruppe `--file-path` oder `--input`). Ein fehlender Wert wird
  vor dem CLI-Start sofort abgewiesen: `Missing required option(s) for 'tasks logs list': --objectname`. `-y` und
  `--opt=wert` zählen als angegeben; gültige Aufrufe werden nicht abgelehnt.
- **Laufzeit-Schutz** (`src/cli.ts`): Die CLI läuft mit geschlossenem stdin (`stdio: ignore`) und wird sofort beendet,
  sobald sie einen interaktiven Prompt ausgibt (`? Provide a value for option …`, `? … »`). Das Ergebnis ist
  `ok: false` mit klarer Fehlermeldung und dem Feld `interactive_prompt` (inkl. abgefragter Option) statt Timeout; Timer
  und Kill-Handle werden aufgeräumt, der Temp-Ordner entfernt wie bisher.
- Tests: Pflichtoptionen für alle erweiterten Befehle (fehlend abgelehnt, Oder-Gruppen, `-y`, `--opt=wert`), Prompt-
  Erkennung und Mock-Kindprozesse (Abbruch in unter 3 s statt Timeout, stdin = EOF, Timeout bleibt wirksam).

## [2.2.0] - 2026-12-11

Alle Befehle der CLI-Discovery 2026.24 über `datasphere_cli_run`, gesperrt über einen `.env`-Schalter. 55 Tools.

### Hinzugefügt
- **`DSP_ALLOW_EXTENDED_CLI`** (Standard `false`, tenants.json: `policy.allowExtendedCli`) schaltet die 123 bisher
  gesperrten CLI-Befehle frei: `users`, `global-roles`, `scoped-roles`, `dbusers`, `spaces create/save/delete/users`,
  `spaces connections delete`, `marketplace` (58 Befehle), `catalog data-products`, `configuration`, `tasks`
  (chains, replication-flows, logs, consent), `job-status`, `workload` und `objects packages export`. Abdeckung jetzt
  246 von 246 Discovery-Befehlen (vorher 123).
- Optionen je Befehl exakt aus der CLI-Hilfe (Discovery 2026.24, `src/cli-extended.ts`); `dbusers`-/Verbindungs-
  Payloads nur per `--file-path`; Löschbefehle bekommen `--force`, wenn der Befehl es anbietet.
- Audit-Ereignis `extended_cli_command` für jeden ausgeführten erweiterten Befehl.
- Tests: `scripts/cli-extended.test.mjs` (alle 123 Befehle gesperrt/entsperrt, Read/Write/Delete, Spaces,
  Auth-Sperre, HTTP-Rolle `admin`, tenants.json, Audit).

### Geändert
- Schreibende erweiterte Befehle brauchen zusätzlich `DSP_ALLOW_WRITE=true`, löschende (`delete`, `remove`,
  `revoke`, `mass-delete`, `uninstall`, `leave`) `DSP_ALLOW_DELETE=true`; Befehle mit Space brauchen die Space in
  `DSP_ALLOWED_WRITE_SPACES`. Im HTTP-Modus verlangen alle erweiterten Befehle den Scope `admin` (plus `write`/`delete`).
- `login`, `logout`, `config` (cache/host/secrets/passcode-url) und `help` bleiben dauerhaft gesperrt, auch mit
  `DSP_ALLOW_EXTENDED_CLI=true`, weil der MCP die CLI-Authentifizierung selbst verwaltet.

## [2.1.0] - 2026-12-11

Behebung der Audit-Befunde zu CLI-Wrapper, Allowlist und OData. 55 Tools.

### Hinzugefügt
- **Neues Tool `get_relational_metadata`**: Spalten (Name, Typ, Nullable, MaxLength/Precision/Scale), Keys und
  Eingabeparameter (Name, Typ, Default, Pflicht) einer relationalen Consumption-Entität aus `$metadata`. Scope `read`,
  gleiche Lese-Safeguards (Präfixe, `DSP_ALLOW_READ`) wie `query_relational_entity`.
- `query_relational_entity`: optionale `parameters` (typisiert, URL-kodiert, Pfad `Entity(P=...)/Set`), `apply` (`$apply`)
  und `next_link` (Paging über `@odata.nextLink`); `entity_name` ist bei `next_link` optional.
- `query_analytical_model`: optionales `next_link`.
- `datasphere_cli_run`: Objekttypen `logical-tables` und `packages` (gleiche Policy wie die übrigen Typen) sowie
  `--delete-anyway` (Discovery: `deleteAnyway`) für `delete`, nur wirksam mit `DSP_ALLOW_DELETE=true`.
- CLI-Suche unter Linux/macOS: `datasphere` im `PATH` (Symlink wird zu `terminal.js` aufgelöst), `$NPM_CONFIG_PREFIX`,
  `/usr/local/lib/node_modules`, `/usr/lib/node_modules`, `/opt/homebrew/lib/node_modules`,
  `~/.npm-global/lib/node_modules`, `npm root -g`. `DSP_CLI_PATH` ist in `docs/Betrieb-Mehrbenutzer.md` beschrieben.

### Geändert
- **Breaking (Ausgabeformat):** OData-Abfragen liefern die Zeilen nur noch einmal in `rows` plus `count`, `next_link`
  (absolut) und `context`; die vollständige Kopie `raw` entfällt.
- Analytische und relationale Parameter werden anhand von `$metadata` typisiert (SAP KBA 3435969): `Edm.String` und
  unbekannte Typen als `'...'` (einfache Anführungszeichen verdoppelt), Zahlen, `Edm.Boolean`, `Edm.Date`,
  `Edm.DateTimeOffset`, `Edm.TimeOfDay`, `Edm.Guid` unquotiert und validiert. Parameternamen und Werte werden URL-kodiert.
  Parameterwerte dürfen jetzt auch Zahlen und Booleans sein.
- Die parametrisierte Entity-Set wird über den `...Parameters`-Typ gefunden statt über das erste Entity-Set.
- `search_catalog` liest den Katalog seitenweise (`$skip`/`@odata.nextLink`) bis maximal 10 Seiten / 5000 Assets und
  meldet `truncated: true`, wenn das Limit erreicht ist (vorher nur die ersten 500 Assets).
- Beschreibung von `query_analytical_model.apply`: `$apply` wird für Analytic Models möglicherweise nicht unterstützt
  (SAP KBA 3746273 dokumentiert es für die relationale API); Aggregation dort über `$select` (Dimensionen + Kennzahlen).
- Beschreibung von `datasphere_cli_run` nennt alle erlaubten Befehle inkl. `spaces connections list/get/validate/create/edit`.
- Nach CLI-Schreibbefehlen wird über HTTP bzw. bei mehreren Tenants nur noch der Cache des betroffenen Tenants (alle
  Benutzer dieses Tenants) geleert statt des gesamten Caches; stdio mit einem Tenant leert weiterhin alles.

### Security / Safeguards
- `next_link` (relational, analytisch) und `@odata.nextLink` im Katalog werden streng geprüft (SSRF-Schutz): gleiche
  Origin (Protokoll, Host, Port) wie die Tenant-URL des Requests, keine User-Info, kein Fragment, Pfad unterhalb des
  Consumption-Pfads desselben Space/Assets; relative Links werden vorher aufgelöst. Andere Query-Optionen zusammen mit
  `next_link` werden abgelehnt.
- Typisierte Parameterwerte werden validiert, so dass sie das Pfadsegment nicht verlassen können (z. B. `1)/Other`).

### Fixed
- `redact()` im CLI-Wrapper: Escape-Fehler (`[^"'\s]` bedeutete „nicht Backslash und nicht s“) ließ Token ab dem
  Buchstaben `s` stehen; JSON-Formen wie `"refresh_token":"..."` wurden gar nicht maskiert. Jetzt für `key=value`,
  `key: value`, `"key":"value"`, `'key':'value'` (access_token, refresh_token, id_token, client_secret, password;
  ohne Groß-/Kleinschreibung), `Bearer`/`Basic`-Credentials und JWTs.
- Cache: Ein laufender Fetch konnte nach einem Präfix-Löschen (Logout, Tenant-Invalidierung) den geleerten Bereich
  wieder befüllen.

## [2.0.0] - 2026-12-11

Multi-user and multi-tenant server (plan phases 0, 1, 2, 3, 5 of `docs/Mehrbenutzer-Umbauplan.md`).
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
  secrets service, one instance), `manifest.yml`, `xs-security.json`, GitHub Actions CI, `docs/Betrieb-Mehrbenutzer.md`.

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
- Analytic models and fact models: the tenant discovery (2026.24) has no `move-to-folder` for them. See
  `docs/Ordner-Analyse-2026-12-10.md`, section 5.

## [1.5.0] - 2026-12-10

### Added
- **Folder tools** (`src/folders.ts`): `list_folders`, `create_folder` (also nested via `parent_folder`)
  and `move_objects_to_folder` (into a folder or back to the Space root). They use the official CLI
  commands `objects folders list/create` and `objects <type> move-to-folder` from the tenant discovery
  document 2026.24. Analysis: `docs/Ordner-Analyse-2026-12-10.md`.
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
  (path-scoped replacements, collision checks, folder actions). See [OBJECT_PREPARATION.md](OBJECT_PREPARATION.md).
- Replication flow CLI definition format documentation and write-prefix checks for nested replication targets.

## 2026-11-10 - Table inventory
### Added
- `list_table_names`: complete design-time inventory of local and remote tables across Spaces via the guarded CLI.
- CLI cache diagnostics in `datasphere_cli_status` and one guarded `config cache init` retry.

## 2026-11-05 - Counts
### Added
- `count_relational_entity`: fresh server-side `$count` without downloading rows. See [COUNTS.md](COUNTS.md).
- `get_replication_flow_run_details` and `get_task_log_v2`.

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
