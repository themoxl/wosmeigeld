# infra/backup

Verschluesselte Postgres-Backups plus ein automatisierter Restoretest, der
tatsaechlich beweist, dass ein Backup wiederhergestellt werden kann - nicht
nur, dass die Datei existiert.

Einzige harte Host-Abhaengigkeit ist **Docker** (ohnehin Grundvoraussetzung
fuer dieses Repo). `pg_dump`/`pg_restore`/`psql` laufen immer ueber
`docker run postgres:15-alpine ...` (exakte Versionsgleichheit mit dem im
Repo gepinnten Server-Image), Verschluesselung ueber ein selbst gebautes
Alpine-Image mit [`age`](https://github.com/FiloSottile/age)
(`Dockerfile.age`). Kein `pg_dump`/`age`-Install auf dem Host noetig.

Fuer die optionale Sicherung und Pruefung des lokalen Dokumentenspeichers
wird zusaetzlich Python 3.10+ (nur Standardbibliothek) auf dem Backup-Host
benoetigt.

## Dateien

| Datei                       | Zweck                                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `backup.sh`                 | Erstellt ein verschluesseltes Backup (nur `public`-Schema, Daten only) + Manifest, wendet Aufbewahrungsrichtlinie an                  |
| `restore_test.sh`           | **Der automatisierte Beweis**: restauriert in eine isolierte Wegwerfdatenbank und verifiziert Tabelle fuer Tabelle gegen das Manifest |
| `restore.sh`                | Manueller Disaster-Recovery-Restore in eine echte Zieldatenbank (destruktiv, erfordert `--yes`)                                       |
| `lib.sh`                    | Gemeinsame Hilfsfunktionen (wird von den drei Skripten oben eingebunden)                                                              |
| `diff_manifests.py`         | Vergleicht zwei Manifeste Tabelle fuer Tabelle (laeuft in einem Wegwerf-Container, keine Python-Abhaengigkeit auf dem Host)           |
| `restoretest/auth_stub.sql` | Minimaler Ersatz fuer Supabases `auth`-Schema, nur fuer den isolierten Restoretest                                                    |
| `Dockerfile.age`            | Baut das `finanzplaner-age`-Image (age/age-keygen)                                                                                    |

## Warum nur das `public`-Schema?

Das Backup umfasst ausschliesslich die fachlichen Anwendungsdaten
(vollstaendig in `supabase/migrations/0001_schema.sql` definiert,
`--schema=public --data-only`). Supabases eigene interne Schemata (`auth`,
`storage`, `realtime`, `vault`, `supabase_functions`/`_migrations`) sind
Supabases eigener Betriebsbereich - fuer self-hosted Supabase gilt dafuer
Supabases eigene, unabhaengige Backup-Strategie. Ein Restore-Ziel muss daher
**vor** dem Einspielen bereits das aktuelle Schema haben (z. B. per
`supabase db reset` bzw. Anwenden von `0001_schema.sql` gegen eine leere
Datenbank) - das gilt fuer `restore.sh` (manuell) genauso wie fuer
`restore_test.sh` (baut das Schema automatisch inkl. `auth`-Stub selbst auf).

**Foerderprogramme:** Global mitgelieferte Seeds werden weiterhin nicht
verdoppelt. Eigene Foerderprogramme und ihre exakten Versionen (`household_id`
gesetzt) liegen jetzt in `household_funding.csv` mit JSONB-Datenspalte. Der
Restore setzt diese nach dem Hauptdump in einer Transaktion ein, ohne den
globalen Katalog zu veraendern. Im Manifest stehen zwei zusaetzliche
gefilterte Pruefsummen. Dynamisch ausserhalb der Seeds bezogene **globale**
Katalogstaende muessen gegebenenfalls gesondert gesichert werden. Alte
Archive ohne Sidecar behalten ihren eingeschraenkten Umfang.

## Dokumentenspeicher: Originale gehoeren in einen gesonderten Backup-Teil

Die Haushaltssicherung in der Web-App enthaelt Tabellen, nicht die Dateien
des DMS. Die Datenbank speichert Metadaten, Akten, Verknuepfungen, OCR und
Referenzen auf Originale. Sie ersetzt keine Dateisicherung.
Die optionale lokale semantische DMS-Suchindex-Tabelle (Embeddings) gehoert
nicht ins portable Haushaltssicherungs-ZIP und wird aus alten ZIPs nicht
zurueckgespielt; sie ist aus erhaltenen OCR-Texten neu aufbaubar. Der
administrative pg_dump sichert sie weiterhin als Teil des Datenbanksnapshots.

- **Portables Haushalts-DMS-ZIP:** Im DMS unter „Originale exportieren“
  herunterladen. `manifest.json` beschreibt Haushalt, exportierte Dokumente,
  Dateinamen, SHA-256/Speichergroessen, Versionen, Verknuepfungen und passende
  Akten. Die Archive werden in expliziten Abschnitten bis 200 Dateien/128 MiB
  angeboten; nie still Dateien auslassen. Das ZIP ist ein nicht
  verschluesseltes Lesearchiv. Offline pruefen:

  ```bash
  python3 infra/backup/dms_storage.py verify-portable --archive wosmeigeld-dms-2026-01-01-1.zip
  ```

  Fuer eine manuelle Wiederaufnahme Originale ueber den DMS-Upload erfassen;
  die archivierten IDs/Verknuepfungen sind Nachschlageinformationen. Kein
  automatischer Import in eine vorhandene Datenbank.

- **Lokaler Speicher im verschluesselten Instanz-Backup:** `backup.sh`
  optional mit `--household-documents-root PATH` aufrufen (oder
  `BACKUP_HOUSEHOLD_DOCUMENTS_ROOT` setzen). `PATH` ist die tatsaechliche lokale
  Ablage mit dem Unterverzeichnis `households/`, z.B. ein lesbarer Zugriff auf
  das Docker-Volume `household-documents-data`. Nur exakt in der Datenbank
  referenzierte Dateien werden gelesen, jede Groesse und SHA-256 geprueft.
  Fehlt eine einzige Datei oder weicht sie ab, scheitert der Backuplauf.
  `household_documents.zip` liegt anschliessend **innerhalb** des
  age-verschluesselten Archivs. Ohne diese Option meldet die Sicherung,
  dass die Originale nicht enthalten sind.
- **Restoretest:** Ist der Speicherteil enthalten, verifiziert
  `restore_test.sh` nach dem DB-Restore die exakten Originalreferenzen und
  SHA-256-Werte in der isolierten Testumgebung. Der Test benoetigt keine
  produktive Dateiablagerechte und extrahiert nichts in die Produktivablage.
- **Manueller Disaster-Recovery:** Bei einer Sicherung mit Originalen verlangt
  `restore.sh --dms-staging-dir PATH` ein bereits vorhandenes, leeres,
  separates Verzeichnis. Es prueft und schreibt die Dateien dorthin, nie
  direkt in die produktive Ablage. Erst nach erfolgreichem DB-/Datei-Abgleich
  den wiederhergestellten Dienst gezielt auf den geprueften Staging-Speicher
  umstellen. Der Restore gehoert in eine isolierte Umgebung.
- **Supabase-Speicher:** Das lokale Companion-Verfahren ist nicht fuer einen
  entfernten Supabase-Bucket bestimmt. Die Dateisicherung und der Restore der
  privaten Buckets bleiben Teil der eigenstaendigen Supabase-Betriebsstrategie.
  Gesundheitsbelege liegen seit Version 0.8.0 ebenfalls im DMS-Speicher und
  sind damit Teil dieser verschluesselten Instanzsicherung, so wie ihre
  Tabellen im Datenbankabzug. In einen portablen Export (ZIP im Web) geraten
  sie nie. Nur Altbelege anderer Installationen, die noch im frueheren
  Gesundheitsspeicher liegen, muessen weiterhin getrennt gesichert werden.

Fuer einen konsistenten Stand von Datenbank und Dateiablage Schreibzugriffe
und Worker waehrend der Sicherung pausieren. Der Manifestvergleich erkennt
abweichende Snapshots im Restoretest, ersetzt aber keinen transaktionalen
Speicher-Snapshot. Der lokale Companion und die Foerder-Sidecar-Logik sind
mit synthetischen Dateien bzw. statischen Pruefungen vorbereitet; ein echter
Ende-zu-Ende-Docker-/Datenbank-Restore ist im Zielbetrieb noch zu verifizieren.

## Schluesselverwaltung (age)

`age` ist asymmetrisch: `backup.sh` braucht nur den **oeffentlichen**
Recipient-Schluessel (`AGE_RECIPIENT`, Format `age1...`). Die private Identity
wird nur fuer `restore.sh`/`restore_test.sh` gebraucht und sollte offline /
getrennt vom Backup-Host aufbewahrt werden.

```bash
# Einmalig ein Schluesselpaar erzeugen (ueber das age-Image, kein
# Host-Install noetig):
docker build -t finanzplaner-age -f infra/backup/Dockerfile.age infra/backup
docker run --rm finanzplaner-age age-keygen > age-identity.txt
# Oeffentlichen Schluessel aus der Kommentarzeile "# public key: age1..." entnehmen.
```

`age-identity.txt` **niemals committen** (`.gitignore` schliesst
`age-identity*.txt`, `*.agekey` und `infra/backup/out/` bereits aus).

## Nutzung

```bash
# Backup erstellen:
DATABASE_URL=postgresql+psycopg://postgres:postgres@host.docker.internal:55322/postgres \
AGE_RECIPIENT=age1... \
./infra/backup/backup.sh
# -> infra/backup/out/finanzplaner_<timestamp>.tar.age

# Beweisen, dass es wiederhergestellt werden kann (isolierte Wegwerf-DB,
# ruehrt die Quelldatenbank nicht an):
AGE_IDENTITY_FILE=age-identity.txt ./infra/backup/restore_test.sh
# -> "RESTORE TEST PASSED" oder ein Tabellenbericht + Exitcode != 0

# Echten Disaster-Recovery-Restore einspielen (Zieldatenbank muss bereits
# das aktuelle Schema haben):
./infra/backup/restore.sh infra/backup/out/finanzplaner_<timestamp>.tar.age \
  --identity age-identity.txt \
  --target-url postgresql+psycopg://postgres:postgres@<ziel>:5432/postgres \
  --yes
```

Weitere Optionen: `backup.sh --out-dir DIR --retention N` (Standard: die
neuesten 14 Backups behalten), `restore_test.sh [<backup.tar.age>]` (ohne
Dateiargument: neuestes Backup in `BACKUP_OUT_DIR`). Fuer das
`local-db`-Compose-Profil (Postgres per Containername statt
`host.docker.internal` erreichbar) zusaetzlich `BACKUP_DOCKER_NETWORK=<compose-netzwerk>` setzen.

## Was der Restoretest tatsaechlich prueft

1. Entschluesselt das Backup in ein temporaeres Verzeichnis.
2. Startet eine **voellig isolierte** Wegwerf-Postgres-Instanz (zufaelliger
   Containername/Port).
3. Wendet `restoretest/auth_stub.sql` (die vier `auth.*`-Objekte, die
   `0001_schema.sql` tatsaechlich referenziert) und danach das **echte,
   aktuelle** `supabase/migrations/0001_schema.sql` an.
4. Spielt die Backup-Daten ein (`pg_restore --data-only --disable-triggers`).
5. Erzeugt ein Manifest der wiederhergestellten Datenbank (Zeilenzahl +
   ordnungsunabhaengige Pruefsumme je Tabelle) und vergleicht es Tabelle fuer
   Tabelle gegen das im Backup mitgelieferte Manifest.
6. Raeumt die Wegwerf-Instanz **immer** auf (auch bei Fehlern/Abbruch, per
   `trap`).

Eine fehlende/zusaetzliche Tabelle oder eine abweichende Zeilenzahl/Pruefsumme
lassen den Test mit einem klaren Tabellenbericht und Exitcode != 0
fehlschlagen - das ist kein Existenz-Check der Backup-Datei, sondern ein
echter Wiederherstellungsbeweis. Waehrend der Implementierung real gegen eine
isolierte Testdatenbank verifiziert: ein sauberer Durchlauf mit
uebereinstimmenden Daten meldet `RESTORE TEST PASSED`; ein absichtlich
inkonsistenter Zustand (bei der Verifikation live durch eine gleichzeitige
Aenderung der Quelldaten provoziert) wurde korrekt mit einem
Tabelle-fuer-Tabelle-Fehlerbericht und Exitcode 1 abgelehnt - der Vergleich
ist kein Rubberstamp.

Wird `0001_schema.sql` um eine neue `auth.*`-Abhaengigkeit erweitert (z. B.
`auth.jwt()`), schlaegt der Restoretest beim Anwenden des Schemas mit einer
klaren Postgres-Fehlermeldung fehl, bis `restoretest/auth_stub.sql`
entsprechend erweitert wird - das ist beabsichtigt, kein Bug.

## Planung (Scheduling)

Wird bewusst **nicht** ins Repo eingebaut (das ist Aufgabe des Betreibers) -
Beispiele:

**Privat/Home-Server (cron):**

```cron
0 3 * * * cd /opt/finanzplaner && AGE_RECIPIENT=age1... ./infra/backup/backup.sh >> /var/log/finanzplaner-backup.log 2>&1
0 4 * * 0 cd /opt/finanzplaner && AGE_IDENTITY_FILE=/etc/finanzplaner/age-identity.txt ./infra/backup/restore_test.sh >> /var/log/finanzplaner-restoretest.log 2>&1
```

(Restoretest woechentlich statt taeglich - er ist schwerer als das reine
Backup und muss nicht denselben Takt haben.)

**Produktiv/SaaS (systemd):**

```ini
# /etc/systemd/system/finanzplaner-backup.service
[Service]
Type=oneshot
Environment=AGE_RECIPIENT=age1...
WorkingDirectory=/opt/finanzplaner
ExecStart=/opt/finanzplaner/infra/backup/backup.sh
```

```ini
# /etc/systemd/system/finanzplaner-backup.timer
[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true
[Install]
WantedBy=timers.target
```

stdout/stderr landen automatisch in journald; auf einen Exitcode != 0
alarmieren (z. B. `OnFailure=` auf ein Alerting-Unit).

**Windows (Privat, sekundaer Fallback):** `schtasks /create` ruft das Skript
ueber Git Bash auf; primaeres Zielsystem fuer Produktivbetrieb ist Linux.

## Manuell in der echten Zielumgebung zu verifizieren

- Tatsaechliche Backup-Groesse/-Dauer gegen eine produktionsgrosse Datenbank
  (hier nur gegen eine kleine Testdatenbank verifiziert).
- Erreichbarkeit von `DATABASE_URL` von dem Host aus, der `backup.sh`
  tatsaechlich per Cron/systemd ausfuehrt (Netzwerk-/Firewall-Konfiguration).
- Sichere Aufbewahrung der privaten age-Identity ausserhalb des
  Backup-Hosts (organisatorische Massnahme, nicht Teil dieses Skripts).
