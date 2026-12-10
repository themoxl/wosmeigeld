import asyncio
import logging
import sys

import dramatiq
from periodiq import cron

from worker.ai.orchestrator import process_classification_run
from worker.ai.task_orchestrator import drain_queue, recover_queues
from worker.bank.runner import enqueue_due_fetches, fail_stale_bank_runs, run_bank_job
from worker.broker import setup_broker
from worker.contracts.orchestrator import run_reconcile, run_reconcile_all
from worker.health_documents.chain import (
    household_of_bank_run,
    run_reimbursement_chain,
    run_reimbursement_chain_all,
)
from worker.household_documents.orchestrator import (
    detect_health_backlog,
    enqueue_document_filing_due,
    migrate_reimbursement_legacy,
    process_document,
    recover_documents,
)
from worker.imports.orchestrator import process_import_run
from worker.imports.processor import fail_stale_import_runs
from worker.insurance.scan import run_insurance_scan_all
from worker.job_context import job_id_var
from worker.notifications.contract_alerts import check_contract_alerts
from worker.notifications.due_recurring import check_due_recurring
from worker.notifications.forecast_alerts import check_forecast_alerts
from worker.notifications.insurance_alerts import check_insurance_alerts
from worker.notifications.open_payment_alerts import check_open_payment_alerts
from worker.paperless.payments import (
    run_open_payment_reconcile,
    run_open_payment_reconcile_all,
)
from worker.paperless.sync import households_due as paperless_households_due
from worker.paperless.sync import sync_household as sync_paperless_household
from worker.tracing import job_span

if sys.platform == "win32":
    # psycopg (async) kann nicht mit Windows' Default-ProactorEventLoop
    # arbeiten (siehe services/api/app/main.py fuer dieselbe Begruendung).
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

# Muss vor den @dramatiq.actor-Dekoratoren stehen: Dramatiq bindet jeden Actor
# beim Dekorieren fest an den dann aktiven Broker. Die Prozess-Entrypoints
# (`dramatiq worker.actors`, `periodiq -v worker.actors`, siehe Dockerfile und
# docker-compose.yml) importieren genau dieses Modul als Broker-Modul und
# erwarten danach einen konfigurierten Broker; der API-Prozess kommt ueber
# app/api/v1/routes/{imports,ai}.py hierher, um Nachrichten einzureihen.
# setup_broker() ueberschreibt dabei ausdruecklich keinen bereits gesetzten
# Broker - ein Import dieses Moduls erzwingt also nie eine Redis-Konfiguration
# (siehe worker/broker.py und services/api/tests/conftest.py).
broker = setup_broker()

logger = logging.getLogger(__name__)


@dramatiq.actor(max_retries=3)
def ping(message: str = "pong") -> None:
    """Referenzactor fuer den Grund-Stack (Broker, Worker, Logging)."""
    logger.info("ping actor called: %s", message)


@dramatiq.actor(queue_name="finance", max_retries=0, time_limit=5 * 60 * 1000)
def process_import(import_run_id: str, filename: str, file_content_b64: str) -> None:
    """Verarbeitet einen Importlauf: Format erkennen, parsen,
    Dublettenerkennung, Staging-Zeilen schreiben. Kein automatischer Retry -
    ein fehlgeschlagener Import bekommt einen Fehlerstatus, den der Nutzer
    sieht, statt stillschweigend erneut (evtl. mit denselben Fehlern) zu
    laufen."""
    token = job_id_var.set(import_run_id)
    try:
        with job_span("process_import", import_run_id=import_run_id, filename=filename):
            asyncio.run(process_import_run(import_run_id, filename, file_content_b64))
    finally:
        job_id_var.reset(token)


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=5 * 60 * 1000,
    periodic=cron("*/5 * * * *"),
)
def recover_stale_import_runs() -> None:
    """Alle 5 Minuten: Importlaeufe ohne Lebenszeichen beenden.

    Gegenstueck zu recover_ai_task_queues, aus demselben Grund: bricht der
    Worker mitten in der Verarbeitung weg, bleibt der Lauf auf 'analysing'
    stehen (bzw. auf 'pending', wenn ihn nie jemand abgeholt hat). Der Nutzer
    sieht dann einen Fortschritt, der nie endet, und kommt an die Datei nur
    ueber einen zweiten Upload heran - loeschen sperrt die API bei laufenden
    Status. Erst ein Fehlerstatus macht den Lauf wieder loeschbar und
    wiederholbar.

    max_retries=0 wie bei recover_ai_task_queues: der Lauf ist idempotent und
    kommt in fuenf Minuten ohnehin wieder."""
    failed = asyncio.run(fail_stale_import_runs())
    if failed:
        logger.warning("Importlaeufe ohne Lebenszeichen beendet: %s", len(failed))


@dramatiq.actor(queue_name="finance", max_retries=0, time_limit=6 * 60 * 60 * 1000)
def process_classification_batch(run_id: str) -> None:
    """Verarbeitet einen Batch-Klassifikationslauf (siehe worker/ai/processor.py).
    max_retries=0: dieselbe Begruendung wie process_import - ein fehlgeschlagener
    Lauf soll sichtbar als 'failed' enden statt teilweise bereits geschriebene
    Klassifikationen (llm_calls/classification_decisions/processed_count) blind
    erneut zu verarbeiten. Der Lauf umfasst bewusst alle offenen Buchungen und
    hat deshalb kein kuenstliches Zeilen- oder Monatslimit. Das grosszuegige
    Zeitlimit bleibt eine letzte Sicherung gegen einen dauerhaft blockierten
    Worker; Fortschritt und Abbruchwunsch werden je Buchung persistiert."""
    asyncio.run(process_classification_run(run_id))


@dramatiq.actor(
    queue_name="finance", actor_name="drain_background_ai_task_queue",
    max_retries=0, time_limit=6 * 60 * 60 * 1000,
)
def drain_ai_task_queue(household_id: str) -> None:
    """Verarbeitet die KI-Hintergrundauftraege eines Haushalts in DB-Reihenfolge."""
    token = job_id_var.set(f"ai-queue:{household_id}")
    try:
        with job_span("drain_ai_task_queue", household_id=household_id):
            asyncio.run(drain_queue(household_id, lane="background"))
    finally:
        job_id_var.reset(token)


@dramatiq.actor(queue_name="interactive", max_retries=0, time_limit=6 * 60 * 60 * 1000)
def drain_interactive_ai_task_queue(household_id: str) -> None:
    """Verarbeitet Thea-Anfragen unabhaengig von KI-Hintergrundauftraegen."""
    token = job_id_var.set(f"ai-interactive-queue:{household_id}")
    try:
        with job_span("drain_interactive_ai_task_queue", household_id=household_id):
            asyncio.run(drain_queue(household_id, lane="interactive"))
    finally:
        job_id_var.reset(token)


def _wake_ai_queues(household_id: str) -> None:
    drain_interactive_ai_task_queue.send(household_id)
    drain_ai_task_queue.send(household_id)


@dramatiq.actor(
    queue_name="default", actor_name="drain_ai_task_queue", max_retries=3,
    time_limit=5 * 60 * 1000,
)
def drain_legacy_ai_task_queue(household_id: str) -> None:
    """Kompatibilitaet fuer vor der Queue-Aufteilung eingereihte Nachrichten.

    Der alte Actor-Name konnte sowohl einen Thea- als auch einen
    Hintergrundauftrag meinen. Die persistente Datenbank entscheidet weiterhin,
    welche Auftraege wirklich zu bearbeiten sind; wir wecken beide Queues.
    """
    _wake_ai_queues(household_id)


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=5 * 60 * 1000,
    periodic=cron("* * * * *"),
)
def recover_ai_task_queues() -> None:
    """Weckt verlorene Queues und beendet Tasks mit veraltetem Heartbeat."""
    for household_id, lane in asyncio.run(recover_queues()):
        actor = drain_interactive_ai_task_queue if lane == "interactive" else drain_ai_task_queue
        actor.send(str(household_id))


@dramatiq.actor(queue_name="documents", max_retries=0, time_limit=2 * 60 * 60 * 1000)
def process_household_document(document_id: str) -> None:
    """Liest ein Haushaltsdokument (Textebene, OCR, ggf. Bildlesung), erkennt
    den Typ und liest bei Vertrag, Preisanpassung und Police die Vertragsfelder
    mit Fundstellen aus (siehe worker/household_documents/processor.py).

    Eigener Actor statt der KI-Warteschlange: das Lesen ist keine KI-Aufgabe
    und muss auch ohne KI laufen - ohne Modell endet ein Dokument als 'ready'
    mit Text und leeren Feldern. max_retries=0 wie process_import: ein Fehlschlag
    steht sichtbar als 'failed' am Dokument und laesst sich dort neu anstossen.
    Zwei Stunden reichen fuer ein mehrhundertseitiges Bedingungswerk mit OCR;
    recover_household_documents beendet, was darueber haengen bleibt."""
    token = job_id_var.set(f"household-document:{document_id}")
    try:
        with job_span("process_household_document", document_id=document_id):
            asyncio.run(process_document(document_id))
    finally:
        job_id_var.reset(token)


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=5 * 60 * 1000,
    periodic=cron("*/5 * * * *"),
)
def recover_household_documents() -> None:
    """Alle 5 Minuten: haengende Dokumentverarbeitungen beenden, Dokumente mit
    verlorener Nachricht (Redis beim Hochladen nicht erreichbar) neu einreihen
    und die Dateien geloeschter Dokumente aus der Ablage raeumen - auch
    solcher, die ueber eine Kaskade verschwunden sind (Haushalt geloescht,
    Explorer geleert, Sicherung eingespielt). Idempotent; max_retries=0 wie
    recover_ai_task_queues, der naechste Lauf kommt ohnehin."""
    for document_id in asyncio.run(recover_documents()):
        process_household_document.send(str(document_id))


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=5 * 60 * 1000,
    periodic=cron("*/5 * * * *"),
)
def detect_health_documents() -> None:
    """Alle 5 Minuten: gelesene DMS-Dokumente ohne Ergebnis der
    Gesundheitserkennung pruefen - etwa Dokumente, die vor dem Update auf das
    gemeinsame DMS hochgeladen wurden (siehe
    worker/household_documents/health_bridge.py). Nur Datenbankarbeit aus dem
    gespeicherten Seitentext, keine neue Texterkennung. Wurde dabei eine
    PKV-Auslese eingereiht, wird die KI-Warteschlange des Haushalts geweckt."""
    for household_id in asyncio.run(detect_health_backlog()):
        drain_ai_task_queue.send(str(household_id))


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=5 * 60 * 1000,
    periodic=cron("*/5 * * * *"),
)
def enqueue_document_filing() -> None:
    """Alle 5 Minuten: KI-Ablage einreihen, wenn Anfragen offen sind oder die
    eingeschaltete Ablage Dokumente im Umfang hat - nicht bei ausgeschalteter
    KI, nicht neben einem offenen Ablage-Task und nach Fehlschlaegen mit
    wachsender Wartezeit (siehe worker/ai/document_filing.py). Nach einem
    Abbruch zaehlen nur neue Anfragen und neu hochgeladene Dokumente."""
    for household_id in asyncio.run(enqueue_document_filing_due()):
        drain_ai_task_queue.send(str(household_id))


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=30 * 60 * 1000,
    periodic=cron("*/15 * * * *"),
)
def migrate_reimbursement_documents() -> None:
    """Alle 15 Minuten (bald nach jedem Start): Erstattungs-Altbestand in das
    eine Ordnersystem umziehen - Belege mit eigener Datei ins DMS, alte
    Erstattungsordner zu Akten mit derselben ID (siehe
    worker/household_documents/legacy_migration.py). Idempotent; ohne
    Altbestand nur zwei leere Abfragen. Neue DMS-Dokumente werden gelesen."""
    for document_id in asyncio.run(migrate_reimbursement_legacy()):
        process_household_document.send(str(document_id))


@dramatiq.actor(queue_name="finance", max_retries=1, time_limit=10 * 60 * 1000)
def reconcile_contracts(household_id: str) -> None:
    """Gleicht die Vertraege eines Haushalts gegen seine Buchungen ab (siehe
    worker/contracts/reconcile.py). Eingereiht nach
    jedem Import-Commit: frisch uebernommene Buchungen sind der einzige Anlass,
    zu dem sich das Ergebnis ausserhalb des naechtlichen Laufs aendern kann.

    max_retries=1 statt 0 wie bei process_import und
    process_classification_batch: dort wuerde ein Wiederholungsversuch einen
    sichtbaren Fehlerstatus ueberschreiben bzw. Teilergebnisse doppelt
    schreiben. Hier gibt es keinen Zustand, den der Nutzer sieht, und der Lauf
    ist idempotent (Faelligkeiten haengen an Vertrag + Faelligkeitsdatum, der
    Versionstrigger vergleicht Werte) - ein zweiter Versuch ist unschaedlich."""
    asyncio.run(run_reconcile(household_id))


@dramatiq.actor(queue_name="finance", max_retries=1, time_limit=10 * 60 * 1000)
def reconcile_reimbursements(household_id: str) -> None:
    """Automatische Erstattungskette eines Haushalts (siehe
    app/services/reimbursement_autochain.py): Belege der Einreichungen zu
    Vorgaengen, Bescheide der Leistungsabrechnungen darauf, Gutschriften dazu.

    Eingereiht nach jeder Auslese, jedem Import und Bankabruf und vom Knopf
    "Jetzt abgleichen". Ein eigener Actor und keine Stufe der Auslese: die
    Auslese haelt waehrenddessen ihre Sperre je Haushalt, und ein Fehler hier
    darf keine gelesenen Belege zurueckrollen. Idempotent - der Teilindex auf
    der Herkunft verhindert doppelte Vorgaenge, ein zweiter Versuch ist
    unschaedlich."""
    asyncio.run(run_reimbursement_chain(household_id))


@dramatiq.actor(
    queue_name="maintenance", max_retries=1, time_limit=30 * 60 * 1000,
    periodic=cron("15 3 * * *"),
)
def reconcile_all_reimbursements() -> None:
    """Taeglich 03:15: Erstattungskette ueber alle Haushalte mit Belegen.

    Holt nach, was kein Anlass angestossen hat - etwa eine Gutschrift, die
    nach dem letzten Lauf gebucht wurde."""
    asyncio.run(run_reimbursement_chain_all())


@dramatiq.actor(
    queue_name="maintenance", max_retries=1, time_limit=30 * 60 * 1000,
    periodic=cron("0 3 * * *"),
)
def reconcile_all_contracts() -> None:
    """Taeglich 03:00: Vertragsabgleich ueber alle Haushalte.

    Das ist der eigentliche Zweck des Motors: eine ausgebliebene Zahlung
    erzeugt per Definition keine Buchung und damit auch keinen Import - ohne
    einen zeitgesteuerten Lauf faellt ein stillschweigend beendetes Abo
    niemals auf. 03:00 liegt bewusst vor notify_due_recurring (08:00), damit
    der Push-Lauf bereits auf fortgeschriebenen next_due_date-Werten arbeitet."""
    asyncio.run(run_reconcile_all())


@dramatiq.actor(
    queue_name="maintenance", max_retries=1, time_limit=30 * 60 * 1000,
    periodic=cron("30 3 * * *"),
)
def scan_insurance_policies() -> None:
    """Taeglich 03:30: naechtlicher Versicherungslauf ueber alle Haushalte mit
    Policen (siehe worker/insurance/scan.py).

    03:30 hat zwei Nachbarn und einen eigenen Grund:
    - reconcile_all_contracts (03:00) muss davor liegen: der Lauf repariert
      Policen auf zusammengefuehrten Vertraegen und meldet Statusdivergenzen
      zwischen Police und Vertrag. Beides liest den Vertragszustand, den der
      Abgleich in derselben Nacht gerade fortgeschrieben hat.
    - notify_insurance_alerts (08:45) liest, was hier entstanden ist - vor
      allem die umgehaengten contract_id-Werte, die darueber entscheiden,
      welcher der beiden Fristen-Pushes zustaendig ist.

    **Warum ein eigener Actor und kein dritter Schritt in
    reconcile_contracts:** der Vertragsabgleich laeuft ueber
    `list_reconcilable_households`, also ueber Haushalte mit mindestens einem
    laufenden Vertrag. Eine Police, deren Beitrag der Arbeitgeber zahlt oder
    die beitragsfrei ist, hat per Definition keinen Vertrag; ein Haushalt mit
    ausschliesslich solchen Policen kaeme in dieser Liste nie vor und wuerde nie
    geprueft. Genau diese Faelle sind der Grund, warum die Police ein eigenes
    Fachobjekt mit eigenem Schluessel ist - sie duerfen nicht an der
    Haushaltsauswahl des Vertragsmotors haengen.

    max_retries=1 wie reconcile_all_contracts und nicht 0 wie die
    Push-Actors: der Lauf schreibt nur eine einzige Sache (contract_id vom
    Grabstein auf den Zielvertrag) und ist darin idempotent - ein zweiter
    Versuch findet die Police bereits am Ziel und aendert nichts. Es gibt hier
    keinen Versand, der sich wiederholen koennte."""
    asyncio.run(run_insurance_scan_all())


@dramatiq.actor(queue_name="bank", max_retries=0, time_limit=15 * 60 * 1000)
def run_bank_fetch(fetch_run_id: str) -> None:
    """Ein Durchlauf des Bankabrufs (Einrichtung oder Umsatzabruf, siehe
    worker/bank/runner.py).

    Eigene Queue mit eigenem Pool: ein Abruf wartet unter Umstaenden Minuten
    auf die Freigabe in der Banking-App und darf dabei weder Importe noch
    Wartungsjobs blockieren.

    max_retries=0: ein Wiederholungsversuch meldete sich erneut bei der Bank -
    bei einer abgelehnten PIN genau der zweite Fehlversuch, den der Ablauf
    verhindern soll. Das Zeitlimit liegt deutlich ueber der Freigabe-Wartezeit
    (hoechstens zehn Minuten, BANK_TAN_WAIT_SECONDS)."""
    token = job_id_var.set(fetch_run_id)
    try:
        with job_span("run_bank_fetch", bank_fetch_run_id=fetch_run_id):
            asyncio.run(run_bank_job(fetch_run_id))
        # Neue Gutschriften koennen Erstattungen sein: die Kette ordnet sie zu.
        household_id = asyncio.run(household_of_bank_run(fetch_run_id))
        if household_id is not None:
            reconcile_reimbursements.send(str(household_id))
    finally:
        job_id_var.reset(token)


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=2 * 60 * 1000,
    periodic=cron("*/5 * * * *"),
)
def schedule_bank_fetches() -> None:
    """Alle fuenf Minuten: geplante Bankabrufe einreihen, deren Uhrzeit (je
    Verbindung einstellbar, Vorgabe 06:00 in der Zeitzone des Haushalts)
    heute erreicht ist, und haengende Durchlaeufe beenden.

    Ein fester Cron je Verbindung ginge nicht - die Uhrzeit stellt der Nutzer
    ein. Der Takt von fuenf Minuten ist die Genauigkeit dieser Einstellung.
    Die Arbeit selbst ist eine einzige Abfrage; der Abruf laeuft danach in
    der Bank-Queue, nicht hier."""

    def _send(run_id: str) -> None:
        run_bank_fetch.send(run_id)

    asyncio.run(fail_stale_bank_runs())
    queued = asyncio.run(enqueue_due_fetches(_send))
    if queued:
        logger.info("Geplante Bankabrufe eingereiht: %d", len(queued))


@dramatiq.actor(queue_name="finance", max_retries=1, time_limit=10 * 60 * 1000)
def reconcile_open_payments(household_id: str) -> None:
    """Offene Zahlungen gegen Buchungen abgleichen (siehe
    app/services/open_payment_matching.py): schreibt nur Vorschlaege, bezahlt
    wird eine Zahlung erst durch einen Menschen.

    Eingereiht nach jedem Import-Commit, nach Aenderungen an einer Zahlung und
    nach einem Paperless-Lauf mit neuen Zahlungen. max_retries=1 wie
    reconcile_contracts: idempotent, ein zweiter Versuch ist unschaedlich."""
    asyncio.run(run_open_payment_reconcile(household_id))


@dramatiq.actor(
    queue_name="maintenance", max_retries=1, time_limit=30 * 60 * 1000,
    periodic=cron("20 3 * * *"),
)
def reconcile_all_open_payments() -> None:
    """Taeglich 03:20: Abgleich ueber alle Haushalte mit offenen Zahlungen.

    Holt nach, was kein Anlass angestossen hat - etwa Buchungen, die ueber
    die Pruefliste uebernommen wurden."""
    asyncio.run(run_open_payment_reconcile_all())


@dramatiq.actor(queue_name="documents", max_retries=0, time_limit=30 * 60 * 1000)
def sync_paperless(household_id: str) -> None:
    """Ein Paperless-Lauf (siehe worker/paperless/sync.py): neue Dokumente
    holen, von der KI auf Zahlungen pruefen lassen, Zahlstatus-Tags schreiben.

    Queue "documents" wie die DMS-Verarbeitung: ein Lauf wartet auf Paperless
    und die KI und darf weder Importe noch Wartung blockieren. max_retries=0:
    der naechste geplante Lauf kommt in fuenf Minuten; ein Wiederholer nach
    einem abgelehnten Schluessel waere nur ein weiterer Fehlversuch."""
    token = job_id_var.set(f"paperless:{household_id}")
    try:
        with job_span("sync_paperless", household_id=household_id):
            result = asyncio.run(sync_paperless_household(household_id))
        if result.payments:
            reconcile_open_payments.send(household_id)
    finally:
        job_id_var.reset(token)


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=2 * 60 * 1000,
    periodic=cron("*/5 * * * *"),
)
def schedule_paperless_syncs() -> None:
    """Alle fuenf Minuten: einen Paperless-Lauf je Haushalt mit eingeschalteter
    Verbindung einreihen. Paperless selbst holt Mails alle zehn Minuten ab;
    fuenf Minuten halten den Abstand zwischen Eingang und Liste klein. Laeuft
    ein Lauf noch, beendet sich der neue sofort (Advisory-Lock)."""
    for household_id in asyncio.run(paperless_households_due()):
        sync_paperless.send(str(household_id))


@dramatiq.actor(
    queue_name="maintenance", max_retries=1, time_limit=2 * 60 * 1000,
    periodic=cron("0 8 * * *"),
)
def notify_due_recurring() -> None:
    """Taeglich 08:00: Push-Benachrichtigung fuer in Kuerze faellige Fixkosten
    (ohne Betraege im Text). Geplant durch den separaten
    `periodiq`-Scheduler-Prozess (siehe docker-compose.yml), ausgefuehrt vom
    Wartungs-Worker."""
    asyncio.run(check_due_recurring())


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=5 * 60 * 1000,
    periodic=cron("15 8 * * *"),
)
def notify_open_payment_alerts() -> None:
    """Taeglich 08:15: Push zu offenen Rechnungen - Frist in den naechsten drei
    Tagen bzw. ueberfaellig (siehe worker/notifications/open_payment_alerts.py).

    08:15 zwischen notify_due_recurring (08:00) und notify_contract_alerts
    (08:30), damit keine Nachrichtentraube entsteht; nach dem naechtlichen
    Abgleich (03:20), damit eine schon bezahlte Rechnung gar nicht erst
    meldet - sofern jemand den Vorschlag bestaetigt hat.

    max_retries=0 aus demselben Grund wie notify_contract_alerts: die Stufe
    wird erst NACH dem Versand gemerkt; ein Wiederholer stellte doppelt zu."""
    asyncio.run(check_open_payment_alerts())


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=5 * 60 * 1000,
    periodic=cron("30 8 * * *"),
)
def notify_contract_alerts() -> None:
    """Taeglich 08:30: Push-Benachrichtigungen zu Preisaenderung, ausgebliebener
    Zahlung und ablaufender Kuendigungsfrist (siehe
    worker/notifications/contract_alerts.py). Ein Actor fuer alle drei Arten -
    es ist eine einzige Abfrage, drei Actors waeren nur dreimal so viele
    Fehlerquellen.

    08:30 hat zwei Nachbarn: reconcile_all_contracts (03:00) schreibt die
    Ereignisse, die dieser Lauf liest - laege er davor, ginge jeder Hinweis
    einen Tag zu spaet raus. Und notify_due_recurring (08:00) hat eine halbe
    Stunde Vorsprung, damit die taeglichen Fixkostenerinnerungen nicht mit den
    Vertragshinweisen in einer einzigen Benachrichtigungstraube auf dem
    Sperrbildschirm landen (Zeitlimit dort: zwei Minuten).

    max_retries=0 als einziger Unterschied zu den uebrigen periodischen Actors:
    die Ereignisse werden erst NACH dem Versand als benachrichtigt markiert
    (sonst verschluckte ein Abbruch die Nachricht dauerhaft). Ein
    Wiederholungsversuch nach einem Fehler zwischen Versand und Markierung
    stellte dieselben Nachrichten erneut zu - und eine doppelte Push-Nachricht
    ist die einzige Fehlerart, die der Nutzer unmittelbar sieht. Verloren geht
    dabei nichts: was unmarkiert bleibt, holt der Lauf am naechsten Morgen."""
    asyncio.run(check_contract_alerts())


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=5 * 60 * 1000,
    periodic=cron("45 8 * * *"),
)
def notify_insurance_alerts() -> None:
    """Taeglich 08:45: Push zu ordentlichen Kuendigungsfristen von Policen ohne
    Vertrag und Rueckfragen zu angenommenen Ankerdaten (siehe
    worker/notifications/insurance_alerts.py).

    08:45, weil 08:00 notify_due_recurring und 08:30 notify_contract_alerts
    belegt sind; die Staffelung verhindert eine Nachrichtentraube auf dem
    Sperrbildschirm. Der Abstand zu 08:30 ist zugleich fachlich noetig: fuer
    eine Police MIT Vertrag sendet contract_alerts bereits contract_term_ending,
    dieser Lauf ergaenzt ausschliesslich die Policen OHNE Vertrag.

    max_retries=0 aus demselben Grund wie bei notify_contract_alerts: notified_at
    wird erst NACH dem Versand geschrieben (sonst verschluckte ein Abbruch die
    Nachricht dauerhaft). Ein Wiederholungsversuch nach einem Fehler dazwischen
    stellte dieselben Nachrichten erneut zu, und eine doppelte Push-Nachricht ist
    die einzige Fehlerart, die der Nutzer unmittelbar sieht. Verloren geht dabei
    nichts: was unmarkiert bleibt, holt der Lauf am naechsten Morgen."""
    asyncio.run(check_insurance_alerts())


@dramatiq.actor(
    queue_name="maintenance", max_retries=0, time_limit=30 * 60 * 1000,
    periodic=cron("0 13 * * *"),
)
def notify_forecast_alerts() -> None:
    """Taeglich 13:00: Push-Benachrichtigungen zur Liquiditaetsvorschau (Stufe
    5d, siehe worker/notifications/forecast_alerts.py). Ein Actor fuer alle
    fuenf Typen - sie fallen aus DEMSELBEN Rechenlauf, fuenf Actors waeren
    fuenf Vorschauberechnungen je Haushalt und Nacht.

    13:00 hat drei Nachbarn und einen eigenen Grund:
    - reconcile_all_contracts (03:00) muss davor liegen: der Lauf liest
      missed_periods und die fortgeschriebenen Faelligkeiten, aus denen die
      Vorschau ihre Zahlungen bildet. Davor gerechnet waere sie einen Tag alt.
    - notify_due_recurring (08:00) und notify_contract_alerts (08:30) bilden
      bereits einen Morgenblock. Ein dritter Lauf um 09:00 haette drei Pushes
      in einer Stunde ergeben - genau die Traube, die die gestaffelten Zeiten
      vermeiden sollen.
    - Der Mittag ist zudem der sachlich richtige Zeitpunkt: wer erfaehrt, dass
      sein Konto in Kuerze unter den Puffer faellt, kann am selben Werktag noch
      handeln (umbuchen, Bank anrufen). Eine Abendmeldung verschoebe die
      Reaktion um einen Tag.

    Zeitlimit 30 Minuten wie reconcile_all_contracts und nicht zwei wie
    notify_due_recurring: dies ist der einzige Benachrichtigungslauf, der je
    Haushalt eine vollstaendige Vorschau rechnet.

    max_retries=0 aus demselben Grund wie notify_contract_alerts: der Zustand
    wird erst NACH dem Versand fortgeschrieben. Ein Wiederholungsversuch nach
    einem Fehler dazwischen stellte dieselben Nachrichten erneut zu; verloren
    geht nichts, denn der Zustandswechsel steht am naechsten Tag noch genauso
    an."""
    asyncio.run(check_forecast_alerts())
