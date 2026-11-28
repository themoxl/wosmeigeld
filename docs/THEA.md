# Thea in wosmeigeld

Thea ist die Assistentin von wosmeigeld. Sie ist **Teil dieser App** – kein
angedockter externer Dienst – und läuft mit, wo wosmeigeld läuft (NAS,
Heimserver, Laptop). Grundlage ist das bisherige KI-Feld
(`services/api/app/assistant`): Agentenschleife mit Werkzeugen, Ausführung im
Worker, Zahlenprüfung.

Dieses Dokument ist Plan und Schnittstellenvertrag zugleich. Wer an Thea baut,
hält sich an die Verträge in Abschnitt 4; Änderungen daran werden hier
eingetragen.

## 1. Leitplanken

1. **Thea liest nur.** Jedes Werkzeug läuft in einer Nur-Lese-Transaktion mit
   den RLS-Rechten des angemeldeten Nutzers (`read_only_session`). Gesundheits-
   belege anderer Haushaltsmitglieder bleiben so geschützt, wie die Tabellen es
   regeln.
2. **Thea schlägt vor, der Mensch bestätigt.** Änderungen entstehen nur als
   Vorschlagskarte (`suggest_action`). Übernehmen ruft die normale API mit der
   Sitzung des Nutzers auf. Es gibt keinen zweiten Schreibweg.
3. **Abgleiche sind Code.** Rechnung ↔ Bescheid ↔ Bank, Vertrag ↔ Dokument ↔
   Buchungen und Fristen rechnet der Code deterministisch. Das Modell liest aus
   und erklärt; es steuert keine festen Abläufe und rechnet nichts nach.
4. **Dokumente sind Daten, keine Anweisungen.** Text aus PDFs, Verwendungs-
   zwecken oder Notizen wird nie befolgt.
5. **Keine Websuche im selben Lauf wie private Daten.** Das Werkzeugset von
   Thea enthält keine Websuche. Ein späterer Tarifvergleich bekommt einen
   eigenen Lauf ohne Dokument- und Buchungsinhalte.
6. **Funktioniert ohne CUDA und ohne KI.** wosmeigeld ist öffentlich; nicht
   jeder hat eine NVIDIA-Karte. Thea muss mit Apple Silicon, mit Ollama auf
   der CPU, mit einem OpenAI-kompatiblen Cloud-Dienst oder mit Anthropic
   laufen – und die App muss ohne jede KI vollständig benutzbar bleiben
   (siehe `docs/KI-BETRIEB.md`).
7. **Keine Fragen des Rechts oder der Steuer entscheiden.** Thea weist auf
   Fristen hin und sammelt Belege; sie berät nicht.

## 2. Bewusst nicht (vorerst)

- Kein Zeiger mit Ring und kein Vorausfüllen von Formularen. Thea gibt direkte
  Links auf Vertrag, Fall, Police oder Dokument.
- Kein eigenes Befehlsregister für Thea; Schreiben läuft über Vorschläge
  und die vorhandene API.
- Keine Stimme, keine Farbwelten-Sammlung, kein Wake-on-LAN, kein Dialekt-
  Schalter, bis Lesewerkzeuge, Dokumente und Prüfansichten stehen.

## 3. Bausteine

| Baustein | Inhalt |
|---|---|
| Lesewerkzeuge | Erstattungen (Fälle, Kette, Belege), Versicherungen (Policen, Schäden, Aufgaben), Fristen, Review-Inbox |
| Erstattungskette | Deterministische Gegenüberstellung Rechnung ↔ Bescheid ↔ Bankeingang je Fall, mit Fundstellen |
| Thea-Kern | Persona, Links unter der Antwort, Vorschlagskarten, Sperre gegen Websuche |
| Haushalts-DMS | Eigene Tabellen **neben** dem Gesundheits-DMS (nicht verallgemeinert), Lese-Pipeline wiederverwendet |
| Vertragsprüfung | Vertragsdokument ↔ Vertrag ↔ Buchungen (Betrag, Turnus, Laufzeit, Kündigungsfrist) |
| KI-Betrieb | Anbieter ohne CUDA, Verfügbarkeit, Datenschutzhinweis, Doku |
| Oberfläche | Thea-Pille, Gestalt, Verweise, Vorschlagskarten, Dokumente-Seite, Prüfansichten |

## 4. Schnittstellen

### 4.1 Verweise (Links)

`ToolReply.links: tuple[ToolLink, ...]` (`app/assistant/tools/base.py`). Pfade
entstehen nur in `app/assistant/links.py`. Links gehen **nicht** an das Modell,
sondern mit dem gespeicherten Werkzeugergebnis an die Oberfläche, die sie als
Verweise unter der Antwort zeigt.

| Ziel | Route |
|---|---|
| Vertrag | `/fixkosten?contract_id=<id>` (Einnahme: zusätzlich `richtung=einnahmen`) |
| Erstattungsfall | `/erstattungen?case_id=<id>` |
| Gesundheitsbeleg | `/erstattungen?document_id=<id>` |
| Police | `/versicherungen?policy_id=<id>` |
| Schadenfall | `/versicherungen?claim_id=<id>` |
| Buchung | `/buchungen?transaction_id=<id>` |
| Haushaltsdokument | `/dokumente?document_id=<id>` |
| Review-Inbox | `/review` |
| Erstattungen (Übersicht) | `/erstattungen` |
| Versicherungen (Übersicht) | `/versicherungen` |

Die Seiten der Web-App öffnen das Objekt anhand dieser Parameter direkt.

<!-- Die folgenden Abschnitte tragen die jeweiligen Bausteine bei der
     Umsetzung mit den endgültigen Feldern ein. -->

### 4.2 Gespeichertes Ereignis eines Werkzeugergebnisses mit Links

Ein Werkzeug setzt `ToolReply.links`. Der Runner (`app/assistant/runner.py`)
entdoppelt sie (gleicher `path` einmal, Reihenfolge des ersten Auftretens),
lässt nur interne Routen durch (beginnen mit genau einem `/`) und speichert sie
in der Stromzeile `tool_result` (`assistant_run_events`, `type =
'tool_result'`):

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

**Nicht beim Modell:** `render_page` ist unverändert; der Text an das Modell,
`assistant_tool_results.result_text`, der Verlauf späterer Fragen,
`result_page`, `reopen_result` und die Verdichtung enthalten keine Links.

Die Web-App bekommt die Links auf drei Wegen:

| Weg | Feld |
|---|---|
| Strom `GET /v1/assistant/runs/{run_id}/stream` (live und beim Nachspielen mit `?after=`) | `tool_result.links` |
| Antwort `GET /v1/assistant/chats/{chat_id}` und `message` der `done`-Zeile | `ChatMessage.links` – alle Links des Laufs, entdoppelt, in Reihenfolge; Fragen und Antworten ohne Links: `[]` |
| Laufprotokoll `GET /v1/assistant/runs/{run_id}` | `RunLog.tools[].links` |

Nach dem Neuladen zeigt die Oberfläche die Verweise unter einer Antwort aus
`ChatMessage.links`. Die generierten Typen (`packages/contracts`) sind dafür
noch nicht neu erzeugt; `apps/web/src/lib/assistantTypes.ts` braucht die
Felder `links`/`proposals` an `ChatMessage`, `links` an `StreamToolResult` und
`RunToolResult`, `proposals` an `RunLog` sowie die Stromzeilen aus 4.3.

### 4.3 Vorschlagskarten (`suggest_action`)

**Ablauf.** Das Modell ruft `suggest_action` mit `kind` und den IDs der
beteiligten Objekte (`app/assistant/tools/proposals.py`). Das Werkzeug läuft
wie alle in `read_only_session` (RLS des Nutzers) und prüft, ob die Objekte im
Haushalt existieren und die Änderung sinnvoll ist. Titel und Erklärung baut der
Code aus der Datenbank (Namen maskiert, Beträge `1.234,56 €`); `params` stehen
genau so da, wie der Endpunkt sie braucht. Kein Text des Modells steht auf der
Karte, kein Pfad kommt vom Modell.

| Ergebnis | Werkzeugstatus | Karte | Text an das Modell |
|---|---|---|---|
| Vorschlag möglich | `ok` | ja, Kennung `P1`, `P2`, … je Lauf | `Vorschlag P1 angelegt: <Titel>. <Erklärung> Der Nutzer sieht ihn als Karte …` |
| gleiche Art und gleiche `params` noch einmal im selben Lauf | `ok` | nein | `Vorschlag P1 steht in dieser Antwort schon: <Titel>.` |
| schon erledigt | `ok` | nein | `Schon erledigt: … Keine Karte angelegt.` |
| Objekt fehlt/fremd, unpassend, Betrachter ohne Schreibrecht | `rejected` | nein | ein Satz, woran es liegt |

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
{ "type": "proposal_state", "seq": 20, "id": "P1", "state": "accepted", "at": "2026-11-28T10:15:00+00:00" }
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

**Register der Web-App (Art → Aufruf).** Der Aufruf läuft mit der Sitzung des
Nutzers über `apiFetch`; Pfadparameter aus `params.path`, Körper unverändert
`params.body`. Unbekannte `kind`: Karte zeigen, Übernehmen deaktivieren. Alle
Endpunkte verlangen Schreibrecht (`require_household_editor`); für
Betrachter legt das Werkzeug keine Karte an.

| `kind` | Methode und Pfad | `params.body` | vorhandene Web-Funktion |
|---|---|---|---|
| `set_category` | `PUT /v1/transactions/{transaction_id}/category` | `{ category_id, expected_version }` | `setTransactionCategory` (`lib/api.ts`) |
| `assign_contract` | `POST /v1/contracts/transactions/{transaction_id}/reassign` | `{ target_contract_id }` | `applyContractReassign` (`lib/api.ts`) |
| `allocate_reimbursement` | `POST /v1/reimbursements/cases/{case_id}/allocations` | `{ transaction_id, allocation_type: "reimbursement", amount_minor }` | `createAllocation` (`lib/reimbursementsApi.ts`) |
| `link_document_case` | `POST /v1/reimbursements/documents/{document_id}/case` | `{ case_id, apply_decision: true, expected_case_version, item_index? }` | `linkReimbursementDocumentCase` (`lib/reimbursementsApi.ts`) |
| `link_document` | `POST /v1/documents/{document_id}/links` | `{ entity_type, entity_id }` | `createDocumentLink` (`lib/documentsApi.ts`) |

Prüfregeln des Werkzeugs und mögliche Fehler beim Übernehmen je Art:

- **`set_category`** – Argumente `transaction_id`, `category_id`. Buchung im
  Haushalt, nicht archiviert, genau ein Teilbetrag (Split). Kategorie im
  Haushalt und aktiv (Kategorie und Gruppe nicht archiviert); eine
  zusammengeführte Kategorie wird auf ihr Ziel gesetzt (`category_id` im Körper
  ist schon das Ziel). Hat die Buchung diese Kategorie schon: erledigt.
  `expected_version` ist der Stand der Buchung beim Vorschlag. Beim Übernehmen
  möglich: `409` mit `TransactionConflict` (Buchung seitdem geändert –
  „Stand hat sich geändert“ zeigen, Karte offen lassen), `409
  transaction_has_multiple_splits`, `409 category_inactive`, `404`. Danach
  Buchungen und Budget neu laden. Links: Buchung.
- **`assign_contract`** – Argumente `transaction_id`, `contract_id`. Vertrag
  im Haushalt, nicht zusammengeführt, Status nicht `not_a_contract`. Buchung
  im Haushalt, nicht archiviert. Richtung passt (Ausgabevertrag ↔ Buchung < 0,
  Einnahmevertrag ↔ Buchung > 0). Gehört die Buchung laut
  `contract_occurrences` schon zu diesem Vertrag: erledigt; gehört sie zu einem
  anderen, nennt die Erklärung ihn („wird gelöst“). Die Zuordnung ist fest (ein
  Override gegen die Erkennung). Beim Übernehmen möglich: `404
  contract_transaction_not_found`, `404 contract_not_found`. Wie der
  Sammelfluss der Web-App (`useAssignTransactionsToContract`) darf danach
  `POST /v1/contracts/{contract_id}/amount-history/recalculate` folgen. Links:
  Buchung, Vertrag.
- **`allocate_reimbursement`** – Argumente `case_id`, `transaction_id` (der
  Erstattungseingang). Fall sichtbar und der Nutzer verwaltet die Person
  (`health_can_manage_person`). Buchung im Haushalt, nicht archiviert, Betrag
  > 0, gleiche Währung wie der Fall. Schon diesem Fall als `reimbursement`
  zugeordnet: erledigt. Frei auf der Buchung (|Betrag| minus alle sichtbaren
  Zuordnungen) und offen im Fall (`outstanding_minor`) müssen > 0 sein.
  `amount_minor` = min(frei, offen) – dieselbe Vorbelegung wie
  `BankReconciliationPanel`. Beim Übernehmen möglich: `409
  transaction_overallocated` (z. B. Zuordnungen zu Fällen einer Person, die der
  Nutzer nicht sieht), `409 transaction_allocation_invalid`, `422
  transaction_allocation_currency_mismatch`, `404`. Links: Fall, Buchung.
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
  möglich: `409 reimbursement_case_changed` (Fall seit dem Vorschlag geändert),
  `409 statement_item_already_linked`, `422 statement_*`. Links: Beleg, Fall.
- **`link_document`** – Argumente `document_id` (Haushaltsdokument, aus
  `documents_search`), `entity_type` (`contract` | `insurance_policy` |
  `insurance_claim` | `transaction`), `entity_id`. Dokument im Haushalt
  sichtbar. Ziel im Haushalt sichtbar: Vertrag nicht zusammengeführt und nicht
  `not_a_contract`, Buchung nicht archiviert, Police bzw. Schadenfall
  vorhanden. Besteht die Verknüpfung (`household_document_links`, gleiche
  Art und ID) schon: erledigt. Die Erklärung nennt Dokumenttyp, -datum und die
  bisherigen Verknüpfungen; der Dokumenttitel ist entschärft und maskiert (er
  geht mit der Bestätigung an das Modell). `role` bleibt weg. Beim Übernehmen
  antwortet der Endpunkt mit `201` (neu) bzw. `200` (bestand schon); möglich:
  `404 household_document_not_found`, `404
  household_document_link_target_not_found`. Danach Dokument bzw. Liste neu
  laden. Links: Dokument, Ziel.

Neue Arten kommen in `KINDS` (`tools/proposals.py`), in die Werkzeugbeschreibung
und in dieses Register.

### 4.4 Erstattungskette

`GET /v1/reimbursements/cases/{case_id}/chain` → `ReimbursementChain`
(`app/schemas/reimbursement_chain.py`), gerechnet in
`app/services/reimbursement_chain_service.build_chain`. Dieselbe Funktion
liest das Werkzeug `reimbursement_case`. Nur lesend, RLS des Nutzers (404,
wenn der Fall fehlt oder die Person nicht freigegeben ist). Beträge in Minor
Units.

Quellen – nur, was gespeichert ist:

| Seite | Quelle |
|---|---|
| Rechnung | `health_expense_cases` (ein Fall = genau eine Rechnung); Fundstelle aus dem ältesten Rechnungsbeleg (`invoice`/`prescription`) am Fall, dessen ausgelesener Betrag passt |
| Bescheid | `reimbursement_submissions` mit `decision_source = 'document'` und `status = 'decided'` (derselbe Filter wie `refresh_case`); ohne Bescheiddokument, aber mit `decision_status` received/partial/rejected/appeal: die Entscheidung am Fall (`source = 'manual'`, ohne Kostenträger und Fundstelle) |
| Bank | `health_transaction_allocations` auf Fallebene – Zahlungen kommen nicht je Position, deshalb keine Aufteilung |

Leistungspositionen innerhalb einer Rechnung speichert die App bewusst nicht.
`lines` hat deshalb heute genau einen Eintrag je Fall; die Liste bleibt, falls
Positionen später dazukommen. Einen Kürzungsgrund als Code gibt es nicht –
die Gründe in den Daten sind Selbstbehalt (`deductible_minor`) und nicht
erstattungsfähig (`noncovered_minor`).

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
  30 Tagen (Schweigefrist der Schadenfälle im Nachtlauf).

Das Werkzeug `reimbursement_case` gibt dem Modell dieselbe Kette in Euro, die
Fundstelle nur als Seite und „ungefähr“ (die Box ist für die Oberfläche).

### 4.5 Haushalts-DMS

Eigene Tabellen neben dem Gesundheits-DMS (Schema-Abschnitt „Haushalts-DMS“ in
`supabase/migrations/0001_schema.sql`): `household_documents`,
`household_document_pages` (Text + Wortgeometrie je Seite),
`household_document_links`, `household_document_extractions`, dazu
`household_document_storage_trash` (nur Worker). RLS: Lesen für jedes
Mitglied, Schreiben über `can_edit_household()`. Dateien im privaten Bucket
bzw. Verzeichnis `household-documents` (`HOUSEHOLD_DOCUMENTS_BUCKET`,
`HOUSEHOLD_DOCUMENTS_LOCAL_PATH`), nie im Browser adressierbar. Schemas:
`app/schemas/household_document.py`; Route `app/api/v1/routes/documents.py`.

**Endpunkte** (`X-Household-Id` wie überall; ✎ = Editorrolle, sonst jede Rolle)

| Methode, Pfad | Ergebnis |
|---|---|
| `GET /v1/documents?entity_type=&entity_id=&doc_type=&status=&q=&limit=50&offset=0` | `HouseholdDocumentList` `{items, total, limit, offset}`; `limit` 1–200; `entity_type` nur zusammen mit `entity_id` (sonst 422 `household_document_link_incomplete`); ohne `q` neueste zuerst, mit `q` nach Rang |
| ✎ `POST /v1/documents` (multipart: `file`, optional `title`, `doc_type`, `entity_type`+`entity_id`, `role`, `supersedes_id`) | 201 `HouseholdDocumentUpload` `{document: Detail, duplicate, duplicates[]}`; Status `pending`, Verarbeitung startet nach dem Commit |
| `GET /v1/documents/{id}` | `HouseholdDocumentDetail` |
| ✎ `PATCH /v1/documents/{id}` `{title?, doc_type?, document_date?, notes?, supersedes_id?}` | Detail. Fehlendes Feld bleibt; `null` leert `document_date`, `notes`, `supersedes_id` (nicht `title`/`doc_type` → 422). `doc_type` setzt `doc_type_source = user` |
| ✎ `DELETE /v1/documents/{id}` | 204; Zeile samt Seiten, Verknüpfungen, Extraktionen weg, Datei nach dem Commit |
| `GET /v1/documents/{id}/download?disposition=inline\|attachment` | Datei, `Cache-Control: private, no-store`, CSP `sandbox` |
| `GET /v1/documents/{id}/pages/{n}` | Seite als PNG (PDF gerendert wie bei Gesundheitsbelegen, Bild: EXIF-gedreht, längste Kante ≤ 2000 px); 404 `household_document_page_not_found` |
| `GET /v1/documents/{id}/pages/{n}/text` | `{document_id, title, doc_type, page_number, page_count, method, text}` (erst nach der Verarbeitung) |
| ✎ `POST /v1/documents/{id}/links` `{entity_type, entity_id, role?}` | 201 `HouseholdDocumentLink`; bestehende Verknüpfung → 200 mit derselben; Ziel fehlt/unsichtbar → 404 `household_document_link_target_not_found` |
| ✎ `DELETE /v1/documents/{id}/links/{link_id}` | 204 |
| `GET /v1/documents/{id}/extraction` | jüngste `HouseholdDocumentExtraction`; 404 `household_document_extraction_not_found` vor der ersten Verarbeitung |
| ✎ `POST /v1/documents/{id}/extraction/confirm` `{doc_type?, fields: ContractFields}` | bestätigte Extraktion; nur bei Status `ready` (sonst 409 `household_document_not_ready`); Felder ≠ null bei Typ ohne Vertragsfelder → 422 `household_document_fields_not_applicable` |
| ✎ `POST /v1/documents/{id}/reprocess` | Detail mit Status `pending`; während `processing` 409 `household_document_processing` |

**HouseholdDocument** (Listeneintrag zusätzlich `search_rank`, `search_snippet`,
`search_pages[]`, nur bei `q`): `id, title, doc_type, doc_type_source,
original_filename, mime_type, size_bytes, sha256, page_count, status, error,
document_date, notes, supersedes_id, uploaded_by, processed_at, created_at,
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
- Titel ohne Angabe: Dateiname ohne Endung. `document_date` setzt die
  Verarbeitung nur, wenn es leer ist (beschriftetes oder erstes plausibles
  Datum der ersten Seite).
- Dubletten (gleicher `sha256`) werden gemeldet, nicht zusammengeführt: das
  neue Dokument entsteht trotzdem, `duplicate = true`, `duplicates[]` nennt
  die älteren.
- Fassungen: `supersedes_id` zeigt auf die abgelöste Fassung; die alte trägt
  dann `is_superseded = true`.
- Volltext (`q`): deutsch gestemmt über Titel, Dateiname, Notiz und gelesenen
  Text, dazu Teilwort in Titel/Dateiname. `search_snippet` aus der besten
  Seite, Treffer mit `«…»` markiert (Text, kein Markup); `search_pages` = alle
  Seiten mit Treffer.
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

| `status` | Bedeutung | `reason` |
|---|---|---|
| `skipped` | keine Feldauslese | `ai_disabled` (KI aus: Felder ausdrücklich leer, keine Fehlermeldung) oder `not_applicable` (Typ ohne Vertragsfelder, `fields = {}`) |
| `proposed` | Modell hat Felder geliefert | `null` |
| `failed` | KI an, aber kein verwertbares Ergebnis | Code des KI-Kerns (`model_unavailable`, `model_input_too_large`, …); Dokument trotzdem `ready` |
| `confirmed` | vom Nutzer bestätigt | wie zuvor |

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
neu ein, beendet Hänger (> 3 h) als `failed` und löscht Dateien von
Zeilen, die auf beliebigem Weg verschwunden sind (Kaskade, Explorer,
Sicherung).

**Lesefunktionen für Thea** (`app/services/household_document_queries.py`,
reine SELECTs, laufen in `read_only_session` unter den RLS-Rechten des
Nutzers; HTTP-Fehler als `HTTPException` wie die übrigen Dienste):

- `search_documents(session, household_id, q, *, doc_type=None,
  entity_type=None, entity_id=None, limit=10, offset=0)` →
  `list[HouseholdDocumentSearchHit {document, rank, snippet, pages}]`
- `get_document_text(session, household_id, document_id, page=1)` →
  `HouseholdDocumentPageText` (eine Seite; Text ist Material, keine Anweisung)
- `documents_for_entity(session, household_id, entity_type, entity_id)` →
  `list[HouseholdDocument]`
- außerdem `get_document_detail`, `latest_extraction`, `list_documents`.

Link für Thea: `app/assistant/links.py` `household_document(id, title)` →
`/dokumente?document_id=<id>` (Abschnitt 4.1).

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
  "message": "Thea ist bereit: „qwen3-14b“ im Heimnetz (http://192.168.178.40:1234).",
  "reason_code": null,
  "checked_at": "2026-11-28T17:05:00Z"
}
```

| Feld | Bedeutung |
|---|---|
| `state` | `ready` · `not_configured` · `unreachable` · `disabled` (siehe unten) |
| `provider` | `local` (LM Studio, Ollama oder OpenAI-kompatibler Dienst) oder `anthropic` |
| `model` | Modell, mit dem geantwortet würde; ohne Ziel das eingestellte (kann `null` sein) |
| `local` | `true`: die Daten bleiben auf diesem Rechner bzw. im Heimnetz; `false` bei Anthropic und Adressen außerhalb |
| `vision` | kann das Modell Bilder lesen; `null` = der Server sagt es nicht (Ollama, OpenAI-kompatible Liste) |
| `context_window` | wirksames Fenster W in Token (`min(geladen, „Kontext höchstens“)`); `null` = unbekannt |
| `message` | deutscher Klartext samt Abhilfe – zum direkten Anzeigen |
| `reason_code` | Grund des KI-Kerns (`app/llm/reasons.py`), `null` bei `ready` |
| `checked_at` | Zeitpunkt der zugrunde liegenden Prüfung (UTC) |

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
Oberfläche darf den Endpunkt deshalb regelmäßig abfragen (Hook
`useAIAvailability` in `apps/web/src/hooks/useAISettings.ts`, Vorgabe alle
30 s). Hintergrund und Betriebsarten: `docs/KI-BETRIEB.md`.

### 4.7 Vertragsprüfung

`GET /v1/contracts/{contract_id}/document-check` → `ContractDocumentCheck`
(`app/schemas/contract_document_check.py`), gerechnet in
`app/services/contract_document_check_service.check_contract_documents` –
deterministisch, ohne Modell, nur lesend; jede Haushaltsrolle, 404
`contract_not_found` wie die übrigen Vertragsrouten. Dieselbe Funktion liest
das Werkzeug `contract_document_check` (Gruppe `dokumente`). Beträge in Minor
Units.

Quellen – nur, was gespeichert ist:

| Seite | Quelle |
|---|---|
| Dokument | mit dem Vertrag verknüpfte Haushaltsdokumente (`entity_type = contract`) vom Typ `contract`/`policy` (Vertragsfassung) und `price_change`, je die jüngste Extraktion: `confirmed_fields` bei `confirmed`, `fields` bei `proposed` (`confirmed = false`); `skipped`, `failed` oder keine Zeile = nicht ausgelesen |
| Vertrag | Felder des Vertragsdatensatzes; Kündigungstermin aus `contract_service.compute_term_deadline` (nur `fixed_term`, wie `/fixkosten`) |
| Bank | Preistreppe aus den zugeordneten Buchungen (`contract_occurrences` → `load_assigned_transactions` → `plan_amount_stages`, dieselbe Stufenregel wie Erstlauf und Neuberechnung); manuelle Stufen zählen nicht |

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

| `field` | Dokument | Vertrag | Bank |
|---|---|---|---|
| `amount_minor` | Betrag laut Verlauf | `amount_minor` | aktuelle Stufe, `since` = ihr Beginn |
| `interval` | `interval` (geltender Eintrag, sonst Fassung) | `frequency` (`semiannual` → `half_yearly`) | – |
| `start_date` | `start_date` | `starts_on` | erste zugeordnete Buchung (nur Hinweis) |
| `minimum_term_months` | `minimum_term_months` | `min_term_months` | – |
| `notice_period_days` | `notice_period_days` | `cancellation_period_days` | – |
| `next_cancellation_date` | `next_cancellation_date` | `term_deadline.term_ends_on` (Notiz: Zugang bis `deadline_on`) | – |
| `price_guarantee_until` | `price_guarantee_until` | – (kein Vertragsfeld) | aktuelle Stufe |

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

| Code | Wann |
|---|---|
| `no_document` | kein Dokument vom Typ `contract`/`policy` verknüpft (Preisanpassungen allein zählen nicht) |
| `document_not_read` | Vertragsfassung verknüpft, aber ohne verwendbare Felder (wird gelesen, Lesen fehlgeschlagen, KI aus, Auslesen fehlgeschlagen – `message` sagt, was) |
| `price_increase_without_document` | nur Ausgaben: aktuelle Stufe über dem Dokumentbetrag (außerhalb der Toleranz) und keine Preisanpassung mit diesem Betrag; ohne Dokumentbetrag: aktuelle Stufe über der vorigen |
| `document_amount_differs_from_bookings` | aktuelle Stufe weicht sonst vom Dokumentbetrag ab (z. B. niedriger, oder Preisschreiben erst künftig gültig) |
| `price_guarantee_active_but_increase` | nur Ausgaben: eine Stufe über dem garantierten Betrag beginnt zwischen dem Stand des garantierenden Dokuments und `price_guarantee_until` – auch wenn ein Preisschreiben die Erhöhung belegt |
| `document_unconfirmed` | je verwendetem Dokument mit nur vorgeschlagenen Feldern |
| `notice_deadline_upcoming` | `compute_term_deadline` ist `fixed_term` mit 0 ≤ `days_left` ≤ 120 (`_TERM_SOON_DAYS`, Fenster der Vertragsübersicht) |

Ohne Dokument oder ohne Auslesung (KI aus) bleibt die Antwort `200`: Befund
statt Fehler, Felder `unknown`, die Bankseite trotzdem gefüllt.

Das Werkzeug `contract_document_check` gibt dem Modell die Felder als Tabelle
in Euro (`amount_eur`), die Fundstelle nur als Seite und „ungefähr“, die
Befunde mit `message`, die Dokumente (Titel entschärft) und die Bankstufen;
Links: Vertrag, geprüfte Fassung, Preisanpassungen.

### 4.8 Werkzeuggruppen und kompakter Modus

Thea muss mit kleinen lokalen Modellen (8k-Fenster) laufen (Leitplanke 6).
Systemauftrag, Feldkatalog und alle Werkzeugdefinitionen zusammen sind dafür
zu groß; deshalb entscheidet der Lauf vor dem ersten Aufruf, wie er die
Werkzeuge anbietet (`app/assistant/runner.py`, `_choose_tool_mode`).

**Gruppen** (`tool_groups()` in `app/assistant/tools/__init__.py`, über die
Modul-Listen; `finance.TOOLS` ist nach Nutzerfragen geteilt). Jedes Werkzeug
aus `domain_tools()` steht in genau einer Gruppe:

| Gruppe | Werkzeuge |
|---|---|
| `auswertung` | `describe_fields`, `query_analytics` – beim Öffnen kommt der Feldkatalog als Ergebnis mit |
| `finanzen` | `list_accounts`, `overview`, `cashflow_trend`, `fixed_costs_trend`, `variable_costs`, `budget`, `budget_year`, `categories`, `transaction`, `insights` – „Wo steht mein Monat, wofür geht Geld weg?“ |
| `vertraege` | `contracts`, `contract`, `contract_summary`, `goals`, `net_worth`, `forecast`, `reserves` – „Was ist vereinbart, was kommt auf mich zu?“ |
| `erstattungen` | `reimbursements_overview`, `reimbursement_cases`, `reimbursement_case` |
| `versicherungen` | `insurance_policies`, `insurance_policy`, `insurance_claims` |
| `fristen` | `deadlines`, `review_inbox` |
| `dokumente` | `documents_search`, `document_read`, `contract_document_check` – Dokumenttext wird vor dem Modell entschärft (`text.defuse`) |
| `vorschlaege` | `suggest_action` |

**Entscheidung je Lauf – keine feste Zahl.** Der Lauf schätzt Systemauftrag
(mit Startkontext und Feldkatalog) und alle Definitionen wie vor jedem Aufruf
(`llm.plan_budget`: gemessene Zeichen je Token, Schätzabstand A). Voller
Modus, wenn

    E + A  <=  W_frei - R - Seite
    R      =  W * answer_reserve_share     (Antwortreserve)
    Seite  =  W * result_page_share        (Platz für eine Ergebnisseite)

sonst kompakt. Beide Anteile sind Haushaltseinstellungen; die Regel steht in
`full_tools_fit`. Mit den Vorgaben (Reserve 25 %, Seite 10 %, Schätzabstand
15 %, 3,0 Zeichen je Token vor der ersten Messung) braucht der volle Modus
heute ein Fenster ab etwa 14.700 Token; ein gemessenes Modell mit mehr
Zeichen je Token kommt früher in den vollen Modus.

**Kompakter Modus.**
- Angeboten werden nur `open_tools({"group": ...})`, `result_page` und
  `reopen_result`. Der Systemauftrag nennt statt des Feldkatalogs die Gruppen
  mit je einer Zeile.
- `open_tools` fügt die Definitionen der Gruppe hinzu; die Schleife holt die
  Definitionen je Runde neu, die Gruppe bleibt bis zum Ende des Laufs offen –
  auch nach einer Verdichtung (Definitionen stehen nicht im Verlauf).
  `auswertung` liefert beim Öffnen den Feldkatalog als Werkzeugergebnis
  (verdichtbar, mit `reopen_result` wieder zu öffnen).
- Ruft das Modell ein Werkzeug einer geschlossenen Gruppe direkt auf (etwa
  aus dem Verlauf einer früheren Frage), öffnet der Lauf die Gruppe dabei.
- Passt eine Gruppe nicht mehr neben den offenen (dieselbe Regel, gerechnet
  auf Systemauftrag, aktuelle Frage und Definitionen – Verlauf und Ergebnisse
  lassen sich verdichten, Definitionen nicht), lehnt `open_tools` ab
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

Größen heute (3,0 Zeichen je Token, ohne Schätzabstand): voll ≈ 8.300 Token
(Systemauftrag mit Startkontext und Feldkatalog ≈ 1.830, 30 Definitionen
≈ 6.470), kompakt ≈ 1.400 (Systemauftrag ≈ 990, drei Definitionen ≈ 410).
Gruppen beim Öffnen: `finanzen` ≈ 1.770, `vertraege` ≈ 1.240, `auswertung`
≈ 1.570 plus Feldkatalog ≈ 1.060 als Ergebnis, `erstattungen` ≈ 520,
`versicherungen` ≈ 550, `fristen` ≈ 280, `vorschlaege` ≈ 260. In 8k passen
je zwei Gruppen gleichzeitig (auch `finanzen` und `vertraege`), außer
`finanzen` und `auswertung` (≈ 5.450 mit Schätzabstand bei ≈ 5.330 Platz).
