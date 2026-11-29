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

## PDF-Lesung fuer PKV und Beihilfe

`worker/health_documents/reading.py` prueft die Textebene pro Seite mit
PyMuPDF. Scans und grosse ungelesene Bildbereiche werden mit Tesseract als
TSV bei 300 dpi gelesen; unsichere Feldstellen werden bei 400 dpi erneut
gelesen. Gespeichert werden Abrechnungsfelder, Wortfundstellen und
Seitenqualitaet, kein medizinischer Volltext. Fundstellen liegen immer in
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
