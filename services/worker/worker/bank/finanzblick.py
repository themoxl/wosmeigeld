"""Abruf ueber finanzblick (Buhl): anmelden, Konten lesen, CSV je Konto holen.

finanzblick haelt die Bankkonten selbst aktuell - mit gespeicherter PIN und
eingeschalteter automatischer Umsatzabfrage auch bei geschlossener App. Der
Worker holt sich hier nur, was finanzblick schon hat: dieselbe Kontenliste und
denselben CSV-Export, den die finanzblick-Weboberflaeche anbietet ("CSV
herunterladen" im Drei-Punkte-Menue einer Buchungsliste).

Die Schnittstelle ist die der Weboberflaeche und nicht als oeffentliche API
dokumentiert. Deshalb steht alles, was sie kennt, in dieser einen Datei, und
jede Antwort wird geprueft, bevor sie weitergeht - eine geaenderte
Schnittstelle soll als klarer Fehler auffallen, nie als stillschweigend falsch
zugeordnete Buchungen.

Der Worker meldet sich mit eigenem Namen (User-Agent "wosmeigeld/...") an,
nicht als Browser verkleidet.
"""

from __future__ import annotations

import csv
import io
import logging
from dataclasses import dataclass
from datetime import date, datetime
from types import TracebackType
from typing import Any

import httpx
from app.bank.sealing import Pin
from app.core.version import app_version

from worker.bank.gateway import BankRefused, BankUnreachable, PinRejected

logger = logging.getLogger(__name__)

FINANZBLICK_API = "https://finanzblickx.buhl.de/api/"
_TIMEOUT = httpx.Timeout(60.0, connect=15.0)


@dataclass(frozen=True)
class FinanzblickAccount:
    id: str
    iban: str | None
    bank_code: str | None
    product_name: str | None
    account_type: str | None
    updated_at: datetime | None
    autobanking_failed: bool
    archived: bool

    def label(self) -> str:
        return (self.product_name or self.account_type or "Konto").strip()[:80]


def _parse_utc(value: Any) -> datetime | None:
    if not value:
        return None
    text = str(value).strip().replace("Z", "+00:00")
    try:
        return datetime.fromisoformat(text)
    except ValueError:
        return None


def _clean_iban(value: Any) -> str | None:
    cleaned = "".join(str(value or "").split()).upper()
    return cleaned or None


_LOGIN_REFUSALS = {
    "MailAddressNotConfirmed": (
        "Die E-Mail-Adresse des buhl:Kontos ist noch nicht bestätigt – bitte den Link in "
        "der Bestätigungsmail von Buhl öffnen."
    ),
    "AgreementsMissing": (
        "finanzblick möchte neue Nutzungsbedingungen bestätigt haben – bitte einmal in der "
        "finanzblick-App oder im Browser anmelden und zustimmen."
    ),
    "AppDisabled": "finanzblick ist für dieses buhl:Konto nicht freigeschaltet.",
}


class FinanzblickClient:
    """Eine Sitzung bei finanzblick. Als async-Kontextmanager: Anmeldung beim
    Betreten, Abmeldung beim Verlassen."""

    def __init__(
        self,
        email: str,
        password: Pin,
        *,
        base_url: str = FINANZBLICK_API,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._email = email
        self._password = password
        self._base = base_url
        self._client = httpx.AsyncClient(
            timeout=_TIMEOUT,
            transport=transport,
            headers={
                "Accept": "application/json",
                "User-Agent": f"wosmeigeld/{app_version()} (Abruf eigener Konten)",
            },
        )
        self._token: str | None = None

    async def __aenter__(self) -> FinanzblickClient:
        try:
            await self._login()
        except BaseException:
            await self._client.aclose()
            raise
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        try:
            if self._token:
                await self._client.post(self._base + "auth/user/logout",
                                        headers=self._auth())
        except httpx.HTTPError:
            pass  # Abmelden ist Hoeflichkeit; die Sitzung laeuft ohnehin ab.
        finally:
            self._token = None
            await self._client.aclose()

    def _auth(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._token}"}

    async def _request(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        try:
            response = await self._client.request(method, self._base + path, **kwargs)
        except httpx.HTTPError as exc:
            logger.warning("finanzblick nicht erreichbar: %s", type(exc).__name__)
            raise BankUnreachable(
                "finanzblick war nicht erreichbar. Später erneut versuchen."
            ) from None
        if response.status_code >= 500:
            raise BankUnreachable(
                f"finanzblick hat gerade ein Problem (HTTP {response.status_code}). Später "
                "erneut versuchen."
            )
        return response

    async def _login(self) -> None:
        response = await self._request(
            "POST",
            "auth/user/loginWithCredentials",
            json={
                "userEmail": self._email,
                "userPassword": self._password.reveal(),
                "platform": "Web",
                "redirectFromApp": None,
            },
        )
        try:
            body = response.json()
        except ValueError:
            body = {}
        if response.status_code != 200 or not isinstance(body, dict):
            raise BankRefused(
                f"finanzblick hat die Anmeldung nicht angenommen (HTTP {response.status_code}) "
                "– vermutlich hat sich die Schnittstelle geändert."
            )
        state = str(body.get("state") or "")
        if state in ("CredentialsWrong", "UnknownUser"):
            raise PinRejected(
                "finanzblick hat E-Mail oder Passwort abgelehnt. Der Abruf ist angehalten, bis "
                "unter Einstellungen › Bankverbindungen das richtige Passwort hinterlegt ist."
            )
        if state != "Success" or not body.get("token"):
            fallback = (
                f"Die Anmeldung bei finanzblick ist gescheitert ({state or 'ohne Angabe'})."
            )
            raise BankRefused(_LOGIN_REFUSALS.get(state, fallback))
        self._token = str(body["token"])

    async def accounts(self) -> list[FinanzblickAccount]:
        response = await self._request("GET", "accounts/accountbases", headers=self._auth())
        if response.status_code != 200:
            raise BankRefused(
                f"finanzblick hat die Kontenliste verweigert (HTTP {response.status_code})."
            )
        data = response.json()
        if not isinstance(data, list):
            raise BankRefused("finanzblick hat die Kontenliste in unbekannter Form geliefert.")
        result: list[FinanzblickAccount] = []
        for item in data:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            result.append(
                FinanzblickAccount(
                    id=str(item["id"]),
                    iban=_clean_iban(item.get("iban")),
                    bank_code=str(item.get("bankCode") or "") or None,
                    product_name=str(item.get("productName") or "") or None,
                    account_type=str(item.get("type") or "") or None,
                    updated_at=_parse_utc(item.get("lastUpdateDateUtc")),
                    autobanking_failed=bool(item.get("autobankingFailed")),
                    archived=bool(item.get("isArchiveAccount")),
                )
            )
        return result

    async def export_csv(self, account: FinanzblickAccount, start: date, end: date) -> bytes:
        """CSV-Export eines Kontos, genau wie "CSV herunterladen" in finanzblick.

        Prueft, dass die Datei wirklich zu diesem Konto gehoert: die Spalte
        "Konto" nennt die eigene IBAN. Weicht sie ab, ist das ein Fehler -
        lieber kein Abruf als Buchungen im falschen Konto."""
        response = await self._request(
            "GET",
            f"importexport/Export/csv/{account.id}",
            headers=self._auth(),
            params={
                "StartDate": f"{start.isoformat()}T00:00:00.000Z",
                "EndDate": f"{end.isoformat()}T23:59:59.000Z",
            },
        )
        if response.status_code != 200:
            raise BankRefused(
                f"finanzblick hat den Export verweigert (HTTP {response.status_code})."
            )
        content = response.content
        _check_export(content, account)
        return content


def _check_export(content: bytes, account: FinanzblickAccount) -> None:
    text = content.decode("utf-8-sig", errors="replace")
    rows = list(csv.reader(io.StringIO(text), delimiter=";"))
    if not rows:
        return
    header = [cell.strip().lower() for cell in rows[0]]
    if "buchungsdatum" not in header or "betrag" not in header:
        raise BankRefused(
            "finanzblick hat einen Export in unbekannter Form geliefert (Spalten fehlen)."
        )
    if "konto" not in header or not account.iban:
        return
    index = header.index("konto")
    for row in rows[1:]:
        if len(row) > index:
            own = _clean_iban(row[index])
            if own and own != account.iban:
                raise BankRefused(
                    "finanzblick hat Buchungen eines anderen Kontos geliefert – der Abruf "
                    "wurde verworfen."
                )
