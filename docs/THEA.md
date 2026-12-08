# Thea in wosmeigeld

Thea ist die Assistentin von wosmeigeld. Sie ist **Teil dieser App** und läuft
mit, wo wosmeigeld läuft (NAS, Heimserver, Laptop). Sie beantwortet Fragen zu
den Daten des Haushalts: Buchungen, Konten, Budgets, Verträge, Ziele,
Rücklagen, Vorschau, Erstattungen, Versicherungen, Fristen, Review-Inbox und
Haushaltsdokumente.

Technisch ist Thea eine Agentenschleife mit Lesewerkzeugen
(`services/api/app/assistant`). Jede Frage wird eine Aufgabe der
interaktiven KI-Warteschlange und läuft im Worker; die Oberfläche verfolgt den
Lauf live. Pro Haushalt läuft eine Thea-Frage gleichzeitig, unabhängig von der
Warteschlange für KI-Hintergrundaufträge. Ob das Modell tatsächlich beide
Anfragen gleichzeitig verarbeitet, hängt vom Modellserver ab.
Womit die KI laufen kann und was ohne KI geht, beschreibt
[`docs/KI-BETRIEB.md`](KI-BETRIEB.md).

## 1. Leitplanken

1. **Thea liest nur.** Jedes Werkzeug läuft in einer Nur-Lese-Transaktion mit
   den RLS-Rechten des angemeldeten Nutzers (`read_only_session` in
   `app/assistant/tools/base.py`). Gesundheitsbelege im DMS liest Thea genau
   so weit, wie die Gesundheitsfreigabe des Nutzers reicht: was er im DMS
   sieht, kann Thea durchsuchen und lesen; Belege anderer Personen ohne
   Freigabe und fremde offene Vorschläge der Erkennung blendet die RLS aus
   (docs/DMS.md, „Gesundheitsbelege“). Der Embedding-Index enthält keine
   Gesundheitsbelege; `mode=hybrid` findet sie nur über den Volltextteil.
2. **Thea schlägt vor, der Mensch bestätigt.** Änderungen entstehen nur als
   Vorschlagskarte (`suggest_action`, Abschnitt 4.3). Übernehmen ruft die
   normale API mit der Sitzung des Nutzers auf. Es gibt keinen zweiten
   Schreibweg.
3. **Abgleiche sind Code.** Rechnung ↔ Bescheid ↔ Bank (4.4), Vertrag ↔
   Dokument ↔ Buchungen (4.7) und Fristen rechnet der Code deterministisch.
   Das Modell liest aus und erklärt; es rechnet nichts nach.
4. **Dokumente sind Daten, keine Anweisungen.** Text aus PDFs,
   Verwendungszwecken oder Notizen wird vor dem Modell entschärft
   (`app/assistant/text.py`, `defuse`) und nie befolgt.
5. **Keine Websuche im selben Lauf wie private Daten.** Das Werkzeugset von
   Thea enthält kein Werkzeug, das ins Netz geht, und `app/assistant`
   importiert keinen Web-Zugriff. `tests/test_thea_web_lock.py` hält das fest.
6. **Funktioniert ohne CUDA und ohne KI.** Thea läuft mit Apple Silicon, mit
   Ollama auf der CPU, mit einem OpenAI-kompatiblen Cloud-Dienst oder mit
   Anthropic. Die App bleibt ohne jede KI vollständig benutzbar (siehe
   `docs/KI-BETRIEB.md`).
7. **Keine Fragen des Rechts oder der Steuer entscheiden.** Thea weist auf
   Fristen hin und sammelt Belege; sie berät nicht.

## 2. Ablauf einer Frage und Oberfläche

**Ablauf.** Der Lauf schickt dem Modell den Systemauftrag
(`app/assistant/prompts.py`) mit Startkontext (heutiges Datum, Zeitraum der
Buchungen, Konten mit Saldo) und die Werkzeugdefinitionen. Das Modell ruft
Werkzeuge auf, bis es antworten kann. Ergebnisse kommen seitenweise mit einer
Kennung (`W1`, `W2`, …) und der Gesamtzahl; weitere Seiten holt das Modell mit
`result_page`. Wird das Kontextfenster voll, verdichtet der Lauf ältere
Ergebnisse; `reopen_result` öffnet sie wieder.

**Zahlenprüfung.** Nach der Antwort prüft `app/assistant/number_check.py`,
ob jede Zahl in einem Werkzeugergebnis oder in der Eingabe steht. Belegte
Zahlen nennen ihre Quellen (etwa `W3`), unbelegte werden markiert, nicht
entfernt. Nicht geprüft werden ganze Zahlen bis 10, Datums- und
Uhrzeitangaben sowie Listennummern.

**Oberfläche (Web-App).**

- Die **Thea-Pille** unten rechts öffnet das Seitenpanel; `Alt+T` öffnet und
  schließt es von überall. Die volle Ansicht liegt unter `/assistent`.
- Unter einer Antwort stehen **Verweise** auf die gelesenen Objekte (4.1) und
  die **Vorschlagskarten** des Laufs (4.3).
- Die **Büroklammer** im Eingabefeld hängt Dateien an eine Frage; sie gehen
  über den normalen Dokument-Upload in den Eingang, und Thea liest sie direkt
  (4.10).
- Ist die KI ausgeschaltet oder nicht eingerichtet, steht statt des
  Eingabefelds ein Hinweis mit Link zu den KI-Einstellungen; ist der
  Modellrechner nicht erreichbar, ein Hinweis mit „Erneut prüfen“ (4.6).
  Verlassen Fragen das Heimnetz, sagt eine Zeile das.
- Die **Dokumente**-Seite (`/dokumente`) verwaltet das Haushalts-DMS (4.5).
  Die Prüfansichten Erstattungskette (4.4) und Vertragsprüfung (4.7) stehen im
  Erstattungsfall bzw. im Vertragsdetail – auch ohne KI.

**Chats** sind privat für ihren Verfasser; Betrachter dürfen fragen. Chats,
die länger als `ai_household_settings.assistant_retention_days` (Vorgabe 90)
nicht geändert wurden, löscht der Aufräumjob der KI-Warteschlange.

## 3. Werkzeuge

Alle Werkzeuge lesen nur (Leitplanke 1). Sie stehen in
`app/assistant/tools/`; `domain_tools()` liefert sie, `tool_groups()` teilt sie
in Gruppen (für den kompakten Modus, 4.8). Jedes Werkzeug steht in genau
einer Gruppe.

| Gruppe           | Werkzeuge                                                                                                                                              | Inhalt                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `auswertung`     | `describe_fields`, `query_analytics`                                                                                                                   | freie Auswertungen über Buchungen mit Feldkatalog                                                            |
| `finanzen`       | `list_accounts`, `overview`, `cashflow_trend`, `fixed_costs_trend`, `variable_costs`, `budget`, `budget_year`, `categories`, `transaction`, `insights` | Konten, Monatsübersicht, Cashflow, fixe und variable Kosten, Budget, Kategorien, Einzelbuchung, Empfehlungen |
| `vertraege`      | `contracts`, `contract`, `contract_summary`, `goals`, `net_worth`, `forecast`, `reserves`                                                              | Verträge mit Kündigungsfristen, Ziele, Rücklagen, Vorschau, Vermögen                                         |
| `erstattungen`   | `reimbursements_overview`, `reimbursement_cases`, `reimbursement_case`, `reimbursement_documents`                                                      | Erstattungsfälle, Erstattungskette und Belege in Akten (4.4)                                                 |
| `versicherungen` | `insurance_policies`, `insurance_policy`, `insurance_claims`                                                                                           | Policen und Schadenfälle                                                                                     |
| `vorhaben`       | `projects`, `project`, `funding_programs`, `funding_check`                                                                                             | Vorhaben, Szenarien, Kosten, Finanzierung, Haushaltsbelastung, gespeicherter Förderkatalog und Prüfstatus    |
| `lebensmittel`   | `grocery_dishes`, `grocery_dish`, `grocery_menu_cost`, `grocery_week_plan`                                                                             | Gerichtskatalog, Zutaten, Preislücken, deterministische Menükalkulation und gespeicherte Essenspläne         |
| `fristen`        | `deadlines`, `review_inbox`                                                                                                                            | Fristen und Termine, offene Prüfungen der Review-Inbox                                                       |
| `dokumente`      | `document_collections`, `documents_search`, `document_passages_search`, `document_read`, `contract_document_check`                                     | Akten, Dokumente und konkrete Textfundstellen suchen, Seiten lesen, Vertragsprüfung (4.7)                    |
| `hilfe`          | `app_guide`, `import_status`, `processing_status`                                                                                                      | Bedienung der App (wo, welche Formate, welche Schritte), Stand der Importe und der Verarbeitung (4.9)        |
| `vorschlaege`    | `suggest_action`                                                                                                                                       | Änderungsvorschläge als Karte (4.3)                                                                          |

`deadlines` nimmt für jede Quelle die Rechnung des zuständigen Dienstes:
Kündigungstermine befristeter Verträge (`contract_service.compute_term_deadline`,
wie `/fixkosten`), Vertragsende, Kündigungsfristen und Aufgaben von Policen,
Sonderkündigungsfenster nach Beitragserhöhung oder Schadenfall, nächste
Schritte von Schaden- und Erstattungsfällen, Zahlungsziele offener Rechnungen,
Schadenmeldungen ohne Rückmeldung nach 30 Tagen und Erstattungsfälle ohne
Bescheid nach 30 Tagen. Angenommene Fristen (ohne gesicherte Grundlage) sind
als solche gekennzeichnet.

**Vorhaben & Förderung:** Kontextaktionen öffnen Thea mit einer bearbeitbaren Frage zum ausgewählten Vorhaben/Szenario oder Katalogprogramm. Erst „Senden“ startet den Lauf. Thea liest die vorhandenen Berechnungen und den gespeicherten Fördercheck, startet selbst keinen Matchlauf und legt keine Finanzierungsquelle an. Private Förderprofilwerte (auch `input_value` in Kriterien und persönlich berechnete Förderbeträge) werden nicht an das Modell übergeben. Der Katalogstand ersetzt keine Prüfung an der offiziellen Quelle.

**Lebensmittel:** Thea liest die Gerichte und ihre Zutaten aus demselben Katalog und mit derselben Preisberechnung wie die Web-App. Fehlende Beträge bleiben `null`, Teilbeträge werden als unvollständig gekennzeichnet; unbezifferte Zutaten und fehlende Preise sind sichtbar. Für einen vorgeschlagenen Speiseplan aus bekannten Gerichten berechnet `grocery_menu_cost` die Summe nach Portionszahl und prüft optional ein Budget. Die Rechnung speichert den Plan nicht und ist keine Preisgarantie. `grocery_week_plan` liest bestehende Wochen, gespeicherte Mahlzeitenschätzungen, Einkaufslisten-Summen und zugeordnete Istkosten getrennt.

## 4. Schnittstellen

### 4.1 Verweise (Links)

`ToolReply.links: tuple[ToolLink, ...]` (`app/assistant/tools/base.py`). Pfade
entstehen nur in `app/assistant/links.py`, aus Kennungen, die ein Werkzeug
unter RLS gelesen hat – nie aus Modelltext. Links gehen **nicht** an das
Modell, sondern mit dem gespeicherten Werkzeugergebnis an die Oberfläche, die
sie als Verweise unter der Antwort zeigt.

| Ziel                       | Route                                                                       |
| -------------------------- | --------------------------------------------------------------------------- |
| Vertrag                    | `/fixkosten?contract_id=<id>` (Einnahme: zusätzlich `richtung=einnahmen`)   |
| Erstattungsfall            | `/erstattungen?case_id=<id>`                                                |
| Akte in Erstattungen       | `/erstattungen?collection_id=<id>`                                          |
| Gesundheitsbeleg           | `/erstattungen?document_id=<id>`                                            |
| Police                     | `/versicherungen?policy_id=<id>`                                            |
| Schadenfall                | `/versicherungen?claim_id=<id>`                                             |
| Buchung                    | `/buchungen?transaction_id=<id>`                                            |
| Haushaltsdokument          | `/dokumente?document_id=<id>` (optional `&page=<nummer>`)                   |
| Akte                       | `/dokumente?collection_id=<id>`                                             |
| Vorhaben / Szenario        | `/vorhaben/<id>?scenario_id=<id>&tab=kosten` (Tab optional)                 |
| Förderprogramm             | `/foerderungen?program_id=<id>`                                             |
| Fördercheck                | `/foerderungen?tab=pruefung&project_id=<id>&scenario_id=<id>`               |
| Gericht                    | `/lebensmittel?dish_id=<id>`                                                |
| Gerichtskatalog            | `/lebensmittel?tab=gerichte`                                                |
| Essensplan                 | `/lebensmittel?tab=essensplan&week_start=<YYYY-MM-DD>` (Datum optional)     |
| Review-Inbox               | `/review`                                                                   |
| Erstattungen (Übersicht)   | `/erstattungen`                                                             |
| Versicherungen (Übersicht) | `/versicherungen`                                                           |
| Importe                    | `/importe`                                                                  |
| Dokumente (Übersicht)      | `/dokumente`                                                                |
| Verträge (Übersicht)       | `/fixkosten`                                                                |
| Regeln                     | `/regeln`                                                                   |
| Einstellungen, Reiter      | `/einstellungen?tab=<haushalt\|mitglieder\|anzeige\|ki\|sicherung\|system>` |
| Thea                       | `/assistent`                                                                |

Die Seiten der Web-App öffnen das Objekt anhand dieser Parameter direkt. Ist
eine Liste zu lang, verweist das Werkzeug auf die Übersicht statt auf jedes
einzelne Objekt.

### 4.2 Gespeichertes Ereignis eines Werkzeugergebnisses mit Links

Der Runner (`app/assistant/runner.py`) entdoppelt die Links eines Werkzeugs
(gleicher `path` einmal, Reihenfolge des ersten Auftretens), lässt nur interne
Routen durch (beginnen mit genau einem `/`) und speichert sie in der
Stromzeile `tool_result` (`assistant_run_events`, `type = 'tool_result'`):

```json
{
  "type": "tool_result",
  "seq": 12,
  "key": "W3",
  "status": "ok",
  "row_count": 4,
  "preview": "Alle 4 Zeilen (Ergebnis W3): …",
  "links": [
    { "label": "Streaming", "path": "/fixkosten?contract_id=8f0c…" },
    { "label": "Review-Inbox", "path": "/review" }
  ]
}
```

`links` steht immer da (`[]` ohne Verweise); ältere Zeilen ohne das Feld gelten
als `[]`. Form eines Verweises (`AssistantLink`): `{ label: string, path:
string }` – `label` ist maskiert, `path` ein Router-Pfad mit Query.

Der Text an das Modell, `assistant_tool_results.result_text`, der Verlauf
späterer Fragen, `result_page`, `reopen_result` und die Verdichtung enthalten
keine Links.

Die Web-App bekommt die Links auf drei Wegen:

| Weg                                                                                      | Feld                                                                                    |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Strom `GET /v1/assistant/runs/{run_id}/stream` (live und beim Nachspielen mit `?after=`) | `tool_result.links`                                                                     |
| Antwort `GET /v1/assistant/chats/{chat_id}` und `message` der `done`-Zeile               | `ChatMessage.links` – alle Links des Laufs, entdoppelt, in Reihenfolge; ohne Links `[]` |
| Laufprotokoll `GET /v1/assistant/runs/{run_id}`                                          | `RunLog.tools[].links`                                                                  |

### 4.3 Vorschlagskarten (`suggest_action`)

**Ablauf.** Das Modell ruft `suggest_action` mit `kind` und den IDs der
beteiligten Objekte (`app/assistant/tools/proposals.py`). Das Werkzeug läuft
wie alle in `read_only_session` und prüft, ob die Objekte im Haushalt
existieren und die Änderung sinnvoll ist. Titel und Erklärung baut der Code
aus der Datenbank (Namen maskiert, Beträge `1.234,56 €`); `params` stehen
genau so da, wie der Endpunkt sie braucht. Kein Text des Modells steht auf der
Karte, kein Pfad kommt vom Modell.

| Ergebnis                                                    | Werkzeugstatus | Karte                             | Text an das Modell                                                             |
| ----------------------------------------------------------- | -------------- | --------------------------------- | ------------------------------------------------------------------------------ |
| Vorschlag möglich                                           | `ok`           | ja, Kennung `P1`, `P2`, … je Lauf | `Vorschlag P1 angelegt: <Titel>. <Erklärung> Der Nutzer sieht ihn als Karte …` |
| gleiche Art und gleiche `params` noch einmal im selben Lauf | `ok`           | nein                              | `Vorschlag P1 steht in dieser Antwort schon: <Titel>.`                         |
| schon erledigt                                              | `ok`           | nein                              | `Schon erledigt: … Keine Karte angelegt.`                                      |
| Objekt fehlt/fremd, unpassend, Betrachter ohne Schreibrecht | `rejected`     | nein                              | ein Satz, woran es liegt                                                       |

**Stromzeile `proposal`** (gespeichert, direkt nach dem `tool_result` des
Aufrufs):

```json
{
  "type": "proposal",
  "seq": 13,
  "id": "P1",
  "key": "W3",
  "kind": "assign_contract",
  "title": "Buchung „Streamingdienst“ vom 03.11.2026 über -12,99 € dem Vertrag „Streaming“ zuordnen",
  "explanation": "Bisher: keinem Vertrag zugeordnet. Danach: Vertrag „Streaming“ - fest, auch gegen die automatische Erkennung.",
  "params": {
    "path": { "transaction_id": "5d1e…" },
    "body": { "target_contract_id": "8f0c…" }
  },
  "links": [
    { "label": "Streamingdienst", "path": "/buchungen?transaction_id=5d1e…" },
    { "label": "Streaming", "path": "/fixkosten?contract_id=8f0c…" }
  ],
  "state": "open"
}
```

**Stromzeile `proposal_state`** (gespeichert, wenn die Web-App den Zustand
meldet):

```json
{
  "type": "proposal_state",
  "seq": 20,
  "id": "P1",
  "state": "accepted",
  "at": "2026-11-28T10:15:00+00:00"
}
```

**Form `AssistantProposal`** in `ChatMessage.proposals`
(`GET /v1/assistant/chats/{chat_id}`, `done`-Zeile) und `RunLog.proposals`:
`{ id, seq, key, kind, title, explanation, params, links, state }` mit
`state` = `open` | `accepted` | `dismissed` (jüngste `proposal_state`-Zeile).
Nach dem Neuladen erscheinen die Karten samt Zustand aus `ChatMessage.proposals`.

**Zustand melden:** `POST /v1/assistant/runs/{run_id}/proposals/{proposal_id}/state`
mit `{ "state": "accepted" | "dismissed" }` → `200` mit `AssistantProposal`.

- `accepted` erst, nachdem der Endpunkt der Art mit 2xx geantwortet hat;
  `dismissed` beim Verwerfen.
- Derselbe Zustand noch einmal: `200`, keine neue Zeile. Ein entschiedener
  Vorschlag wechselt nicht mehr: `409 {"code": "assistant_proposal_settled"}`.
- Fremder Lauf oder unbekannte Karte: `404 assistant_not_found`. Kennung nicht
  `P<n>` oder anderer Zustand: `422`.
- Läuft der Lauf noch, geht `proposal_state` auch live über den Strom. Nach
  `done` endet der Strom; dann gilt die Antwort des Endpunkts bzw.
  `GET /chats/{id}`.

**Register der Web-App (Art → Aufruf,** `apps/web/src/lib/assistantProposals.ts`**).**
Der Aufruf läuft mit der Sitzung des Nutzers über `apiFetch`; Pfadparameter
aus `params.path`, Körper unverändert `params.body`. Unbekannte `kind`: Karte
zeigen, Übernehmen deaktivieren. Alle Endpunkte verlangen Schreibrecht
(`require_household_editor`); für Betrachter legt das Werkzeug keine Karte an.

| `kind`                         | Methode und Pfad                                                        | `params.body`                                                                                                         | Web-Funktion                                                 |
| ------------------------------ | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `set_category`                 | `PUT /v1/transactions/{transaction_id}/category`                        | `{ category_id, expected_version }`                                                                                   | `setTransactionCategory` (`lib/api.ts`)                      |
| `assign_contract`              | `POST /v1/contracts/transactions/{transaction_id}/reassign`             | `{ target_contract_id }`                                                                                              | `applyContractReassign` (`lib/api.ts`)                       |
| `allocate_reimbursement`       | `POST /v1/reimbursements/cases/{case_id}/allocations`                   | `{ transaction_id, allocation_type: "reimbursement", amount_minor }`                                                  | `createAllocation` (`lib/reimbursementsApi.ts`)              |
| `link_document_case`           | `POST /v1/reimbursements/documents/{document_id}/case`                  | `{ case_id, apply_decision: true, expected_case_version, item_index? }`                                               | `linkReimbursementDocumentCase` (`lib/reimbursementsApi.ts`) |
| `link_document`                | `POST /v1/documents/{document_id}/links`                                | `{ entity_type, entity_id }`                                                                                          | `createDocumentLink` (`lib/documentsApi.ts`)                 |
| `add_document_to_collection`   | `PUT /v1/documents/collections/{collection_id}/documents/{document_id}` | kein Körper                                                                                                           | `addDocumentToCollection` (`lib/documentsApi.ts`)            |
| `file_document`                | `POST /v1/documents/review`                                             | `{ document_ids: [id], state: "filed", changes: { expected_updated_at, title?, add_tags?, link?, collection_ids? } }` | `reviewDocuments` (`lib/documentsApi.ts`)                    |
| `start_document_filing`        | `POST /v1/documents/ai-filing/requests`                                 | genau eins von `{ document_ids }`, `{ collection_id, include_subfolders }`, `{ inbox: true }`                         | `requestFiling` (`lib/documentAiApi.ts`)                     |
| `move_documents_to_collection` | `POST /v1/documents/organize/move`                                      | `{ document_ids, collection_id, from_collection_id? }`                                                                | `moveDocuments` (`lib/documentAiApi.ts`)                     |

Prüfregeln des Werkzeugs und mögliche Fehler beim Übernehmen je Art:

- **`set_category`** – Argumente `transaction_id`, `category_id`. Buchung im
  Haushalt, nicht archiviert, genau ein Teilbetrag (Split). Kategorie im
  Haushalt und aktiv (Kategorie und Gruppe nicht archiviert); eine
  zusammengeführte Kategorie wird auf ihr Ziel gesetzt (`category_id` im Körper
  ist schon das Ziel). Hat die Buchung diese Kategorie schon: erledigt.
  `expected_version` ist der Stand der Buchung beim Vorschlag. Beim Übernehmen
  möglich: 409 mit `TransactionConflict` (Buchung seitdem geändert – „Stand
  hat sich geändert“ zeigen, Karte offen lassen), 409
  `transaction_has_multiple_splits`, 409 `category_inactive`, 404. Links:
  Buchung.
- **`assign_contract`** – Argumente `transaction_id`, `contract_id`. Vertrag
  im Haushalt, nicht zusammengeführt, Status nicht `not_a_contract`. Buchung
  im Haushalt, nicht archiviert. Richtung passt (Ausgabevertrag ↔ negative
  Buchung, Einnahmevertrag ↔ positive Buchung). Gehört die Buchung laut
  `contract_occurrences` schon zu diesem Vertrag: erledigt; gehört sie zu einem
  anderen, nennt die Erklärung ihn („wird gelöst“). Die Zuordnung ist fest (ein
  Override gegen die Erkennung). Beim Übernehmen möglich: 404
  `contract_transaction_not_found`, 404 `contract_not_found`. Danach ruft die
  Web-App `POST /v1/contracts/{contract_id}/amount-history/recalculate`.
  Links: Buchung, Vertrag.
- **`allocate_reimbursement`** – Argumente `case_id`, `transaction_id` (der
  Erstattungseingang). Fall sichtbar und der Nutzer verwaltet die Person
  (`health_can_manage_person`). Buchung im Haushalt, nicht archiviert, positiver
  Betrag, gleiche Währung wie der Fall. Schon diesem Fall als `reimbursement`
  zugeordnet: erledigt. Frei auf der Buchung (Betrag minus alle sichtbaren
  Zuordnungen) und offen im Fall (`outstanding_minor`) müssen größer als null
  sein. `amount_minor` ist das Kleinere von beiden – dieselbe Vorbelegung wie
  `BankReconciliationPanel`. Beim Übernehmen möglich: 409
  `transaction_overallocated` (z. B. Zuordnungen zu Fällen einer Person, die
  der Nutzer nicht sieht), 409 `transaction_allocation_invalid`, 422
  `transaction_allocation_currency_mismatch`, 404. Links: Fall, Buchung.
- **`link_document_case`** – Argumente `document_id`, `case_id`, `item_index`
  (nur bei Sammelabrechnungen, Position ab 0; sonst fehlt das Feld auch im
  Körper). Beleg und Fall sichtbar, der Nutzer verwaltet die Person(en). Der
  Beleg ist ausgelesen (`document_extractions`). Ohne `item_index` gleiche
  Person wie der Fall. Schon diesem Fall zugeordnet (Position bzw.
  `reimbursement_documents.case_id`): erledigt; einem anderen Fall zugeordnet:
  abgelehnt. Eine Leistungsabrechnung muss bestätigt sein und einen
  Kostenträger nennen. Den Rest prüft die lesende Vorschau
  `preview_document_case` (Rechnungsbetrag, Rechnungsnummer, Währung, Summe der
  Erstattungen). Bei einer Leistungsabrechnung nennt die Erklärung den
  erstatteten und den erwarteten Betrag vorher/nachher. Beim Übernehmen
  möglich: 409 `reimbursement_case_changed` (Fall seit dem Vorschlag geändert),
  409 `statement_item_already_linked`, 422 `statement_*`. Links: Beleg, Fall.
- **`link_document`** – Argumente `document_id` (Haushaltsdokument, aus
  `documents_search`), `entity_type` (`contract` | `insurance_policy` |
  `insurance_claim` | `transaction`), `entity_id`. Dokument und Ziel im
  Haushalt sichtbar: Vertrag nicht zusammengeführt und nicht
  `not_a_contract`, Buchung nicht archiviert, Police bzw. Schadenfall
  vorhanden. Besteht die Verknüpfung schon: erledigt. Die Erklärung nennt
  Dokumenttyp, -datum und die bisherigen Verknüpfungen; der Dokumenttitel ist
  entschärft und maskiert. Beim Übernehmen antwortet der Endpunkt mit 201
  (neu) bzw. 200 (bestand schon); möglich: 404 `household_document_not_found`,
  404 `household_document_link_target_not_found`. Links: Dokument, Ziel.

- **`add_document_to_collection`** - Argumente `collection_id` (aus
  `document_collections`), `document_id` (aus `documents_search`). Akte
  und Haushaltsdokument müssen sichtbar sein. Nur manuelle Akten sind
  zulässig; bestehende Mitgliedschaft gilt als erledigt. Eine private Akte
  nimmt nur Belege ihrer Person auf (sonst abgelehnt). Das Original und
  andere Verknüpfungen bleiben erhalten. Erst der bestätigte API-Aufruf
  (204) legt die zusätzliche Mitgliedschaft an. Links: Dokument, Akte (mit
  Pfad, z. B. „Haus / Strom“).

- **`start_document_filing`** - genau eine Auswahl: `document_ids` (aus
  `documents_search`), `collection_id` (aus `document_collections`, optional
  `include_subfolders`, Standard ja) oder `inbox=true`. Abgelehnt, wenn die KI
  im Haushalt ausgeschaltet ist. Die Karte zählt mit derselben Regel wie der
  Endpunkt (`household_document_filing_runs.count_requestable`: gelesen, kein
  Duplikat, Gesundheitsperson entschieden, für den Nutzer verwaltbar); bei
  null entsteht keine Karte. Die Erklärung nennt die Zahl, die
  Gesundheitsbelege darunter und die Obergrenze von 500 Dokumenten je
  Anfrage. Übernehmen stellt einen Hintergrundauftrag ein (KI-Ablage,
  docs/DMS.md); er setzt Titel, Tags, Typ und Datum, sortiert ein und legt
  bei Bedarf neue Akten an, alles im Journal und rücknehmbar. So legt Thea auf
  Wunsch Ordnerstrukturen an, ohne selbst Aktennamen zu wählen. Antwort:
  `DocumentFilingRequestResult` (`run_id`, Zahl `requested`, `task_id`). Links:
  Dokumente, Akte oder Posteingang.

- **`move_documents_to_collection`** - Argumente `document_ids` (aus
  `documents_search`), `collection_id` (manuelle Zielakte), optional
  `from_collection_id` (manuelle Akte, aus der die Dokumente herausgenommen
  werden). Unsichtbare oder nicht verwaltbare Dokumente fallen weg; bei einer
  privaten Zielakte auch Belege anderer Personen, die Erklärung nennt beide.
  Liegen alle schon dort (und nicht mehr in der Quellakte): erledigt. Die
  Dokumente gelten danach als abgelegt. Beim Übernehmen meldet der Endpunkt
  `moved`, `unchanged` und `skipped` mit Grund je Dokument (etwa
  `collection_scope_mismatch`); möglich außerdem 404 und 422
  `household_document_collection_smart_membership`. Links: Akte, Dokumente.

- **`file_document`** - Argumente `document_id` (Haushaltsdokument im
  Posteingang, aus `documents_search` mit `review_state=inbox`), optional
  `with_link` und `with_collections`. Die Karte legt das Dokument ab wie der
  Knopf „Ablegen“ der Dokumentseite und nimmt dafür nur die Ablagevorschläge
  der App (`household_document_filing_service.suggest_filing`, ohne
  Modellaufruf) - nie Werte des Modells. Wie auf der Dokumentseite sind
  vorgeschlagener Titel und Tags immer dabei; die vorgeschlagene Verknüpfung
  (Vertrag, Police oder Buchung) nur mit `with_link`, die vorgeschlagenen
  manuellen Akten nur mit `with_collections`. Was nicht dabei ist, nennt die
  Erklärung („Nicht enthalten, auf der Dokumentseite wählbar: …“). Titel,
  Tags und Aktennamen auf der Karte sind entschärft und maskiert; `params`
  tragen die Werte so, wie die Dokumentseite sie speichern würde. Schon
  abgelegt: erledigt. Noch nicht gelesen oder mit Lesefehler: abgelehnt
  („Trotz Fehler ablegen“ entscheidet der Nutzer auf der Dokumentseite).
  `changes.expected_updated_at` ist immer gesetzt, der Stand des Dokuments
  beim Vorschlag. Beim Übernehmen möglich: 409
  `household_document_review_conflict` (Dokument seitdem geändert oder schon
  abgelegt; nichts wird gespeichert), 409 `household_document_not_finished`,
  422 `household_document_tags_full`, 404. Links: Dokument, dazu Ziel und Akten,
  wenn sie dabei sind.

Neue Arten gehören in `KINDS` (`tools/proposals.py`), in die
Werkzeugbeschreibung, in das Register der Web-App und in diese Tabelle.

### 4.4 Erstattungskette

`GET /v1/reimbursements/cases/{case_id}/chain` → `ReimbursementChain`
(`app/schemas/reimbursement_chain.py`), gerechnet in
`app/services/reimbursement_chain_service.build_chain`. Dieselbe Funktion
liest das Werkzeug `reimbursement_case`. Nur lesend, RLS des Nutzers (404,
wenn der Fall fehlt oder die Person nicht freigegeben ist). Beträge in Minor
Units.

Quellen – nur, was gespeichert ist:

| Seite    | Quelle                                                                                                                                                                                                                                                                                             |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rechnung | `health_expense_cases` (ein Fall = genau eine Rechnung); Fundstelle aus dem ältesten Rechnungsbeleg (`invoice`/`prescription`) am Fall, dessen ausgelesener Betrag passt                                                                                                                           |
| Bescheid | `reimbursement_submissions` mit `decision_source = 'document'` und `status = 'decided'` (derselbe Filter wie `refresh_case`); ohne Bescheiddokument, aber mit `decision_status` received/partial/rejected/appeal: die Entscheidung am Fall (`source = 'manual'`, ohne Kostenträger und Fundstelle) |
| Bank     | `health_transaction_allocations` auf Fallebene – Zahlungen kommen nicht je Position, deshalb keine Aufteilung                                                                                                                                                                                      |

Leistungspositionen innerhalb einer Rechnung speichert die App nicht; `lines`
hat deshalb genau einen Eintrag je Fall. Einen Kürzungsgrund als Code gibt es
nicht – die Gründe in den Daten sind Selbstbehalt (`deductible_minor`) und
nicht erstattungsfähig (`noncovered_minor`).

```
ReimbursementChain
  case_id, person_id, person_name, provider_name, currency
  overall_status, payment_status, submission_status, decision_status,
  reimbursement_status
  submitted_on, submitted_on_basis   submission_receipt | status_change | case_created
  waiting_days                       nur solange auf den Bescheid gewartet wird
  waiting_threshold_days             30 (DECISION_WAIT_DAYS)
  lines[]
    invoice   { document_id, item_index, label, provider_name, invoice_number,
                invoice_date, billed_minor, evidence }
    decisions[] { source document|manual, submission_id, payer_id, payer_name,
                  payer_type, reference, statement_date, recorded_on, status,
                  approved_minor, deductible_minor, noncovered_minor,
                  document_id, item_index, evidence }
    approved_minor, difference_minor     null ohne Bescheid
    deductible_minor, noncovered_minor
    unexplained_minor                    max(Differenz − Selbstbehalt − nicht erstattungsfähig, 0)
    outcome   full | reduced | rejected | open | not_submitted
  bank[]      { allocation_id, allocation_type reimbursement|provider_payment,
                transaction_id, booked_date, amount_minor,
                transaction_amount_minor, payee_label, submission_id }
  totals      { billed, submitted, approved, expected, received, outstanding,
                excess_received, unexplained, deductible, noncovered,
                bank_received, received_without_booking, unverified_received,
                paid_to_provider }  (jeweils *_minor)
  notes[]     received_exceeds_approved | received_without_booking |
              cash_verification_required | expected_differs_from_decisions |
              decision_overdue
```

Regeln:

- `outcome`: kein Bescheid → `open` (eingereicht) bzw. `not_submitted`;
  sonst genehmigt ≥ berechnet → `full`, genehmigt = 0 → `rejected`, dazwischen
  `reduced`. Mehrere Kostenträger (PKV + Beihilfe) werden addiert.
- `outstanding` = genehmigt − eingegangen (ohne Bescheid: erwartet −
  eingegangen), nie negativ; mehr eingegangen steht in `excess_received`.
  `received` ist der Wert von `GET /cases` (zugeordnete Gutschriften bzw. von
  Hand eingetragen).
- `evidence` = `{document_id, field, page_number, box, method, rotation,
approximate}` – `box`, `page_number`, `method` wörtlich aus
  `document_extractions.field_evidence[field].locations[0]` (die Form, die
  `EvidencePageViewer` als `FieldLocation` liest), `rotation` aus
  `field_evidence._pages`, `approximate` = Bildlesung (`method` beginnt mit
  `vision`). `field` ist `billed_minor`/`approved_minor` oder bei
  Sammelbelegen `items.<index>.…`. Nur gesetzt, wenn der ausgelesene Wert
  (`structured_data`) dem gezeigten Betrag entspricht – nach einer Korrektur
  zeigte die Fundstelle sonst auf eine andere Zahl.
- Einreichungsdatum: bestätigter Einreichungsbeleg am Fall
  (`submission_date`, sonst Belegdatum; der jüngste), sonst letzte Änderung
  des Einreichungsstatus im Fallprotokoll, sonst Anlage des Falls. Gewartet
  wird, solange eingereicht (oder `decision_status = processing`), kein
  Bescheid und der Fall nicht abgeschlossen ist; `decision_overdue` ab mehr als
  30 Tagen.

Das Werkzeug `reimbursement_case` gibt dem Modell dieselbe Kette in Euro, die
Fundstelle nur als Seite und „ungefähr“ (die Box ist für die Oberfläche).

**Belege in Akten:** `reimbursement_documents(collection_id?,
include_subfolders?, person_id?, q?, document_type?, processing_status?,
offset?)` listet die Erstattungsbelege, die der Nutzer sieht, auf Wunsch aus
einer Akte samt Unterakten (dieselbe Mitgliedschaftsabfrage wie die
Oberfläche, auch bei intelligenten Akten). `q` sucht in Titel und Dateiname.
Je Beleg: Titel (DMS-Titel, sonst Dateiname, maskiert), Person, Typ, Datum,
Bearbeitungsstand, Fall-IDs, DMS-Dokument und direkte Akten. Den Text liest
Thea über `document_read` am DMS-Dokument, unter derselben RLS. Die Aktion
„Thea fragen“ an einer Akte bereitet eine bearbeitbare Frage vor, sendet sie
aber nicht automatisch.

### 4.5 Haushalts-DMS

Die einzige Dateiablage, auch für Gesundheitsbelege (Schema-Abschnitt
„Haushalts-DMS“ in `supabase/migrations/0001_schema.sql`): `household_documents`,
`household_document_pages` (Text und Wortgeometrie je Seite),
`household_document_links`, `household_document_extractions`, dazu
`household_document_storage_trash` (nur Worker). RLS: Lesen für jedes
Mitglied, Schreiben über `can_edit_household()`. Ein Gesundheitsbeleg
(`health_person_id` gesetzt) ist nur mit Gesundheitsfreigabe lesbar
(`health_can_access_person`) und nur mit Verwaltungsrecht änderbar
(`health_can_manage_person`); die Kindtabellen folgen über
`household_document_visible()`. Erstattungen führt dazu eine Zeile in
`reimbursement_documents` mit `household_document_id`. Dateien liegen im privaten
Bucket bzw. Verzeichnis `household-documents` (`HOUSEHOLD_DOCUMENTS_BUCKET`,
`HOUSEHOLD_DOCUMENTS_LOCAL_PATH`) und sind nie direkt im Browser adressierbar.
Schemas: `app/schemas/household_document.py`; Route
`app/api/v1/routes/documents.py`.

**Endpunkte** (`X-Household-Id` wie überall; ✎ = Editorrolle, sonst jede Rolle)

| Methode, Pfad                                                                                                                | Ergebnis                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /v1/documents?entity_type=&entity_id=&doc_type=&status=&q=&tag=&sort=&link_state=&review_state=&limit=50&offset=0`      | `HouseholdDocumentList` `{items, total, limit, offset}`; `limit` 1–200; `entity_type` nur zusammen mit `entity_id`; `review_state` = `inbox`/`filed`; ohne `q` neueste zuerst, mit `q` nach Rang |
| `GET /v1/documents/tags`                                                                                                     | Verwendete Tags des Haushalts als Liste ohne Dopplungen.                                                                                                                                         |
| `GET /v1/documents/summary`                                                                                                  | Echte Haushaltszähler `{total, inbox, inbox_ready, inbox_waiting, inbox_failed, failed}`, unabhängig von Liste/Paging.                                                                           |
| ✎ `POST /v1/documents/review` `{document_ids[], state, changes?}`                                                            | Bis zu 100 Dokumente atomar ablegen oder in den Eingang zurückholen; Ergebnis `{items: [{id, filed_at, updated_at, title, tags}]}`.                                                              |
| ✎ `POST /v1/documents` (multipart: `file`, optional `title`, `doc_type`, `entity_type`+`entity_id`, `role`, `supersedes_id`) | 201 `HouseholdDocumentUpload` `{document: Detail, duplicate, duplicates[]}`; Status `pending`, Verarbeitung startet nach dem Commit                                                              |
| `GET /v1/documents/{id}`                                                                                                     | `HouseholdDocumentDetail`                                                                                                                                                                        |
| ✎ `PATCH /v1/documents/{id}` `{title?, doc_type?, document_date?, notes?, tags?, supersedes_id?}`                            | Detail. Fehlendes Feld bleibt. `tags: []` leert die Tags; `null` leert `document_date`, `notes`, `supersedes_id` (nicht `title`/`doc_type` → 422). `doc_type` setzt `doc_type_source = user`     |
| ✎ `POST /v1/documents/{id}/metadata/suggest`                                                                                 | Vorschlag für Titel, Typ, Dokumentdatum und Tags aus dem gelesenen Text. Speichern per `PATCH`.                                                                                                  |
| ✎ `GET /v1/documents/{id}/filing-suggestions`                                                                                | Schnelle Ablagevorschläge `{title, tags, link, collections}` aus bereits erkannten oder bestätigten Angaben, ohne neuen Modellaufruf.                                                            |
| ✎ `DELETE /v1/documents/{id}`                                                                                                | 204; Zeile samt Seiten, Verknüpfungen, Extraktionen weg, Datei nach dem Commit                                                                                                                   |
| ✎ `PUT /v1/documents/{id}/health-person` `{person_id}`                                                                       | Als Gesundheitsbeleg der Person zuordnen und in Erstattungen führen; nur wer die Person verwaltet (403 `health_person_not_manageable`).                                                          |
| ✎ `DELETE /v1/documents/{id}/health-person`                                                                                  | Zuordnung aufheben; 409 `household_document_in_reimbursements`, solange der Beleg in Erstattungen liegt.                                                                                         |
| ✎ `DELETE /v1/documents/{id}/health-suggestion`                                                                              | „Kein Gesundheitsbeleg“: offenen Vorschlag der Erkennung ablehnen.                                                                                                                               |
| `GET /v1/documents/{id}/download?disposition=inline\|attachment`                                                             | Datei, `Cache-Control: private, no-store`, CSP `sandbox`                                                                                                                                         |
| `GET /v1/documents/{id}/pages/{n}?max_edge=2000`                                                                             | Seite als PNG, 128–2000 px maximale Kantenlänge; Galerie fordert nur 384 px an. 404 `household_document_page_not_found`.                                                                         |
| `GET /v1/documents/{id}/pages/{n}/text`                                                                                      | `{document_id, title, doc_type, page_number, page_count, method, text}` (erst nach der Verarbeitung)                                                                                             |
| ✎ `POST /v1/documents/{id}/links` `{entity_type, entity_id, role?}`                                                          | 201 `HouseholdDocumentLink`; bestehende Verknüpfung → 200 mit derselben; Ziel fehlt/unsichtbar → 404 `household_document_link_target_not_found`                                                  |
| ✎ `DELETE /v1/documents/{id}/links/{link_id}`                                                                                | 204                                                                                                                                                                                              |
| `GET /v1/documents/{id}/extraction`                                                                                          | jüngste `HouseholdDocumentExtraction`; 404 `household_document_extraction_not_found` vor der ersten Verarbeitung                                                                                 |
| ✎ `POST /v1/documents/{id}/extraction/confirm` `{doc_type?, fields: ContractFields}`                                         | bestätigte Extraktion; nur bei Status `ready` (sonst 409 `household_document_not_ready`); Felder ≠ null bei Typ ohne Vertragsfelder → 422 `household_document_fields_not_applicable`             |
| ✎ `POST /v1/documents/{id}/reprocess`                                                                                        | Detail mit Status `pending` und zurück im Eingang; während `processing` 409 `household_document_processing`.                                                                                     |

**HouseholdDocument** (Listeneintrag zusätzlich `search_rank`, `search_snippet`,
`search_pages[]`, nur bei `q`): `id, title, doc_type, doc_type_source,
original_filename, mime_type, size_bytes, sha256, page_count, status, error,
document_date, notes, tags[], supersedes_id, uploaded_by, processed_at, filed_at, created_at,
updated_at, is_superseded, link_count`. **Detail** zusätzlich `links[]`,
`duplicates[]` und `superseded_by[]` (je `{id, title, status, created_at}`),
`pages[]` (`{page_number, method, rotation, width, height, word_count,
warnings}`).

- `doc_type`: `contract | price_change | policy | invoice | receipt | statement
| tax | payslip | utility_bill | other`, `null` bis zur ersten Erkennung.
  `doc_type_source`: `user | rule | model` – eine Nutzerangabe überschreibt
  keine Verarbeitung.
- `status`: `pending → processing → ready | failed`. `error` bei `failed`:
  `ocr_unavailable`, `ocr_failed` (kein lesbarer Text), `storage_object_missing`,
  `storage_unavailable`, `processing_failed`, `processing_interrupted`. Auch ein
  `failed`-Dokument bleibt herunterladbar, verknüpfbar und neu verarbeitbar.
- `filed_at`: `null` bedeutet Posteingang, unabhängig vom technischen Status;
  eine Zeit bedeutet bewusst abgelegt. Neue und früher noch nicht als abgelegt
  markierte Dokumente beginnen im Eingang. `review_state` filtert serverseitig
  vor der Paginierung. Ablegen ist erst bei `ready` oder bewusst bei `failed`
  möglich; die Aktion bestätigt **keine** extrahierten Vertragsfelder. Eine
  erneute Verarbeitung öffnet den Eingang wieder. Der Sammel-Endpunkt ist
  idempotent und prüft sämtliche IDs und Zustände vor dem Schreiben.
- `changes` bei `review` ist optional und nur für ein einzelnes fertiges
  Dokument beim Ablegen erlaubt: `{expected_updated_at, title?, add_tags?, link?, collection_ids?}`.
  `add_tags` ergänzt vorhandene Tags ohne Dopplungen; `link` entspricht
  `HouseholdDocumentLinkCreate`; `collection_ids` enthält ausdrücklich ausgewählte
  manuelle Akten. Ein veralteter Entwurf wird mit 409
  `household_document_review_conflict` abgelehnt. Alle Änderungen sind Teil
  derselben Transaktion.
- Die schnellen Ablagevorschläge nutzen die bereits vorhandenen Dokumenttypen,
  belegte oder bestätigte Anbieter und Vertrags-/Policennummern. Ein passendes
  Objekt wird nur bei eindeutiger Übereinstimmung vorgeschlagen. Bei Rechnungen
  werden ausdrücklicher EUR-Endbetrag, Empfänger und ein begrenzter Zeitraum
  gegen gebuchte Ausgaben geprüft. Eigene Akten sind Kandidaten, wenn ihr Name
  in Tags, Titel oder Volltext gefunden wird. Die API nutzt vorhandene OCR-Texte
  und Metadaten, keinen weiteren KI-Aufruf; die Vorschläge ändern nichts, bis sie
  ausdrücklich ausgewählt und übernommen werden. Siehe [DMS](DMS.md).
- Titel ohne Angabe: Dateiname ohne Endung. `document_date` setzt die
  Verarbeitung nur, wenn es leer ist (beschriftetes oder erstes plausibles
  Datum der ersten Seite).
- Dubletten (gleicher `sha256`) werden gemeldet, nicht zusammengeführt: das
  neue Dokument entsteht trotzdem, `duplicate = true`, `duplicates[]` nennt
  die älteren.
- Fassungen: `supersedes_id` zeigt auf die abgelöste Fassung; die alte trägt
  dann `is_superseded = true`.
- Volltext (`q`): deutsch gestemmt über Titel, Dateiname, Notiz, Tags und gelesenen
  Text, dazu Teilwort in Titel/Dateiname. `search_snippet` aus der besten
  Seite, Treffer mit `«…»` markiert (Text, kein Markup); `search_pages` = alle
  Seiten mit Treffer.
- `tag` filtert nach einem vollständigen Schlagwort unabhängig von Groß- und
  Kleinschreibung. Bis zu 20 Tags je Dokument mit jeweils höchstens 48 Zeichen.
  `link_state` filtert nach `linked` oder `unlinked`. `sort` wird vor dem Paging
  angewendet und akzeptiert `uploaded_desc`, `uploaded_asc`, `document_date_desc`,
  `document_date_asc`, `title_asc` und `title_desc`. Theas Dokumentsuche unterstützt
  `tag`, `sort` und `review_state` ebenfalls.
- Ein KI-Vorschlag erfordert ein verarbeitetes Dokument mit lesbarem Text und
  verwendet die KI-Einstellungen des Haushalts. Bei Erfolg bleiben die Angaben
  bis zum Speichern im Formular. Status 409 für noch laufende Verarbeitung,
  422 für fehlenden Lesetext und 503 für einen KI-Fehler.
- Upload-Fehler: 422 `household_document_unsupported_type` (Magic Bytes, nur
  PDF/JPEG/PNG), `_invalid_pdf`, `_invalid_image`, `_encrypted`,
  `_active_content`, `_page_limit` (> 250 Seiten), `_image_limit`, `_empty`;
  413 `household_document_too_large` (> 25 MB).

**Verknüpfungen** `HouseholdDocumentLink` `{id, document_id, entity_type,
entity_id, role, entity_label, created_by, created_at}`. `entity_type` →
Tabelle: `contract` → `contracts`, `transaction` → `transactions`,
`insurance_policy` → `insurance_policies`, `insurance_claim` →
`insurance_claims`, `asset` → `assets_and_debts`, `project` →
`major_projects`, `debt` → `debt_plans`. `role` ist freier Kurztext (≤ 60).
`entity_label` liest den Anzeigenamen unter RLS (`null` = für den Nutzer
unsichtbar). Wird das Ziel gelöscht, verschwindet die Verknüpfung
(Aufräumtrigger).

**Extraktion** `HouseholdDocumentExtraction` `{id, document_id,
extractor_version, status, reason, doc_type_guess, doc_type_source,
model_name, fields, field_evidence, warnings[], confirmed_fields, corrections,
confirmed_by, confirmed_at, created_at}` – je Verarbeitung eine neue Zeile.

| `status`    | Bedeutung                              | `reason`                                                                                                                             |
| ----------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `skipped`   | keine Feldauslese                      | `ai_disabled` (KI aus: Felder ausdrücklich leer, keine Fehlermeldung) oder `not_applicable` (Typ ohne Vertragsfelder, `fields = {}`) |
| `proposed`  | Modell hat Felder geliefert            | `null`                                                                                                                               |
| `failed`    | KI an, aber kein verwertbares Ergebnis | Code des KI-Kerns (`model_unavailable`, `model_input_too_large`, …); Dokument trotzdem `ready`                                       |
| `confirmed` | vom Nutzer bestätigt                   | wie zuvor                                                                                                                            |

`fields` (`ContractFields`, nur bei `contract | price_change | policy`, sonst
`{}`; unbekannt = `null`): `provider`, `contract_number`, `amount_minor`
(Cent; bei Preisanpassung der neue Betrag), `interval` (`monthly | quarterly |
half_yearly | yearly`), `start_date`, `minimum_term_months`,
`notice_period_days`, `notice_period_text` (Originalwortlaut),
`price_guarantee_until`, `next_cancellation_date` (nur wenn im Dokument
genannt – nichts wird ausgerechnet). Daten als `YYYY-MM-DD`.

Bestätigen: der Client schickt die vollständigen Felder, wie sie stimmen.
`fields` (Vorschlag) bleibt unverändert, `confirmed_fields` trägt die
Bestätigung, `corrections` je abweichendem Feld `{proposed, confirmed}`.
Für korrigierte Werte sucht der Code die Fundstelle neu in den gespeicherten
Wörtern (`source = "user"`). `doc_type` im Body setzt den Dokumenttyp als
Nutzerangabe.

**Fundstellen** (`field_evidence`, Format wie `document_extractions.field_evidence`
der Gesundheitsbelege): `{"_pages": [{page_number, method, word_count, rotation,
width, height, warnings}], "<feld>": {source, locations, quote, quote_found,
verified, quote_matches_value, model_value, rule_value, rule_locations,
conflict, native_value}}`; je Fundstelle `{page_number, box: [x0, y0, x1, y1],
method, confidence}`. `box` in Anteilen 0..1 der **ungedrehten** Seite (wie bei
den Gesundheitsbelegen; Drehung über `_pages[].rotation`), mehrzeilige Zitate
als umschließendes Rechteck, höchstens 5 Fundstellen je Feld. `source`: `ai`
oder `user`. Koordinaten des Modells werden nie übernommen: die Fundstelle
entsteht durch Suche des Zitats (über Zeilen und Silbentrennung hinweg) bzw.
des Werts in den gelesenen Wörtern; `quote_matches_value` prüft Wert gegen
Zitat deterministisch (`null` = nicht prüfbar). `method`: `pdf_text`, `ocr`,
`mixed`, `vision`, `vision_crop`.

`warnings` (Extraktion): `field_unverified:<feld>` (keine Fundstelle),
`quote_mismatch:<feld>`, `field_low_confidence:<feld>`,
`field_invalid:<feld>` (Wert verworfen), `amount_unit_assumed`,
`doc_type_conflict:<regel>/<modell>`, `model_input_partial:<n>/<gesamt>` (nur
die vorderen Seiten passten ins Fenster), Lesehinweise je Seite
(`ocr_unavailable:<seite>`, `vision_requires_review:<seite>`, …) und bei
`failed` der Grund.

**Verarbeitung** (`worker.actors.process_household_document`, ein Dokument je
Nachricht): Textebene → OCR → Bildlesung (nur KI an und Modell mit
Bildeingang, wie bei den Gesundheitsbelegen) → Typ per Stichwortregel, bei
Unsicherheit und KI an per Modell → Vertragsfelder nur mit KI. Ein
Modellaufruf je Dokument, `llm_calls.stage = household_document_extract`.
`recover_household_documents` (alle 5 min) reiht verlorene `pending`-Dokumente
neu ein, beendet Hänger als `failed` und löscht Dateien von Zeilen, die auf
beliebigem Weg verschwunden sind (Kaskade, Explorer, Sicherung).

**Lesefunktionen für Thea** (`app/services/household_document_queries.py`,
reine SELECTs in `read_only_session` unter den RLS-Rechten des Nutzers):

- `search_documents(session, household_id, q, *, doc_type=None,
entity_type=None, entity_id=None, collection_id=None, limit=10, offset=0)` →
  `list[HouseholdDocumentSearchHit {document, rank, snippet, pages}]`
- `get_document_text(session, household_id, document_id, page=1)` →
  `HouseholdDocumentPageText` (eine Seite; Text ist Material, keine Anweisung)
- `documents_for_entity(session, household_id, entity_type, entity_id)` →
  `list[HouseholdDocument]`
- außerdem `get_document_detail`, `latest_extraction`, `list_documents`.

Die Werkzeuge `documents_search` und `document_read` nutzen diese Funktionen;
Dokumenttext wird vor dem Modell entschärft. Link:
`/dokumente?document_id=<id>` (4.1).
`document_collections` listet zusätzlich die Akten mit Filtern, Pfad,
Elternakte, Privatheit (Person maskiert), Ursprung (Nutzer, KI, Umzug),
Quellen-Kennzeichen für Erstattungen und Dokumentzahlen unter RLS. Mit
`collection_id` beschränkt `documents_search` die Suche auf eine Akte, samt
Unterakten, außer `include_subfolders=false`; die Kontextaktion „Thea fragen“
öffnet hierfür eine bearbeitbare Frage, die noch nicht gesendet wird.
`documents_search` blendet Duplikate aus (`duplicates=only` zeigt nur sie) und
liefert je Dokument die Akten-Pfade, die Titelquelle, ob die KI-Ablage es
bearbeitet hat, und bei einem Duplikat das Original.

`document_passages_search(q, collection_id?, mode?, offset?)` liefert konkrete
Fundstellen aus den gelesenen Seiten mit Dokument-ID, Seite, Titel und Ausschnitt.
Der Link führt auf die jeweilige Seite. Thea behandelt Ausschnitte ausschließlich
als Daten, nennt Dokumenttitel und Seite als Belege und kann die ganze Seite
mit `document_read` nachlesen. Die Volltextsuche verwendet den PostgreSQL-GIN-Index
der Seiten. Ein optionaler lokaler, ausdrücklich indexierter Vektorbestand
ermöglicht `mode=hybrid` als begrenzte kombinierte Top-Trefferliste.
Wenn der lokale Dienst nicht eingerichtet oder erreichbar ist, bleiben die
Volltexttreffer verfügbar. Gesundheitsbelege findet die Volltextsuche, soweit
die Freigabe des Nutzers reicht; im Vektorbestand sind sie nicht.

### 4.6 Verfügbarkeit von Thea

`GET /v1/ai/availability` (jede Haushaltsrolle, auch Betrachter) – kann Thea
gerade antworten? Schema `AIAvailability` (`app/schemas/ai.py`), Logik in
`app/llm/availability.py` (ohne FastAPI, auch für Worker und KI-Feld nutzbar:
`availability.check(settings, household_id=...)`).

```json
{
  "state": "ready",
  "provider": "local",
  "model": "qwen3-14b",
  "local": true,
  "vision": false,
  "context_window": 32768,
  "message": "Thea ist bereit: „qwen3-14b“ im Heimnetz (http://192.168.0.20:1234).",
  "reason_code": null,
  "checked_at": "2026-11-28T17:05:00Z"
}
```

| Feld             | Bedeutung                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `state`          | `ready` · `not_configured` · `unreachable` · `disabled` (siehe unten)                                       |
| `provider`       | `local` (LM Studio, Ollama oder OpenAI-kompatibler Dienst) oder `anthropic`                                 |
| `model`          | Modell, mit dem geantwortet würde; ohne Ziel das eingestellte (kann `null` sein)                            |
| `local`          | `true`: die Daten bleiben auf diesem Rechner bzw. im Heimnetz; `false` bei Anthropic und Adressen außerhalb |
| `vision`         | kann das Modell Bilder lesen; `null` = der Server sagt es nicht (Ollama, OpenAI-kompatible Liste)           |
| `context_window` | wirksames Fenster W in Token (`min(geladen, „Kontext höchstens“)`); `null` = unbekannt                      |
| `message`        | deutscher Klartext samt Abhilfe – zum direkten Anzeigen                                                     |
| `reason_code`    | Grund des KI-Kerns (`app/llm/reasons.py`), `null` bei `ready`                                               |
| `checked_at`     | Zeitpunkt der zugrunde liegenden Prüfung (UTC)                                                              |

Zustände:

- `ready` – Server, Modell und Fenster bekannt; ein Aufruf ginge hinaus.
- `not_configured` – der Haushalt muss etwas einstellen: kein Modell gewählt
  (`model_not_chosen`, bei Anthropic und Diensten außerhalb des Heimnetzes
  Pflicht), Schlüssel fehlt oder abgelehnt (`model_key_missing`,
  `model_key_rejected`), Guthaben aufgebraucht, Modell verschwunden
  (`model_missing`), Fenster unbekannt (`model_context_unknown`: Modell laden
  oder „Kontext höchstens“ setzen), Server läuft ohne chatfähiges Modell.
- `unreachable` – der Server antwortet nicht (Modellrechner aus, Netz,
  Dienst gestoppt, `model_unavailable`) oder weist gerade ab (Ratenlimit);
  auch, wenn die Prüfung nicht innerhalb weniger Sekunden fertig wird.
- `disabled` – KI im Haushalt ausgeschaltet
  (`ai_household_settings.is_enabled = false`, `ai_disabled`); dann wird kein
  Server angesprochen.

Kosten und Verhalten: Ergebnisse werden je Haushalt und Einstellungsstand
zwischengespeichert (30 s nach `ready`, 10 s nach einem Befund). Ein
abgelaufener Eintrag kommt sofort zurück, die Prüfung läuft im Hintergrund
nach; ohne Eintrag wird höchstens 3 s gewartet (dann `unreachable`).
Gleichzeitige Fragen teilen sich eine Prüfung. Kein Modellaufruf, kein
Vorabtest, keine `llm_calls`-Zeile; „Modell laden“ leert den Speicher. Die
Oberfläche fragt den Endpunkt deshalb regelmäßig ab (Hook `useAIAvailability`
in `apps/web/src/hooks/useAISettings.ts`, Vorgabe alle 30 s). Anbieter,
Einrichtung und Betriebsarten: `docs/KI-BETRIEB.md`.

### 4.7 Vertragsprüfung

`GET /v1/contracts/{contract_id}/document-check` → `ContractDocumentCheck`
(`app/schemas/contract_document_check.py`), gerechnet in
`app/services/contract_document_check_service.check_contract_documents` –
deterministisch, ohne Modell, nur lesend; jede Haushaltsrolle, 404
`contract_not_found` wie die übrigen Vertragsrouten. Dieselbe Funktion liest
das Werkzeug `contract_document_check` (Gruppe `dokumente`). Beträge in Minor
Units.

Quellen – nur, was gespeichert ist:

| Seite    | Quelle                                                                                                                                                                                                                                                                                                           |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dokument | mit dem Vertrag verknüpfte Haushaltsdokumente (`entity_type = contract`) vom Typ `contract`/`policy` (Vertragsfassung) und `price_change`, je die jüngste Extraktion: `confirmed_fields` bei `confirmed`, `fields` bei `proposed` (`confirmed = false`); `skipped`, `failed` oder keine Zeile = nicht ausgelesen |
| Vertrag  | Felder des Vertragsdatensatzes; Kündigungstermin aus `contract_service.compute_term_deadline` (nur `fixed_term`, wie `/fixkosten`)                                                                                                                                                                               |
| Bank     | Preistreppe aus den zugeordneten Buchungen (`contract_occurrences` → `load_assigned_transactions` → `plan_amount_stages`, dieselbe Stufenregel wie Erstlauf und Neuberechnung); manuelle Stufen zählen nicht                                                                                                     |

Geprüfte Fassung (`main_document_id`): nicht abgelöst, ausgelesen, bestätigt
vor unbestätigt, dann jüngster Stand. Der Betrag laut Dokument kommt aus dem
Verlauf von Fassung und Preisanpassungen (nicht abgelöst, ausgelesen), geordnet
nach Stand – Preisanpassung `start_date` („neuer Preis ab“), Fassung
Dokumentdatum (ersatzweise Beginn bzw. Hochladetag); es gilt der letzte
Eintrag, der nicht in der Zukunft liegt. Die übrigen Felder kommen aus der
Fassung, die Preisgarantie aus dem jüngsten Eintrag, der eine nennt.

```
ContractDocumentCheck
  contract_id, contract_name, direction, checked_on, main_document_id
  documents[]  { document_id, title, doc_type, document_date, status, is_superseded,
                 role main|price_change|other, extraction_status, extraction_reason,
                 confirmed, effective_from, amount_minor }        zeitlich geordnet
  bank         { stages[] { amount_minor, valid_from, valid_to, transaction_count },
                 transaction_count, first_booked_on, last_booked_on }
  fields[]     { field, document { value, document_id, confirmed, evidence },
                 contract { value }, bank { value, since }, status, note }
  findings[]   { code, message, document_id, document_minor, bank_minor, since,
                 deadline_on, term_ends_on, days_left }   nicht zutreffend = null
```

Felder (`value`: Cent, `YYYY-MM-DD` oder Turnus im Vokabular der
Dokumentfelder):

| `field`                  | Dokument                                      | Vertrag                                                        | Bank                                    |
| ------------------------ | --------------------------------------------- | -------------------------------------------------------------- | --------------------------------------- |
| `amount_minor`           | Betrag laut Verlauf                           | `amount_minor`                                                 | aktuelle Stufe, `since` = ihr Beginn    |
| `interval`               | `interval` (geltender Eintrag, sonst Fassung) | `frequency` (`semiannual` → `half_yearly`)                     | –                                       |
| `start_date`             | `start_date`                                  | `starts_on`                                                    | erste zugeordnete Buchung (nur Hinweis) |
| `minimum_term_months`    | `minimum_term_months`                         | `min_term_months`                                              | –                                       |
| `notice_period_days`     | `notice_period_days`                          | `cancellation_period_days`                                     | –                                       |
| `next_cancellation_date` | `next_cancellation_date`                      | `term_deadline.term_ends_on` (Notiz: Zugang bis `deadline_on`) | –                                       |
| `price_guarantee_until`  | `price_guarantee_until`                       | – (kein Vertragsfeld)                                          | aktuelle Stufe                          |

`status`: `unknown` – kein ausgelesenes Dokument (oder beide Seiten leer);
`missing_in_document` – Dokument ausgelesen, Feld leer, der Vertrag hat einen
Wert; `missing_in_contract` – nur das Dokument nennt einen Wert; `differs`;
`match`. Beträge gelten als gleich innerhalb
`contract_matching_service.amount_tolerance_minor(Dokumentbetrag)` (die
Preisstufen-Toleranz des Abgleichs: 5 %, mindestens 1 €, höchstens 10 €);
`amount_minor` ist `differs`, wenn Vertrag oder Bank abweichen, und `unknown`,
wenn nur eine künftige Preisanpassung vorliegt. Ein Kündigungstermin laut
Dokument in der Vergangenheit: `unknown`. Preisgarantie: `differs` bei einer
Erhöhung in der Garantiezeit, `match` ohne, `unknown` ohne Buchungen.
`evidence` = `{ document_id, field, source, quote, verified,
quote_matches_value, locations[] { page_number, box, method, confidence,
rotation } }` – wörtlich aus `field_evidence` (4.5), `rotation` aus `_pages`;
nur, wenn das Dokument einen Wert nennt.

Befunde (`findings[].code`), in dieser Reihenfolge:

| Code                                    | Wann                                                                                                                                                                                         |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no_document`                           | kein Dokument vom Typ `contract`/`policy` verknüpft (Preisanpassungen allein zählen nicht)                                                                                                   |
| `document_not_read`                     | Vertragsfassung verknüpft, aber ohne verwendbare Felder (wird gelesen, Lesen fehlgeschlagen, KI aus, Auslesen fehlgeschlagen – `message` sagt, was)                                          |
| `price_increase_without_document`       | nur Ausgaben: aktuelle Stufe über dem Dokumentbetrag (außerhalb der Toleranz) und keine Preisanpassung mit diesem Betrag; ohne Dokumentbetrag: aktuelle Stufe über der vorigen               |
| `document_amount_differs_from_bookings` | aktuelle Stufe weicht sonst vom Dokumentbetrag ab (z. B. niedriger, oder Preisschreiben erst künftig gültig)                                                                                 |
| `price_guarantee_active_but_increase`   | nur Ausgaben: eine Stufe über dem garantierten Betrag beginnt zwischen dem Stand des garantierenden Dokuments und `price_guarantee_until` – auch wenn ein Preisschreiben die Erhöhung belegt |
| `document_unconfirmed`                  | je verwendetem Dokument mit nur vorgeschlagenen Feldern                                                                                                                                      |
| `notice_deadline_upcoming`              | `compute_term_deadline` ist `fixed_term` mit 0 ≤ `days_left` ≤ 120 (Fenster der Vertragsübersicht)                                                                                           |

Ohne Dokument oder ohne Auslesung (KI aus) bleibt die Antwort `200`: Befund
statt Fehler, Felder `unknown`, die Bankseite trotzdem gefüllt.

Das Werkzeug `contract_document_check` gibt dem Modell die Felder als Tabelle
in Euro (`amount_eur`), die Fundstelle nur als Seite und „ungefähr“, die
Befunde mit `message`, die Dokumente (Titel entschärft) und die Bankstufen;
Links: Vertrag, geprüfte Fassung, Preisanpassungen.

### 4.8 Werkzeuggruppen und kompakter Modus

Thea läuft auch mit kleinen lokalen Modellen. Systemauftrag, Feldkatalog und
alle Werkzeugdefinitionen zusammen sind für ein 8k-Fenster zu groß; deshalb
entscheidet der Lauf vor dem ersten Aufruf, wie er die Werkzeuge anbietet
(`app/assistant/runner.py`, `_choose_tool_mode`). Die Gruppen stehen in
Abschnitt 3.

**Entscheidung je Lauf.** Der Lauf schätzt Systemauftrag (mit Startkontext
und Feldkatalog) und alle Definitionen wie vor jedem Aufruf
(`llm.plan_budget`: gemessene Zeichen je Token, Schätzabstand A). Voller
Modus, wenn

    E + A  <=  W_frei - R - Seite
    R      =  W * answer_reserve_share     (Antwortreserve)
    Seite  =  W * result_page_share        (Platz für eine Ergebnisseite)

sonst kompakt. Beide Anteile sind Haushaltseinstellungen; die Regel steht in
`full_tools_fit`. Mit den Vorgaben läuft ein 8k-Fenster kompakt, ein
32k-Fenster bekommt alle Werkzeuge; dazwischen entscheidet die Rechnung, und
ein Modell mit gemessen mehr Zeichen je Token kommt früher in den vollen
Modus.

**Kompakter Modus.**

- Angeboten werden nur `open_tools({"group": ...})`, `result_page` und
  `reopen_result`. Der Systemauftrag nennt statt des Feldkatalogs die Gruppen
  mit je einer Zeile.
- `open_tools` fügt die Definitionen der Gruppe hinzu; die Gruppe bleibt bis
  zum Ende des Laufs offen – auch nach einer Verdichtung (Definitionen stehen
  nicht im Verlauf). `auswertung` liefert beim Öffnen den Feldkatalog als
  Werkzeugergebnis (verdichtbar, mit `reopen_result` wieder zu öffnen).
- Ruft das Modell ein Werkzeug einer geschlossenen Gruppe direkt auf (etwa
  aus dem Verlauf einer früheren Frage), öffnet der Lauf die Gruppe dabei.
- Passt eine Gruppe nicht mehr neben den offenen (dieselbe Regel, gerechnet
  auf Systemauftrag, aktuelle Frage und Definitionen), lehnt `open_tools` ab
  (`rejected`, „Gruppe … passt neben … nicht mehr ins Kontextfenster“) statt
  den Lauf mit `model_input_too_large` scheitern zu lassen.
- Unbekannte Gruppe: `rejected` mit der Liste der Gruppen. Dieselbe Gruppe
  noch einmal: `ok`, „schon offen“ – wiederholt zählt das als nichts Neues
  (Stillstandserkennung). Im vollen Modus gibt es `open_tools` nicht.

**Protokoll.** Meldungen (`type: "event"`) `tool_mode` zu Beginn (`details`:
`mode`, `window_tokens`, `full_tokens`, `room_tokens`, im kompakten Modus
`compact_tokens`, `open`), `tools_opened` bzw. `tools_not_opened` je Gruppe
(`group`, `open`, `automatic`). `GET /v1/assistant/runs/{run_id}` fasst das
als `tool_mode` (`full` | `compact` | `null`) und `open_tool_groups` zusammen.

### 4.9 Bedienungshilfe (Gruppe `hilfe`)

Thea beantwortet Fragen zur Bedienung („Wie importiere ich Kontoauszüge?“,
„Wo lade ich eine Arztrechnung hoch?“) aus einem festen Katalog statt aus
dem Gedächtnis des Modells. Der Katalog steht in
`app/assistant/tools/guide.py`, nicht im Systemauftrag: kleine Modelle
bezahlen ihn nur, wenn eine Frage ihn braucht. Der Systemauftrag sagt nur,
dass solche Fragen über `app_guide` laufen.

| Werkzeug            | Liefert                                                                                                                                                             | Quelle                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `app_guide`         | ohne `topic` die Themenliste; mit `topic` Ort in der App, Schritte (Knopfnamen wörtlich), Formate, Grenzen und Hinweise, dazu Links auf die Seiten                  | Katalog `GUIDE`; Grenzen der Ablagen aus den Einstellungen der API                                       |
| `import_status`     | die letzten Kontoauszug-Importe mit Datei, Format, Konto, Stand in Worten (wird gelesen, wartet auf Zuordnung, bereit, übernommen, entfernt, fehlgeschlagen, hängt) | `import_service.list_import_runs` wie `GET /v1/imports`                                                  |
| `processing_status` | Dokumente im Eingang und gescheiterte (Texterkennung), Gesundheitsbelege ohne Fall oder zum Prüfen, laufende und gescheiterte KI-Aufträge                           | `document_summary` wie `GET /v1/documents/summary`, `health_document_service.list_documents`, `ai_tasks` |

Themen: `kontoauszuege`, `bankabruf`, `dokumente`, `gesundheitsbelege`,
`vertragserkennung`, `review_inbox`, `regeln`, `ki`, `sicherung`, `thea`.
Naheliegende Wörter („Import“, „Backup“, „Verträge“) finden das Thema
ebenfalls; ein unbekanntes Thema lehnt das Werkzeug mit der Themenliste ab.

Die Tests (`tests/test_thea_tools_guide.py`) halten fest: Grenzen und
Formate des Kontoauszug-Imports stimmen mit dem Worker überein
(`worker/imports/security.py`, `registry.py`), die Grenzen der Ablagen mit
den Einstellungen, jeder Link zeigt auf eine Route der Web-App und kein
Katalogtext enthält einen Pfad. Gesundheitsbelege erscheinen nur mit
Freigabe und ohne Dateinamen oder Personen – nur Art, Datum und Stand.

### 4.10 Dokumente an einer Frage

Eine Frage kann bis zu fünf Haushaltsdokumente tragen. In der Web-App und in
der Android-App steht dafür eine Büroklammer im Eingabefeld (nur für Owner
und Editor, weil Anhängen hochlädt); in der Web-App lassen sich Dateien auch
auf das Eingabefeld ziehen. Ein Foto direkt aus der Kamera bietet die App
nicht an – sie wählt Dateien über die Dateiauswahl des Telefons.

**Ablauf.**

1. Die gewählte Datei geht sofort über den normalen Upload des Haushalts-DMS
   (`POST /v1/documents`, Abschnitt 4.5): gleiche Prüfung, gleiche Ablage,
   Eingang (`review_state = inbox`), Texterkennung im Worker. Einen zweiten
   Upload-Weg oder Ablageort gibt es nicht; das Dokument bleibt unter
   Dokumente, auch wenn der Anhang aus dem Entwurf genommen oder der Chat
   gelöscht wird.
2. Die Frage trägt nur die Verweise:
   `POST /v1/assistant/chats/{chat_id}/messages` mit `document_ids` (höchstens
   5, doppelte zählen einmal). Die API prüft in der RLS-Sitzung des Nutzers,
   dass er jedes Dokument in diesem Haushalt lesen darf; ein fremdes,
   unbekanntes oder gelöschtes Dokument ergibt 422
   `assistant_attachment_not_found`, mehr als fünf 422. Mit Anhang darf der
   Text leer sein – dann fasst Thea die Dokumente zusammen, und der Chat heißt
   wie das erste Dokument. Gespeichert wird in
   `assistant_messages.document_ids`.
3. Jede `ChatMessage` hat `attachments[]` (`document_id`, `available`,
   `title`, `status`, `page_count`) mit dem aktuellen Stand der Dokumente;
   `available = false` heißt gelöscht oder nicht mehr sichtbar. Die
   Oberflächen zeigen das als Chip unter der Frage mit Verweis auf das
   Dokument.
4. Der Lauf hängt an die Frage einen kurzen Hinweis für das Modell
   (`app/assistant/attachments.py`, Texte in `prompts.py`): je Dokument
   Kennung, Titel (entschärft und maskiert), Seitenzahl und Stand der
   Texterkennung, dazu die Bitte, die Dokumente direkt mit `document_read`
   (bei vielen Seiten `document_passages_search`) zu lesen, statt sie erst zu
   suchen. Frühere Fragen im Verlauf tragen nur die Kurzform
   „[Angehängt: „Titel“ (id …)]“. Im kompakten Modus (4.8) öffnet der Lauf die
   Gruppe `dokumente` gleich zu Beginn.

**Text noch nicht gelesen.** Steht ein Dokument der aktuellen Frage noch auf
`pending` oder `processing`, wartet der Lauf begrenzt darauf – höchstens
45 Sekunden und nie länger als ein Viertel der eingestellten Laufzeit – und
liest den Stand alle zwei Sekunden neu. Meldungen im Laufprotokoll:
`attachments_wait` (`details.documents`, `limit_seconds`), danach
`attachments_ready` oder `attachments_pending`. Die Web-App zeigt
währenddessen „wartet, bis die angehängten Dokumente gelesen sind …“. Ist der
Text dann noch nicht da, steht im Hinweis „Text wird noch gelesen“, und Thea
sagt das offen, statt über den Inhalt zu raten; ein Abbruch beendet das
Warten sofort.

**Gesundheitsbelege.** Einen angehängten Gesundheitsbeleg liest Thea wie
jedes andere Dokument, soweit die Freigabe des Verfassers reicht. Ein Beleg,
den er nicht (mehr) sehen darf, erscheint im Hinweis als „nicht mehr
verfügbar“.

**Datenschutz.** Der Lauf schickt keinen Dokumentinhalt am Modell vorbei:
der Hinweis nennt nur Kennung, Titel, Seiten und Stand; den Text liest das
Modell über dieselben Werkzeuge, mit derselben RLS und an denselben
eingestellten Anbieter wie bei jeder anderen Dokumentfrage. Die Bildlesung
beim Verarbeiten folgt den Regeln des DMS (nur mit KI und einem Modell, das
Bilder liest). Mit Anthropic oder einer Adresse außerhalb des Heimnetzes geht
damit auch der Text angehängter Dokumente beim Lesen dorthin – dafür gilt die
Bestätigung des Owners aus den KI-Einstellungen (Abschnitt 6).

### Thea aus Home Assistant

Die Home-Assistant-Integration stellt Fragen und lässt Berichte schreiben,
ohne eigenen Weg: `app/services/ha_thea_service.py` legt eine ganz normale
Frage der Person des Zugangs an (Chat „Home Assistant · <Datum>“), weckt die
Warteschlange und wartet auf den Lauf. Zusätzlich zur Haushaltseinstellung
braucht ein Anbieter außerhalb des Heimnetzes die Freigabe `ha.thea.cloud` im
Zugang, weil Home Assistant unbeaufsichtigt fragt. Details:
[`docs/HOME-ASSISTANT.md`](HOME-ASSISTANT.md).

## 5. API-Überblick

Alle Routen unter `/v1/assistant` (`app/api/v1/routes/assistant.py`) brauchen
eine Haushaltsmitgliedschaft (`X-Household-Id`); auch Betrachter dürfen
fragen. Chats und Läufe anderer Nutzer antworten mit 404
`assistant_not_found`.

| Methode, Pfad                                                    | Zweck                                                                                         |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET /v1/assistant/chats`                                        | eigene Chats                                                                                  |
| `POST /v1/assistant/chats`                                       | Chat anlegen                                                                                  |
| `GET /v1/assistant/chats/{chat_id}`                              | Chat mit Nachrichten, Verweisen und Vorschlagskarten                                          |
| `PATCH /v1/assistant/chats/{chat_id}`                            | Titel oder Denkstufe des Chats ändern                                                         |
| `DELETE /v1/assistant/chats/{chat_id}`                           | Chat löschen                                                                                  |
| `POST /v1/assistant/chats/{chat_id}/messages`                    | Frage stellen (optional mit `document_ids`, 4.10); legt einen Lauf in der KI-Warteschlange an |
| `POST /v1/assistant/chats/{chat_id}/compact`                     | Verlauf des Chats verdichten                                                                  |
| `GET /v1/assistant/runs/{run_id}`                                | Laufprotokoll (`RunLog`)                                                                      |
| `GET /v1/assistant/runs/{run_id}/stream`                         | NDJSON-Strom des Laufs, `?after=<seq>` zum Nachspielen                                        |
| `POST /v1/assistant/runs/{run_id}/cancel`                        | Lauf abbrechen                                                                                |
| `POST /v1/assistant/runs/{run_id}/retry`                         | Lauf wiederholen                                                                              |
| `POST /v1/assistant/runs/{run_id}/proposals/{proposal_id}/state` | Zustand einer Vorschlagskarte melden (4.3)                                                    |

Dazu gehören:

| Methode, Pfad                                    | Zweck                            |
| ------------------------------------------------ | -------------------------------- |
| `GET /v1/ai/availability`                        | kann Thea gerade antworten (4.6) |
| `GET /v1/reimbursements/cases/{case_id}/chain`   | Erstattungskette (4.4)           |
| `GET /v1/contracts/{contract_id}/document-check` | Vertragsprüfung (4.7)            |
| `/v1/documents…`                                 | Haushalts-DMS (4.5)              |

## 6. Datenschutz

- Thea sieht nur, was der angemeldete Nutzer unter RLS sehen darf, und
  schreibt nichts (Leitplanken 1 und 2).
- Thea hat keine Websuche (Leitplanke 5). Fragen und gelesene Daten gehen
  nur an den eingestellten Modellanbieter; es gibt keinen stillen Wechsel auf
  einen anderen.
- Mit Anthropic oder einer Adresse außerhalb des Heimnetzes verlassen Fragen,
  Buchungen, Vertragsdaten und Dokumenttexte – auch Gesundheitsbelege, soweit
  der Nutzer sie sieht – das Heimnetz. `GET /v1/ai/availability` meldet das als `local = false`, und
  der Chat zeigt einen Hinweis. Einzelheiten:
  `docs/KI-BETRIEB.md`, Abschnitt 5.
- Angehängte Dokumente (4.10) liegen im normalen Haushalts-DMS; ihr Text
  erreicht das Modell nur über die Dokumentwerkzeuge – kein Weg an den
  Regeln des eingestellten Anbieters vorbei.
- Jeder Text aus der Datenbank wird vor dem Modell entschärft, IBANs und
  Kontonummern werden maskiert (`mask_text` in `app/assistant/tools/base.py`);
  dasselbe gilt für Beschriftungen von Verweisen und Vorschlagskarten.
- Chats sind privat für ihren Verfasser und werden nach der eingestellten
  Aufbewahrungsdauer gelöscht (Abschnitt 2).
