"""Die python-fints-Schicht (worker/bank/gateway.py) ohne Bank: Fehler-
uebersetzung, Warten auf App-Freigaben, MT940-Rohtext, Clientaufbau."""

from __future__ import annotations

from contextlib import contextmanager
from datetime import date
from types import SimpleNamespace
from typing import Any

import pytest
from app.bank.sealing import Pin
from fints.client import NeedTANResponse
from fints.exceptions import (
    FinTSClientPINError,
    FinTSClientTemporaryAuthError,
    FinTSConnectionError,
    FinTSUnsupportedOperation,
)
from fints.formals import DescriptionRequired

from worker.bank import gateway
from worker.bank.gateway import (
    AccessLocked,
    BankAccountRef,
    BankRefused,
    BankUnreachable,
    Credentials,
    FintsGateway,
    PinRejected,
    Product,
    TanInputRequired,
    _FintsSession,
    _is_decoupled,
    _needs_medium,
    _translated_errors,
)

ACCOUNT = BankAccountRef("DE02120300000000202051", "BYLADEM1001", "0000202051", None, "12030000")


def _need_tan(decoupled: bool) -> NeedTANResponse:
    return NeedTANResponse(
        None, SimpleNamespace(challenge="Bitte in der App freigeben"), "_continue",
        decoupled=decoupled,
    )


def test_pin_and_lock_errors_become_their_own_kinds() -> None:
    with pytest.raises(PinRejected, match="neue PIN"), _translated_errors():
        raise FinTSClientPINError("x")
    with pytest.raises(AccessLocked), _translated_errors():
        raise FinTSClientTemporaryAuthError("x")
    with pytest.raises(BankUnreachable, match="FinTS-Adresse"), _translated_errors():
        raise FinTSConnectionError("x")


def test_bank_refusals_never_repeat_the_raw_response() -> None:
    with pytest.raises(BankRefused) as caught, _translated_errors(["9050 Nachricht fehlerhaft"]):
        raise Exception("Error response: <HIRMS ... DE02120300000000202051 ...>")
    assert "DE0212" not in str(caught.value)
    assert "9050 Nachricht fehlerhaft" in str(caught.value)


def test_programming_errors_stay_visible() -> None:
    with pytest.raises(ValueError, match="Fehler im Code"), _translated_errors():
        raise ValueError("Fehler im Code")


def test_decoupled_and_medium_detection() -> None:
    assert _is_decoupled(SimpleNamespace(decoupled_max_poll_number=999, zka_id=None))
    assert _is_decoupled(SimpleNamespace(decoupled_max_poll_number=None, zka_id="DecoupledPush"))
    assert not _is_decoupled(SimpleNamespace(decoupled_max_poll_number=None, zka_id="HHD"))
    assert _needs_medium(SimpleNamespace(supported_media_number=2,
                                         description_required=DescriptionRequired.MUST))
    assert not _needs_medium(SimpleNamespace(supported_media_number=1,
                                             description_required=DescriptionRequired.MUST))


class _FakeClient:
    def __init__(self, responses: list[Any]) -> None:
        self._responses = responses
        self.sent: list[str] = []

    def send_tan(self, challenge: Any, tan: str) -> Any:
        self.sent.append(tan)
        return self._responses.pop(0)


def test_session_polls_an_app_approval_until_it_is_granted() -> None:
    client = _FakeClient([_need_tan(True), ["ergebnis"]])
    attempts: list[tuple[str, int]] = []
    session = _FintsSession(client, lambda challenge, attempt: attempts.append(
        (challenge, attempt)), [])

    assert session._resolve(_need_tan(True)) == ["ergebnis"]
    assert attempts == [("Bitte in der App freigeben", 0), ("Bitte in der App freigeben", 1)]
    assert client.sent == ["", ""]


def test_session_refuses_typed_tans() -> None:
    session = _FintsSession(_FakeClient([]), lambda *_: None, [])
    with pytest.raises(TanInputRequired, match="App"):
        session._resolve(_need_tan(False))


def test_statements_prefer_camt_and_skip_pending() -> None:
    class Client(_FakeClient):
        def get_transactions_xml(self, account: Any, start: date, end: date) -> Any:
            assert account.iban == ACCOUNT.iban
            return [b"<booked-1/>", b"<booked-2/>"], [b"<pending/>"]

    session = _FintsSession(Client([]), lambda *_: None, [])
    statement = session.statements(ACCOUNT, date(2026, 12, 1), date(2026, 12, 6))
    assert statement.format == "camt"
    assert statement.documents == [b"<booked-1/>", b"<booked-2/>"]


def test_statements_fall_back_to_raw_mt940_with_real_line_breaks() -> None:
    class Segment:
        _fields = {"account": SimpleNamespace(type=SimpleNamespace(
            from_sepa_account=lambda acc: acc))}

        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class Client(_FakeClient):
        @contextmanager
        def _get_dialog(self) -> Any:
            yield "dialog"

        def get_transactions_xml(self, *args: Any) -> Any:
            raise FinTSUnsupportedOperation("kein HKCAZ")

        def _find_highest_supported_command(self, *classes: Any) -> Any:
            return Segment

        def _fetch_with_touchdowns(self, dialog: Any, factory: Any, processor: Any,
                                   *args: Any) -> Any:
            segment = factory(None)
            assert segment.kwargs["date_start"] == date(2026, 12, 1)
            responses = [
                SimpleNamespace(statement_booked=":20:STARTUMS@@:25:12030000/202051@@"
                                .encode("iso-8859-1")),
                SimpleNamespace(statement_booked=":61:2612011201D4,2NMSCNONREF@@"
                                .encode("iso-8859-1")),
            ]
            return processor(responses)

    session = _FintsSession(Client([]), lambda *_: None, [])
    statement = session.statements(ACCOUNT, date(2026, 12, 1), date(2026, 12, 6))
    assert statement.format == "mt940"
    assert statement.documents == [
        b":20:STARTUMS\r\n:25:12030000/202051\r\n:61:2612011201D4,2NMSCNONREF\r\n"
    ]


def test_client_carries_product_and_a_request_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    creds = Credentials("12030000", "https://fints.example.test/fints", "max", None,
                        Pin("12345"))
    client = FintsGateway(Product("TESTPRODUKT", "0.3.1-dev"))._client(creds, None)
    assert client.product_name == "TESTPRODUKT"
    assert client.product_version == "0.3.1"

    seen: dict[str, Any] = {}

    def fake_request(self: Any, method: str, url: str, **kwargs: Any) -> Any:
        seen.update(kwargs)
        raise gateway.BankUnreachable("abgefangen")

    import requests

    monkeypatch.setattr(requests.Session, "request", fake_request)
    with pytest.raises(gateway.BankUnreachable):
        client.connection.session.post("https://fints.example.test/fints", data=b"")
    assert seen["timeout"] == gateway._HTTP_TIMEOUT_SECONDS


def test_pin_never_shows_in_repr() -> None:
    creds = Credentials("12030000", "https://fints.example.test/fints", "max", None,
                        Pin("geheim"))
    assert "geheim" not in repr(creds)
