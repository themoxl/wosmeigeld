# wosmeigeld

Haushalts- und Finanzplanung für Familien: Buchungen, Budgets, Verträge und
Fixkosten, Sparziele, Rücklagen, Vermögen und Schulden, Lebensmittelplanung
und Erstattungen — als eigenständige Desktop-Web-App, als native Mobile-App
(iOS/Android) und mit gemeinsamer Backend-Plattform.

Persönliches Projekt. Der Name ist Bairisch für die Frage, die die App
beantwortet: _Wo ist mein Geld?_

> **Hinweis zum Namensraum:** die Pakete heißen intern weiterhin
> `@finanzplaner/*`, die Docker-Images `finanzplaner-*`. Das ist der frühere
> Arbeitstitel und bewusst nicht umbenannt — ein Rename quer durch
> Workspace-Namen, Image-Namen und Importpfade wäre viel Risiko für nichts.

## Struktur

```text
apps/
  web/         Desktop-Web-App (Vite, React, TypeScript)
  mobile/      Expo / React Native, iOS + Android
services/
  api/         FastAPI BFF (Auth-Validierung, Fachlogik, CRUD, Jobsteuerung)
  worker/      Dramatiq-Worker (Import, KI-Kategorisierung, Dokumente, Exporte)
packages/
  contracts/       geteilte TypeScript-Typen, inkl. aus OpenAPI generierter Typen
  design-tokens/   Farben, Typografie, Abstände, Diagrammfarben
  test-fixtures/   ausschließlich anonymisierte Importdateien
supabase/      Migrationen (Schema + RLS), Seeds, lokale Supabase-Konfiguration
infra/         Caddy, Docker, Backup- und Monitoring-Konfiguration
scripts/       Entwicklungswerkzeuge (Start, Seed, Datenbankstatus)
```

Ein Monorepo, kein getrenntes Repo je App: Web, Mobile und API teilen sich mit
`packages/contracts` einen aus dem OpenAPI-Schema **generierten** Typvertrag.
Getrennt müsste man den versionieren und zwischen Repos synchron halten.

## Voraussetzungen

- Docker Desktop
- Node.js 20+ und pnpm (`corepack enable`)
- Python 3.12+ (nur für lokale Entwicklung außerhalb von Docker)
- [Supabase CLI](https://supabase.com/docs/guides/cli) für Auth/RLS/Storage
- Optional: ein Sprachmodell für die KI-Funktionen (Assistentin Thea,
  Kategorisierung, Dokumentauswertung) – lokal mit [LM Studio](https://lmstudio.ai/)
  oder [Ollama](https://ollama.com/) (NVIDIA-Karte, Apple Silicon oder nur CPU),
  über einen OpenAI-kompatiblen Dienst oder über Anthropic. Ohne KI bleibt die
  App vollständig benutzbar. Betriebsarten, Modellgrößen und Datenschutz:
  [`docs/KI-BETRIEB.md`](docs/KI-BETRIEB.md)

## Schnellstart

```bash
cp .env.example .env

cd supabase
supabase start
cd ..

docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

`.env` zeigt per Default auf das lokale Supabase (`host.docker.internal`) —
kein weiterer Konfigurationsschritt nötig. Das startet Web, API, Worker und
Redis mit einem Befehl. Anschließend:

- Web: http://localhost:5173
- API: http://localhost:8882 (Swagger unter `/docs`)
- API-Systemstatus: http://localhost:8882/v1/system/health
- Web-Statusseite: http://localhost:5173/status
- Supabase Studio: http://127.0.0.1:55323

Für die Mobile-App (separat, außerhalb von Docker):

```bash
cd apps/mobile
pnpm install
pnpm start
```

Alternative ohne Supabase (kein Login möglich, nur Health-/Statusseiten):
`docker compose --profile local-db up --build` nutzt eine schlanke lokale
Postgres-Instanz ohne `auth`-Schema.

## Entwicklung ohne Docker

Der kurze Weg — alle Dienste in einer Konsole, mit den nötigen Overrides und
Portprüfungen:

```powershell
python scripts/dev.py
```

Von Hand, jeweils in einem eigenen Terminal:

```powershell
# 0) Vorbedingungen: supabase start (Ordner supabase/) und - weil .env auf den
#    Docker-Servicenamen "redis" zeigt, der nativ nicht auflöst - ein
#    einzelner Redis-Container:
docker run -d --name finanzplaner-redis-dev -p 6379:6379 redis:7-alpine

# Overrides für den nativen Weg. Echte Umgebungsvariablen haben Vorrang vor
# der .env, die Datei selbst bleibt unverändert (sie ist auf Docker
# eingestellt). In JEDEM der folgenden Terminals setzen:
$env:REDIS_URL = "redis://127.0.0.1:6379/0"
$env:LM_STUDIO_BASE_URL = "http://127.0.0.1:1234/v1"

# 1) API
cd services/api; .venv\Scripts\python.exe run_dev.py

# 2) Worker (aus dem Repo-Root)
python scripts/dev.py --services worker

# 3) Web
pnpm --filter @finanzplaner/web dev
```

Drei Fallstricke, die dieser Weg bewusst umgeht:

- **API nur über `run_dev.py` starten**, nicht über `uvicorn app.main:app`.
  Sonst greift auf Windows die `WindowsSelectorEventLoopPolicy` zu spät (jede
  DB-Abfrage scheitert, `/v1/system/health` meldet `database: down`) und die
  `.env` im Repo-Wurzelverzeichnis wird nicht gefunden. Begründung im Detail
  in [`services/api/README.md`](services/api/README.md).
- **Redis fehlt nativ.** `.env` enthält `REDIS_URL=redis://redis:6379/0` — den
  Docker-Servicenamen. Ohne den Container oben und den Override melden Redis
  und Worker im Systemstatus `down`.
- **periodiq läuft nativ nicht.** Der periodische Scheduler ist SIGALRM-basiert
  (Unix-only, siehe Kommentar am `periodiq`-Service in `docker-compose.yml`);
  zeitgesteuerte Jobs gibt es nur im Container-Weg.

## Leistungsprofile

Die Hintergrundjobs laufen in getrennten Worker-Queues. Fuer Thea gibt es
immer reservierte Verarbeitungskapazitaet, auch waehrend eines langen
Imports oder einer OCR-Verarbeitung. In `.env` laesst sich `WORKER_PROFILE`
setzen:

| Profil                | Verarbeitungsslots | Aufteilung                                                    |
| --------------------- | -----------------: | ------------------------------------------------------------- |
| `sparsam`             |                  3 | 1 Thea, 2 gemeinsam fuer Finanzen/Dokumente/Wartung/Bankabruf |
| `balanced` (Standard) |                  6 | je 1 fuer Thea, Finanzen, Dokumente und Wartung, 2 Bankabruf  |
| `performance`         |                 11 | 2 Thea, 4 Finanzen, 2 Dokumente, 1 Wartung, 2 Bankabruf       |

Ein Slot verarbeitet einen Hintergrundauftrag. Das bedeutet nicht, dass
das angebundene KI-Modell ebenso viele Anfragen gleichzeitig berechnen kann.
Prozesse und Threads je Pool lassen sich separat einstellen (Vorlagen in
`.env.example`). Nach der Aenderung den Worker neu starten. Die API ist im
Container separat mit `API_WORKERS=1` (Standard) oder mehr Prozessen
konfigurierbar; in der Entwicklung bleibt der Reload-Modus bei einem.
Das maximale DB-Verbindungsbudget der API betraegt `API_WORKERS *
(DATABASE_POOL_SIZE + DATABASE_MAX_OVERFLOW)` (Standard: 15). Worker,
Supabase und Administration benoetigen weitere Verbindungen.

## Bankabruf (finanzblick oder FinTS)

Statt Kontoauszüge als Datei hochzuladen, kann der Server die Umsätze selbst
holen – täglich zur eingestellten Uhrzeit (Vorgabe 06:00) und auf Knopfdruck.
Eingerichtet wird in der Web-App unter **Einstellungen › Bankverbindungen**,
auf einem von zwei Wegen:

- **Über finanzblick (empfohlen, kostenlos).** finanzblick (Buhl) hält die
  Bankkonten selbst aktuell: Konten dort anlegen, PINs speichern und unter
  Profil › Einstellungen › Umsatzabfrage & Benachrichtigung die automatische
  Abfrage einschalten. wosmeigeld meldet sich mit E-Mail und Passwort des
  buhl:Kontos an und holt je Konto den CSV-Export, den finanzblick auch in der
  Weboberfläche anbietet. Das geht auch für Banken ohne FinTS, etwa
  Kreditkartenbanken. Die Zwei-Faktor-Anmeldung des buhl:Kontos muss dafür aus
  sein. Die Schnittstelle ist die der finanzblick-Weboberfläche und nicht
  öffentlich dokumentiert; ändert Buhl sie, meldet der Abruf einen Fehler, und
  bis zur Anpassung bleibt der Export von Hand.
- **Direkt per FinTS.** Für Banken mit FinTS-Zugang (Sparkassen, Volks- und
  Raiffeisenbanken u. a.), ohne Umweg über einen Dienst: Bankleitzahl,
  FinTS-Adresse, Anmeldename und PIN, Freigabe in der Banking-App (pushTAN,
  SecureGo plus). Voraussetzung ist eine **Produkt-ID der Deutschen
  Kreditwirtschaft** (kostenlose Registrierung, `FINTS_PRODUCT_ID` in der
  `.env`, nicht ins Repository). Etwa alle 90 bis 180 Tage verlangt die Bank
  eine erneute Freigabe; bei einem geplanten Abruf kommt dann eine
  Push-Nachricht.

Für beide Wege gilt:

- **Abgerufen wird, was zugeordnet ist.** Ein Bankkonto ist dabei, sobald es
  einem Konto der App zugeordnet ist und den Haken „abrufen“ hat. Der tägliche
  Abruf holt immer alle diese Konten. Im Importzentrum (und in der App) steht
  je Verbindung, welche das sind; mit den Haken dort lässt sich ein einzelner
  Abruf auf bestimmte Konten beschränken, etwa nur die Kreditkarte.
- **Nichts wird automatisch gebucht.** Jeder Abruf legt je Konto einen
  gewöhnlichen Import an, der unter Importe geprüft und übernommen wird –
  mit derselben Dubletten- und Umbuchungserkennung wie beim Datei-Import.
  Bringt ein Abruf nichts Neues, entsteht kein Import. Jeder Abruf holt einige
  Tage zurück; eine Zeile, die in der Prüfung schon als Dublette bestätigt
  wurde, erkennt er wieder und fragt nicht noch einmal.
- **Über finanzblick kommt nur, was finanzblick schon hat.** Die Karte im
  Importzentrum zeigt je Konto den „Stand bei finanzblick“; hat finanzblick
  ein Konto seit über einem Tag nicht bei der Bank aktualisiert, ist er als
  veraltet markiert und der Abruf sagt es dazu. Dann in der finanzblick-App
  aktualisieren oder dort die automatische Umsatzabfrage einschalten.
- **Passwort, PIN und Kontodaten** liegen nur verschlüsselt in der Datenbank
  (AES-GCM, Schlüssel aus `SUPABASE_JWT_SECRET`); die Oberfläche zeigt sie nie
  und von der IBAN nur die letzten vier Ziffern. Wer Zugriff auf Server und
  `.env` hat, kann sie entschlüsseln. Die App selbst kann nur lesen.
- **Wird ein Zugang abgelehnt** (falsches Passwort bzw. PIN), wird er
  gelöscht und die Verbindung angehalten, bis neue Zugangsdaten eingegeben
  sind. Es gibt keinen automatischen zweiten Versuch, der den Zugang sperren
  könnte.
- Bankverbindungen gehören nicht zur Datensicherung (die verschlüsselten
  Werte sind an das Servergeheimnis gebunden); nach einer Wiederherstellung
  werden sie neu eingerichtet.

## Qualitätsschranken

```bash
# JavaScript / TypeScript
pnpm --filter @finanzplaner/web run typecheck
pnpm --filter @finanzplaner/web run test
pnpm --filter @finanzplaner/web run lint
pnpm format:check

# Python (services/api und services/worker)
ruff check .
mypy .
pytest
```

`ruff format` wird in diesem Projekt **nicht** verwendet — die Formatierung
des Python-Codes ist handgesetzt, `ruff check` und `mypy` sind die Schranken.

Teil der API-Tests ist `scripts/repo_hygiene.py`: Es schlägt an, wenn etwas
eingecheckt wird, das nicht zu wosmeigeld gehört – Verweise auf
Planungsdokumente, fremde Projekte, Adressen aus einem echten Heimnetz oder
absolute Pfade eines Arbeitsrechners. Eigene, nicht öffentliche Suchbegriffe
kommen in `.repo-hygiene.local` (wird nicht eingecheckt).

## Versionen und Updates

Die Versionsnummer steht an genau einer Stelle: in `VERSION`. Ein Release
entsteht, wenn auf GitHub bewusst eine Version `vX.Y.Z` veröffentlicht wird –
dann laufen alle Prüfungen, und erst wenn sie grün sind, entstehen fertige
Images. Selbst betriebene Installationen können diese Images nutzen und sich
nachts selbst aktualisieren, mit Sicherung und Rückweg:
[infra/update/README.md](infra/update/README.md).

## Architektur in einem Absatz

React/Vite (Web), Expo/React Native (Mobile), FastAPI/Pydantic v2 (API),
PostgreSQL mit Row Level Security und Auth über Supabase, Dramatiq/Redis für
Hintergrundjobs, optionale KI über LM Studio, Ollama, einen OpenAI-kompatiblen
Dienst oder Anthropic (Claude), Docker
Compose mit Caddy als Reverse Proxy. Das gesamte Schema steht in
`supabase/migrations/0001_schema.sql` und wird dort direkt bearbeitet.

Dokumentenablage, virtuelle Akten und Haushaltswissen: [docs/DMS.md](docs/DMS.md).

Offene Zahlungen (Rechnungen, die noch zu bezahlen sind), auf Wunsch gespeist
aus Paperless-ngx und abgeglichen mit den Buchungen:
[docs/OFFENE-ZAHLUNGEN.md](docs/OFFENE-ZAHLUNGEN.md).

Home Assistant: native Integration mit Sensoren (Kontostände, Budgets,
Zahlungen, Sparziele, Prognose), Hinweis-Ereignissen, Blueprints, Thea als
Sprachassistentin, Dashboard-Vorlage, ausdrücklich freizugebenden
Schreibaktionen und auf Wunsch dem ganzen Finanzplaner als Panel in der
Seitenleiste mit automatischer Anmeldung – Einrichtung unter Einstellungen ›
Home Assistant, Anleitung in [docs/HOME-ASSISTANT.md](docs/HOME-ASSISTANT.md).

## Daten und externe Dienste

Finanz- und Gesundheitsdaten liegen in der selbst betriebenen Installation.
Ob Inhalte an andere Dienste gehen, hängt von den gewählten Funktionen und
Serveradressen ab:

- **Lokale oder OpenAI-kompatible KI:** Anfragen gehen an die eingetragene
  Serveradresse (LM Studio, Ollama, eigener Server). Zeigt sie auf einen Dienst
  außerhalb des Heimnetzes (etwa OpenAI, Mistral, OpenRouter, Groq), gehen die
  Inhalte des KI-Aufrufs dorthin; die Einstellungen weisen darauf hin, und ein
  neues solches Ziel muss der Owner ausdrücklich bestätigen.
- **Anthropic (Claude):** Bei Auswahl dieses Anbieters werden die für den
  jeweiligen KI-Aufruf benötigten Inhalte an Anthropic übertragen. Dazu können
  Buchungen, Vertragsdaten, Dokumenttexte – auch Gesundheitsdokumente – und
  Chatfragen gehören. Der Anbieter benötigt einen hinterlegten API-Schlüssel
  und die Bestätigung des Owners; es gibt keinen automatischen Wechsel
  zwischen lokalem Modell und Anthropic.
- **Home Assistant (optional):** Eine eingerichtete Home-Assistant-Integration
  erhält nur die Bereiche, die der jeweilige Zugang freigibt, und speichert sie
  in ihrem Verlauf. Thea-Fragen aus Home Assistant nutzen einen Cloud-Anbieter
  nur mit eigener Freigabe im Zugang ([docs/HOME-ASSISTANT.md](docs/HOME-ASSISTANT.md)).
- **Bankabruf:** Über finanzblick liegen die Kontodaten bei Buhl (Server in
  Deutschland), und der eigene Server meldet sich dort an; per FinTS
  verbindet er sich direkt mit der Bank, ohne Vermittlungsdienst (siehe
  Abschnitt „Bankabruf (finanzblick oder FinTS)“).
- **Paperless-ngx (optional):** Der eigene Server liest neue Dokumente aus der
  eingetragenen Paperless-Instanz und schreibt auf Wunsch Zahlstatus-Tags
  zurück. Der erkannte Text jedes neuen Dokuments geht zur Prüfung an den
  KI-Anbieter des Haushalts ([docs/OFFENE-ZAHLUNGEN.md](docs/OFFENE-ZAHLUNGEN.md)).
- **Mobile Push-Nachrichten:** Bei aktivierten Benachrichtigungen laufen
  Geräte-Token und Nachrichten über Expo. Einige Nachrichten enthalten
  Vertragsnamen. Beträge werden in den Push-Nachrichten nicht genannt.
- **Optionale Websuche:** Die KI-Kostenschätzung kann die Projektbeschreibung
  als Suchanfrage an die konfigurierte SearXNG-Instanz senden. Je nach deren
  Konfiguration wird die Anfrage an externe Suchmaschinen weitergegeben.
- **Optionales Monitoring:** OpenTelemetry sendet Laufzeitdaten nur bei
  konfiguriertem Collector an die angegebene Adresse.

Die vorhandene Maskierung einzelner Kontodaten ist keine vollständige
Anonymisierung: Namen, Adressen, Freitexte und manche Schreibweisen von
Kontodaten können erhalten bleiben. Entsprechend sollten nur Inhalte an
externe Dienste übermittelt werden, die dafür vorgesehen sind.

Zugangsdaten, Datenbankabzüge, Gesundheitsdokumente und Screenshots mit
Nutzerdaten gehören in private Ablagen. Die `.env.example` enthält ausschließlich
öffentliche Demo-Werte; für einen erreichbaren Betrieb sind eigene
Zugangsdaten erforderlich.

## Lizenz

[GNU Affero General Public License v3.0](LICENSE).

Nutzung, Änderung und Weitergabe sind erlaubt. Wer eine geänderte
Fassung weitergibt **oder sie anderen über ein Netzwerk zugänglich macht**,
muss den vollständigen Quelltext dieser Fassung unter derselben Lizenz
herausgeben. Der eigene Betrieb im Haushalt löst das nicht aus – dafür
braucht es keine Erlaubnis und keine Veröffentlichung.

Sicherheitslücken bitte nicht als Issue melden, sondern nach
[SECURITY.md](SECURITY.md).

## Haftungsausschluss

Dieses Projekt ist ein privates Werkzeug und **keine Finanz-, Steuer- oder
Rechtsberatung**.
