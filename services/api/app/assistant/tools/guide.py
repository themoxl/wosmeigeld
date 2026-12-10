"""Thea-Werkzeuge der Gruppe hilfe: wie wosmeigeld funktioniert, nur lesend.

  app_guide          fester Katalog der Ablaeufe (GUIDE): wo in der App, welche
                     Schritte, welche Formate und Grenzen. Kein Datenbankzugriff.
  import_status      die letzten Kontoauszug-Importe - dieselbe Liste wie
                     GET /v1/imports (import_service.list_import_runs)
  processing_status  Stand der Verarbeitung: Haushaltsdokumente
                     (household_document_queries.document_summary wie
                     GET /v1/documents/summary), Gesundheitsbelege ohne Fall
                     (health_document_service.list_documents) und KI-Auftraege
                     (ai_tasks; "aktiv" wie GET /v1/ai-tasks?status=active)

Der Katalog steht im Code, nicht im Systemauftrag: kleine lokale Modelle
(8k-Fenster) bezahlen ihn nur, wenn eine Frage ihn braucht. Die Grenzen der
Dokumentablagen kommen aus denselben Einstellungen wie die Pruefung beim
Hochladen (Settings); Grenzen und Formate des Kontoauszug-Imports prueft
tests/test_thea_tools_guide.py gegen den Worker (worker.imports) - weicht eine
Zahl ab, faellt es dort auf. Pfade gehen nie in den Text, Links baut
app/assistant/links.py.

Gesundheitsbelege: Thea sieht nur, was die RLS des Nutzers freigibt (Freigabe
je Person), und nennt weder Dateinamen noch Personen - nur Art, Datum und
Stand.
"""

import unicodedata
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Final

from sqlalchemy import text

from app.assistant import links
from app.assistant.tools.args import check_keys, text_arg
from app.assistant.tools.base import (
    ToolArgs,
    ToolContext,
    ToolLink,
    ToolRejected,
    ToolReply,
    ToolSpec,
    object_schema,
    plain,
    records,
    table_of,
)
from app.assistant.tools.inbox import SECTIONS
from app.core.config import get_settings
from app.schemas.assistant import MAX_ATTACHMENTS
from app.schemas.import_platform import ImportRun
from app.services.health_document_service import list_documents as list_health_documents
from app.services.household_document_queries import document_summary
from app.services.import_service import IMPORT_RUN_LIST_LIMIT, list_import_runs

# ---------------------------------------------------------------- Kontoauszug-Import

# Grenzen des Imports (worker/imports/security.py: MAX_FILE_SIZE_BYTES, MAX_ROWS).
# Die API laedt den Worker hier bewusst nicht; der Test vergleicht beide Seiten.
IMPORT_MAX_FILE_MB: Final = 20
IMPORT_MAX_ROWS: Final = 50_000

# Formate in der Reihenfolge der Erkennung (worker/imports/registry.py: PARSERS).
IMPORT_FORMATS: Final[dict[str, str]] = {
    "paypal_csv": "PayPal-CSV (.csv)",
    "mt940": "MT940 (.sta, .mt940, .mta, .txt)",
    "camt": "CAMT.052/053/054 (XML, auch als .zip)",
    "xlsx_generic": "Excel (.xlsx)",
    "xls_generic": "Excel 97-2003 (.xls)",
    "csv_generic": "andere CSV- oder Textdateien mit Spalten (.csv, .txt)",
}


def _count(value: int) -> str:
    return f"{value:,}".replace(",", ".")


def _megabytes(size_bytes: int) -> str:
    return _count(round(size_bytes / (1024 * 1024)))


# ---------------------------------------------------------------- Katalog


@dataclass(frozen=True)
class GuideTopic:
    """Ein Thema der Bedienungshilfe.

    where   Ort in der App, so wie die Navigation ihn nennt
    steps   Schritte in der Reihenfolge der Oberflaeche (Knopfnamen woertlich)
    facts   Formate, Grenzen, Hinweise - als Funktion, weil Grenzen aus den
            Einstellungen kommen
    links   Seiten, die unter der Antwort erscheinen"""

    key: str
    title: str
    where: str
    steps: tuple[str, ...]
    facts: Callable[[], tuple[str, ...]]
    links: Callable[[], tuple[ToolLink, ...]]


def _import_facts() -> tuple[str, ...]:
    return (
        "Formate (werden erkannt): " + "; ".join(IMPORT_FORMATS.values()) + ".",
        f"Höchstens {IMPORT_MAX_FILE_MB} MB und {_count(IMPORT_MAX_ROWS)} Zeilen je Datei.",
        "Umsätze lassen sich auch automatisch holen - über finanzblick oder direkt per FinTS, "
        "eingerichtet unter Einstellungen › Bankverbindungen. Auch diese Buchungen kommen hier "
        "erst zur Prüfung.",
        "Schon gebuchte Zeilen erkennt der Import als mögliche Dubletten, Gegenbuchungen auf "
        "eigenen Konten als mögliche Umbuchungen.",
    )


def _bank_facts() -> tuple[str, ...]:
    facts = [
        "Nichts wird automatisch gebucht: jeder Abruf landet unter Importe zur Prüfung; "
        "schon Bekanntes erkennt die Dublettenerkennung.",
        "Abgerufen werden nur Bankkonten, die einem Konto der App zugeordnet sind und den "
        "Haken „abrufen“ haben - der tägliche Abruf holt immer alle davon, ein Abruf von Hand "
        "alle oder nur die gewählten.",
        "Über finanzblick kommt, was finanzblick selbst schon abgerufen hat - auch von Banken "
        "ohne FinTS, etwa Kreditkartenbanken. Ist ein Konto dort nicht aktuell, steht ein "
        "Hinweis dabei.",
        "Die Zwei-Faktor-Anmeldung des buhl:Kontos muss für den Abruf über finanzblick aus "
        "sein.",
        "Lehnt finanzblick das Passwort oder die Bank die PIN ab, hält der Abruf an, bis neue "
        "Zugangsdaten hinterlegt sind - kein weiterer Versuch, der den Zugang sperren könnte.",
        "Passwort und PIN liegen nur verschlüsselt auf dem Server und werden nie angezeigt.",
        "Bei FinTS verlangt die Bank alle 90 bis 180 Tage eine Freigabe in der Banking-App "
        "(pushTAN, SecureGo plus; keine eingetippte TAN).",
    ]
    if not get_settings().fints_product_id.strip():
        facts.append(
            "Der direkte Weg per FinTS ist auf diesem Server nicht eingerichtet (es fehlt die "
            "FinTS-Produkt-ID der Deutschen Kreditwirtschaft); über finanzblick geht es "
            "trotzdem.",
        )
    return tuple(facts)


def _document_facts() -> tuple[str, ...]:
    settings = get_settings()
    return (
        f"PDF, JPG oder PNG; höchstens {_megabytes(settings.household_document_max_bytes)} MB "
        f"und {_count(settings.household_document_max_pages)} Seiten je Datei.",
        "Ohne KI funktionieren Text und Suche; Vertragsfelder bleiben dann leer.",
        "Arztrechnungen und Bescheide gehören nicht hierher, sondern zu den Erstattungen "
        "(eigene Ablage mit Freigabe je Person).",
    )


def _health_facts() -> tuple[str, ...]:
    settings = get_settings()
    return (
        f"PDF, JPG oder PNG; höchstens {_megabytes(settings.health_document_max_bytes)} MB "
        f"und {_count(settings.health_document_max_pages)} Seiten je Datei.",
        "Gesundheitsbelege sieht nur, wer für die Person freigegeben ist.",
    )


def _open_payment_facts() -> tuple[str, ...]:
    return (
        "Neue Paperless-Dokumente werden alle fünf Minuten geholt und von der KI geprüft: "
        "überweisen, wird abgebucht, schon bezahlt, Mahnung oder keine Zahlung.",
        "Bezahlt erkennt die App nach jedem übernommenen Import nur als Vorschlag; bezahlt "
        "ist eine Zahlung erst nach „Bestätigen“ oder „Als bezahlt markieren“.",
        "Mit eingeschalteten Tags setzt die App in Paperless „offen“ bzw. „bezahlt“.",
        "Die Paperless-Verbindung richtet nur der Owner ein; der Schlüssel liegt verschlüsselt.",
    )


def _contract_facts() -> tuple[str, ...]:
    return (
        "Läuft automatisch nach jedem übernommenen Import (auch nach dem Entfernen von "
        "Buchungen) und einmal jede Nacht (geplant um 3 Uhr Serverzeit).",
        "Gesucht werden wiederkehrende Zahlungen in den Buchungen.",
    )


def _inbox_facts() -> tuple[str, ...]:
    # Dieselben Abschnitte wie das Werkzeug review_inbox.
    return (
        "Abschnitte: " + ", ".join(label for _key, label in SECTIONS) + ".",
        "Thea kann zeigen, was offen ist; bearbeitet wird in der Inbox.",
    )


def _rules_facts() -> tuple[str, ...]:
    return (
        "Eine Regel ordnet Buchungen nach Empfänger, Verwendungszweck und Betrag einer "
        "Kategorie zu; sie greift beim Übernehmen eines Imports.",
        "Bekannte Empfänger werden ohne Regel wieder so zugeordnet wie zuletzt.",
        "Mit KI kommen Kategorievorschläge hinzu; ohne KI wirken Regeln und bekannte "
        "Empfänger weiter.",
    )


def _ai_facts() -> tuple[str, ...]:
    return (
        "Schalter „KI in diesem Haushalt verwenden“; Anbieter: LM Studio, Ollama, eigener "
        "Server oder Cloud-Dienst (OpenAI-kompatibel) oder Anthropic.",
        "Eine NVIDIA-Grafikkarte ist nicht nötig: Apple Silicon, ein Rechner nur mit CPU "
        "(langsam) oder ein Cloud-Dienst gehen auch.",
        "Ohne KI fehlen nur Theas Antworten, KI-Kategorievorschläge, die Bildlesung von "
        "Belegen und KI-Schätzungen; Import, Regeln, Texterkennung und alles andere laufen "
        "weiter.",
        "Bei einem Cloud-Dienst verlassen Haushalts- und Gesundheitsdaten das Heimnetz; ein "
        "neues Ziel außerhalb des Heimnetzes stellt nur der Owner ein.",
    )


def _backup_facts() -> tuple[str, ...]:
    return (
        "„Sicherung herunterladen“ erzeugt eine ZIP-Datei mit den Daten des Haushalts.",
        "„Sicherung einspielen“ liest eine solche ZIP-Datei wieder ein.",
    )


def _home_assistant_facts() -> tuple[str, ...]:
    return (
        "Ein Zugang gehört genau einer Person und einem Haushalt und wirkt mit deren "
        "aktuellen Rechten; die gewählten Bereiche schränken weiter ein.",
        "Der Zugangsschlüssel wird nur einmal angezeigt; gespeichert wird nur ein Hash.",
        "Schreiben (Ausgaben, Notizen) braucht eine eigene Freigabe, die Rolle owner oder "
        "editor und die Option „Schreibaktionen erlauben“ in Home Assistant. Zahlungen oder "
        "Überweisungen sind nie möglich.",
        "Ohne Kategorie erfasste Ausgaben landen in der Review-Inbox, Notizen auf der "
        "Seite Notizen.",
        "Thea-Fragen aus Home Assistant nutzen einen Cloud-Anbieter nur mit der Freigabe "
        "„Cloud-Anbieter erlauben“.",
    )


def _thea_facts() -> tuple[str, ...]:
    settings = get_settings()
    return (
        "Thea liest Buchungen, Konten, Budgets, Verträge, Ziele, Rücklagen, Vorschau, "
        "Erstattungen, Versicherungen, Fristen, Review-Inbox, Dokumente und Akten - sie "
        "ändert nichts selbst.",
        "Änderungen schlägt sie als Karte vor; erst deine Bestätigung führt sie aus.",
        "Jede Zahl ihrer Antwort prüft der Code gegen die gelesenen Daten; unbelegte Zahlen "
        "sind markiert.",
        f"Anhängen: bis zu {MAX_ATTACHMENTS} Dateien je Frage, PDF, JPG oder PNG, höchstens "
        f"{_megabytes(settings.household_document_max_bytes)} MB je Datei. Sie gehen über "
        "den normalen Dokument-Upload, liegen danach unter Dokumente im Eingang und bleiben "
        "dort, auch wenn der Chat gelöscht wird. Anhängen dürfen Owner und Editor.",
        "Ist der Text eines Anhangs noch nicht gelesen, wartet Thea kurz und sagt sonst, "
        "dass er noch gelesen wird. Mit einem Cloud-Anbieter geht auch der Text angehängter "
        "Dokumente beim Lesen an diesen Anbieter - wie bei jeder Dokumentfrage.",
        "Keine Websuche, keine Rechts- oder Steuerberatung.",
    )


GUIDE: Final[tuple[GuideTopic, ...]] = (
    GuideTopic(
        key="kontoauszuege",
        title="Kontoauszüge importieren",
        where="Ablage & Import › Importe",
        steps=(
            "Datei und Konto wählen, dann „Datei analysieren“ - gelesen wird im Hintergrund.",
            "Bei unbekanntem Aufbau „Spalten zuordnen“; die Zuordnung lässt sich als Profil "
            "speichern. Mit KI gibt es einen „KI-Spaltenvorschlag“.",
            "Vorschau prüfen: mögliche Dubletten und Umbuchungen sind markiert.",
            "„Buchungen verbindlich übernehmen“.",
            "Danach ordnen Regeln und bekannte Empfänger Kategorien zu, die "
            "Vertragserkennung läuft, Offenes steht in der Review-Inbox.",
            "Falsch übernommen? In der Liste der Importe „Buchungen entfernen“.",
        ),
        facts=_import_facts,
        links=lambda: (links.imports_home(), links.review_inbox()),
    ),
    GuideTopic(
        key="bankabruf",
        title="Umsätze automatisch von der Bank holen",
        where="Einstellungen › Bankverbindungen",
        steps=(
            "In finanzblick (kostenlos) die Bankkonten anlegen, dort die PINs speichern und "
            "unter Profil › Einstellungen › Umsatzabfrage & Benachrichtigung die automatische "
            "Abfrage einschalten.",
            "„Bankverbindung hinzufügen“, „Über finanzblick“: E-Mail und Passwort des "
            "buhl:Kontos.",
            "Jedes finanzblick-Konto einem Konto der App zuordnen.",
            "„Jetzt abrufen“ oder täglich zur eingestellten Uhrzeit (Vorgabe 6 Uhr); die "
            "Buchungen liegen danach unter Importe zur Prüfung.",
            "Im Importzentrum steht je Verbindung, welche Konten ein Abruf holt; mit den Haken "
            "lässt sich ein einzelner Abruf auf bestimmte Konten beschränken.",
            "Alternativ „Direkt per FinTS“: Bankleitzahl, FinTS-Adresse, Anmeldename und PIN, "
            "dann einmal in der Banking-App freigeben.",
        ),
        facts=_bank_facts,
        links=lambda: (links.settings("bank"), links.imports_home()),
    ),
    GuideTopic(
        key="dokumente",
        title="Haushaltsdokumente ablegen",
        where="Ablage & Import › Dokumente",
        steps=(
            "Dateien hineinziehen oder auswählen und „Hochladen“ - in einer Akte "
            "„In Akte hochladen“.",
            "Die App liest den Text: Textebene des PDFs, sonst Texterkennung (Tesseract), "
            "sonst Bildlesung durch das Modell (nur mit KI und einem Modell, das Bilder liest).",
            "Der Dokumenttyp kommt aus Stichwortregeln; bei Verträgen, Preisänderungen und "
            "Policen liest die KI die Vertragsfelder aus.",
            "Neue Dokumente liegen im Posteingang: prüfen und „Ablegen“. Die App schlägt dabei "
            "Titel und Tags vor, auf Wunsch auch eine Verknüpfung und passende Akten.",
            "Thea kann das Ablegen als Karte vorschlagen; abgelegt wird erst mit deiner "
            "Bestätigung.",
            "Akten bündeln Dokumente zu einem Thema; Thea kann darin suchen und Seiten lesen.",
            "Auch was du Thea im Chat anhängst (Büroklammer), landet hier im Eingang.",
        ),
        facts=_document_facts,
        links=lambda: (links.documents_home(),),
    ),
    GuideTopic(
        key="gesundheitsbelege",
        title="Arztrechnungen und Bescheide (Erstattungen)",
        where="Geld › Erstattungen",
        steps=(
            "Person wählen und den Beleg hochladen (Rechnung oder Bescheid).",
            "Die App liest den Beleg aus (Texterkennung, mit KI auch Bildlesung) und schlägt "
            "Felder vor; prüfen und bestätigen.",
            "Belege einem Erstattungsfall zuordnen; die Kette Rechnung, Bescheid und "
            "Zahlungseingang gleicht der Code ab.",
        ),
        facts=_health_facts,
        links=lambda: (links.reimbursements_home(),),
    ),
    GuideTopic(
        key="offene_zahlungen",
        title="Offene Zahlungen und Paperless",
        where="Geld › Offene Zahlungen",
        steps=(
            "Einmalig unter Einstellungen › Paperless Adresse und API-Schlüssel eintragen, "
            "„Verbindung testen“ und „Speichern“.",
            "Neue Rechnungen erscheinen unter Geld › Offene Zahlungen, sortiert nach Frist; "
            "jede Zeile prüfen und „geprüft“ abhaken.",
            "Findet die App die Abbuchung, steht dort „Zahlung gefunden“: „Bestätigen“ oder "
            "„Nicht diese“. Sonst „Als bezahlt markieren“ und die Buchung wählen.",
            "Papierrechnungen ohne Paperless mit „+ Zahlung erfassen“ anlegen.",
        ),
        facts=_open_payment_facts,
        links=lambda: (links.open_payments_home(), links.settings("paperless")),
    ),
    GuideTopic(
        key="vertragserkennung",
        title="Verträge und Abos erkennen",
        where="Planung › Verträge",
        steps=(
            "Nichts zu tun: die Erkennung läuft von selbst.",
            "Sofort abgleichen: auf der Seite Verträge „Jetzt abgleichen“.",
            "Neue Funde, ausbleibende Zahlungen und geänderte Beträge prüfen in der "
            "Review-Inbox.",
        ),
        facts=_contract_facts,
        links=lambda: (links.contracts_home(), links.review_inbox()),
    ),
    GuideTopic(
        key="review_inbox",
        title="Review-Inbox",
        where="Überblick › Review-Inbox",
        steps=(
            "Je Abschnitt annehmen, korrigieren oder verwerfen - die Inbox sammelt, was eine "
            "Entscheidung braucht.",
        ),
        facts=_inbox_facts,
        links=lambda: (links.review_inbox(),),
    ),
    GuideTopic(
        key="regeln",
        title="Kategorien automatisch zuordnen (Regeln)",
        where="Datenverwaltung › Regeln",
        steps=(
            "Regel anlegen: Empfänger, Verwendungszweck und/oder Betrag und die Kategorie.",
            "Regeln lassen sich exportieren und in einen anderen Haushalt importieren.",
        ),
        facts=_rules_facts,
        links=lambda: (links.rules_home(),),
    ),
    GuideTopic(
        key="ki",
        title="KI und Thea einrichten",
        where="Einstellungen › KI",
        steps=(
            "KI einschalten, Anbieter wählen, Adresse und gegebenenfalls API-Schlüssel "
            "eintragen, Modell wählen.",
        ),
        facts=_ai_facts,
        links=lambda: (links.settings("ki"),),
    ),
    GuideTopic(
        key="sicherung",
        title="Haushalt sichern und wiederherstellen",
        where="Einstellungen › Sicherung",
        steps=(
            "„Sicherung herunterladen“ und die Datei an einem sicheren Ort aufbewahren.",
            "Zum Wiederherstellen „Sicherung einspielen“ und die ZIP-Datei wählen.",
        ),
        facts=_backup_facts,
        links=lambda: (links.settings("sicherung"),),
    ),
    GuideTopic(
        key="home_assistant",
        title="Home Assistant verbinden",
        where="Einstellungen › Home Assistant",
        steps=(
            "„Zugang erstellen“: Namen vergeben, Bereiche wählen („Überblick“ oder „Alles "
            "lesen“) und den angezeigten Zugangsschlüssel kopieren; „Verbindung testen“ prüft "
            "ihn sofort.",
            "Das Installationspaket herunterladen und im Konfigurationsverzeichnis von Home "
            "Assistant entpacken, dann Home Assistant neu starten.",
            "In Home Assistant: Einstellungen › Geräte & Dienste › Integration hinzufügen › "
            "wosmeigeld; Adresse von wosmeigeld und Zugangsschlüssel eingeben.",
            "Optional die Dashboard-Vorlage für den Haushalt herunterladen und in Home "
            "Assistant als neues Dashboard einfügen.",
            "Unter „Zugänge verwalten“ Berechtigungen ändern oder einen Zugang widerrufen.",
        ),
        facts=_home_assistant_facts,
        links=lambda: (links.settings("homeassistant"), links.notes_home()),
    ),
    GuideTopic(
        key="thea",
        title="Was Thea kann",
        where="Thea (Pille unten rechts, Alt+T, oder die Seite Thea)",
        steps=(
            "Frage stellen; Verweise auf die passenden Stellen stehen unter der Antwort.",
            "Dokument mitgeben: im Eingabefeld die Büroklammer, Datei wählen (in der App auch "
            "aus den Dateien des Telefons), Frage dazuschreiben und senden - ohne Frage fasst "
            "Thea das Dokument zusammen.",
            "Der Anhang steht als Chip unter der Frage und führt zum Dokument.",
        ),
        facts=_thea_facts,
        links=lambda: (links.assistant_home(),),
    ),
)

TOPICS: Final = {topic.key: topic for topic in GUIDE}

# Naheliegende Woerter kleiner Modelle fuer ein Thema (klein, ohne Umlaute).
_ALIASES: Final = {
    "import": "kontoauszuege",
    "importe": "kontoauszuege",
    "kontoauszug": "kontoauszuege",
    "bankimport": "kontoauszuege",
    "csv": "kontoauszuege",
    "bankabruf": "bankabruf",
    "bankverbindung": "bankabruf",
    "bankverbindungen": "bankabruf",
    "fints": "bankabruf",
    "finanzblick": "bankabruf",
    "hbci": "bankabruf",
    "kontoabruf": "bankabruf",
    "pushtan": "bankabruf",
    "dokument": "dokumente",
    "dms": "dokumente",
    "ablage": "dokumente",
    "akten": "dokumente",
    "erstattungen": "gesundheitsbelege",
    "erstattung": "gesundheitsbelege",
    "belege": "gesundheitsbelege",
    "vertraege": "vertragserkennung",
    "vertrag": "vertragserkennung",
    "abos": "vertragserkennung",
    "inbox": "review_inbox",
    "review": "review_inbox",
    "kategorien": "regeln",
    "regel": "regeln",
    "einstellungen": "ki",
    "backup": "sicherung",
    "assistentin": "thea",
    "anhang": "thea",
    "anhaenge": "thea",
    "anhaengen": "thea",
    "bueroklammer": "thea",
    "homeassistant": "home_assistant",
    "smarthome": "home_assistant",
    "smart_home": "home_assistant",
    "hass": "home_assistant",
    "notizen": "home_assistant",
    "paperless": "offene_zahlungen",
    "zahlungen": "offene_zahlungen",
    "offene_zahlungen": "offene_zahlungen",
    "rechnungen": "offene_zahlungen",
    "rechnung": "offene_zahlungen",
    "mahnung": "offene_zahlungen",
    "bezahlen": "offene_zahlungen",
}


def _normal(value: str) -> str:
    folded = value.strip().lower().replace("ä", "ae").replace("ö", "oe").replace("ü", "ue")
    folded = folded.replace("ß", "ss").replace("-", "_").replace(" ", "_")
    return unicodedata.normalize("NFKD", folded).encode("ascii", "ignore").decode()


def resolve_topic(value: str) -> GuideTopic:
    key = _normal(value)
    topic = TOPICS.get(key) or TOPICS.get(_ALIASES.get(key, ""))
    if topic is None:
        raise ToolRejected(
            f"Unbekanntes Thema „{value}“. Themen: {', '.join(TOPICS)}. "
            "Ohne topic kommt die Themenliste."
        )
    return topic


def topic_text(topic: GuideTopic) -> str:
    lines = [f"Thema: {topic.title} (in der App: {topic.where})", "Schritte:"]
    lines += [f"{index}. {step}" for index, step in enumerate(topic.steps, start=1)]
    lines.append("Gut zu wissen:")
    lines += [f"- {fact}" for fact in topic.facts()]
    lines.append("Verweise auf die Seiten erscheinen unter der Antwort.")
    return "\n".join(lines)


async def _app_guide(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("topic",))
    wanted = text_arg(args, "topic")
    if not wanted:
        rows = [{"topic": t.key, "title": t.title, "where": t.where} for t in GUIDE]
        return ToolReply(
            text="Themen der Bedienungshilfe. Details mit app_guide und topic.",
            table=table_of(rows),
        )
    topic = resolve_topic(wanted)
    return ToolReply(
        text=topic_text(topic),
        summary={"topic": topic.key, "title": topic.title, "where": topic.where},
        links=topic.links(),
    )


# ---------------------------------------------------------------- import_status


def import_state(run: ImportRun) -> str:
    """Stand eines Laufs in Worten - wie die Seite Importe ihn zeigt: der Status
    allein verraet nicht, ob schon etwas uebernommen oder wieder entfernt wurde."""
    if run.is_stale:
        return "hängt - seit Längerem kein Lebenszeichen der Verarbeitung"
    if run.status in ("pending", "analysing"):
        return "wird gelesen"
    if run.status == "needs_mapping":
        return "wartet auf „Spalten zuordnen“"
    if run.status == "ready":
        if run.committed_count:
            return "teilweise übernommen - offene Zeilen warten"
        return "bereit zur Übernahme"
    if run.status == "committing":
        return "wird übernommen"
    if run.status == "completed":
        if run.committed_count and not run.active_transaction_count:
            return "übernommen, Buchungen wieder entfernt"
        return "übernommen"
    if run.status == "failed":
        return "fehlgeschlagen"
    if run.status == "cancelled":
        return "abgebrochen"
    return run.status


async def _account_names(ctx: ToolContext) -> dict[str, str]:
    rows = (
        await ctx.session.execute(
            text("select id, name from accounts where household_id = :household_id"),
            {"household_id": str(ctx.household_id)},
        )
    ).all()
    return {str(row.id): str(row.name) for row in rows}


async def _import_status(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ())
    runs = await list_import_runs(ctx.session, ctx.household_id)
    accounts = await _account_names(ctx)
    rows: list[dict[str, Any]] = []
    states: Counter[str] = Counter()
    for run in runs:
        state = import_state(run)
        states[state] += 1
        rows.append(
            {
                "run_id": run.id,
                "created_at": run.created_at,
                "file": run.filename,
                "format": IMPORT_FORMATS.get(run.detected_format or "", run.detected_format),
                "account": accounts.get(str(run.account_id)) if run.account_id else None,
                "state": state,
                "rows": run.total_rows,
                "new": run.new_count,
                "duplicates": run.duplicate_count,
                "transfers": run.transfer_candidate_count,
                "errors": run.error_count,
                "committed": run.committed_count,
                "still_booked": run.active_transaction_count,
                "error": run.error_message,
            }
        )
    def counted(prefix: str) -> int:
        return sum(count for state, count in states.items() if state.startswith(prefix))

    summary = {
        "runs": len(runs),
        "latest_at": runs[0].created_at if runs else None,
        "ready_to_commit": counted("bereit"),
        "partly_committed": counted("teilweise"),
        "needs_mapping": counted("wartet"),
        "failed": counted("fehlgeschlagen"),
        "stuck": counted("hängt"),
    }
    return ToolReply(
        text=(
            f"Importläufe der Kontoauszüge, neueste zuerst (höchstens {IMPORT_RUN_LIST_LIMIT}). "
            "state = Stand wie auf der Seite Importe; Offenes bearbeitet man dort."
            if runs
            else "Noch keine Kontoauszüge importiert. Wie es geht: app_guide mit topic "
            "kontoauszuege."
        ),
        summary=plain(summary),
        table=table_of(records(rows)),
        links=(links.imports_home(),),
    )


# ---------------------------------------------------------------- processing_status

# Fehlercodes der Dokumentverarbeitung (worker/household_documents/processor.py).
DOCUMENT_ERRORS: Final = {
    "ocr_unavailable": "Texterkennung nicht verfügbar",
    "ocr_failed": "Texterkennung gescheitert",
    "storage_object_missing": "Datei fehlt in der Ablage",
    "processing_failed": "Verarbeitung gescheitert",
    "processing_interrupted": "Verarbeitung unterbrochen",
}

HEALTH_STATES: Final = {
    "queued": "wartet auf Auslesen",
    "extracting": "wird ausgelesen",
    "needs_ocr": "braucht Texterkennung",
    "needs_review": "Felder prüfen und bestätigen",
    "confirmed": "bestätigt",
    "failed": "Auslesen gescheitert",
    "duplicate": "Dublette",
}

HEALTH_TYPES: Final = {
    "invoice": "Rechnung",
    "prescription": "Rezept",
    "submission_receipt": "Einreichungsbeleg",
    "benefit_statement": "Leistungsbescheid",
    "request_for_documents": "Anforderung von Unterlagen",
    "other": "Sonstiges",
    "unknown": "unbekannt",
}

# KI-Auftraege im Hintergrund (ai_tasks.task_type); Theas eigene Laeufe
# (assistant_chat) zaehlen nicht mit.
AI_TASK_TYPES: Final = {
    "category_suggestions": "Kategorievorschläge",
    "transaction_classification": "Buchungen kategorisieren",
    "contract_duplicate_crosscheck": "Vertragsdubletten gegenprüfen",
    "contract_transaction_check": "Vertrag und Buchungen prüfen",
    "project_cost_estimate": "Kostenschätzung für ein Vorhaben",
    "health_document_extraction": "Gesundheitsbeleg auslesen",
    "document_filing": "Dokumente mit KI ablegen",
}
AI_TASK_STATES: Final = {
    "queued": "wartet",
    "running": "läuft",
    "awaiting_confirmation": "wartet auf Bestätigung",
    "failed": "gescheitert (letzte 7 Tage)",
}
# Gescheiterte Auftraege zaehlen so lange mit.
AI_FAILED_DAYS: Final = 7
# Einzelne Dokumente in der Tabelle je Abschnitt; die Anzahl steht immer ganz.
FIRST_PER_AREA: Final = 5


def _day(value: datetime | date | None) -> str | None:
    if value is None:
        return None
    return (value.date() if isinstance(value, datetime) else value).isoformat()


async def _failed_documents(ctx: ToolContext) -> list[Any]:
    # Gesundheitsbelege nur, soweit die Freigabe des Verfassers reicht (RLS).
    return list(
        (
            await ctx.session.execute(
                text(
                    "select d.id, d.title, d.error, d.created_at from household_documents d "
                    "where d.household_id = :household_id and d.status = 'failed' "
                    "order by d.created_at desc limit :limit"
                ),
                {"household_id": str(ctx.household_id), "limit": FIRST_PER_AREA},
            )
        ).all()
    )


async def _ai_tasks(ctx: ToolContext) -> list[Any]:
    return list(
        (
            await ctx.session.execute(
                text(
                    "select task_type, status, count(*) as count from ai_tasks "
                    "where household_id = :household_id and task_type <> 'assistant_chat' "
                    "and (status in ('queued', 'running', 'awaiting_confirmation') "
                    "or (status = 'failed' and coalesce(completed_at, updated_at) "
                    "> now() - make_interval(days => :days))) "
                    "group by task_type, status order by task_type, status"
                ),
                {"household_id": str(ctx.household_id), "days": AI_FAILED_DAYS},
            )
        ).all()
    )


async def _processing_status(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ())
    documents = await document_summary(ctx.session, ctx.household_id)
    failed_documents = await _failed_documents(ctx)
    health = await list_health_documents(ctx.session, ctx.household_id)
    without_case = [
        item for item in health if item.case_id is None and not item.linked_case_ids
    ]
    without_case.sort(key=lambda item: item.created_at, reverse=True)
    health_states = Counter(item.processing_status for item in health)
    tasks = await _ai_tasks(ctx)

    rows: list[dict[str, Any]] = []
    out_links: list[ToolLink] = []
    for document in failed_documents:
        rows.append(
            {
                "area": "Dokumente",
                "item": document.title,
                "state": DOCUMENT_ERRORS.get(document.error or "", "Verarbeitung gescheitert"),
                "date": _day(document.created_at),
            }
        )
        out_links.append(links.household_document(document.id, document.title))
    for item in without_case[:FIRST_PER_AREA]:
        kind = HEALTH_TYPES.get(item.document_type, item.document_type)
        when = _day(item.created_at)
        rows.append(
            {
                "area": "Gesundheitsbelege ohne Fall",
                "item": kind,
                "state": HEALTH_STATES.get(item.processing_status, item.processing_status),
                "date": when,
            }
        )
        out_links.append(links.health_document(item.id, f"{kind} vom {when}"))
    active_tasks = failed_tasks = 0
    for task in tasks:
        if task.status == "failed":
            failed_tasks += int(task.count)
        else:
            active_tasks += int(task.count)
        rows.append(
            {
                "area": "KI-Aufträge",
                "item": AI_TASK_TYPES.get(task.task_type, task.task_type),
                "state": AI_TASK_STATES.get(task.status, task.status),
                "count": int(task.count),
            }
        )

    summary = {
        "documents": {
            "total": documents.total,
            "inbox": documents.inbox,
            "inbox_ready_to_file": documents.inbox_ready,
            "inbox_processing": documents.inbox_waiting,
            "failed": documents.failed,
        },
        "health_documents": {
            "visible": len(health),
            "without_case": len(without_case),
            "needs_review": health_states["needs_review"],
            "failed": health_states["failed"],
        },
        "ai_tasks": {"active": active_tasks, f"failed_last_{AI_FAILED_DAYS}_days": failed_tasks},
    }
    home: list[ToolLink] = []
    if documents.total:
        home.append(links.documents_home())
    if health:
        home.append(links.reimbursements_home())
    return ToolReply(
        text=(
            "Stand der Verarbeitung. Kennzahlen vollständig; Tabelle = gescheiterte Dokumente "
            f"und Gesundheitsbelege ohne Fall (je die neuesten {FIRST_PER_AREA}) sowie "
            "KI-Aufträge im Hintergrund. Gesundheitsbelege nur, soweit für dich freigegeben."
        ),
        summary=plain(summary),
        table=table_of(records(rows), ["area", "item", "state", "date", "count"]),
        links=links.dedupe([*home, *out_links]),
    )


# ---------------------------------------------------------------- Werkzeuge

TOOLS: Final[tuple[ToolSpec, ...]] = (
    ToolSpec(
        name="app_guide",
        description=(
            "Bedienung von wosmeigeld: wo man etwas hochlädt oder einstellt, welche Formate "
            "und Grenzen gelten, welche Schritte ein Ablauf hat. Ohne topic die Themenliste. "
            "Nutze es für jede Frage nach dem Wie oder Wo, statt zu raten."
        ),
        parameters=object_schema(
            {
                "topic": {
                    "type": "string",
                    "enum": list(TOPICS),
                    "description": "Thema; weglassen für die Liste",
                }
            }
        ),
        handler=_app_guide,
        needs_db=False,
    ),
    ToolSpec(
        name="import_status",
        description=(
            "Die letzten Kontoauszug-Importe: Datei, Format, Konto, Stand (gelesen, wartet auf "
            "Zuordnung, bereit, übernommen, entfernt, fehlgeschlagen), Zeilen, Dubletten, "
            "Fehler. Keine Argumente."
        ),
        parameters=object_schema(),
        handler=_import_status,
    ),
    ToolSpec(
        name="processing_status",
        description=(
            "Stand der Verarbeitung: Dokumente im Eingang und gescheiterte (Texterkennung), "
            "Gesundheitsbelege ohne Erstattungsfall oder zum Prüfen, laufende und gescheiterte "
            "KI-Aufträge im Hintergrund. Keine Argumente."
        ),
        parameters=object_schema(),
        handler=_processing_status,
    ),
)
