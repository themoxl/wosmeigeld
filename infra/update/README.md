# infra/update – Updates aus Releases

Selbst betriebene Installationen (Heimserver, NAS) können fertige Images aus
den GitHub-Releases nutzen und sich auf Wunsch selbst aktualisieren. Updates
kommen **nur, wenn ein Release veröffentlicht wird** – ein Push allein ändert
nichts.

## Ablauf

1. **Release veröffentlichen.** `VERSION` anheben, committen, auf GitHub ein
   Release mit dem Tag `vX.Y.Z` veröffentlichen (Tag und `VERSION` müssen
   übereinstimmen).
2. **GitHub prüft und baut** (`.github/workflows/release.yml`): dieselben
   Prüfungen wie bei jedem Pull Request, danach vier Images in der GitHub
   Container Registry – `…-api`, `…-worker`, `…-web`, `…-updater`. Ist eine
   Prüfung rot, entsteht kein Image.
3. **Der Update-Dienst** (`updater` in `docker-compose.release.yml`) fragt alle
   paar Stunden nach dem neuesten Release. Entwürfe und Vorabversionen zählen
   nicht.
4. **Gibt es eine neue Version** und ist der Modus `automatisch`, startet er im
   Zeitfenster das Update. Es läuft in einem Einmal-Container des **neuen**
   Updater-Images, damit die neue Version ihr eigenes Schema und ihre eigene
   Logik mitbringt:
   1. Images holen – die laufende Version bleibt dabei ungestört.
   2. Schema prüfen (`scripts/schema_sync.py --nur-erweitern`). Automatisch
      läuft nur, was nichts löscht oder umbaut: neue Tabellen, Spalten,
      Indizes, Funktionen, Zugriffsregeln. Dazu kommen die Rechte, aber nur
      in eine Richtung: Was eine frisch aus dem Schema aufgebaute Datenbank
      nicht vergibt, wird entzogen (etwa Schreibrechte auf dem nur lesbaren
      Dokumentverlauf). Erweitert werden Rechte nie – eine sparsamer
      eingerichtete Installation bleibt sparsam. Rollen, die das Schema nicht
      kennt, bleiben unberührt. Vorher wird das Schema `public` samt Daten
      nach `update-daten/sicherungen/` gesichert.
   3. Stack-Dateien des Release übernehmen (`docker-compose.yml`,
      `infra/caddy/`, …; die vorigen liegen in `update-daten/stack-vorher/`).
   4. `WOSMEIGELD_VERSION` in der `.env` umstellen und neu starten. Container,
      die das Netz eines anderen mitbenutzen (`network_mode: service:caddy`,
      etwa Tailscale in `infra/local/`), werden danach neu angebunden –
      Compose zieht sie nicht von selbst nach, und die Installation wäre sonst
      über Tailscale nicht mehr erreichbar.
   5. Prüfen: alle Dienste laufen und sind gesund, die API meldet die neue
      Versionsnummer.
   6. Geht etwas schief: zurück auf die vorige Version, die vorigen
      Stack-Dateien und – falls das Schema geändert wurde – die Sicherung.
      Diese Version wird danach nicht noch einmal automatisch versucht.
5. **In den Einstellungen** (Bereich „System“) stehen Version, Update-Stand und
   Verlauf.

### Android-App

Die App wird nicht auf GitHub gebaut – ihr Signaturschlüssel bleibt auf dem
Rechner, der sie baut. Nach dem Veröffentlichen hängt
`apps/mobile/scripts/release-apk.ps1` sie als `finanzplaner-X.Y.Z.apk` an das
Release. Das Skript prüft vorher Paketname, Version und das
Signaturzertifikat (`certSha256` in `apps/mobile/keystore.properties`).

Der Update-Dienst merkt sich den Download-Link der APK aus dem Release. Die API
gibt ihn erst weiter, wenn der Server genau diese Version schon eingespielt
hat: Eine neuere App erwartet sonst Endpunkte, die der Server noch nicht hat.
Die Einstellungen im Web zeigen ihn dann unter „Android-App“. Eine APK mit
einem anderen Schlüssel lehnt Android als Update ab, auch wenn sie am Release
hängt.

### Wann ein Update auf dich wartet

Ändert eine neue Version bestehende Strukturen – eine Spalte entfällt, wird
umbenannt oder bekommt einen anderen Typ –, hält das Update an, **bevor**
irgendetwas geändert wird. Die Einstellungen zeigen dann „wartet auf
Entscheidung“. Nach einem Blick in die Release-Hinweise:

```sh
docker compose exec updater wosmeigeld-update jetzt --mit-umbau
```

Auch dann bricht der Abgleich ab, wenn er Daten löschen müsste
(`drop table`, `drop column`); das bleibt Handarbeit. Ein `delete` oder
`update` im Rumpf einer neuen Funktion zählt dabei nicht – der läuft erst
beim Aufruf, nicht beim Abgleich.

## Einrichtung

Voraussetzungen: Docker mit Compose v2 auf dem Gerät, eine Datenbank, die als
Container auf demselben Gerät läuft (für den Schemaabgleich per
`docker exec`), und ein Ordner für den Stack, z. B. `/pfad/zu/wosmeigeld`.

1. In diesen Ordner kommen `docker-compose.yml`, `infra/caddy/`,
   `infra/update/docker-compose.release.yml` und die `.env` (Vorlage:
   `.env.example`). Eigene Ergänzungen – etwa eine Compose-Ueberlagerung für
   Datenbank und Anmeldung – gehören nach `infra/local/`; dort fasst der Dienst
   nichts an.
2. In der `.env`:

   ```sh
   COMPOSE_FILE=docker-compose.yml:infra/update/docker-compose.release.yml
   # eigene Ueberlagerungen anhaengen, z. B.:
   # COMPOSE_FILE=docker-compose.yml:infra/update/docker-compose.release.yml:infra/local/docker-compose.db.yml
   WOSMEIGELD_IMAGES=ghcr.io/<konto>/wosmeigeld
   WOSMEIGELD_VERSION=0.2.0
   UPDATE_STACK_DIR=/pfad/zu/wosmeigeld
   UPDATE_REPO=<konto>/wosmeigeld
   UPDATE_MODUS=melden
   UPDATE_DB_CONTAINER=<name-des-datenbank-containers>
   ```

3. Starten – mit fertigen Images immer ohne Bauen:

   ```sh
   docker compose pull
   docker compose up -d --no-build
   ```

## Einstellungen

| Variable                      | Vorgabe          | Bedeutung                                                                                              |
| ----------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------ |
| `UPDATE_MODUS`                | `melden`         | `aus` – gar nicht nachsehen; `melden` – nur anzeigen; `automatisch` – im Zeitfenster selbst einspielen |
| `UPDATE_REPO`                 | –                | GitHub-Repo der Releases, `konto/name`. Leer = Dienst meldet „nicht eingerichtet“                      |
| `WOSMEIGELD_IMAGES`           | `ghcr.io/<repo>` | Anfang der Image-Namen; Compose und Dienst nutzen denselben Wert                                       |
| `WOSMEIGELD_VERSION`          | –                | laufende Version; setzt der Dienst selbst                                                              |
| `UPDATE_STACK_DIR`            | –                | absoluter Pfad des Stack-Ordners auf dem Gerät                                                         |
| `UPDATE_DB_CONTAINER`         | –                | Name des Postgres-Containers; ohne ihn wartet jedes Update auf dich                                    |
| `UPDATE_FENSTER`              | `03:00-05:00`    | Zeitfenster für `automatisch` (Ortszeit, `TZ`); leer = jederzeit                                       |
| `UPDATE_INTERVALL_STUNDEN`    | `6`              | Abstand der Nachfragen bei GitHub                                                                      |
| `UPDATE_GESUNDHEIT_FRIST`     | `300`            | Sekunden, die die neue Version zum Gesundwerden hat                                                    |
| `UPDATE_SICHERUNGEN_BEHALTEN` | `5`              | Anzahl aufbewahrter Sicherungen vor Schemaänderungen                                                   |
| `UPDATE_GITHUB_TOKEN`         | –                | optional, nur bei sehr vielen Nachfragen nötig (ohne Token: 60 Anfragen je Stunde)                     |

## Befehle

```sh
docker compose exec updater wosmeigeld-update status   # gespeicherter Stand
docker compose exec updater wosmeigeld-update pruefen  # jetzt nachsehen, nichts ändern
docker compose exec updater wosmeigeld-update jetzt    # neueste Version sofort einspielen
docker logs -f wosmeigeld-update-lauf                  # ein laufendes Update verfolgen
```

`jetzt` funktioniert auch im Modus `melden` und hebt die Sperre einer zuvor
gescheiterten Version auf.

## Sicherheit

- Der Dienst steuert Docker auf dem Gerät (`/var/run/docker.sock`). Wer ihn
  kontrolliert oder ihm ein Image unterschiebt, kontrolliert das Gerät – und
  damit die Finanzdaten darauf.
- Eingespielt wird nur, was im Release-Ablauf des eingetragenen Repos
  entstanden ist. Das GitHub-Konto, dem dieses Repo gehört, ist damit der
  wichtigste Schlüssel: Zwei-Faktor-Anmeldung einschalten, Schreibrechte
  sparsam vergeben.
- Wer das nicht möchte, lässt `UPDATE_MODUS=melden` und spielt Updates mit
  `jetzt` bewusst ein.
- Den Link zur Android-App übernimmt der Dienst nur, wenn GitHub die Datei
  unter den Downloads genau dieses Repos ausliefert.

## Grenzen

- Die Images entstehen derzeit nur für `linux/amd64`.
- Die Sicherung vor einer Schemaänderung ist unverschlüsselt und deckt das
  Schema `public` ab – sie ist für den Rückweg gedacht, nicht als Ersatz für
  die verschlüsselten Sicherungen aus `infra/backup/`.
- Was zwischen Update und Rückweg geschrieben wurde, geht beim Zurückspielen
  der Sicherung verloren. Deshalb laufen automatische Updates nachts.
