# services/worker

Dramatiq-Worker mit Redis-Broker. Uebernimmt Import- und Analysejobs sowie
KI-Klassifikationsjobs.

## Lokale Entwicklung ohne Docker

```bash
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements-dev.txt
cd ../..
python scripts/dev.py --services worker
```

Erwartet einen erreichbaren Redis unter `REDIS_URL` (siehe `.env`).

## Queue-Pools und Leistungsprofile

Der Startweg im Container und in `scripts/dev.py` ist `python -m worker.launcher`.
Der Launcher startet separate Dramatiq-Prozessgruppen, filtert jede auf ihre
Queues und stoppt sie gemeinsam. Dadurch bleibt Verarbeitungskapazitaet fuer
Thea reserviert, wenn die anderen Pools mit langen Hintergrundjobs ausgelastet
sind.

| `WORKER_PROFILE`      | Thea | Finanzen                        | Dokumente | Wartung   |
| --------------------- | ---- | ------------------------------- | --------- | --------- |
| `sparsam`             | 1x1  | gemeinsam 1 Prozess x 2 Threads | gemeinsam | gemeinsam |
| `balanced` (Standard) | 1x1  | 1x1                             | 1x1       | 1x1       |
| `performance`         | 1x2  | 2x2                             | 2x1       | 1x1       |

Die Werte bedeuten jeweils Prozesse x Threads. Die Alt-Queue `default`
wird ebenfalls verarbeitet, im Finanz- bzw. gemeinsamen Hintergrund-Pool.
In `.env.example` sind die optionalen `WORKER_*_PROCESSES`- und
`WORKER_*_THREADS`-Variablen fuer jeden Pool dokumentiert. Aenderungen
erfordern einen Neustart des Worker-Dienstes. Mehr Slots brauchen mehr RAM
und DB-Verbindungen; KI-Parallelitaet haengt weiterhin auch vom Modellserver
ab. Ein Startplan laesst sich ohne Redis-Kontakt mit `python -m worker.launcher
--dry-run` anzeigen (im Worker-Umfeld).

## Tests, Lint, Typpruefung

```bash
pytest
ruff check .
mypy worker
```

## Heartbeat

`worker/heartbeat.py` schreibt alle `WORKER_HEARTBEAT_INTERVAL_SECONDS`
Sekunden einen Zeitstempel unter dem Redis-Key `worker:heartbeat`.
`services/api` liest diesen Key fuer `GET /v1/system/health`, damit die
Statusseite erkennt, ob ein Worker-Prozess laeuft.

## Gesundheitsbelege im DMS erkennen

Nach dem Lesen eines DMS-Dokuments entscheidet
`worker/household_documents/health_detection.py` (reine Funktion, ohne
Modell), ob es ein Gesundheitsbeleg ist und zu welcher versicherten Person er
gehoert. `health_bridge.py` ordnet sichere Treffer in derselben Transaktion zu
(Erstattungsbeleg anlegen, PKV-Auslese einreihen) und legt den Rest als
Vorschlag ab. Fuer Gesundheitsbelege entfaellt der Aufruf des
Vertragsfeld-Modells. Der periodische Actor `detect_health_documents`
(Queue `maintenance`, alle fuenf Minuten) prueft aeltere Dokumente mit
`health_detection is null` aus dem gespeicherten Seitentext nach und weckt
danach die KI-Warteschlange. Entscheidungen des Nutzers (abgelehnt, aus
Erstattungen entfernt) werden nie ueberschrieben. Dokumente, die von Hand in
eine Quellakte fuer Erstattungen gelegt wurden, prueft derselbe Actor genau
einmal nach: mit eindeutiger Person werden sie uebernommen, sonst entsteht
ein Vorschlag; Vertragsbriefe bleiben allgemein.

## KI-Ablage

Der periodische Actor `enqueue_document_filing` (Queue `maintenance`, alle
fuenf Minuten) stellt den KI-Task `document_filing` ein, wenn Anfragen offen
sind oder die eingeschaltete Ablage passende Dokumente hat. Nach
Fehlschlaegen wartet er zunehmend laenger. `worker/ai/document_filing.py`
arbeitet die Dokumente einzeln ab: Kontext und Duplikatpruefung in einer
Lesetransaktion, der Modellaufruf ohne offene Transaktion, das Anwenden in
einer eigenen Transaktion (`app/services/household_document_organize.py`).
Angefragte Dokumente kommen zuerst; offene Gesundheitsvorschlaege, laufende
Auslesen und zurueckgenommene Dokumente werden uebersprungen. Abbrechen wirkt
zwischen zwei Dokumenten, und wartet ein anderer KI-Task, gibt der Lauf ab.

## Altbestand aus Erstattungen umziehen

Der Actor `migrate_reimbursement_documents` (Queue `maintenance`, alle 15
Minuten, also bald nach jedem Start) zieht Erstattungsbelege mit eigener
Datei ins DMS und macht aus den frueheren Erstattungsordnern Akten mit
derselben ID (`worker/household_documents/legacy_migration.py`). Er ist
idempotent, arbeitet eine Transaktion pro Eintrag und laesst die Altdateien
liegen. Ohne Altbestand stellt er nur zwei leere Abfragen.

## PDF-Lesung fuer PKV und Beihilfe

`worker/health_documents/reading.py` prueft die Textebene pro Seite mit
PyMuPDF. Scans und grosse ungelesene Bildbereiche werden mit Tesseract als
TSV bei 300 dpi gelesen; unsichere Feldstellen werden bei 400 dpi erneut
gelesen. Gespeichert werden Abrechnungsfelder, Wortfundstellen und
Seitenqualitaet. Die Datei selbst und ihr Seitentext liegen im Haushalts-DMS
(`household_document_pages`), geschuetzt pro versicherter Person: lesen nur
mit Gesundheitsfreigabe, auch fuer Thea und die KI-Ablage; nie fuer globale
Suche, Export oder Home Assistant (docs/DMS.md, Abschnitt Gesundheitsbelege). Fundstellen liegen immer in
Anteilen der ungedrehten PDF-CropBox; der Viewer bildet die Seitendrehung ab.

Tesseract braucht die Sprachdaten `deu` und/oder `eng`. Der Container installiert
beide; unter Windows wird auch `C:/Program Files/Tesseract-OCR/tesseract.exe`
erkannt. Fehlende OCR wird als Pruefgrund angezeigt. Die optionale Bildlesung
verwendet ausschliesslich ein bereits ausgewaehltes lokales Modell mit
Bildfaehigkeit ueber den KI-Kern. Ihre Ergebnisse verlangen immer Handpruefung.
Der Aufruf zur Bildabschrift erhaelt keine erwarteten Feldwerte.

Der gemeinsame synthetische Vergleichsbestand liegt in
`scripts/benchmark_pkv_pdf.py`. Aus dem Repo-Root:

```powershell
./services/worker/.venv/Scripts/python.exe scripts/benchmark_pkv_pdf.py
```

Verglichen werden alter und neuer PKV-Leser. Der JSON-Bericht wird unter
`dogfood-output/pkv-pdf-benchmark.json` abgelegt. Die sechs Varianten pruefen
Digital-PDF, Scan, Mischdokument, Scan mit digitaler Fusszeile, niedrigen
Kontrast und Drehung. Das ist ein Regressionstest ohne Modellaufruf und keine
Erkennungsquote fuer echte Unterlagen.
