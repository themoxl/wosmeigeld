# Home Assistant anbinden

wosmeigeld und Home Assistant arbeiten in beide Richtungen zusammen. Home
Assistant zeigt Kontostände, Budgets, anstehende Zahlungen, Sparziele und die
Liquiditätsprognose als Sensoren, löst Automationen bei Budgetüberschreitungen
oder fälligen Zahlungen aus und kann – wenn du es ausdrücklich freigibst –
Ausgaben und Notizen erfassen oder Thea nach einem Finanzbericht fragen. Auf
Wunsch zeigt Home Assistant sogar den ganzen Finanzplaner in seiner
Seitenleiste und meldet dich dort automatisch an (Abschnitt 8).

wosmeigeld bleibt dabei die führende Quelle. Die Integration ist eine native
Home-Assistant-Erweiterung (`custom_components/wosmeigeld`) mit eigenem
Einrichtungsdialog, kein Cloud-Dienst. **Es gibt keine Zahlungen und keine
Überweisungen:** „Ausgabe erfassen“ legt nur einen Eintrag im Haushaltsbuch an.

## 1. Schnellstart

1. In wosmeigeld **Einstellungen → Home Assistant** öffnen.
2. **Zugang erstellen:** Namen vergeben, Bereiche auswählen („Überblick“ oder
   „Alles lesen“ genügt für den Anfang), Zugang erstellen. Den angezeigten
   Zugangsschlüssel (`wmg_ha_…`) kopieren – er erscheint nur ein einziges Mal.
   Mit **Verbindung testen** prüfst du ihn sofort.
3. **Integration installieren:** das ZIP herunterladen und im
   Konfigurationsverzeichnis von Home Assistant entpacken (dort, wo
   `configuration.yaml` liegt). Danach gibt es:

   ```text
   <HA-Konfigurationsverzeichnis>/
   ├── configuration.yaml
   ├── custom_components/
   │   └── wosmeigeld/
   │       ├── manifest.json
   │       └── …
   └── blueprints/
       └── automation/
           └── wosmeigeld/
   ```

4. Home Assistant **neu starten**.
5. **Einstellungen → Geräte & Dienste → Integration hinzufügen → wosmeigeld.**
   Adresse von wosmeigeld und den Zugangsschlüssel eingeben, Bereiche und
   Intervalle bestätigen. Sensoren und Aktionen erscheinen sofort.
6. Optional: unter **Dashboard** in wosmeigeld die Vorlage für deinen Haushalt
   herunterladen und in Home Assistant als neues Dashboard einfügen
   (Abschnitt 7).

Für einen zweiten Haushalt oder eine zweite Person richtest du die
Integration ein weiteres Mal mit einem eigenen Zugang ein; der Dialog schlägt
dann ein anderes Entitäts-Präfix vor (`wosmeigeld_2`).

## 2. Welche Adresse?

Die Adresse muss **aus Home Assistant heraus** erreichbar sein – nicht nur aus
deinem Browser. Eingegeben wird nur Schema, Host und Port, ohne `/v1` und ohne
Schlüssel in der Adresse.

| Aufbau                                                                              | Adresse in Home Assistant                                                               |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Home Assistant und wosmeigeld auf **demselben Server**, Home Assistant im Host-Netz | `http://127.0.0.1:<Caddy-Port>` (Port aus `CADDY_HTTP_PORT`, Standard 80)               |
| Getrennte Geräte im Heimnetz                                                        | `https://<name-im-heimnetz>` oder `http://192.168.0.10` (HTTP nur bewusst, siehe unten) |
| Zugriff über Tailscale                                                              | die Tailscale-HTTPS-Adresse von wosmeigeld, z. B. `https://<host>.<tailnet>.ts.net`     |

- Unverschlüsseltes HTTP zu `127.0.0.1`/`localhost` ist ohne Rückfrage
  erlaubt – die Verbindung verlässt den Rechner nicht. Für jede andere
  HTTP-Adresse muss **„Unverschlüsseltes HTTP erlauben“** angehakt werden;
  dann gehen Schlüssel und Finanzdaten unverschlüsselt durchs Netz.
- HTTPS-Zertifikate werden immer geprüft. Bei einer eigenen
  Zertifizierungsstelle muss Home Assistant ihr vertrauen.
- Weiterleitungen werden nicht verfolgt – die endgültige Adresse eintragen.
- wosmeigeld nicht ins Internet freigeben. Für unterwegs ein VPN (z. B.
  Tailscale) verwenden.

## 3. Zugänge und Freigaben

Jeder Zugang gehört **genau einer Person** (wer ihn erstellt) und **genau
einem Haushalt**. Home Assistant sieht damit nie mehr, als diese Person in
diesem Haushalt sieht – und die Freigaben schränken weiter ein.

- **Wirkt mit den aktuellen Rechten.** Wird die Person zum Betrachter
  herabgestuft, fallen die Schreibfreigaben sofort weg; verlässt sie den
  Haushalt, funktioniert der Zugang nicht mehr. Dafür muss niemand an Home
  Assistant denken.
- **Nur der Hash wird gespeichert.** Der Schlüssel ist nach dem Erstellen
  nicht mehr abrufbar; verloren heißt: neuen Zugang anlegen und in Home
  Assistant „Neu authentifizieren“ wählen.
- **Freigaben nachträglich ändern** geht ohne neue Einrichtung
  („Berechtigungen bearbeiten“); Home Assistant übernimmt sie bei der
  nächsten Aktualisierung.
- **Zugangsverwaltung:** Jede Person sieht ihre eigenen Zugänge mit „zuletzt
  verbunden“ und der Home-Assistant-Version. Der **Owner** sieht alle Zugänge
  des Haushalts, kann jeden widerrufen und fremde Zugänge **nur einschränken** –
  Cloud-KI, Schreibrechte oder die Anmeldung der ganzen App im Namen eines
  anderen Mitglieds freizugeben ist nicht möglich. Ein widerrufener Zugang
  bleibt widerrufen.
- **Gesperrte Konten:** Wird ein Konto in der Anmeldung (Supabase Auth)
  gesperrt oder gelöscht, erlöschen auch seine Zugänge.

| Freigabe                                             | Bedeutung                                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Verbindung (`ha.read`)                               | Status und Verbindungstest, immer enthalten                                           |
| Kontostände (`ha.accounts`)                          | Saldo je Konto, Summe, Liquidität                                                     |
| Einnahmen & Ausgaben (`ha.cashflow`)                 | Monatssummen, Sparquote, 6-Monats-Verlauf                                             |
| Budgets (`ha.budgets`)                               | Plan, Verbrauch, Rest je Kategorie, Überschreitungen                                  |
| Verträge & Abos (`ha.contracts`)                     | Fixkosten, Abonnements, Laufzeitenden, Kündigungsfristen                              |
| Anstehende Zahlungen (`ha.payments`)                 | Zahlungen und Eingänge der nächsten 30 Tage                                           |
| Sparziele & Rücklagen (`ha.savings`)                 | Fortschritt je Sparziel, Rücklagentöpfe                                               |
| Vermögen & Schulden (`ha.wealth`)                    | Nettovermögen, Vermögen, Schulden je Position                                         |
| Prognose (`ha.forecast`)                             | Liquiditätsvorschau, Tiefststand, Warnungen                                           |
| Hinweise (`ha.notifications`)                        | Review-Inbox, Dokumentfristen, Hinweis-Ereignisse                                     |
| Notizen lesen (`ha.notes`)                           | offene Notizen                                                                        |
| Thea fragen (`ha.thea`)                              | Fragen und KI-Berichte (siehe Abschnitt 6)                                            |
| Cloud-Anbieter erlauben (`ha.thea.cloud`)            | Thea darf über Home Assistant auch einen Cloud-Anbieter nutzen                        |
| Ausgaben erfassen (`ha.write.expense`)               | Buchung anlegen – nur owner/editor                                                    |
| Notizen erfassen (`ha.write.note`)                   | Notiz anlegen – nur owner/editor                                                      |
| Ganzer Finanzplaner in der Seitenleiste (`ha.login`) | Home Assistant meldet den Browser mit deinem Konto in der ganzen App an (Abschnitt 8) |

„Ganzer Finanzplaner in der Seitenleiste“ steckt in keiner Voreinstellung
(auch nicht in „Alles lesen“) und ist die einzige Freigabe, die mehr öffnet als
die Home-Assistant-Schnittstelle.

Schreibaktionen sind doppelt abgesichert: Sie brauchen die Freigabe im Zugang
**und** die Option „Schreibaktionen erlauben“ in den Optionen der Integration
in Home Assistant (standardmäßig aus). Ruft eine Person in Home Assistant eine
Aktion von Hand auf, muss sie dort Administrator sein; Automationen und
Skripte gelten als vom Administrator eingerichtet.

## 4. Sensoren und Synchronisierung

Alle Entitäts-IDs sind fest: `<plattform>.<präfix>_<kennung>`, zum Beispiel
`sensor.wosmeigeld_kontostand_gesamt`. Deshalb passt die Dashboard-Vorlage
ohne Anpassung.

| Bereich              | Sensoren (Auswahl)                                                                                                                                                                                                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Konten               | `liquiditaet`, `kontostand_gesamt`, je Konto `konto_<id>`                                                                                                                                                                                                                                       |
| Einnahmen & Ausgaben | `einnahmen_monat`, `ausgaben_monat`, `ueberschuss_monat`, `sparquote_monat`, `einnahmen_vormonat`, `ausgaben_vormonat`                                                                                                                                                                          |
| Budgets              | `budget_verfuegbar`, `budget_geplant`, `budget_ausgegeben`, `budgets_ueberschritten`, je Kategorie `budget_<id>` (Restbetrag), Binärsensor `budget_ueberschritten`                                                                                                                              |
| Verträge             | `fixkosten_monat`, `feste_einnahmen_monat`, `fixkostenquote`, `abos_monat`, `abos_anzahl`, `vertraege_aktiv`, `vertraege_enden_bald`                                                                                                                                                            |
| Zahlungen            | `naechste_zahlung` (Datum, Liste im Attribut `upcoming`), `zahlungen_7_tage`, `zahlungen_30_tage`, `eingaenge_30_tage`, Binärsensor `zahlung_faellig`; offene Rechnungen: `offene_rechnungen` (Anzahl, Liste im Attribut `bills`), `offene_rechnungen_betrag`, `offene_rechnungen_ueberfaellig` |
| Sparen               | `sparziele_angespart`, `sparziele_fortschritt`, je Ziel `sparziel_<id>` (%), `ruecklagen_gesamt`, `ruecklagen_offen`                                                                                                                                                                            |
| Vermögen             | `nettovermoegen`, `vermoegen_gesamt`, `schulden_gesamt`, je Schuld `schuld_<id>`                                                                                                                                                                                                                |
| Prognose             | `prognose_monatsende` (Verlauf im Attribut `monthly`), `prognose_3_monate`, `prognose_6_monate`, `prognose_12_monate`, `prognose_tiefststand`, `prognose_minus_ab`, `prognose_status`, `reserve_ohne_einkommen`, Binärsensor `prognose_warnung`                                                 |
| Hinweise             | `zu_pruefen`, `hinweise`, `dokument_fristen`, Binärsensor `pruefung_offen`, Ereignis-Entität `hinweise`                                                                                                                                                                                         |
| Notizen              | `notizen_offen` (letzte Notizen im Attribut `notes`)                                                                                                                                                                                                                                            |

Dazu kommen `binary_sensor.<präfix>_verbindung`, der Knopf
`button.<präfix>_synchronisieren`, `sensor.<präfix>_thea_status` und – mit
Thea-Freigabe – der Assist-Agent `conversation.<präfix>_thea`.

Geldbeträge sind Sensoren mit Gerätetyp „Geld“ in der Haushaltswährung; Home
Assistant führt dafür Langzeitstatistiken, die Verlaufsdiagramme nutzen.

**Automatische Synchronisierung:** Home Assistant fragt alle 30 Sekunden
(einstellbar) einen leichten Änderungszähler ab. Nur wenn sich in wosmeigeld
etwas geändert hat – Buchung, Budget, Vertrag, Sparziel, Notiz –, holt es den
vollständigen Stand. Unabhängig davon wird alle 15 Minuten vollständig
aktualisiert und einmal am Tag, damit „fällig in 3 Tagen“ stimmt. Der
Änderungszähler berücksichtigt nur die freigegebenen Bereiche. Lesende Abrufe
laufen in wosmeigeld in Nur-Lese-Transaktionen und können nichts verändern.

Wird der Zugang widerrufen, läuft er ab oder verliert die Person den Zugriff,
markiert Home Assistant die Sensoren als „nicht verfügbar“ (kein veralteter
Kontostand als aktueller Wert) und bietet unter **Geräte & Dienste** „Neu
authentifizieren“ an. Mit einem neuen Zugang für denselben Haushalt und
dieselbe Person läuft alles sofort weiter.

## 5. Aktionen, Ereignisse und Automationen

| Aktion                     | Wirkung                                                                                                                                                                                                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wosmeigeld.refresh`       | sofort neu laden                                                                                                                                                                                                                                                        |
| `wosmeigeld.add_expense`   | Ausgabe (oder mit `income: true` Einnahme) erfassen: `amount`, `description`, optional `account` und `category` (Name oder ID), `date`, `note`. Ohne Konto wird das einzige Bargeld- bzw. Girokonto genommen; ohne Kategorie landet die Buchung in der **Review-Inbox** |
| `wosmeigeld.add_note`      | Notiz anlegen (Seite **Notizen** in wosmeigeld)                                                                                                                                                                                                                         |
| `wosmeigeld.get_options`   | Konten und Kategorien für Automationen abrufen                                                                                                                                                                                                                          |
| `wosmeigeld.ask_thea`      | Frage an Thea, Antwort als Rückgabewert                                                                                                                                                                                                                                 |
| `wosmeigeld.create_report` | Finanzbericht (Monat, Vormonat, Quartal, Jahr), ohne KI aus den Zahlen oder von Thea geschrieben; mit `notify: true` als Benachrichtigung in Home Assistant                                                                                                             |

`config_entry_id` ist nur nötig, wenn mehrere wosmeigeld-Verbindungen
eingerichtet sind. `add_expense` und `add_note` nehmen optional eine eigene
`request_id` an: Derselbe Wert legt nie doppelt an – nützlich, wenn ein NFC-Tag
oder Knopf versehentlich zweimal auslöst.

**Ereignisse:** `wosmeigeld_notification` erscheint einmal je neuem Hinweis
(Budget überschritten oder fast aufgebraucht, Zahlung fällig,
Liquiditätswarnung, Vertragshinweis, Dokumentfrist, Review-Inbox) mit `kind`,
`severity`, `title`, `message` und Link. `wosmeigeld_thea_answer` erscheint,
wenn eine Thea-Antwort fertig ist. Bereits bekannte Hinweise lösen nach einem
Neustart nicht erneut aus.

**Blueprints** (im ZIP enthalten, unter **Einstellungen → Automationen →
Blueprints**):

- _Budget überschritten_ – Benachrichtigung, sobald eine Kategorie drüber ist
- _Zahlung fällig_ – Erinnerung vor anstehenden Zahlungen
- _Prognose-Warnung_ – wenn die Liquiditätsvorschau kritisch wird
- _Wochenbericht_ – Bericht zu einer festen Zeit, optional von Thea
- _Schnelle Ausgabe_ – feste Ausgabe per Knopf, NFC-Tag oder Helfer erfassen

## 6. Thea in Home Assistant

- **Fragen:** `wosmeigeld.ask_thea` oder per Sprache über den Assist-Agenten
  `conversation.<präfix>_thea` („Wie viel Budget habe ich für Lebensmittel
  noch?“).
- **Berichte:** `wosmeigeld.create_report` mit `use_ai: true` lässt Thea einen
  ausführlichen Bericht schreiben (Überblick, Einnahmen/Ausgaben, Budgets,
  Verträge, Zahlungen, Sparziele, Vermögen, Prognose, Empfehlungen). Mit
  `use_ai: false` entsteht der Bericht ohne KI direkt aus den Zahlen – nur mit
  den Bereichen, die der Zugang freigibt.
- Fragen aus Home Assistant sind ganz normale Thea-Fragen der Person des
  Zugangs. Sie stehen in wosmeigeld im Chat „Home Assistant · <Datum>“.
  **Thea sieht dabei alles, was die Person sieht** – unabhängig von den
  übrigen Lesefreigaben.
- Es gelten die KI-Einstellungen des Haushalts (Einstellungen → KI). Ist dort
  ein Anbieter außerhalb des Heimnetzes eingestellt, braucht der Zugang
  zusätzlich **„Cloud-Anbieter erlauben“**. Home Assistant fragt
  unbeaufsichtigt; ohne diese Freigabe gehen Finanzdaten aus Automationen nie
  an einen Cloud-Dienst.
- Thea antwortet je nach Modell in Sekunden bis Minuten. Home Assistant wartet
  bis knapp fünf Minuten; das Ereignis `wosmeigeld_thea_answer` kommt in jedem
  Fall.

## 7. Dashboard-Vorlage

In wosmeigeld unter **Einstellungen → Home Assistant → Dashboard**:

1. Präfix angeben (Standard `wosmeigeld`), optional einen Zugang wählen –
   dann enthält die Vorlage nur dessen Bereiche.
2. „Nur Standardkarten“ funktioniert ohne Zusatz. „Mit ApexCharts“ ergänzt die
   Ansicht _Diagramme_ (Prognoseverlauf, Einnahmen/Ausgaben, Budgetausschöpfung,
   Ausgaben nach Budget) und braucht die Karte _ApexCharts Card_ aus dem
   Marketplace (HACS).
3. YAML kopieren oder herunterladen. In Home Assistant: **Einstellungen →
   Dashboards → Dashboard hinzufügen → Neu von Grund auf**, öffnen, **Stift →
   ⋮ → Raw-Konfigurationseditor**, Inhalt ersetzen, speichern.

Die Vorlage enthält deine Konten, Budgets, Sparziele und Schulden mit den
passenden Entitäten, Verlaufsdiagramme (Kontostand, Einnahmen/Ausgaben,
Nettovermögen) und Knöpfe für Monatsbericht, Thea-Bericht und
Synchronisieren. Kommen später Konten oder Budgets dazu, die Vorlage einfach
neu erzeugen. Eine allgemeine Vorlage ohne Haushaltsbezug liegt im ZIP unter
`dashboards/wosmeigeld.yaml`.

## 8. Ganzer Finanzplaner in der Seitenleiste

Statt eines Dashboards kann Home Assistant die ganze Weboberfläche als Panel
**„Finanzplaner“** in seiner Seitenleiste zeigen – angemeldet ohne
Passworteingabe.

**Was das bedeutet:** Wer in diesem Home Assistant Administrator ist, öffnet den
Finanzplaner mit deinem Konto und **allen Rechten deines Kontos** – nicht nur
mit den Bereichen des Zugangs, und auch in weiteren Haushalten, in denen du
Mitglied bist. Richte das nur in einem Home Assistant ein, das nur du
verwaltest.

**Einrichten:**

1. In wosmeigeld unter **Einstellungen → Home Assistant** einen Zugang mit
   **„Ganzer Finanzplaner in der Seitenleiste“** erstellen oder die Freigabe
   beim eigenen Zugang ergänzen („Berechtigungen bearbeiten“). Nur die Person,
   der der Zugang gehört, kann sie vergeben.
2. In Home Assistant **Einstellungen → Geräte & Dienste → wosmeigeld →
   Konfigurieren**: **„Ganzen Finanzplaner in der Seitenleiste zeigen“**
   einschalten und die **Adresse von wosmeigeld im Browser** eintragen – die
   Adresse, die dein Browser öffnet, z. B.
   `https://finanzplaner.example.ts.net:8444`. Sie ist oft nicht dieselbe wie
   die, über die Home Assistant wosmeigeld erreicht (Abschnitt 2).
3. Das Panel erscheint für Administratoren unter `/finanzplaner`. Belegt dort
   schon ein Dashboard die Adresse, bleibt das Panel weg (Hinweis im Log von
   Home Assistant). Es zeigt immer nur eine wosmeigeld-Verbindung.

**So läuft die Anmeldung:** Das Panel fragt Home Assistant nach einer
Anmeldeadresse. Home Assistant holt mit dem Zugangsschlüssel bei wosmeigeld
einen Einmal-Code (`POST /v1/home-assistant/login-link`) und öffnet
`<Browser-Adresse>/auth/v1/verify?…`. Supabase Auth prüft den Code und leitet
mit einer neuen Sitzung in die App zurück. Der Zugangsschlüssel kommt nie in den
Browser; der Code gilt nur einmal. Die App behält ihre Sitzung im eigenen
Speicher, deshalb holt das Panel höchstens alle 7 Tage einen neuen Code –
**„Neu anmelden“** oben rechts holt sofort einen. Klappt die automatische
Anmeldung nicht, zeigt das Panel einen Hinweis und die normale Anmeldeseite.

**Voraussetzungen auf dem Server:**

- `SUPABASE_SERVICE_ROLE_KEY` ist für die API gesetzt (`.env` oder
  Secret-Datei). Ohne ihn meldet die API `ha_login_unavailable`. Der Einmal-Code
  wird wie ein Link aus „Passwort vergessen“ gespeichert – ein noch offener
  Link zum Zurücksetzen des Passworts wird damit ungültig.
- Unter `<Browser-Adresse>/auth/v1/` antwortet Supabase Auth, z. B. weil der
  Reverse Proxy `/auth/v1/*` dorthin weiterleitet. Der Einmal-Link führt genau
  dorthin.
- Supabase Auth erlaubt die Browser-Adresse als Ziel nach der Anmeldung:
  Entweder hat sie denselben Hostnamen wie die Site-URL (`SITE_URL`), oder sie
  steht in der Liste der erlaubten Weiterleitungen (`ADDITIONAL_REDIRECT_URLS`
  bzw. `GOTRUE_URI_ALLOW_LIST`), z. B. `https://finanzplaner.example.ts.net:8444/**`.
  Sonst landet der Browser nach der Anmeldung auf der Site-URL.
- Der Browser darf die Seite in Home Assistant einbetten. Die mitgelieferte
  Caddy-Konfiguration verbietet das mit `X-Frame-Options "DENY"`. Für die
  Browser-Adresse diese Zeile im `header`-Block durch
  `Content-Security-Policy "frame-ancestors 'self' https://homeassistant.example:8123"`
  ersetzen – mit der Adresse von Home Assistant, wie sie im Browser steht.

## 9. Datenschutz

- Home Assistant bekommt nur zusammengefasste Zahlen und kurze Listen
  (höchstens 15 Einträge, z. B. die nächsten Zahlungen) – keine
  Buchungslisten, keine IBANs, keine Dokumente.
- Gesundheitsbelege im DMS und offene Vorschläge der Erkennung tauchen in
  Home Assistant gar nicht auf: keine Dokumentfristen daraus, keine Zähler,
  und auch der Änderungszähler verrät nicht, wann sich ihre Fristen ändern.
- Was Home Assistant als Sensor speichert, landet in dessen Verlauf. Wer das
  für einzelne Sensoren nicht möchte, schließt sie im `recorder:` aus.
- Die Integration protokolliert weder Schlüssel noch Fragen, Antworten,
  Notizen oder Buchungstexte. Die Diagnose-Datei schwärzt den Schlüssel und
  die Adressen.
- Mit dem Panel (Abschnitt 8) sieht Home Assistant keine zusätzlichen Daten:
  Die App läuft im Browser direkt gegen wosmeigeld, Home Assistant reicht nur
  den Einmal-Code weiter.
- Schreibende Aktionen landen mit Herkunft „Home Assistant“ im Audit-Log; die
  Buchung trägt den Vermerk „Erfasst über Home Assistant“.
- Zugangsschlüssel sind nicht Teil der Haushaltssicherung und stehen nicht im
  Daten-Explorer. Nach einer Wiederherstellung neue Zugänge anlegen.

## 10. Fehler finden

| Symptom                                       | Was prüfen?                                                                                                     |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Integration taucht nicht auf                  | Liegt `manifest.json` direkt in `custom_components/wosmeigeld`? Home Assistant neu gestartet?                   |
| „Nicht erreichbar“                            | Adresse aus Home Assistant heraus erreichbar (Abschnitt 2)? Firewall, Zertifikat, Port?                         |
| „Zugangsschlüssel ungültig“                   | Vollständig kopiert? Widerrufen oder abgelaufen? Richtiger Haushalt?                                            |
| Neu authentifizieren verlangt                 | Zugang widerrufen, abgelaufen, oder die Person ist kein aktives Mitglied mehr                                   |
| Sensor fehlt                                  | Bereich im Zugang freigegeben **und** in den Optionen der Integration gewählt?                                  |
| Aktion „nicht erlaubt“                        | Freigabe im Zugang, Option „Schreibaktionen erlauben“, Rolle owner/editor, HA-Administrator?                    |
| Thea „Cloud-Freigabe nötig“                   | Haushalt nutzt einen Cloud-Anbieter: Freigabe „Cloud-Anbieter erlauben“ ergänzen oder lokales Modell einstellen |
| Hinweis „Integration veraltet“                | Neues ZIP aus wosmeigeld laden, Ordner ersetzen, neu starten                                                    |
| Panel fehlt in der Seitenleiste               | Freigabe `ha.login` im Zugang, Option in Home Assistant, Administrator? `/finanzplaner` schon belegt (Log)?     |
| Panel: „Automatische Anmeldung nicht möglich“ | `SUPABASE_SERVICE_ROLE_KEY` gesetzt? Antwortet `<Browser-Adresse>/auth/v1/`?                                    |
| Panel landet auf einer anderen Seite          | Browser-Adresse in Supabase Auth als Weiterleitung erlaubt (`ADDITIONAL_REDIRECT_URLS`)?                        |
| Panel bleibt leer                             | Einbetten erlaubt (`frame-ancestors` statt `X-Frame-Options "DENY"`)?                                           |

## 11. Aktualisieren und entfernen

- **Update:** neues ZIP herunterladen, `custom_components/wosmeigeld`
  vollständig ersetzen (keine alten Dateien liegen lassen), Home Assistant neu
  starten. Zugänge und Einstellungen bleiben erhalten. Bringt wosmeigeld eine
  neuere Integration mit, meldet Home Assistant das unter **Reparaturen**.
- **Entfernen:** Integration in Home Assistant löschen und den Zugang in
  wosmeigeld widerrufen.

## 12. Betrieb

- Die Integration läuft im bestehenden Docker-Betrieb ohne weitere Dienste:
  das API-Image enthält das Installationspaket, Caddy leitet `/v1/*` bereits an
  die API. Neue Ports oder Container sind nicht nötig.
- Schema: zwei neue Tabellen (`ha_access_tokens`, `household_notes`), rein
  additiv; der Schemaabgleich (`scripts/schema_sync.py`, auch
  `--nur-erweitern`) legt sie an. Bestehende Tabellen bekommen keine Trigger.
- Last: der Änderungszähler zählt je Tabelle der freigegebenen Bereiche die
  Zeilen des Haushalts; bei einer Verbindung alle 30 Sekunden
  vernachlässigbar. Pro Zugang begrenzt die API auf 240 Anfragen pro Minute,
  30 Thea-Anfragen und 30 Anmelde-Codes pro Stunde; wer Schlüssel rät, wird
  nach 30 Fehlversuchen pro Minute gebremst.
- Das Panel (Abschnitt 8) braucht zusätzlich `SUPABASE_SERVICE_ROLE_KEY` für
  die API; alles andere läuft ohne.

## 13. Schnittstelle

Für eigene Skripte oder zur Diagnose. Zugangsschlüssel immer im Header
`Authorization: Bearer wmg_ha_…`, nie in der Adresse. Alle Pfade unter
`/v1/home-assistant`.

| Pfad                                             | Methode                  | Anmeldung | Zweck                                                   |
| ------------------------------------------------ | ------------------------ | --------- | ------------------------------------------------------- |
| `/setup`                                         | GET                      | App       | Rolle, Freigabekatalog, Versionen                       |
| `/tokens`, `/tokens/{id}`, `/tokens/{id}/revoke` | GET, POST, PATCH, DELETE | App       | Zugänge verwalten                                       |
| `/package`                                       | GET                      | App       | Installationspaket (ZIP)                                |
| `/dashboard`                                     | GET                      | App       | Dashboard-Vorlage (`prefix`, `token_id`, `charts`)      |
| `/status`                                        | GET                      | Zugang    | Verbindung, Haushalt, Freigaben, KI-Status              |
| `/changes?since=`                                | GET                      | Zugang    | Änderungszähler                                         |
| `/snapshot`                                      | GET                      | Zugang    | Sensoren und Hinweise (optional `category=` mehrfach)   |
| `/expenses`                                      | POST                     | Zugang    | Ausgabe/Einnahme erfassen (idempotent mit `request_id`) |
| `/notes`                                         | POST                     | Zugang    | Notiz erfassen                                          |
| `/options`                                       | GET                      | Zugang    | Konten und Kategorien für die Erfassung                 |
| `/thea/ask`, `/thea/report`, `/thea/runs/{id}`   | POST, POST, GET          | Zugang    | Thea-Fragen und Berichte                                |
| `/login-link`                                    | POST                     | Zugang    | Einmal-Code für das Panel (nur mit `ha.login`)          |

Die vollständigen Schemata stehen im OpenAPI-Dokument der API (`/docs`). Ein
Zugangsschlüssel öffnet keinen anderen Endpunkt der API. Einzige, ausdrücklich
freizugebende Ausnahme: Mit `ha.login` liefert `/login-link` einen Einmal-Code
(`token_hash`, `type`), mit dem sich ein Browser über Supabase Auth in der ganzen
App anmeldet – mit den Rechten der Person des Zugangs. Die Antwort enthält
weder einen fertigen Link noch die E-Mail-Adresse.
