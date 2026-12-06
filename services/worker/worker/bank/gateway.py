"""Verbindung zur Bank ueber FinTS (python-fints).

Duenne Schicht: alles, was python-fints kennt, bleibt in dieser Datei. Der
Ablauf (runner.py) sieht nur die Datenklassen und Ausnahmen unten - damit ist
er ohne Bank testbar, und ein Wechsel der Bibliothek beruehrt nur diese Datei.

python-fints wird erst beim ersten Bankkontakt importiert: die API laedt
worker.actors (zum Einreihen von Nachrichten) und hat das Paket nicht
installiert.

Gelesen wird ausschliesslich. Ueberweisungen und Lastschriften bietet diese
Schicht bewusst gar nicht erst an.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import date
from typing import Any, Protocol

from app.bank.sealing import Pin

logger = logging.getLogger(__name__)

# python-fints schreibt auf DEBUG/INFO ganze Bankantworten ins Protokoll - mit
# Kontonummern, Namen und Umsaetzen. Im Worker-Log hat das nichts verloren;
# Warnungen und Fehlermeldungen der Bank (Code und Text) bleiben sichtbar.
logging.getLogger("fints").setLevel(logging.WARNING)

# Zeitlimit je HTTP-Anfrage an die Bank. python-fints setzt selbst keins - eine
# Bank, die nicht antwortet, hielte den Abruf sonst bis zum Zeitlimit des
# Actors fest.
_HTTP_TIMEOUT_SECONDS = 60


# ---------- Datenklassen -------------------------------------------------------


@dataclass(frozen=True)
class Credentials:
    bank_code: str
    server_url: str
    login_name: str
    customer_id: str | None
    pin: Pin


@dataclass(frozen=True)
class Product:
    """Produktkennung aus der Registrierung bei der Deutschen Kreditwirtschaft.
    Ohne sie nehmen die Banken keine Anfrage an."""

    product_id: str
    version: str


@dataclass(frozen=True)
class TanOption:
    code: str
    name: str
    decoupled: bool
    needs_medium: bool
    first_poll_seconds: int | None = None
    next_poll_seconds: int | None = None

    def as_json(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "name": self.name,
            "decoupled": self.decoupled,
            "needs_medium": self.needs_medium,
            "first_poll_seconds": self.first_poll_seconds,
            "next_poll_seconds": self.next_poll_seconds,
        }

    @classmethod
    def from_json(cls, data: dict[str, Any]) -> TanOption:
        return cls(
            code=str(data["code"]),
            name=str(data.get("name") or data["code"]),
            decoupled=bool(data.get("decoupled")),
            needs_medium=bool(data.get("needs_medium")),
            first_poll_seconds=_optional_int(data.get("first_poll_seconds")),
            next_poll_seconds=_optional_int(data.get("next_poll_seconds")),
        )


@dataclass(frozen=True)
class BankAccountRef:
    """Ein Konto, wie die Bank es meldet. Die Felder sind genau das, was FinTS
    zum Abruf braucht (SEPA-Kontoverbindung)."""

    iban: str | None
    bic: str | None
    account_number: str | None
    subaccount: str | None
    bank_code: str | None
    label: str | None = None
    # Kennung des Kontos bei einem Vermittler (finanzblick); bei FinTS leer.
    remote_id: str | None = None

    def identity(self) -> str:
        """Woran dasselbe Konto beim naechsten Laden wiedererkannt wird."""
        if self.remote_id:
            return f"remote:{self.remote_id}"
        if self.iban:
            return "".join(self.iban.split()).upper()
        return f"{self.bank_code or ''}/{self.account_number or ''}/{self.subaccount or ''}"

    def as_json(self) -> dict[str, Any]:
        return {
            "iban": self.iban,
            "bic": self.bic,
            "account_number": self.account_number,
            "subaccount": self.subaccount,
            "bank_code": self.bank_code,
            "label": self.label,
            "remote_id": self.remote_id,
        }

    @classmethod
    def from_json(cls, data: dict[str, Any]) -> BankAccountRef:
        return cls(
            iban=data.get("iban"),
            bic=data.get("bic"),
            account_number=data.get("account_number"),
            subaccount=data.get("subaccount"),
            bank_code=data.get("bank_code"),
            label=data.get("label"),
            remote_id=data.get("remote_id"),
        )


@dataclass
class Statement:
    """Gebuchte Umsaetze eines Zeitraums, so wie die Quelle sie schickt:
    'camt' (ein oder mehrere camt.052-Dokumente), 'mt940' (ein Text) oder
    'csv' (finanzblick-Export)."""

    format: str
    documents: list[bytes] = field(default_factory=list)


# ---------- Ausnahmen ----------------------------------------------------------


class BankError(Exception):
    """Fehler mit einer Meldung, die so in die Oberflaeche darf: ohne PIN,
    ohne Kontoinhalt."""

    code = "bank_error"


class PinRejected(BankError):
    """Die Bank hat PIN oder Anmeldenamen abgelehnt. Danach darf nichts mehr
    mit dieser PIN versucht werden - drei Fehlversuche sperren den Zugang."""

    code = "pin_invalid"


class AccessLocked(BankError):
    code = "locked"


class TanTimeout(BankError):
    code = "tan_timeout"


class TanInputRequired(BankError):
    """Das gewaehlte Verfahren verlangt eine eingetippte TAN (z. B. chipTAN).
    Unterstuetzt sind nur Freigaben in der Banking-App."""

    code = "tan_input_required"


class BankUnreachable(BankError):
    code = "unreachable"


class BankRefused(BankError):
    code = "refused"


# ---------- Schnittstelle fuer den Ablauf --------------------------------------


class TanWaiter(Protocol):
    """Wartet bis zur naechsten Statusabfrage einer App-Freigabe.

    `attempt` zaehlt ab 0. Wirft TanTimeout, wenn die Freigabe zu lange
    ausbleibt."""

    def __call__(self, challenge: str, attempt: int) -> None: ...


class BankSession(Protocol):
    final_state: bytes | None

    def accounts(self) -> list[BankAccountRef]: ...

    def statements(self, account: BankAccountRef, start: date, end: date) -> Statement: ...


class BankGateway(Protocol):
    def discover(
        self, creds: Credentials, state: bytes | None
    ) -> tuple[list[TanOption], bytes]: ...

    def tan_media(
        self, creds: Credentials, state: bytes | None, mechanism: str
    ) -> tuple[list[str], bytes]: ...

    def session(
        self,
        creds: Credentials,
        state: bytes | None,
        mechanism: str,
        medium: str | None,
        waiter: TanWaiter,
    ) -> Any: ...  # Kontextmanager, der eine BankSession liefert


# ---------- Umsetzung mit python-fints -----------------------------------------


def _optional_int(value: Any) -> int | None:
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


@contextmanager
def _translated_errors(bank_messages: list[str] | None = None) -> Iterator[None]:
    """python-fints-Ausnahmen in Meldungen fuer den Nutzer uebersetzen.

    Die Texte der Bibliothek bleiben draussen, wo sie Bankantworten
    wiederholen (repr der Antwort mit Kontodaten); die Codes und Texte, die die
    Bank selbst als Meldung schickt, kommen dazu - sie sind fuer eine
    Ersteinrichtung oft der einzige brauchbare Hinweis."""
    from fints.exceptions import (
        FinTSClientPINError,
        FinTSClientTemporaryAuthError,
        FinTSConnectionError,
        FinTSError,
        FinTSSCARequiredError,
        FinTSUnsupportedOperation,
    )

    def _with_bank_note(text: str) -> str:
        if bank_messages:
            return f"{text} Die Bank meldet: {bank_messages[-1]}"
        return text

    try:
        yield
    except BankError:
        raise
    except FinTSClientPINError:
        raise PinRejected(
            _with_bank_note(
                "Die Bank hat Anmeldename oder PIN abgelehnt. Der Abruf ist angehalten, bis "
                "unter Einstellungen › Bankverbindungen eine neue PIN hinterlegt ist."
            )
        ) from None
    except FinTSClientTemporaryAuthError:
        raise AccessLocked(
            "Die Bank hat den Online-Zugang gesperrt (z. B. nach falschen PIN-Eingaben). "
            "Bitte im Online-Banking oder bei der Bank entsperren und danach die PIN neu "
            "hinterlegen."
        ) from None
    except FinTSSCARequiredError:
        raise BankRefused(
            _with_bank_note("Die Bank verlangt für diesen Abruf eine Freigabe, die nicht kam.")
        ) from None
    except FinTSConnectionError:
        raise BankUnreachable(
            "Die Bank war nicht erreichbar. Stimmt die FinTS-Adresse? Sonst später erneut "
            "versuchen."
        ) from None
    except FinTSUnsupportedOperation:
        raise BankRefused(
            "Die Bank bietet diesen Abruf über FinTS nicht an (Umsätze weder als camt noch "
            "als MT940)."
        ) from None
    except FinTSError as exc:
        logger.warning("FinTS-Fehler: %s", type(exc).__name__)
        raise BankRefused(_with_bank_note("Die Bank hat den Auftrag abgelehnt.")) from None
    except Exception as exc:
        # python-fints wirft fuer 9xxx-Antworten ein nacktes Exception mit dem
        # repr der ganzen Antwort - der Text bleibt deshalb draussen. Alles
        # andere ist ein Programmfehler und bleibt unuebersetzt sichtbar.
        if type(exc) is not Exception or not str(exc).startswith("Error response"):
            raise
        logger.warning("Die Bank hat einen Auftrag mit einer Fehlermeldung abgelehnt.")
        raise BankRefused(_with_bank_note("Die Bank hat den Auftrag abgelehnt.")) from None


def _is_decoupled(parameter: Any) -> bool:
    zka_id = str(getattr(parameter, "zka_id", "") or "").lower()
    return (
        getattr(parameter, "decoupled_max_poll_number", None) is not None
        or zka_id.startswith("decoupled")
    )


def _needs_medium(parameter: Any) -> bool:
    """Wie FinTS3PinTanClient.is_tan_media_required, nur je Verfahren statt
    fuer das gerade gewaehlte."""
    from fints.formals import DescriptionRequired

    supported = getattr(parameter, "supported_media_number", None)
    return (
        supported is not None
        and supported > 1
        and getattr(parameter, "description_required", None) == DescriptionRequired.MUST
    )


class FintsGateway:
    """BankGateway mit python-fints."""

    def __init__(self, product: Product) -> None:
        self._product = product

    def _client(
        self,
        creds: Credentials,
        state: bytes | None,
        bank_messages: list[str] | None = None,
    ) -> Any:
        import requests
        from fints.client import FinTS3PinTanClient

        client = FinTS3PinTanClient(
            creds.bank_code,
            creds.login_name,
            creds.pin.reveal(),
            creds.server_url,
            customer_id=creds.customer_id or None,
            product_id=self._product.product_id,
            product_version=self._product.version[:5],
            from_data=state,
        )

        class _TimeoutSession(requests.Session):
            def request(self, *args: Any, **kwargs: Any) -> Any:
                kwargs.setdefault("timeout", _HTTP_TIMEOUT_SECONDS)
                return super().request(*args, **kwargs)

        client.connection.session = _TimeoutSession()

        if bank_messages is not None:

            def _remember(_segment: Any, response: Any) -> None:
                code = str(getattr(response, "code", "") or "")
                if code[:1] in ("3", "9"):
                    bank_messages.append(f"{code} {getattr(response, 'text', '')}".strip())

            client.add_response_callback(_remember)
        return client

    def discover(self, creds: Credentials, state: bytes | None) -> tuple[list[TanOption], bytes]:
        """TAN-Verfahren, die die Bank diesem Zugang anbietet. Braucht keine
        Freigabe - die Bank liefert die Liste bei einer Anmeldung ohne TAN."""
        messages: list[str] = []
        # Ohne alten Zustand: ein gespeichertes Verfahren wuerde die Abfrage
        # sonst ueberspringen (fetch_tan_mechanisms prueft genau das).
        client = self._client(creds, None, messages)
        with _translated_errors(messages):
            client.fetch_tan_mechanisms()
            mechanisms = client.get_tan_mechanisms()
            options = [
                TanOption(
                    code=str(code),
                    name=str(getattr(parameter, "name", "") or code),
                    decoupled=_is_decoupled(parameter),
                    needs_medium=_needs_medium(parameter),
                    first_poll_seconds=_optional_int(
                        getattr(parameter, "wait_before_first_poll", None)
                    ),
                    next_poll_seconds=_optional_int(
                        getattr(parameter, "wait_before_next_poll", None)
                    ),
                )
                for code, parameter in mechanisms.items()
                if str(code) != "999"
            ]
            return options, client.deconstruct(including_private=True)

    def tan_media(
        self, creds: Credentials, state: bytes | None, mechanism: str
    ) -> tuple[list[str], bytes]:
        messages: list[str] = []
        client = self._client(creds, state, messages)
        with _translated_errors(messages):
            client.set_tan_mechanism(mechanism)
            _usage, media = client.get_tan_media()
            names = [
                str(medium.tan_medium_name)
                for medium in media
                if getattr(medium, "tan_medium_name", None)
            ]
            return names, client.deconstruct(including_private=True)

    @contextmanager
    def session(
        self,
        creds: Credentials,
        state: bytes | None,
        mechanism: str,
        medium: str | None,
        waiter: TanWaiter,
    ) -> Iterator[_FintsSession]:
        from fints.client import NeedTANResponse

        messages: list[str] = []
        client = self._client(creds, state, messages)
        with _translated_errors(messages):
            client.set_tan_mechanism(mechanism)
            if medium is not None:
                client.selected_tan_medium = medium
            session = _FintsSession(client, waiter, messages)
            with client:
                # Seit PSD2 kann schon die Anmeldung eine Freigabe verlangen
                # (alle 90 bis 180 Tage). Die Bank hat die Push-Nachricht dann
                # bereits verschickt; hier wird nur noch auf sie gewartet.
                attempt = 0
                while isinstance(client.init_tan_response, NeedTANResponse):
                    pending = client.init_tan_response
                    if not pending.decoupled:
                        raise TanInputRequired(_input_required_text())
                    waiter(str(pending.challenge or ""), attempt)
                    attempt += 1
                    client.init_tan_response = client.send_tan(pending, "")
                yield session
            session.final_state = client.deconstruct(including_private=True)


def _input_required_text() -> str:
    return (
        "Das gewählte TAN-Verfahren verlangt eine eingetippte TAN. Unterstützt ist nur die "
        "Freigabe in der Banking-App (z. B. pushTAN oder SecureGo plus) – bitte unter "
        "Einstellungen › Bankverbindungen ein App-Verfahren wählen."
    )


class _FintsSession:
    def __init__(self, client: Any, waiter: TanWaiter, messages: list[str]) -> None:
        self._client = client
        self._waiter = waiter
        self._messages = messages
        self.final_state: bytes | None = None

    def _resolve(self, response: Any) -> Any:
        from fints.client import NeedTANResponse

        attempt = 0
        while isinstance(response, NeedTANResponse):
            if not response.decoupled:
                raise TanInputRequired(_input_required_text())
            self._waiter(str(response.challenge or ""), attempt)
            attempt += 1
            response = self._client.send_tan(response, "")
        return response

    def accounts(self) -> list[BankAccountRef]:
        accounts = self._resolve(self._client.get_sepa_accounts())
        labels: dict[str, str] = {}
        for upd in self._client.upd.find_segments("HIUPD"):
            iban = "".join(str(getattr(upd, "iban", "") or "").split()).upper()
            name = getattr(upd, "account_product_name", None)
            if iban and name:
                labels[iban] = str(name).strip()
        result: list[BankAccountRef] = []
        for account in accounts or []:
            account_iban = "".join(str(account.iban or "").split()).upper() or None
            result.append(
                BankAccountRef(
                    iban=account_iban,
                    bic=account.bic,
                    account_number=account.accountnumber,
                    subaccount=account.subaccount,
                    bank_code=account.blz,
                    label=labels.get(account_iban or ""),
                )
            )
        return result

    def statements(self, account: BankAccountRef, start: date, end: date) -> Statement:
        """Gebuchte Umsaetze - bevorzugt als camt.052 (ISO 20022, vollstaendigere
        Felder), sonst als MT940. Vorgemerkte Umsaetze bleiben draussen: sie
        aendern sich noch und wuerden beim naechsten Abruf als neue Buchung
        wiederkommen."""
        from fints.exceptions import FinTSUnsupportedOperation
        from fints.models import SEPAAccount

        sepa = SEPAAccount(
            account.iban, account.bic, account.account_number, account.subaccount,
            account.bank_code,
        )
        try:
            response = self._resolve(self._client.get_transactions_xml(sepa, start, end))
        except FinTSUnsupportedOperation:
            raw = self._resolve(self._raw_mt940(sepa, start, end))
            return Statement("mt940", [str(raw or "").encode("latin-1", errors="replace")])
        booked, _pending = response
        return Statement("camt", [bytes(doc) for doc in booked if doc])

    def _raw_mt940(self, sepa: Any, start: date, end: date) -> Any:
        """MT940 als Text statt als geparste Objekte.

        python-fints' get_transactions liefert nur fertig geparste Objekte der
        mt-940-Bibliothek; der Importparser des Workers braucht den Text
        (mitsamt Saldenprobe). Nachgebaut aus FinTS3Client._get_transactions_mt940
        - einschliesslich der '@@'-Zeilentrenner, die manche Banken statt echter
        Zeilenumbrueche schicken."""
        from fints.segments.statement import HKKAZ5, HKKAZ6, HKKAZ7

        client = self._client
        with client._get_dialog() as dialog:
            hkkaz = client._find_highest_supported_command(HKKAZ5, HKKAZ6, HKKAZ7)
            return client._fetch_with_touchdowns(
                dialog,
                lambda touchdown: hkkaz(
                    account=hkkaz._fields["account"].type.from_sepa_account(sepa),
                    all_accounts=False,
                    date_start=start,
                    date_end=end,
                    touchdown_point=touchdown,
                ),
                lambda responses: "".join(
                    seg.statement_booked.decode("iso-8859-1") for seg in responses
                ).replace("@@", "\r\n"),
                "HIKAZ",
            )


GatewayFactory = Callable[[Product], BankGateway]


def default_gateway(product: Product) -> BankGateway:
    return FintsGateway(product)
