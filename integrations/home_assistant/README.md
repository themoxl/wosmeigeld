# Home-Assistant-Integration (Entwicklung)

Dieser Ordner enthält die native Home-Assistant-Integration von wosmeigeld. Die
Anleitung für Nutzer (Zugang anlegen, installieren, einrichten) steht in der
Weboberfläche unter **Einstellungen → Home Assistant** und in der Doku des
Hauptprojekts. Hier geht es um Aufbau und Tests.

```text
custom_components/wosmeigeld/   die Integration (wird als ZIP ausgeliefert)
  frontend/wosmeigeld-panel.js  Seitenleisten-Panel (Custom Element, ohne Build)
blueprints/automation/wosmeigeld/  fertige Automationsvorlagen
dashboards/wosmeigeld.yaml      Dashboard-Vorlage für das Standard-Präfix
tests/                          Tests gegen einen echten Home-Assistant-Kern
```

## Aufbau

| Datei             | Aufgabe                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| `protocol.py`     | Prüft alle Antworten der Brücke ohne Home-Assistant-Abhängigkeit (Adressen, Schlüssel, Sensoren). |
| `client.py`       | Begrenzter HTTP-Client: keine Weiterleitungen, Größenlimit, nur bekannte Fehlercodes.             |
| `coordinator.py`  | Vollabruf (`/snapshot`), Änderungswächter (`/changes`), Hinweis-Ereignisse, Update-Hinweis.       |
| `config_flow.py`  | Einrichtung, neuer Zugang (Reauth), Adresse ändern (Reconfigure), Optionen.                       |
| `sensor.py` u. a. | Sensoren, Warn-Flags, Ereignis-Entität, Knopf, Thea als Assist-Agent.                             |
| `services.py`     | Aktionen `refresh`, `add_expense`, `add_note`, `get_options`, `ask_thea`, `create_report`.        |
| `thea.py`         | Gemeinsame Thea-Logik (Warten auf den Lauf, Ereignis `wosmeigeld_thea_answer`, Fehlertexte).      |
| `panel.py`        | Seitenleisten-Panel „Finanzplaner“ und Websocket-Befehl `wosmeigeld/login_url` (nur Admins).      |

Entitäts-IDs sind deterministisch: `<plattform>.<präfix>_<object_id>`, die
`object_id` liefert der Server. Deshalb passt das Dashboard ohne Anpassung.

Grundsätze: Polling schreibt nie und ruft nie Thea auf. Schreibaktionen brauchen
die Freigabe im Zugang **und** die Option „Schreibaktionen erlauben“ in Home
Assistant; Aufrufe durch Personen nur als Administrator. Zahlungen oder
Überweisungen gibt es nicht. Fragen, Antworten und Buchungstexte werden nie
geloggt.

## Seitenleisten-Panel

Mit der Freigabe „Ganzer Finanzplaner in der Seitenleiste“ (`ha.login`) und der
Option „Ganzen Finanzplaner in der Seitenleiste zeigen“ registriert die
Integration das Panel `/finanzplaner` (nur für Administratoren, höchstens eine
Verbindung). Beim Öffnen fragt das Panel per Websocket `wosmeigeld/login_url`;
Home Assistant holt mit seinem Zugangsschlüssel bei `POST /v1/home-assistant/login-link`
einen gehashten Einmal-Code und baut daraus
`<Browser-Adresse>/auth/v1/verify?token=…&type=…&redirect_to=<Browser-Adresse>/`.
Supabase Auth prüft den Code und leitet mit einer Sitzung zurück in die Web-App.
Der Zugangsschlüssel kommt nie in den Browser.

Jeder Einmal-Link ist eine neue Sitzung. Das Panel merkt sich deshalb je
Verbindung im `localStorage` von Home Assistant, wann dieser Browser zuletzt
einen Link geholt hat, und öffnet innerhalb von 7 Tagen einfach die App (deren
Sitzung im eigenen Speicher des Rahmens liegt). „Neu anmelden“ in der Kopfzeile
holt sofort einen frischen Link. Schlägt das fehl, erscheint ein Hinweis und die
normale Anmeldeseite.

## Tests

Home Assistant läuft nicht unter Windows; die Tests laufen daher unter Linux,
z. B. im Container:

```bash
docker run --rm -v "$PWD:/work" -w /work python:3.13-slim sh -c \
  "pip install -q -r requirements-test.txt && python -m pytest -q && ruff check . && ruff format --check ."
```

Die Tests nutzen `pytest-homeassistant-custom-component` (echter HA-Kern, in
`requirements-test.txt` festgelegt) und ausschließlich synthetische Daten. Das
Paket `home-assistant-frontend` gehört nicht dazu; `tests/conftest.py` meldet die
Komponente `frontend` deshalb als eingerichtet – das Panel braucht nur deren
Panel-Verzeichnis.
