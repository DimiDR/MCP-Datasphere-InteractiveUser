# Betrieb: Mehrbenutzer- und Mehrsystem-Server (ab 2.0.0)

Diese Anleitung beschreibt, wie der Datasphere-MCP als gemeinsamer Server für mehrere Benutzer und mehrere Datasphere-Tenants betrieben wird. Grundlage ist der [Mehrbenutzer-Umbauplan](Mehrbenutzer-Umbauplan.md) (Phasen 0, 1, 2, 3 und 5).

> **Kurz:** Lokal (stdio) ändert sich nichts. Für den Serverbetrieb: `DSP_TRANSPORT=http-streamable`, IAS als OIDC-Login für die MCP-Clients, pro Tenant `identity.mode: "per-user"` mit eigenem Datasphere-Login jedes Benutzers, verschlüsselter Token-Tresor, **eine** Instanz.

---

## 1. Betriebsarten

| Betriebsart | Start | Benutzer | Datasphere-Identität | Schreiben |
|---|---|---|---|---|
| **stdio (lokal)** | wie bisher, `node dist/index.js` | eine Person | eigenes Token (`.token.json` bzw. `.token.<tenant>.json`) | laut Tenant-Policy |
| **stdio, mehrere Tenants** | zusätzlich `tenants.json` | eine Person | ein Token pro Tenant | laut Tenant-Policy; schreibende Tools brauchen den Parameter `tenant` |
| **HTTP, geteilte Identität** | `DSP_TRANSPORT=http-streamable`, Tenant `identity.mode: "shared"` | viele | **ein** Token pro Tenant (vom Betreiber hinterlegt) | **immer gesperrt** (nur lesen) |
| **HTTP, pro Benutzer** (Hauptweg) | wie oben, Tenant `identity.mode: "per-user"` | viele | jeder Benutzer verbindet sein eigenes Datasphere-Konto (`/connect`) | laut Tenant-Policy ∧ Rolle ∧ Datasphere-Rechte |

Berechtigung ist immer dreistufig (wie ARC-1): **Tenant-Obergrenze** (`tenants.json` / `DSP_ALLOW_*`) **∧ Rolle des Benutzers** (IAS-Gruppe oder API-Key-Profil) **∧ Datasphere-Rechte** des Benutzers (Scoped Roles, Data Access Controls). Rollen können nur einschränken, nie erweitern.

## 2. Routen (HTTP)

| Route | Zweck |
|---|---|
| `POST /mcp` | MCP für den Default-Tenant (gepinnt) |
| `POST /t/<tenant>/mcp` | MCP für genau einen Tenant (gepinnt, keine `tenant`-Parameter, Schreiben möglich) |
| `POST /multi/mcp` | optional (`DSP_MULTI_ROUTE=true`): alle Tenants, Pflichtparameter `tenant`, **nur lesende Tools** (ARC-1 ADR-0006) |
| `GET /connect`, `GET /callback` | persönlicher Datasphere-Login (nur wenn ein Tenant `per-user` ist) |
| `GET /health` | Healthcheck ohne Anmeldung |
| `GET /.well-known/oauth-protected-resource` | RFC-9728-Metadaten (Authorization Server = IAS/OIDC-Issuer, bzw. dieser Server wenn `DSP_OAUTH_FACADE=true`) |
| `GET /.well-known/oauth-authorization-server` (Alias: `openid-configuration`), `POST /oauth/register`, `GET /oauth/authorize`, `GET /oauth/callback`, `POST /oauth/token` | OAuth-AS-Fassade mit Dynamic Client Registration (nur wenn `DSP_OAUTH_FACADE=true`) |

Der Server ist **stateless**: Jeder POST bekommt einen frischen MCP-Server, keine Sessions, kein SSE-Legacy-Endpunkt. `GET`/`DELETE` auf `/mcp` liefern 405.

## 3. Rollen und Scopes

| Profil | Scopes | typischer Nutzer |
|---|---|---|
| `viewer` | `read` | Fachbereich, Analyse |
| `operator` | `read`, `task-run` | Betrieb (Task Chains, Replication Flows steuern) |
| `developer` | `read`, `write`, `connections`, `task-run` | Entwickler |
| `admin` | alle inkl. `delete`, `admin` | Plattform-Admins |

Die Zuordnung Tool → Scope steht zentral in `src/tool-policy.ts` (`TOOL_SCOPES`); ein Test schlägt fehl, wenn ein Tool keinen Eintrag hat. Tools ohne passenden Scope werden dem Benutzer gar nicht erst angezeigt und beim direkten Aufruf abgelehnt (`Forbidden: … needs scope …`, Audit `auth_scope_denied`). `datasphere_cli_run` prüft zusätzlich den Befehl: `create/update/move-to-folder` brauchen `write`, `delete` braucht `delete`, `spaces connections create/edit` braucht `write` + `connections`.

## 4. Einrichtung Schritt für Schritt

### 4.1 Tenants (`tenants.json`)

Vorlage: [`tenants.example.json`](../tenants.example.json). Pfad über `DSP_TENANTS_FILE` (Standard `<install>/tenants.json`) oder inline über `DSP_TENANTS_JSON` (Container ohne Datei-Mount).

```json
{
  "defaultTenant": "dev",
  "tenants": [
    {
      "id": "dev",
      "tenantUrl": "https://<dev>.eu10.hcs.cloud.sap",
      "oauth": {
        "clientId": "<interactive-usage-client-id>",
        "clientSecretRef": "vcap:dsp-mcp-secrets/devClientSecret",
        "authorizeUrl": "https://<dev>.authentication.eu10.hana.ondemand.com/oauth/authorize",
        "tokenUrl": "https://<dev>.authentication.eu10.hana.ondemand.com/oauth/token"
      },
      "policy": { "allowWrite": true, "writeSpaces": ["DEV_SPACE"], "writeObjectPrefixes": ["Z_MCP_"] },
      "identity": { "mode": "per-user" }
    }
  ]
}
```

- **Keine Secrets in der Datei.** `clientSecretRef` ist eine Referenz: `env:NAME`, `file:pfad` (relativ zu `tenants.json`) oder `vcap:<service>/<key>` (CF User-Provided Service). Inline-Felder wie `clientSecret`, `password`, `refresh_token` werden beim Start abgelehnt.
- `policy` ist die **Obergrenze** des Tenants (Standard: lesen ja, schreiben/löschen nein). Löschen sollte aus bleiben.
- `.env` bleibt als impliziter Tenant `default` erhalten, wenn `DSP_TENANT_URL` gesetzt ist.
- Die Konfiguration wird beim Start streng geprüft (unbekannte Schlüssel, nur `https://`-URLs, gültige Space-IDs/Präfixe); jeder Fehler verhindert den Start.

### 4.2 Datasphere: OAuth-Client „Interactive Usage“ (pro Tenant, Datasphere-Admin)

1. *System → Administration → App Integration → OAuth Clients → Add*: Purpose **Interactive Usage**, Authorization Grant **Authorization Code**.
2. Redirect URI: **`<DSP_PUBLIC_URL>/callback`**, z. B. `https://dsp-mcp.cfapps.eu10.hana.ondemand.com/callback`. Ein Callback gilt für alle Tenants (der Tenant steht im verschlüsselten `state`).
3. Client-ID in `tenants.json`, Secret in den Secret-Speicher (Referenz in `clientSecretRef`).
4. Refresh-Token-Laufzeit festlegen (Standard 30 Tage; danach meldet der Server `RECONNECT_REQUIRED`).

### 4.3 IAS: Anwendung für den MCP-Login (IAS-Admin)

- Auf BTP am einfachsten über die `mta.yaml` (Service `identity`, Plan `application`); dann reicht `DSP_OIDC_VCAP_SERVICE=dsp-mcp-ias` – Issuer und Audience kommen aus dem Binding.
- Sonst manuell: `DSP_OIDC_ISSUER=https://<tenant>.accounts.ondemand.com`, `DSP_OIDC_AUDIENCE=<client-id der IAS-Anwendung>` (Pflicht).
- Gruppen anlegen und im Token ausliefern (Attribut `groups`), dann zuordnen:
  `DSP_OIDC_ROLE_MAP=DSP_MCP_VIEWER:viewer,DSP_MCP_OPERATOR:operator,DSP_MCP_DEVELOPER:developer,DSP_MCP_ADMIN:admin`.
- Benutzer ohne zugeordnete Gruppe bekommen 403 (außer `DSP_OIDC_DEFAULT_PROFILE` ist gesetzt).
- MCP-Clients (Claude, Cursor …) schicken das IAS-Token als `Authorization: Bearer …`. Clients mit OAuth-Unterstützung finden den Authorization Server über `/.well-known/oauth-protected-resource`.
- **XSUAA statt IAS:** `xs-security.json` (Scopes `read … admin`, Rollenvorlagen Viewer/Operator/Developer/Admin). Dann `DSP_OIDC_ISSUER`/`DSP_OIDC_AUDIENCE` auf die XSUAA-Instanz setzen und `DSP_OIDC_SCOPE_PREFIX=<xsappname>.` – die Scopes werden 1:1 übernommen. Mit `DSP_OIDC_VCAP_SERVICE` auf ein `xsuaa`-Binding leitet der Server ohne explizite Overrides `issuer=<url>/oauth/token`, `jwksUri=<url>/token_keys` und `scopePrefix=<xsappname>.` ab; Authorize-/Token-URLs der Fassade bleiben auf `<url>` verankert.

### 4.3b OAuth-AS-Fassade mit Dynamic Client Registration (optional)

Für HTTP-MCP-Clients, die **nur die MCP-URL** kennen und keine vorab konfigurierten Client-Credentials haben (z. B. SAP Joule), kann der Server als OAuth-2.0-Authorization-Server-Fassade auftreten (`DSP_OAUTH_FACADE=true`, Standard: aus).

- **Discovery:** `authorization_servers` zeigt auf `DSP_PUBLIC_URL`. Zusätzlich werden `/.well-known/oauth-authorization-server` und der Alias `/.well-known/openid-configuration` mit `authorization_endpoint` / `token_endpoint` / `registration_endpoint` unter `/oauth/*` ausgeliefert.
- **DCR (`POST /oauth/register`):** stellt zustandslos eine signierte/gesiegelte `client_id` (`dspdcr.…`) und ggf. `client_secret` aus (RFC 7591). Redirect-URIs: standardmäßig HTTPS und Loopback; optional nur Loopback (`DSP_OAUTH_FACADE_LOOPBACK_ONLY=true`).
- **Login-Proxy:** `/oauth/authorize` → Upstream-IdP (IAS oder XSUAA) mit eigenem PKCE; `/oauth/callback` tauscht den Upstream-Code und stellt einen kurzlebigen opaken Einmal-Code (120 s, serverseitig im Speicher) an den MCP-Client aus – Upstream-Tokens landen nicht in der Redirect-URL; `/oauth/token` prüft PKCE und liefert das Upstream-Token (Feld wählbar über `DSP_OAUTH_FACADE_TOKEN_FIELD=access_token|id_token`). Die bestehende JWT-Prüfung in `auth/verifier.ts` bleibt unverändert.
- **Upstream:** `DSP_OAUTH_FACADE_UPSTREAM=ias|xsuaa` (sonst Auto-Erkennung aus VCAP/`DSP_OIDC_ISSUER`). Client-ID/Secret: `DSP_OAUTH_UPSTREAM_CLIENT_ID`, `DSP_OAUTH_UPSTREAM_CLIENT_SECRET_REF` (`env:`/`file:`/`vcap:`, nie inline) bzw. aus dem Binding von `DSP_OIDC_VCAP_SERVICE` (`url`, `clientid`, `clientsecret`). Authorize-/Token-URLs und Scope haben IdP-Defaults und lassen sich überschreiben. Verschlüsselung: `DSP_OAUTH_FACADE_KEY` / `_REF`, sonst Ableitung aus `DSP_VAULT_KEY`.
- Am Upstream-Client die Redirect-URI **`<DSP_PUBLIC_URL>/oauth/callback`** eintragen (Authorization Code + Refresh). Ohne `DSP_PUBLIC_URL`, OIDC-Verifikation, Upstream-Credentials oder Schlüssel startet der Server mit Fassade nicht (fail fast).

### 4.4 Automatisierung: API-Keys

`DSP_API_KEYS=key:profil[:name],…` (Key ≥ 32 Zeichen) oder `DSP_API_KEYS_REF=vcap:dsp-mcp-secrets/apiKeys`. API-Keys sind für Automatisierung gedacht; auf `per-user`-Tenants können sie kein Datasphere-Konto verbinden, solange `DSP_CONNECT_IDENTITY_CHECK=email` gilt (Standard), weil keine E-Mail zum Abgleich vorhanden ist.

### 4.5 Token-Tresor

- `DSP_VAULT_KEY` (32 Byte, base64), `DSP_VAULT_KEY_FILE` oder `DSP_VAULT_KEY_REF=vcap:…`. Erzeugen: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
- `DSP_VAULT=file` (Standard, `DSP_VAULT_DIR`, Standard `<install>/.vault`) oder `memory` (nach Neustart verbinden sich die Benutzer neu – auf CF ohne Volume die sichere Wahl).
- AES-256-GCM; jedes Chiffrat ist an seinen Slot `tenant|principal` gebunden (eine kopierte Datei entschlüsselt in einem anderen Slot nicht). Dateinamen verraten weder Tenant noch Benutzer.
- **Rotation:** neuen Schlüssel als `DSP_VAULT_KEY`, alten als `DSP_VAULT_KEY_PREVIOUS` setzen; Einträge werden beim nächsten Lesen neu verschlüsselt.
- Ohne Schlüssel startet der Server nicht, sobald ein Tenant `per-user` ist (fail closed).

### 4.6 Ablauf für den Benutzer (per-user)

1. Benutzer ruft ein Tool auf → Antwort `RECONNECT_REQUIRED: … Call login_interactive …`.
2. `login_interactive` liefert einen **persönlichen, einmaligen Link** (Standard 10 Minuten gültig, `DSP_CONNECT_TICKET_TTL_MINUTES`).
3. Browser: `/connect` → Datasphere-Login über IAS (meist SSO ohne Passwort, da derselbe IAS) → `/callback`.
4. Der Server tauscht den Code (PKCE S256), prüft **Datasphere-Benutzer = MCP-Benutzer** (E-Mail/`user_name`, `DSP_CONNECT_IDENTITY_CHECK`), speichert die Tokens im Tresor und auditiert `connect_completed`.
5. Ab jetzt laufen alle Aufrufe mit dem eigenen Token; Datasphere protokolliert den echten Benutzer. `logout` löscht nur den eigenen Tresor-Eintrag.

Task-Chain-Einwilligung (Consent) ist pro Benutzer: `run_task_chain`/`retry_task_chain` prüfen sie mit dem Token des Aufrufers; fehlt sie, wird abgebrochen und `consent_missing` auditiert. Der Server erteilt nie stellvertretend Einwilligung.

### 4.7 CLI im Serverbetrieb

- Jeder CLI-Aufruf bekommt ein eigenes Verzeichnis (0700) mit `secrets.json` (0600) **nur mit `tenantUrl` und `access_token`** – kein Refresh-Token, kein Client-Secret – und ein temporäres HOME (Kopie der Tenant-Vorlage ohne `secrets.json`). Alles wird im `finally` gelöscht; beim Start werden liegengebliebene `dsp-mcp-cli-*`-Ordner (älter als 1 h) entfernt.
- Das Access-Token wird vor dem Start erneuert, wenn es die Befehlslaufzeit nicht überdauert.
- CLI finden: `DSP_CLI_PATH` (Pfad zu `terminal.js` des Pakets `@sap/datasphere-cli`, alternativ `datasphere.cmd` oder das `datasphere`-Binary) hat Vorrang. Ohne `DSP_CLI_PATH` sucht der Server in dieser Reihenfolge: `%APPDATA%\npm` (Windows), `datasphere` bzw. `datasphere.cmd` im `PATH` (Symlinks werden zum JS-Einstieg aufgelöst), `$NPM_CONFIG_PREFIX`, `/usr/local/lib/node_modules`, `/usr/lib/node_modules`, `/opt/homebrew/lib/node_modules`, `~/.npm-global/lib/node_modules` und zuletzt `npm root -g`. Im Container (Linux) empfiehlt sich ein fester `DSP_CLI_PATH`, z. B. `/usr/local/lib/node_modules/@sap/datasphere-cli/terminal.js`. Die CLI wird nie über eine Shell gestartet.
- Cache nach Schreibbefehlen: Ein CLI-Schreibbefehl (`create`/`update`/`delete`/`move-to-folder`) leert über HTTP oder bei mehreren Tenants nur die Cache-Einträge des betroffenen Tenants (alle Benutzer dieses Tenants), nicht die anderer Tenants. Im stdio-Betrieb mit einem Tenant wird wie bisher alles geleert.
- Faire Warteschlange: pro Benutzer `DSP_CLI_USER_CONCURRENCY` (Standard 2), pro Tenant `DSP_CLI_TENANT_CONCURRENCY`, global `DSP_CLI_CONCURRENCY` (Standard 4).
- Server-Dateipfade (`working_directory`, `--file-path`) sind über HTTP **gesperrt**, außer `DSP_HTTP_WORKSPACE` ist gesetzt (dann nur innerhalb dieses Ordners, Symlinks aufgelöst). Inline-JSON über `--input` funktioniert immer. Connections anlegen/ändern (nur `--file-path`) braucht daher den Workspace.
- *PoC-Punkt:* Dass die CLI mit reinem Access-Token arbeitet, ist laut SAP-Doku so vorgesehen, muss aber mit lang laufenden Befehlen im Ziel-Tenant bestätigt werden. Notfalls (nur stdio) `DSP_CLI_SECRETS_MODE=full`.

## 5. Deployment

### 5.1 Docker

```bash
docker build -t dsp-mcp .                     # mit offizieller CLI
docker run -d --name dsp-mcp -p 8080:8080 \
  --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m \
  -v dsp-mcp-data:/data \
  -v $PWD/tenants.json:/app/tenants.json:ro \
  --env-file mcp.env dsp-mcp
```

Image: `node:22-alpine`, `tini` als PID 1, Benutzer ohne Root-Rechte, `HEALTHCHECK` auf `/health`, Tresor unter `/data/vault`, CLI-Vorlage unter `/data/cli-home`, temporäre CLI-Dateien im `tmpfs`. TLS terminiert davor (Reverse Proxy / Gorouter); `DSP_TRUST_PROXY=1` ist im Image gesetzt.

### 5.2 BTP Cloud Foundry

- **MTA:** `mta.yaml` (Node-Buildpack, IAS-Anwendung, User-Provided Service `dsp-mcp-secrets`, `instances: 1`, Health `/health`). `mbt build && cf deploy mta_archives/dsp-mcp_2.0.0.mtar`.
- **Docker-Image:** `manifest.yml` mit `DSP_TENANTS_JSON` als Variable.
- Secrets: `cf create-user-provided-service dsp-mcp-secrets -p '{"vaultKey":"…","devClientSecret":"…","apiKeys":"…"}'` und in der Konfiguration nur `vcap:dsp-mcp-secrets/<key>` referenzieren. Für den BTP Credential Store gilt dasselbe Muster über dessen Binding bzw. eine Datei-Referenz.
- CF hat keine persistente Platte: Standard ist `DSP_VAULT=memory` (Benutzer verbinden sich nach Neustart neu). Für dauerhafte Tokens ein Volume-Service mit `DSP_VAULT=file` und `DSP_VAULT_DIR`.

### 5.3 Warum genau eine Instanz

Single-Flight-Refresh, Rate-Limits, CLI-Warteschlange und die Einmal-Nonces von `/connect`/`/callback` sind **pro Prozess**. Mehrere Instanzen würden sich beim Refresh-Token-Rotieren gegenseitig Tokens ungültig machen und Limits vervielfachen (wie ARC-1 „Scaling out“). Skalierung daher vertikal oder über eine Instanz pro Tenant-Gruppe.

## 6. Audit

`DSP_AUDIT=stderr|file|both|off` (Standard: HTTP `stderr`, stdio `off`), Datei über `DSP_AUDIT_FILE` (JSON-Lines, 0600). Events: `server_start`, `tool_call_start/end`, `auth_failed`, `auth_scope_denied`, `safety_blocked`, `rate_limited`, `token_refresh`, `connect_started/completed/failed`, `consent_missing`, `logout`. Jedes Event trägt `requestId`, `user`, `tenant`. Tokens, Secrets, Passwörter, `Authorization`-Header und JWT-Muster werden zentral geschwärzt; lange Werte gekürzt. Audit-Logs enthalten Benutzer- und Objektnamen → Aufbewahrung und Zugriff mit Datenschutz klären.

## 7. Produktions-Checkliste

- [ ] `DSP_TRANSPORT=http-streamable`, `DSP_PUBLIC_URL` mit `https://`, TLS vor dem Server
- [ ] OIDC (IAS) mit Audience **oder** API-Keys gesetzt (ohne startet HTTP nicht)
- [ ] Optional `DSP_OAUTH_FACADE`: nur einschalten wenn MCP-Clients DCR brauchen; Upstream-Redirect `<DSP_PUBLIC_URL>/oauth/callback`, Secret-Refs und Schlüssel gesetzt
- [ ] `DSP_OIDC_ROLE_MAP` gepflegt, kein `DSP_OIDC_DEFAULT_PROFILE` über `viewer`
- [ ] Alle Tenants mit Schreibrecht sind `identity.mode: "per-user"` (geteilte Identität ist über HTTP ohnehin read-only)
- [ ] `allowDelete: false` (Standard); `writeSpaces` und `writeObjectPrefixes` eng gesetzt
- [ ] Tresor-Schlüssel aus Secret-Speicher, Rotationsprozess dokumentiert
- [ ] Redirect-URI `<DSP_PUBLIC_URL>/callback` am Interactive-Usage-Client jedes per-user-Tenants
- [ ] `DSP_CONNECT_IDENTITY_CHECK=email` (Standard) beibehalten
- [ ] `instances: 1`
- [ ] `DSP_ALLOWED_ORIGINS` nur setzen, wenn Browser-Clients es brauchen
- [ ] `DSP_RATE_LIMIT_PER_MINUTE` gesetzt (z. B. 120)
- [ ] `DSP_MULTI_ROUTE` nur bei Bedarf (nur lesend)
- [ ] `DSP_HTTP_WORKSPACE` nur, wenn Datei-Payloads auf dem Server gebraucht werden
- [ ] Audit-Sink angebunden, Aufbewahrung geklärt
- [ ] Test mit zwei echten Benutzern unterschiedlicher Rechte (Caches, Tokens, Consent, SSO-Verhalten)

## 8. Bekannte Grenzen und offene Punkte

- SAML-Bearer (Plan Phase 4) ist **nicht** umgesetzt (geparkt bis zur Freigabe).
- REST statt CLI (Plan Phase 6) ist nicht umgesetzt; die CLI bleibt Prozessstart pro Aufruf.
- Ob die CLI mit reinem Access-Token alle Befehle abdeckt und ob SSO beim `/connect` ohne Passwort durchläuft, ist mit echten Benutzern im Tenant zu bestätigen.
- Die `mta.yaml`/`manifest.yml` sind Vorlagen; IAS-Konfiguration (Gruppen-Attribut, Redirect-URIs der MCP-Clients) ist landschaftsspezifisch.
