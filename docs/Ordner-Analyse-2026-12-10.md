# Ordner in SAP Datasphere über das MCP (Analyse und Umsetzung, 10.12.2026)

## Ergebnis in Kürze

Die Ordner-Lücke lässt sich mit der **offiziellen CLI** schließen. Interne UI-Endpunkte oder ein
Browser-Weg sind nicht nötig. Seit 1.5.0 hat das MCP drei Ordner-Tools:
`list_folders`, `create_folder` und `move_objects_to_folder`.

## 1. Was CLI und API können

Die Datasphere-CLI (`@sap/datasphere-cli`, installiert 2026.22.0) lädt ihre Befehle aus dem
Discovery-Dokument des Tenants. Das Dokument des Sandbox-Tenants (x-document-version 2026.24.0)
enthält diese Ordner-Befehle:

| CLI-Befehl | REST-Endpunkt |
|---|---|
| `objects folders list` | `GET /dwaas-core/api/v1/spaces/{space}/folders` |
| `objects folders read` | `GET /dwaas-core/api/v1/spaces/{space}/folders/{technicalName}` |
| `objects folders create` | `POST /dwaas-core/api/v1/spaces/{space}/folders` |
| `objects folders update` | `PUT /dwaas-core/api/v1/spaces/{space}/folders/{technicalName}` |
| `objects folders delete` | `DELETE /dwaas-core/api/v1/spaces/{space}/folders/{technicalName}` |
| `objects <typ> move-to-folder` | `POST /dwaas-core/api/v1/spaces/{space}/<typ>/{technicalName}/move-to-folder?folder=<Folder_…>` |

`move-to-folder` gibt es für remote-tables, local-tables, er-models, views, task-chains, data-flows,
replication-flows, transformation-flows, business-entities, ontologies und folders. Analytic Models,
Fact Models, Consumption Models, Data Access Controls, Intelligent Lookups, Contexts, Types und Services
haben **keinen** Move-Befehl.

Hinweis: Die global installierte CLI zeigt `objects folders` nicht an, weil ihr globaler Cache ein
älteres Discovery-Dokument hat. Das MCP nutzt einen eigenen CLI-Cache (`DSP_CLI_HOME`) mit dem
aktuellen Dokument, dort sind die Befehle vorhanden.

### Regeln laut SAP-Doku („Accessing SAP Datasphere via the Command Line“, 2026.24, Kap. „Organize Objects In Folders“)

- Technischer Name eines Ordners: `Folder_` + genau 8 Großbuchstaben, eindeutig im Space.
- Business-Name: maximal 60 Zeichen.
- Payload zum Anlegen:
  `{"Folder_PROJECTA": {"_kind": "sap.repo.folder", "_folderProperties": {"name": "Project A"}}}`
- Unterordner: zusätzlich `"parent": "Folder_PROJECTA"` in `_folderProperties`.
- Verschieben: `datasphere objects <typ> move-to-folder --space <id> --technical-name <name> --folder <Folder_…>`.
  Ohne `--folder` landet das Objekt im Space-Root.
- Die Liste liefert `technicalName`, `businessName` und `folderPath` (voller Pfad inklusive Elternordner).

### Wo die Ordnerzuordnung im Objekt steht

In der JSON-Definition jedes Objekts steht die Zuordnung unter
`<sektion>.<objekt>._meta.dependencies.folderAssignment` (vorher `null`, danach `Folder_EONDELTA`).
Das ist nur eine Anzeige. Die Zuordnung wird über `move-to-folder` geändert, nicht über ein
`update` mit geändertem `_meta`. Das alte Tool `prepare_object_copy` bereitet dieses Feld nur vor;
ob ein Save es übernimmt, ist weiterhin nicht verifiziert.

## 2. Umsetzung im MCP (Version 1.5.0, Branch `feature/folders`)

| Tool | Parameter | Wirkung |
|---|---|---|
| `list_folders` | `space_id` | Lesen: alle Ordner mit technischem Namen, Business-Name und Pfad |
| `create_folder` | `space_id`, `business_name`, optional `technical_name`, optional `parent_folder` | Schreiben: legt einen Ordner an, auch verschachtelt, und prüft ihn danach per Liste |
| `move_objects_to_folder` | `space_id`, optional `folder` (leer = Space-Root), `objects[]` mit `technical_name` und optional `type` | Schreiben: verschiebt Objekte oder Ordner; fehlt `type`, wird er per Liste ermittelt |

Weitere Änderungen:

- `datasphere_cli_run` erlaubt jetzt `objects folders …` und `objects <typ> move-to-folder`
  (`--space`, `--technical-name`, optional `--folder`).
- Schutzmechanismen: Move und Create sind Schreiboperationen. Es gelten `DSP_ALLOW_WRITE=true`,
  `DSP_ALLOWED_WRITE_SPACES` und für verschobene Objekte `DSP_ALLOW_WRITE_OBJECT_PREFIXES`.
  Ordnernamen sind von den Präfixen ausgenommen, weil SAP das Muster `Folder_XXXXXXXX` vorgibt.
  Die Ordner-Payload wird streng geprüft. Ordner löschen geht weiterhin nur mit `DSP_ALLOW_DELETE=true`.
- Fix: Die CLI schreibt manchmal „Your local CLI installation is outdated …“ vor das JSON. Diese
  Zeilen werden jetzt aus `stdout` entfernt und in `cli_notices` zurückgegeben.
- Tests: `scripts/folders.test.mjs` (6 Tests). Die ganze Suite läuft mit 53 von 53 grün.

## 3. Livetest im Space AD_MCP (10.12.2026, ca. 23:50–00:00 MEZ)

1. Backup der 7 Definitionen vorher: `test-scenarios/AD_MCP_HIST/folders/*_before.json` und
   `snapshot_before.json` (im Hauptordner des Repos, nicht versioniert).
2. `create_folder` mit `business_name=EON`, `technical_name=Folder_EONDELTA`:
   CLI-Antwort `Saved 'Folder_EONDELTA'`, danach in der Liste mit Pfad `EON`.
3. `move_objects_to_folder` nach `Folder_EONDELTA`: 7 von 7 Objekten mit „Object moved“:
   EON_L_KUNDE_DC, EON_H_KUNDE_HIST (local-tables), EON_RF_KUNDE (replication-flows),
   EON_TF_KUNDE_HIST (transformation-flows), EON_TC_KUNDE_HIST (task-chains),
   EON_R_KUNDE_SCD2, EON_R_KUNDE_AKTUELL (views).
4. Prüfung danach (`*_after.json`, `snapshot_after.json`):
   - Alle 7 Objekte haben den Status `Deployed`.
   - `_meta.dependencies.folderAssignment` ist bei allen `Folder_EONDELTA`.
   - Die Definitionen ohne `_meta` sind vorher und nachher hash-gleich. Es hat sich also nur die
     Ordnerzuordnung geändert.
   - Replication Flow EON_RF_KUNDE: Status vor und nach dem Move gleich (`FAILED`, Dataset
     `ASSUMED_DELETED`, also weiter gestoppt). Es wurde kein Lauf gestartet und kein Redeploy ausgelöst.
   - Andere Objekte und Spaces wurden nicht angefasst. Der vorhandene Ordner `Folder_GVVRHRSS` blieb unverändert.

## 4. Offen

- Verschachtelte Ordner sind nur per Unit-Test geprüft (Payload laut SAP-Doku). Live habe ich keinen
  Unterordner angelegt, damit kein leerer Testordner im Space bleibt (Löschen ist gesperrt).
- Analytic Models und andere Typen ohne `move-to-folder` lassen sich per CLI nicht verschieben.
- Die global installierte CLI ist veraltet (2026.22.0). Für die MCP-Nutzung reicht das,
  ein Update (`npm install -g @sap/datasphere-cli@latest`) entfernt aber auch den Hinweis.
- Nach dem Merge muss das MCP neu gebaut und in Claude Code bzw. Cursor neu gestartet werden, damit die Tools sichtbar sind.

## 5. Analytic Models und Fact Models in einen Ordner verschieben (Analyse 11.12.2026)

Geprüfte Wege:

| Weg | Ergebnis |
|---|---|
| (a) Neuere CLI/Discovery | Die installierte CLI ist 2026.22.0, das ist auch die neueste Version auf npm. Das Discovery-Dokument des Tenants (2026.24.0) listet `move-to-folder` nur für remote-tables, local-tables, er-models, views, task-chains, data-flows, replication-flows, transformation-flows, business-entities, ontologies und folders. **Für analytic-models und fact-models gibt es keinen Move-Befehl**, nur create/list/read/update/delete. |
| (b) `objects analytic-models update` mit Ordnerfeld | Im Export eines Analytic Models steht die Zuordnung unter `definitions.<name>._meta/dependencies/folderAssignment` (bei `AD_MCP_R_AM_UMSATZ` und `CT_R_AM_UMSATZ` aktuell `null`). Bei den 7 EON-Objekten hat `move-to-folder` genau dieses Feld gesetzt. Ob ein `update` mit geändertem `folderAssignment` die Zuordnung übernimmt, ist **nicht verifiziert**. Ein `update` speichert und deployt das Modell neu, das ist ein Eingriff in die Definition. |
| (c) Endpunkt hinter `objects folders move-to-folder` | `POST /folders/{technicalName}/move-to-folder` verschiebt nur **Ordner** in andere Ordner. Einen generischen Move-Endpunkt für beliebige Objekttypen gibt es im Discovery-Dokument nicht. |
| (d) UI „Move to folder“ im Data Builder | Funktioniert für alle Objekttypen, auch Analytic und Fact Models. Der interne Endpunkt der UI ist nicht dokumentiert und wurde nicht per Browser beobachtet. |

**Ergebnis:** Über CLI/API gibt es derzeit keinen unterstützten Weg für Analytic Models und Fact Models. Fallback ist die UI (Data Builder oder Repository Explorer: Objekt markieren, „Move to Folder“). Im Code wurde nichts geändert. `move_objects_to_folder` lehnt `analytic-models` und `fact-models` mit einer klaren Meldung ab.

**Was ein Livetest von (b) bräuchte:** ein eigenes Test-Analytic-Model `EON_TEST_AM` auf Basis von `EON_R_KUNDE_AKTUELL`, weil bestehende Modelle (`AD_MCP_R_AM_*`, `CT_*`) nicht angefasst werden dürfen. Danach `update` mit `folderAssignment = Folder_EONDELTA`, dann Rücklesen und Vergleich. Das Testmodell bliebe im Space, weil `DSP_ALLOW_DELETE=false` ist. Deshalb wurde es nicht angelegt.
