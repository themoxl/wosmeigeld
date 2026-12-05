# Home-Assistant-Integration (Entwicklung)

Dieser Ordner enthält die native Home-Assistant-Integration von wosmeigeld. Die
Anleitung für Nutzer (Zugang anlegen, installieren, einrichten) steht in der
Weboberfläche unter **Einstellungen → Home Assistant** und in der Doku des
Hauptprojekts. Hier geht es um Aufbau und Tests.

```text
custom_components/wosmeigeld/   die Integration (wird als ZIP ausgeliefert)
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

Entitäts-IDs sind deterministisch: `<plattform>.<präfix>_<object_id>`, die
`object_id` liefert der Server. Deshalb passt das Dashboard ohne Anpassung.

Grundsätze: Polling schreibt nie und ruft nie Thea auf. Schreibaktionen brauchen
die Freigabe im Zugang **und** die Option „Schreibaktionen erlauben“ in Home
Assistant; Aufrufe durch Personen nur als Administrator. Zahlungen oder
Überweisungen gibt es nicht. Fragen, Antworten und Buchungstexte werden nie
geloggt.

## Tests

Home Assistant läuft nicht unter Windows; die Tests laufen daher unter Linux,
z. B. im Container:

```bash
docker run --rm -v "$PWD:/work" -w /work python:3.13-slim sh -c \
  "pip install -q -r requirements-test.txt && python -m pytest -q && ruff check . && ruff format --check ."
```

Die Tests nutzen `pytest-homeassistant-custom-component` (echter HA-Kern, in
`requirements-test.txt` festgelegt) und ausschließlich synthetische Daten.
