# Mehrbenutzer-/Mehrsystem-Umbauplan für den Datasphere-MCP

Stand: 11.12.2026 (MEZ) · Fortschreibung 11.12.2026 nach Antworten von Dimitri zu 6.5 · Analyse ohne Codeänderung · Repo: `MCP-Datasphere-InteractiveUser` v1.6.0
Vergleich: ARC-1 (`C:\Users\rybak\Downloads\Apps\arc-1`, `package.json` und `mta.yaml` stehen auf **1.12.0**, Git `3854d7c2`; gefragt war v1.11.0)

> **Kurzfazit:** Der Datasphere-MCP ist heute ein **Ein-Personen-Werkzeug** (stdio, ein Token, ein Tenant, ein Policy-Satz pro Prozess). Für Mehrbenutzer und mehrere Systeme muss er in drei Dingen umgebaut werden: **Transport + MCP-Authentifizierung**, **Identität pro Aufruf** (Token-Tresor statt `.token.json`) und **Konfiguration pro Tenant** statt `.env`-Singleton. ARC-1 liefert dafür ein gutes Vorbild für Transport, Auth, Policy, Audit und Deployment. **Nicht** übertragbar ist der SAP-Anbindungsteil (Cloud Connector, Destination Service, ADT): Datasphere hat eigene OAuth-Clients, und die Pro-Benutzer-Weitergabe ist dort nur teilweise dokumentiert (siehe Abschnitt 6).

> **Umsetzungsstand (Branch `feature/multi-user-v2`, Version 2.0.0):** Phasen 0, 1, 2, 3 und 5 sind umgesetzt (je ein Commit). Phase 4 (SAML-Bearer) bleibt geparkt, Phase 6 (REST statt CLI) ist offen. Betrieb und Einrichtung: [Betrieb-Mehrbenutzer.md](Betrieb-Mehrbenutzer.md). Abschnitt 1 beschreibt weiterhin den Ausgangszustand 1.6.0.

---

## 1. Ist-Zustand des Datasphere-MCP

| Thema | Ist | Beleg (Repo `src/`) |
|---|---|---|
| Transport | Nur **stdio** (`StdioServerTransport`), ein `McpServer` pro Prozess, 53 Tools | `index.ts:3`, `index.ts:84`, `index.ts:1018-1019` |
| MCP-Authentifizierung | **Keine.** Wer den Prozess starten kann, hat die Rechte des Token-Besitzers | – |
| Datasphere-Identität | **Ein** Token pro Prozess: `memoryToken` (Modul-Global) plus `.token.json` im Installationsordner, Login per Browser auf `http://localhost:8080/callback` (Authorization Code, nur `127.0.0.1`) | `oauth.ts:21`, `oauth.ts:316-411`, `config.ts:52-66` |
| Token-Refresh | Single-Flight pro **Prozess** (`refreshInFlight`) | `oauth.ts:191` |
| Tenant / System | **Ein** `DSP_TENANT_URL`, **ein** OAuth-Client (`DSP_OAUTH_CLIENT_ID/SECRET`) aus `.env`, beim Import eingelesen (`export const config`) | `config.ts:11-14`, `config.ts:52-90` |
| Safeguards | `DSP_ALLOW_READ/WRITE/DELETE`, `DSP_ALLOWED_WRITE_SPACES`, Objekt-Präfixe: **ein globaler Policy-Satz pro Prozess** | `policy.ts:12-45`, `policy.ts:131` (`assertOperation`) |
| CLI | Jeder Aufruf startet einen Node-Prozess (`@sap/datasphere-cli`), schreibt `secrets.json` (Access- **und** Refresh-Token, Client-ID/-Secret, URLs) in ein Temp-Verzeichnis, `--secrets-file`; `HOME`/`USERPROFILE` zeigt auf ein privates CLI-Home je Tenant/Client/Token-Datei; globale Semaphore `DSP_CLI_CONCURRENCY` (Standard 4) | `cli.ts:180-221`, `cli.ts:299-307`, `cli.ts:35`, `config.ts:40-50` |
| Caches | In-Memory-TTL-Caches `metadataCache`, `queryCache`, `cliCache`. Schlüssel **ohne Benutzer und Tenant**: `query:<URL>`, `analytical:metadata:<space>:<asset>`, `cli:<args>` | `cache.ts:136-155`, `datasphere.ts:116`, `catalog.ts:234-371`, `cli.ts:572` |
| Audit | Keiner (kein strukturierter Audit-Log, keine Request-ID) | – |
| Betrieb | Kein Docker, kein `mta.yaml`, kein Healthcheck | – |

**Konsequenzen, wenn man den Server einfach hinter HTTP stellt:**
1. Alle Aufrufer teilen sich **einen** Datasphere-User (Rechte, Audit in Datasphere, Data Access Controls).
2. Der Query-Cache liefert Ergebnisse, die durch **Data Access Controls für Benutzer A gefiltert** wurden, an Benutzer B aus (Schlüssel enthält nur die URL).
3. Die Policy ist für alle gleich; ein Entwickler und ein Leser haben dieselben Schreibrechte.
4. `login_interactive` öffnet einen Browser **auf dem Server** und lauscht auf `127.0.0.1:8080` – im Container/BTP unbrauchbar.
5. Der Refresh-Token landet in Klartext in `.token.json` und in jeder `secrets.json`.

---

## 2. Was ARC-1 (v1.12.0) macht

Pfade relativ zu `arc-1\`.

| Bereich | ARC-1 | Beleg |
|---|---|---|
| **Transport** | `stdio` (Standard) und `http-streamable` (Express 5, `StreamableHTTPServerTransport`). **Stateless:** `sessionIdGenerator: undefined`, pro HTTP-Request ein frischer `Server` + Transport. Kein SSE-Legacy-Server (kein `SSEServerTransport` im Code). Standard-Bind `0.0.0.0:8080`, `helmet`, CORS nur per Opt-in | `src/server/config.ts:639-640`, `src/server/http.ts:5`, `:217-219`, `:390-430`; `docs_page/security-guide.md` §11 |
| **MCP-Auth (Client → ARC-1)** | (a) **API-Keys** mit Profilen `ARC1_API_KEYS="key:profile"`, (b) **OIDC/JWT** über `jose` (Audience Pflicht), (c) **XSUAA-OAuth-Proxy** mit stateless Dynamic Client Registration (HMAC-signierte `client_id`s), (d) alle drei als **verketteter Verifier** (XSUAA → OIDC → API-Key). HTTP startet **nicht** ohne Auth (fail closed). stdio: keine Auth | `src/server/http.ts:471-560`, `:835-860`, `:961-982`, `:1076-1079`; `src/server/config.ts:372`, `:416`, `:817`, `:1328`; Paket `@arc-mcp/xsuaa-auth` (MIT, extrahiert aus ARC-1, für andere MCP-Server gedacht); `docs_page/enterprise-auth.md:84-136` |
| **SAP-Auth pro Benutzer (ARC-1 → SAP)** | **Principal Propagation (PP):** Per-Request wird mit dem Benutzer-JWT das BTP-Destination-Service-Destination aufgelöst (`X-User-Token`). Je nach Destination: jwt-bearer-Austauschtoken über Cloud Connector (`ppProxyAuth`), SAML-Assertion (`SAP-Connectivity-Authentication`), `OAuth2UserTokenExchange` (Bearer, Cloud-zu-Cloud, z. B. BTP ABAP) oder `SAMLAssertion`. **Kein Fallback** auf technischen User bei JWT-Aufrufen; `SAP_PP_STRICT=true` lehnt auch Nicht-JWT-Aufrufe ab. Zusätzlich experimentell: **lokaler SAML-Bearer-Issuer** (ARC-1 signiert selbst eine Assertion aus dem OIDC-Claim; ADR-0011). Transport-Pool pro Credential-Hash (max. 500 Einträge) | `src/server/server.ts:309-450` (`createPerUserClient`, `applyPerUserAuthTokens`), `:943-1060`; `src/server/saml-bearer-client.ts`; `src/server/per-user-transport.ts`; `docs/adr/0011-local-saml-bearer-issuer.md`; `docs_page/principal-propagation-setup.md` |
| **Mehrere SAP-Systeme** | **Standard: genau ein System pro Instanz** (ADR-0005; Begründung: LLM wählt sonst das falsche System, Policy-Obergrenzen pro System, Token-Budget der Tool-Schemas). Ausnahme **Multi-Target** (Opt-in `ARC1_MULTI_TARGET_ENDPOINTS=true`, nur BTP CF): Systeme werden beim Start aus **BTP-Destinations** entdeckt (Eigenschaften `arc1.enabled`, `sap-sysid`, `sap-client`, optional `arc1.target_alias`), unveränderlicher Snapshot. Routen: **gepinnt** `/<SID>/<CLIENT>/mcp` und **aggregiert** `/multi/mcp` mit **Pflichtparameter `target`** (kein Default, keine Session). Schreiben nur auf gepinnten Routen mit PP (ADR-0010) | `docs/adr/0005-single-system-per-instance.md`, `0006-experimental-read-only-multi-target.md`, `0010-pinned-pp-multi-target-writes.md`; `src/server/destination-discovery.ts`, `multi-target-server.ts`, `multi-target-tools.ts`; `docs_page/multi-target-setup.md:421-460` |
| **Safeguards / Rollen** | Drei UND-verknüpfte Gates: **Server-Obergrenze** (Env/CLI, z. B. `SAP_ALLOW_WRITES`) ∧ **Benutzerrecht** (XSUAA-Scope, OIDC-Scope oder API-Key-Profil) ∧ **SAP-Berechtigung**. 7 Scopes (`read, write, data, sql, transports, git, admin`), Profile `viewer … admin`. Zentrale Matrix `ACTION_POLICY` je Tool/Aktion. `SAP_DENY_ACTIONS`. Paket-Allowlist pro Benutzer aus XSUAA-Attribut `arc1_packages`; Zielsystem-Freigabe pro Benutzer aus `arc1_targets` (ADR-0008) | `docs_page/authorization.md:17-30`; `src/server/config.ts:280-330` (Profile); `src/authz/policy.ts:54-340`; `src/server/deny-actions.ts`; `src/server/user-package-authorization.ts`; `xs-security.json`; `docs/adr/0008-opt-in-xsuaa-target-authorization.md` |
| **Audit** | Strukturierte Events (`tool_call_start/end`, `auth_scope_denied`, `auth_pp_created`, `safety_blocked`, `mcp_rate_limited` …) mit `requestId`, `user`, `clientId`, `clientAgent`, `traceparent`, `target`, `identity`; zentrale Schwärzung von Secrets. Sinks: stderr, Datei (JSON-Lines, 0600), **BTP Audit Log Service** (mTLS) | `src/server/audit.ts`, `src/server/sinks/{stderr,file,btp-auditlog}.ts`, `src/server/logger.ts`; `docs_page/security-guide.md` §9 |
| **Caching** | `auto`/`memory` (Standard), optional `sqlite`, `none`. Quelltext-Cache mit ETag-Revalidierung; Liste inaktiver Objekte nur Memory, pro Benutzer; Feature-Probe-Cache wird bei PP nur genutzt, wenn keine benutzerbegrenzte Evidenz vorliegt | `src/cache/*`, `src/handlers/cache-security.ts`, `src/server/server.ts:495`; `docs_page/caching.md` |
| **Nebenläufigkeit / Limits** | Globale FIFO-**Semaphore** für SAP-Requests (`ARC1_MAX_CONCURRENT`, Standard 10, abbrechbar), **Layer 1** IP-Rate-Limit (OAuth-Endpunkte, optional `/mcp`), **Layer 2** pro Benutzer (Token-Bucket, `ARC1_RATE_LIMIT`, Standard aus), Layer 3 = Semaphore. Alles **pro Prozess** → bei N Instanzen N-faches Limit; deshalb `instances: 1` im Standard | `src/adt/semaphore.ts`, `src/server/mcp-rate-limit.ts`, `src/server/auth-rate-limit.ts`, `src/server/client-ip-allowlist.ts`; `docs_page/rate-limiting.md`, `docs_page/deployment-best-practices.md` („Scaling out“) |
| **Deployment** | **Docker** (`Dockerfile`, node:22-alpine, tini, mehrstufig), **BTP Cloud Foundry** per `mta.yaml` (XSUAA + Destination + Connectivity, `instances: 1`, Health `/health`, `bin/start-cf.sh`) und `manifest.yml` (Docker-Image), optionaler Approuter (`btp/approuter`), `xs-security.json`, `mta-overrides.mtaext.example`, GitHub-Workflows (docker, release, security-scan, test). **Kein Helm-Chart und keine Kubernetes-Manifeste im Repo** | `Dockerfile`, `mta.yaml`, `manifest.yml`, `xs-security.json`, `btp/approuter/`, `.github/workflows/`; `docs_page/btp-cloud-foundry-deployment.md`, `docs_page/docker.md` |
| **Doku zur Produktionsreife** | Produktions-Checkliste, Defaults und Härtung (13 Kapitel), Betriebsübersicht („lokales stdio ist **kein** Produktionsdienst“), ADRs, Security-Policy, Supply-Chain (SBOM, Provenance) | `docs_page/security-guide.md` (§5 „Recommended production defaults“), `docs_page/deployment.md:205-219`, `docs_page/operations.md:54`, `docs_page/deployment-best-practices.md`, `SECURITY.md`, `docs/adr/` |

**Wichtigste Lehre aus ARC-1:** Auch ARC-1 ist **nicht** „ein Server für alles“. Die Standardempfehlung lautet *eine Instanz pro System, viele Benutzer pro Instanz* (`docs_page/deployment-best-practices.md`, „One Instance Per SAP System“). Multi-System in einer Instanz ist dort ein Opt-in mit Pflicht-`target`, gepinnten Routen und strengerer Policy. Das sollten wir für Datasphere übernehmen (Abschnitt 3).

---

## 3. Zielarchitektur

### 3.1 Entscheidungen

1. **Zwei Betriebsarten, ein Code:** `stdio` bleibt (lokaler Einzelplatz, wie heute, abwärtskompatibel) und neu `http-streamable` (stateless wie ARC-1).
2. **Zwei Identitätsschichten trennen:** (A) *MCP-Client → Server* (API-Key / OIDC-IAS / XSUAA, aus `@arc-mcp/xsuaa-auth` wiederverwendbar), (B) *Server → Datasphere* (Token pro Benutzer und Tenant).
3. **Tenant-Registry statt `.env`-Singleton:** `tenants.json` + Secret-Referenzen. Pro Tenant eigene Policy-Obergrenze.
4. **Tenant-Auswahl:** Standard **gepinnte Route** `/t/<tenant>/mcp` (Tools ohne `tenant`-Parameter, Schreiben möglich). Optional **aggregierte Route** `/multi/mcp` mit Pflichtparameter `tenant`, **nur lesend** – genau das Muster aus ADR-0005/0006/0010 von ARC-1 (Schutz vor „falsches System beschrieben“). stdio: ein Tenant über Profil.
5. **Berechtigung = Server-Obergrenze ∧ Rolle/Scope des Benutzers ∧ Datasphere-Rechte** (dreistufig wie ARC-1). Datasphere bleibt die letzte Instanz (Scoped Roles des Benutzers), die MCP-Policy ist nur eine zusätzliche Obergrenze.
6. **Token-Tresor** (verschlüsselt) statt `.token.json`; pro Aufruf kurzlebige Access-Tokens; die CLI bekommt **nur den Access-Token** (siehe 3.3).
7. **Gewählter Hauptweg für die Datasphere-Identität (nach Dimitris Antworten, 6.5): Interactive Usage, Authorization Code pro Benutzer über IAS** (Option A in 3.4).
   - Der MCP-Login (Schicht A) läuft ebenfalls über IAS als OIDC.
   - Der SAML-Bearer-Weg (Option B) ist **optional und geparkt**, bis eine Freigabe vorliegt.
8. **Gleicher IAS = SSO wahrscheinlich:**
   - Der Benutzer meldet sich am MCP über IAS an.
   - Beim `/connect`-Flow für Datasphere ist seine IAS-Sitzung meist noch aktiv, deshalb läuft die zweite Anmeldung voraussichtlich ohne Passworteingabe durch.
   - Das muss im Test mit zwei echten Benutzern bestätigt werden.
   - Ein gegenseitiger Austausch der beiden Tokens ohne Browser ist damit **nicht** belegt. Geplant ist daher weiter der klassische Authorization-Code-Flow für Datasphere.

### 3.2 Diagramm

```mermaid
flowchart LR
  subgraph Clients["MCP-Clients"]
    C1["Claude / Cursor Benutzer A"]
    C2["Claude / Cursor Benutzer B"]
    C3["Automation (API-Key)"]
  end

  subgraph MCP["Datasphere-MCP (Node 22, stateless HTTP)"]
    direction TB
    EDGE["Express: /mcp, /t/TENANT/mcp, /multi/mcp, /connect, /callback, /health"]
    AUTHN["Schicht A: Verifier API-Key, OIDC (IAS), XSUAA"]
    CTX["RequestContext (AsyncLocalStorage): principal, tenant, rollen, policy, requestId"]
    POL["Policy: Server-Obergrenze UND Rolle UND Tenant-Policy"]
    VAULT["Token-Tresor (verschlüsselt, je Principal und Tenant) mit Single-Flight-Refresh"]
    REST["REST-Client (OData, dwaas-core)"]
    CLI["CLI-Runner: pro Aufruf temp-HOME und secrets.json (nur access_token), faire Warteschlange"]
    CACHE["Caches: Schlüssel = Tenant + Principal-Hash + Anfrage"]
    AUDIT["Audit: stderr | Datei | BTP Audit Log"]
    EDGE --> AUTHN --> CTX --> POL
    POL --> REST
    POL --> CLI
    REST --> VAULT
    CLI --> VAULT
    REST --> CACHE
    CTX --> AUDIT
  end

  C1 -->|"Bearer (IAS OIDC)"| EDGE
  C2 -->|"Bearer"| EDGE
  C3 -->|"API-Key"| EDGE

  VAULT -->|"Hauptweg: Authorization Code je Benutzer (Interactive Usage, IAS)"| IDP["IAS (gemeinsam für Datasphere und MCP-Login)"]
  VAULT -.->|"Optional, geparkt: SAML-Bearer (API Access)"| TOK["Datasphere OAuth2SAML Token URL"]
  REST --> DSP1["Datasphere Tenant DEV"]
  REST --> DSP2["Datasphere Tenant PROD"]
  CLI --> DSP1
  CLI --> DSP2
```

### 3.3 Wie Pro-Benutzer-Token zur CLI kommen

Die CLI kennt nur `--secrets-file`. Laut SAP-Doku reichen in der Datei **`tenantUrl` + `access_token`** (oder `refresh_token` + `client_id` + `client_secret` + URLs). Plan:

1. `RequestContext` liefert `{tenant, principal}`; der Tresor gibt über `getAccessToken(tenant, principal)` einen gültigen Access-Token (refresh nur durch den **Server**, Single-Flight **pro Schlüssel** `tenant|principal`, nicht pro Prozess).
2. Der CLI-Runner legt pro Aufruf ein Verzeichnis mit `mkdtemp` (Modus 0700, bevorzugt `tmpfs`/RAM-Disk) an, darin **`secrets.json` nur mit `tenantUrl` und `access_token`** (**kein** Refresh-Token, **kein** Client-Secret), Datei 0600, Löschung im `finally`, zusätzlich Aufräumen veralteter `dsp-mcp-cli-*`-Ordner beim Start.
3. `HOME`/`USERPROFILE` zeigt auf ein **kurzlebiges CLI-Home pro Aufruf**, das aus einer Tenant-Vorlage (nur Discovery-/Settings-Dateien, **ohne** `secrets.json`) kopiert wird. Hintergrund: Die CLI bevorzugt `…/.cache/secrets.json` im Home vor `--secrets-file` (siehe `cli-cache.ts`, `prepareIsolatedCliHome`); ein gemeinsames Home zwischen Benutzern würde Identitäten vermischen.
4. Kein Refresh-Token an die CLI: sonst kann die CLI den Token selbst erneuern und den Refresh-Token **rotieren**, den der Tresor noch hält (der alte wird dann ungültig). *Annahme: CLI funktioniert mit reinem Access-Token – in der SAP-Doku so beschrieben, muss im PoC mit lang laufenden Befehlen geprüft werden (Access-Token-Laufzeit vs. Befehlsdauer).*
5. Cache-Schlüssel der CLI-Leseaufrufe: `cli:<tenant>:<principalHash>:<args>`.
6. Mittelfristig: CLI durch **direkte REST-Aufrufe** ersetzen (Phase 6). Die CLI ist ein dünner Wrapper über die Discovery-Endpunkte (`/dwaas-core/api/v1/spaces/{space}/…`, z. B. Folders, Connections, Consent – siehe 1.5.0/1.6.0). Das entfernt Prozessstart (~1–3 s, ~100 MB), Secrets-Dateien und das Concurrency-Problem.

### 3.4 Wie Datasphere-OAuth pro Benutzer funktioniert – Optionen

Belege: SAP-Hilfe „Consuming Data Exposed by SAP Datasphere“ / „Create OAuth2.0 Clients“, SAP-KBA 3318090 und 3533410, SAP-Blog „Integrating with SAP Datasphere Consumption APIs using SAML Bearer Assertion“ (März 2024), SAP-Hilfe „Accessing SAP Datasphere via the Command Line“ (Dokumentversion 2026.24).

| Option | Funktionsweise | Pro Benutzer? | Eignung für den MCP |
|---|---|---|---|
| **A. Authorization Code, OAuth-Client „Interactive Usage“** (Ist-Zustand) | Ein Client pro Tenant (Client-ID/Secret, Redirect-URI); **jeder Benutzer** meldet sich einmal am IdP an und erhält **eigene** Access-/Refresh-Tokens. Refresh-Token standardmäßig 30 Tage (laut KBA bis 180 Tage einstellbar) | **Ja** | **Gewählter Hauptweg.** Von Dimitri bestätigt: ein Interactive-Usage-Client mit HTTPS-Redirect auf den Server ist erlaubt. Server wird Confidential Client: Redirect-URI `https://<mcp-host>/callback` am Client eintragen, pro Benutzer einmaliger `/connect`-Flow, Tokens im Tresor |
| **B. SAML-2.0-Bearer, Client „API Access“** | Vertrauter IdP (Trusted Identity Provider in App Integration); der Aufrufer legt eine SAML-Assertion für den Benutzer vor und tauscht sie an der `OAuth2SAMLTokenURL` (Audience `OAuth2SAMLAudience`) gegen ein Access-Token. Im SAP-Beispiel als BTP-Destination `OAuth2SAMLBearerAssertion` | **Ja, ohne erneute Anmeldung** | **Optional, geparkt** (Freigabe unbekannt; Dimitri: „weiß ich nicht“; kein Refresh-Token-Tresor), aber: Dokumentiert für Consumption-APIs (Zugriffsbereich „Data Export Service“). **Unklar**, ob das Token auch `dwaas-core`-REST und CLI-Befehle (Objekte, Monitoring) abdeckt → **PoC nötig** |
| **C. Technischer Benutzer, Client Credentials** | Client mit Purpose „Technical User“ | **Nein** (ein fester Benutzer; Data Access Controls greifen mit dessen ID) | Nur als **bewusst deklarierter, geteilter** Modus (wie ARC-1 „shared Basic“, ADR-0007) für Automatisierung, schreibgeschützt |
| **D. „API Access“ + Client Credentials** | – | – | Laut KBA 3533410 **nicht** für Datasphere-Objekte nutzbar (nur SCIM) → ausschließen |
| **E. Token-Austausch (XSUAA `jwt-bearer`, BTP-Destination `OAuth2UserTokenExchange`)** | Benutzer-JWT eines XSUAA/IAS gegen Token des Ziel-XSUAA tauschen | in der Theorie ja | **Nicht belegt** für Datasphere: Der OAuth-Client lebt im SAP-verwalteten Tenant-XSUAA, nicht in einer eigenen BTP-Subaccount-Instanz. Die dokumentierten Wege sind A und B. Als offene Frage an SAP/den Tenant-Admin führen |

**Principal Propagation über IAS:** Datasphere und der MCP-Login nutzen denselben IAS (**bestätigt von Dimitri**). Das *Identitätsmapping* ist dadurch einfach (gleicher `sub`/E-Mail/Benutzername), und der MCP-Login kann per IAS/OIDC erfolgen. Der MCP-Aufrufer ist dann per OIDC (IAS) authentifiziert, und:
- bei **A** wird die Bindung „MCP-Principal ↔ Datasphere-Benutzer“ beim `/connect`-Flow erzeugt (State enthält den signierten MCP-Principal; Rückkehr liefert Datasphere-Token; Claim `user_name`/`email` wird gegen den MCP-Principal geprüft und im Audit festgehalten);
- bei **B** erzeugt der MCP selbst die Assertion (Vorbild: ARC-1 `src/server/saml-bearer-client.ts`, ADR-0011: signierter Assertion-Aussteller mit lokalem RSA-Schlüssel, NameID aus einem **unveränderlichen** Claim; in Datasphere als Trusted IdP hinterlegen).

Hinweis zu **Consent für Task Chains:** Die Einwilligung (`/dwaas-core/api/v1/tasks/consent`, siehe `get_task_consent` in 1.6.0) ist **pro Benutzer** und kann nur der Benutzer selbst im Data Integration Monitor erteilen. Bei Mehrbenutzerbetrieb wird sie pro Aufruf mit dem **Token des jeweiligen Benutzers** geprüft (nie gecacht über Benutzer hinweg).

---

## 4. Konkrete Änderungen je Datei/Modul

| Datei | Änderung |
|---|---|
| **neu `src/context.ts`** | `AsyncLocalStorage<RequestContext>` mit `principal` (sub, Name, Rolle/Scopes), `tenantId`, `requestId`, `policy`. Alle Module lesen den Kontext statt Modul-Globals |
| **`src/index.ts`** | (1) Server-Fabrik `createServer(ctx)` statt Top-Level-`const server` (53 Tools in eine Registrierfunktion); (2) Transport per `DSP_TRANSPORT=stdio|http-streamable`; (3) neue `src/http-server.ts` (Express 5, stateless wie ARC-1 `http.ts:217`, `/health`, `/connect`, `/callback`, Helmet, Rate-Limits); (4) Tool-Gate vor jeder Ausführung: Scope laut Matrix; (5) `login_interactive`/`logout`/`auth_status` je Betriebsart anders (HTTP: Link statt Browser-Start) |
| **`src/config.ts`** | Aufteilen: *Server-Config* (Transport, Auth, Limits, Logging) und *Tenant-Registry* (`tenants.json`, Felder: `id`, `tenantUrl`, `apiUrl`, `oauth{clientId, secretRef, authorizeUrl, tokenUrl, redirectUri}`, `policy{allowWrite, writeSpaces, writePrefixes, readPrefixes, allowDelete}`, `identity{mode: per-user|shared|saml-bearer}`, `cliHomeTemplate`). Secrets nur als Referenz (Env/Datei/BTP Credential Store), nie im JSON. `.env`-Einzelmodus bleibt als impliziter Tenant `default` (Abwärtskompatibilität) |
| **`src/oauth.ts`** | Aufteilen in `token-vault.ts` (Speicher + Verschlüsselung + Single-Flight je `tenant|principal`), `oauth-code.ts` (Authorization-Code mit PKCE und signiertem `state`, Redirect auf den Server-`/callback`, kein lokaler `127.0.0.1`-Listener im HTTP-Modus), optional `oauth-saml-bearer.ts`. Fester Fehlercode `RECONNECT_REQUIRED` statt „login_interactive“ bei Refresh-Fehler. stdio-Modus nutzt weiter die Datei-Variante |
| **`src/cli.ts`** | `writeSecretsFile(ctx)` schreibt nur `tenantUrl`+`access_token`; pro Aufruf temp-HOME (Kopie der Tenant-Vorlage); Semaphore wird **fair** (pro Benutzer max. N gleichzeitige, pro Tenant max. M, global max. K); Schlüssel des `cliCache` enthält `tenant` und Principal-Hash; Startup-Sweep alter `dsp-mcp-cli-*`; Befehle, die Zugangsdaten tragen (Connections), unverändert nur über Datei |
| **`src/policy.ts`** | `parsePolicy(env)` → `parsePolicy(tenantConfig)` + **Rollenprofile** (`viewer`, `developer`, `admin` ⇒ Scopes `read`, `write`, `delete`, `connections`, `task-run`, `admin`); `assertOperation(ctx, op, space)`: Obergrenze (Tenant) ∧ Benutzerrolle. Matrix wie `ACTION_POLICY` in ARC-1 (`src/authz/policy.ts`), plus CI-Test, dass jedes Tool einen Eintrag hat. `DSP_ALLOWED_WRITE_SPACES` wird pro Tenant und optional pro Rolle gesetzt |
| **`src/datasphere.ts`, `catalog.ts`, `monitoring.ts`, `tables.ts`, `folders.ts`, `connections.ts`** | Token über `ctx` statt `getValidAccessToken()` global; Tenant-Basis-URL aus `ctx.tenant` statt `config.datasphere.*`; Caches mit Tenant+Principal im Schlüssel (**Pflicht**, wegen Data Access Controls); `getTaskConsent` immer benutzerbezogen |
| **`src/cache.ts`** | `cacheKey(parts)` verlangt `tenantId` und `principalHash` als erste Teile (Typ-Zwang, sonst Compilerfehler); `queryCache` standardmäßig **aus** für Mehrbenutzermodus oder strikt pro Principal; Größenlimit je Principal |
| **neu `src/audit.ts` + `sinks/`** | Strukturierte Events (`tool_call_start/end`, `auth_scope_denied`, `safety_blocked`, `token_refresh`, `connect_completed`, `consent_missing`), `requestId`, `user`, `tenant`, Schwärzung von Tokens/Secrets zentral; Sinks stderr, Datei, später BTP Audit Log (Vorbild `arc-1/src/server/audit.ts`, `sinks/`) |
| **neu `src/auth/` (Schicht A)** | Verifier für API-Key (mit Profil), OIDC (`jose`, Audience Pflicht), optional XSUAA; Wiederverwendung von **`@arc-mcp/xsuaa-auth`** (MIT, ESM, Node ≥ 22, Peer: `@modelcontextprotocol/sdk` ≥ 1.18.2, `express` ^5) prüfen – spart DCR, State-Codec, verketteten Verifier. Start verweigern, wenn HTTP ohne Auth (wie `config.ts:1328` bei ARC-1) |
| **neu `src/rate-limit.ts`** | Pro-Benutzer-Token-Bucket (Vorbild `mcp-rate-limit.ts`), IP-Limit für `/connect`, `/callback` |
| **`package.json`** | `@modelcontextprotocol/sdk` ^1.12.1 → ≥ 1.32 (ARC-1 nutzt ^1.32.2), `express` ^5, `jose`; Node-Engine 22; neue Skripte `test:http`, `test:tenants`. Version 2.0.0 (Breaking: Konfigurationsformat) |
| **Deployment (neu)** | `Dockerfile` (node:22-alpine, tini, Non-Root, tmpfs für CLI-Temp), `mta.yaml` + `xs-security.json` (Scopes/Role-Templates analog ARC-1), `manifest.yml`; Helm: **ARC-1 hat keines**, wir würden es nur bei konkretem Bedarf (Kubernetes) selbst schreiben; GitHub-Workflow für Image + Tests |
| **Tests** | Neue Suites: Kontext-Isolation (zwei Benutzer parallel, Tokens/Caches nie vermischt), Policy-Matrix je Rolle, Tenant-Registry-Validierung, CLI-Runner (Secrets-Datei-Inhalt = nur `tenantUrl`+`access_token`, Cleanup auch bei Fehler/Timeout), HTTP-Auth (401 ohne Token, 403 ohne Scope), Token-Tresor (Single-Flight, Rotation, Verschlüsselung), Audit-Schwärzung |
| **Doku** | README-Abschnitt „Betriebsarten“, `docs/Betrieb-Mehrbenutzer.md` (Setup-Anleitung je Auth-Variante), Sicherheitsleitfaden analog `arc-1/docs_page/security-guide.md`, Produktions-Checkliste analog `arc-1/docs_page/deployment.md:205` |

---

## 5. Phasen und Aufwand (neu gefasst nach Dimitris Hinweis)

> **Hinweis zur alten Angabe:** Die frühere Summe **25–36 Personentage** war eine **klassische Schätzung für manuelle Entwicklung** (Planung, Schreiben, Testen und Review von Hand). Da der Code mit KI gebaut wird (Grok Bot + Claude Code), ist die **reine Bauzeit** deutlich kürzer. Der Kalenderplan wird dagegen vor allem durch **externe Abhängigkeiten** bestimmt (Tenant-Admin, IAS, Testbenutzer, BTP/Sicherheit), die wir nicht steuern. Deshalb ist der Aufwand hier in zwei Teile getrennt.

### 5a. KI-Bauzeit pro Phase (Arbeitstage)

Enthalten: Code, Unit-Tests, Build und lokale Verifikation. Nicht enthalten sind Wartezeiten auf Dritte und Freigaben.

| Phase | Inhalt | Ergebnis | KI-Bauzeit |
|---|---|---|---|
| **0 – Entkoppeln** | `RequestContext`, Modul-Globals entfernen (`config`, `memoryToken`, `refreshInFlight`, Cache-Instanzen, Policy), Cache-Schlüssel mit Tenant/Principal, Tests | Single-User-Verhalten unverändert (64 Tests grün), aber kontextfähig | 0,25–0,5 Tage |
| **1 – Multi-Tenant (stdio)** | `tenants.json`, Tenant-Profile, `tenant`-Parameter (optional, Default), Policy je Tenant, CLI-Home je Tenant | Mehrere Datasphere-Systeme im selben Prozess, weiterhin 1 Benutzer | 0,25–0,5 Tage |
| **2 – HTTP + Schicht A (IAS/OIDC)** | Streamable HTTP stateless, IAS/OIDC als Hauptweg (Audience-Prüfung), API-Key für Automation, optional XSUAA, Rollenprofile, Audit, Rate-Limit, gepinnte Routen `/t/<tenant>/mcp`, `/health` | Mehrere Benutzer an einem Server, **noch mit einem gemeinsamen Datasphere-Token** pro Tenant (nur read-only freigeben!) | 0,5–1 Tag |
| **3 – Datasphere-Identität pro Benutzer (Interactive Usage / Authorization Code über IAS)** | Token-Tresor (Verschlüsselung, Persistenz), `/connect` + `/callback` (Authorization Code + PKCE, signierter `state`, Bindung an den IAS-Principal), Single-Flight pro Schlüssel, CLI-Runner pro Aufruf (nur Access-Token, temp-HOME, faire Warteschlange), Consent-Prüfung pro Benutzer | Echte Pro-Benutzer-Rechte, Audit in Datasphere zeigt den Benutzer | 0,5–1 Tag |
| **5 – Betrieb** | Dockerfile, `mta.yaml`/`xs-security.json`, Healthcheck, Secrets-Anbindung (BTP Credential Store o. Ä.), Betriebs-/Sicherheitsdoku, CI | Deployable Image / CF-App | 0,5–1 Tag |
| **Summe Kern (0–3 + 5)** | | Produktionsfähiger Mehrbenutzer-/Mehrsystem-Server (Hauptweg Interactive Usage) | **ca. 2–4 Arbeitstage** (Kerncode inkl. Unit-Tests laut Vorgabe etwa 1–3 Tage; die Obergrenze deckt Integrationsprobleme bei den OAuth-/IAS-Flows ab) |
| **6 – optional: REST statt CLI** | Discovery-getriebener REST-Runner (Objects, Folders, Connections, Spaces), CLI nur noch Fallback | Kein Prozessstart, keine Secrets-Dateien, kein CLI-Concurrency-Limit | **einige weitere Tage** (ca. 2–4) |
| **4 – optional, geparkt: SAML-Bearer-PoC** | Trusted IdP + API-Access-Client am Tenant, Assertion-Aussteller (Vorbild ARC-1 ADR-0011), Test gegen OData **und** `dwaas-core`/CLI | Falls er trägt: kein Refresh-Token-Tresor nötig. **Nur bei Freigabe**; der Hauptweg hängt nicht davon ab | ca. 1–2 Tage Bau/Test (nach Freigabe) |

Empfohlene Reihenfolge: 0 → 1 → 2 → 3 → 5, Phase 6 danach, Phase 4 nur wenn freigegeben. Phase 2 darf **nicht** ohne Phase 3 mit Schreibrechten produktiv gehen.

### 5b. Externe Abhängigkeiten und Vorlaufzeiten (nicht von uns steuerbar)

Die Vorlaufzeiten sind **Schätzungen** und hängen von den zuständigen Personen ab. Sie laufen teilweise parallel zur Bauzeit und bestimmen den realen Kalenderplan.

| Abhängigkeit | Wofür nötig | Wer | Vorlauf (geschätzt) |
|---|---|---|---|
| **Tenant-Admin legt den Interactive-Usage-OAuth-Client an** und trägt die HTTPS-Redirect-URI des Servers ein (laut Dimitri erlaubt: **ja**) | Phase 3 (`/connect`, `/callback`) | Datasphere DW-Administrator | Tage bis 1–2 Wochen |
| **IAS-Anwendung bzw. OIDC-Client für die MCP-Auth** (Redirect-URIs der MCP-Clients, Audience, Gruppen/Rollen für viewer/developer/admin) | Phase 2 | IAS-Admin | Tage bis 1–2 Wochen |
| **Mindestens 2 echte Testbenutzer mit unterschiedlichen Rechten** (z. B. einer mit, einer ohne Schreibrecht, verschiedene Spaces/Data Access Controls) | Lecktests für Caches, Token-Tresor und Consent; SSO-Prüfung | Datasphere-/IAS-Admin | Tage |
| **BTP-CF-Space/Deployment und Security-Review** (Subaccount, XSUAA/Credential Store falls genutzt, Freigabe des öffentlichen Endpunkts) | Phase 5, Produktivgang | BTP-Admin, Security | Tage bis Wochen |
| **SAML-Bearer-Freigabe** (unbekannt) | nur Phase 4 | offen | offen; Phase 4 bleibt geparkt |

**Realistischer Kalenderplan:**
- Die **Bauzeit** für den Kern liegt bei etwa **2–4 Arbeitstagen**.
- Die **Gesamtdauer bis zum produktiven Mehrbenutzerbetrieb** hängt von 5b ab. Liefern Admin- und Security-Aufgaben innerhalb von etwa 1–2 Wochen, ist das Ziel realistisch. Das hängt aber nicht von uns ab.

---

## 6. Risiken und offene Fragen

### 6.1 OAuth-Client-Typen und Pro-Benutzer-Identität
- **Welcher Client-Typ trägt CLI + dwaas-core-APIs pro Benutzer?** Dokumentiert sind *Interactive Usage* (Authorization Code, pro Benutzer) und *API Access + SAML2.0 Bearer* (Zugriff „Data Export Service“). Ob Letzteres für Objekt-/Monitoring-/Connection-Endpunkte gilt, ist **nicht belegt** → PoC in Phase 4. *Technical User* ist kein Pro-Benutzer-Modus (Data Access Controls laufen unter der Client-Benutzer-ID).
- **Ein Client für alle Benutzer?** Beim Authorization Code reicht ein Client je Tenant; die Redirect-URI muss auf den MCP-Server zeigen (HTTPS). **Beantwortet:** Ein Interactive-Usage-Client mit HTTPS-Redirect auf den Server ist erlaubt. Offen bleibt nur, ob der Tenant mehrere Redirect-URIs (lokal **und** Server) erlaubt. Das Client-Secret liegt dann serverseitig, nicht auf den Benutzerrechnern.
- **Refresh-Token-Laufzeit:** 30 Tage Standard, laut KBA bis 180 Tage einstellbar (Tenant-Admin). Danach muss der Benutzer neu verbinden → Fehlercode `RECONNECT_REQUIRED` und Link statt stillem Fehler.
- **Token-Austausch (XSUAA `jwt-bearer`, `OAuth2UserTokenExchange`):** für Datasphere nicht dokumentiert (siehe 3.4, Option E). Nicht einplanen, bevor SAP das bestätigt.
- **Identitäts-Mapping:** MCP-Principal (IAS `sub`/E-Mail) ↔ Datasphere-Benutzer. Wenn beide denselben IdP haben, per Claim prüfbar; sonst kann ein Benutzer ein fremdes Datasphere-Konto verbinden. Gegenmaßnahme: `state` an den MCP-Principal binden, Datasphere-Benutzerclaim gegen Erwartung prüfen, jedes `connect` auditieren.
- **Falsches System (ARC-1 ADR-0005):** Aggregierte Route mit `tenant`-Parameter nur lesend; Schreiben nur über gepinnte Route je Tenant.

### 6.2 Task-Chain-Consent pro Benutzer
- Einwilligung ist benutzergebunden und kann nur im Data Integration Monitor erteilt werden. Die API kennt `POST/DELETE /dwaas-core/api/v1/tasks/consent` (in 1.6.0 bewusst nicht aufgerufen). Der Server darf sie **nie stellvertretend** erteilen; `run_task_chain` prüft sie mit dem Token des Aufrufers (bereits in 1.6.0 vorbereitet, im Mehrbenutzerbetrieb benutzerbezogen cachen oder gar nicht cachen).
- Offen: Laufzeit/Ablauf (`CONSENT_EXPIRED`) und ob eine Einwilligung **je Tenant und je Benutzer** gilt – bei mehreren Tenants getrennt prüfen.
- Offen/zu prüfen: unter welcher Identität geplante Läufe (Schedules) laufen und was bei abgelaufener Einwilligung passiert → vor Phase 3 mit SAP-Doku/Test klären und in der Betriebsdoku vermerken.

### 6.3 CLI-Nebenläufigkeit und temporäre Secrets
- **Prozesskosten:** jeder Aufruf ~1–3 s und ~100 MB; mit Standard 4 Slots entsteht schnell eine Warteschlange. Faire Zuteilung pro Benutzer nötig, sonst blockiert ein Benutzer alle. Mittel: Phase 6.
- **Gemeinsames CLI-Home:** Die CLI bevorzugt `…/.cache/secrets.json` vor `--secrets-file`; parallele Aufrufe mit `config cache init`-Retry können sich überschreiben. Pro Aufruf eigenes, kurzlebiges Home (3.3). Plattformunterschied: Windows (`USERPROFILE`) und Linux (`HOME`) beides setzen, wie `cli.ts:299-307`.
- **Secrets im Dateisystem:** auch kurzlebig lesbar für andere Prozesse desselben OS-Benutzers; in Containern `tmpfs`, Modus 0700/0600, Cleanup im `finally`, Sweep beim Start, Logs schwärzen (`checked-object.json` enthält u. U. Connection-Zugangsdaten und wird bereits nach dem Lauf gelöscht – beibehalten).
- **Refresh-Token-Rotation:** Nur der Server darf refreshen (siehe 3.3, Punkt 4). Bei **mehreren Instanzen** gibt es sonst Rennen auf dem Tresor → `instances: 1` (wie ARC-1 `mta.yaml`) oder verteilter Lock; Rate-Limits und Semaphoren sind ebenfalls pro Prozess (ARC-1 „Scaling out“).
- **Access-Token-Laufzeit vs. lange CLI-Befehle** (Deployments, große Exporte): Token kurz vor Ablauf vorab erneuern.

### 6.4 Weitere Risiken
- **Token-Tresor ist ein Hochwert-Ziel** (Refresh-Tokens geben bis zu Wochen Zugriff inkl. Schreibrechten). Mindestens: AES-GCM mit Schlüssel aus KMS/BTP Credential Store/Env-Secret, Rotation, Löschung bei `logout`, kein Token in Logs, Schreiben standardmäßig **aus**.
- **Cache-Leck** (Abschnitt 1, Punkt 2) ist der kritischste Einzelfehler bei naivem HTTP-Betrieb; deshalb Phase 0 zuerst.
- **Policy-Kontinuität:** `DSP_ALLOWED_WRITE_SPACES`, Präfix-Listen und `DSP_ALLOW_DELETE=false` bleiben Server-Obergrenze; Rollen dürfen nur **einschränken**. Löschen bleibt global aus.
- **SDK-/Node-Sprung** (SDK ^1.12 → ≥ 1.32, Node 22, Express 5): Regressionstests der 53 Tools nötig.
- **Wiederverwendung `@arc-mcp/xsuaa-auth`:** fremdes Paket (MIT, Version 1.2.1 im ARC-1-Stand); Abhängigkeitsrisiko gegen Eigenbau abwägen. Die PP-Teile (`/btp`, Cloud Connector) werden nicht gebraucht.
- **Datenschutz/Compliance:** Audit-Log enthält Benutzer- und Objektnamen; Aufbewahrung und Zugriff klären.
- **Kosten/Betrieb:** eigener Dienst (BTP CF oder Container) mit Patch-Pflicht; ARC-1 zeigt den dafür nötigen Aufwand (Security-Scan, SBOM, Release-Prozess).

### 6.5 Fragen an Dimitri / Tenant-Admin – Antworten und Restpunkte

| Frage | Antwort von Dimitri | Folge im Plan |
|---|---|---|
| Darf es einen *Interactive-Usage*-Client mit HTTPS-Redirect auf den Server geben? | **Ja** | Hauptweg = Interactive Usage, Authorization Code pro Benutzer über IAS (3.1 Punkt 7, 3.4 Option A) |
| Laufen Datasphere und der MCP-Login über dasselbe IAS? | **Ja** | MCP-Login per IAS/OIDC möglich; Datasphere-Login als dieselbe Identität; **SSO wahrscheinlich** (zu testen) |
| Ist ein SAML-Bearer-PoC erlaubt? | **Weiß ich nicht** | Phase 4 (SAML-Bearer) wird **optional und geparkt** bis zur Freigabe; der Plan hängt nicht davon ab |

**Noch offen:**
1. Zielbild: *Team-Server* (wenige Entwickler, ein IAS) oder *offener Dienst* für viele Benutzer?
2. Welche Datasphere-Tenants kommen dazu (Sandbox, Dev, Prod) und wer darf wo schreiben?
3. Welche Refresh-Token-Laufzeit ist zulässig (Standard 30 Tage, laut KBA bis 180)?
4. Wo soll der Dienst laufen (BTP Cloud Foundry, Docker-Host, intern)? Davon hängen Secret-Speicher und Audit-Sink ab.

---

## 7. Empfehlung

1. **Jetzt:** Antwort an Dimitri bleibt „Nein, noch nicht produktionsreif für mehrere Benutzer/Systeme“, mit den vier Gründen (stdio, ein Token, ein Tenant/Client, Policy pro Instanz) **plus** dem Cache-Leck und fehlendem Audit.
2. **Pragmatischer Zwischenschritt:** Phase 0 + 1 (kontextfähig, Multi-Tenant über stdio). Danach kann jeder Benutzer lokal mit eigenem Token und mehreren Tenants arbeiten – ohne Serverbetrieb.
3. **Serverbetrieb:** Phase 2 (MCP-Login per IAS/OIDC) + Phase 3 (Datasphere-Login per Interactive Usage / Authorization Code über IAS) zusammen planen. Phase 4 (SAML-Bearer) bleibt geparkt, bis eine Freigabe vorliegt. Externe Abhängigkeiten aus 5b früh anstoßen (OAuth-Client, IAS-Client, Testbenutzer), weil sie den Kalenderplan bestimmen.
4. **ARC-1-Prinzip übernehmen:** eine gepinnte Route/Instanz pro Tenant für Schreibzugriff, aggregierte Route nur lesend mit Pflicht-`tenant`.
