"""Verschluesselung der Bankzugaenge: PIN, FinTS-Zustand und Kontodaten.

Gleiches Verfahren wie bei den KI-Schluesseln (app/llm/keys.py): AES-GCM mit
einem Schluessel, der per HKDF aus SUPABASE_JWT_SECRET abgeleitet wird und nie
in der Datenbank liegt. Eigener Ableitungszweck (_INFO), damit ein Geheimtext
der einen Art nie als der anderen Art lesbar ist.

Jeder Geheimtext ist an Haushalt, Verbindung und Feld gebunden (zusaetzliche
Daten der Verschluesselung): eine PIN laesst sich weder in eine andere Zeile
noch in ein anderes Feld kopieren.

Wird SUPABASE_JWT_SECRET erneuert, sind hinterlegte Zugaenge nicht mehr
lesbar. Das meldet BankSecretError mit Abhilfe ("PIN neu eingeben"), statt
still als "kein Zugang" zu gelten.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
from typing import Final
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from app.core.config import get_settings

_NONCE_BYTES: Final = 12
_KEY_BYTES: Final = 32
_INFO: Final = b"finanzplaner/bankzugang/v1"
_KEY_INFO: Final = b"finanzplaner/bankkonto-kennung/v1"

# Laengste PIN, die angenommen wird. FinTS-PINs sind kurz (meist 5-20
# Zeichen); eine laengere Eingabe ist fast sicher etwas anderes als eine PIN.
PIN_MAX_LENGTH: Final = 64
# Ein finanzblick-Passwort (buhl:Konto) darf laenger sein als eine Bank-PIN.
PASSWORD_MAX_LENGTH: Final = 128


class BankSecretError(ValueError):
    """Geheimnis fehlt, ist unbrauchbar oder nicht lesbar - der Text sagt, was zu tun ist."""


class Pin:
    """Eine entschluesselte PIN.

    Absichtlich keine dataclass: repr() und str() zeigen nie den Wert, damit
    sie weder in einem Log noch in einer Fehlermeldung landet. Den Wert gibt
    nur reveal() heraus - an genau einer Stelle, beim Bau des FinTS-Clients."""

    __slots__ = ("_value",)

    def __init__(self, value: str) -> None:
        self._value = value

    def reveal(self) -> str:
        return self._value

    def __repr__(self) -> str:
        return "Pin(…)"

    __str__ = __repr__


def check_pin(raw: str | None, max_length: int = PIN_MAX_LENGTH) -> str:
    """Eine PIN wird nie umgeformt (kein strip im Inneren, keine
    Grossschreibung) - nur offensichtlich Mitkopiertes am Rand faellt weg."""
    pin = str(raw or "").strip()
    if not pin:
        raise BankSecretError("Keine PIN bzw. kein Passwort eingegeben.")
    if len(pin) > max_length:
        raise BankSecretError("Die Eingabe ist ungewöhnlich lang – bitte prüfen.")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in pin):
        raise BankSecretError(
            "Die PIN enthält Steuerzeichen – beim Einfügen ist vermutlich etwas mitgekommen."
        )
    return pin


def _secret() -> bytes:
    secret = get_settings().supabase_jwt_secret
    if not secret:
        raise BankSecretError(
            "Auf dem Server fehlt SUPABASE_JWT_SECRET – ohne dieses Geheimnis lässt sich kein "
            "Bankzugang verschlüsseln oder lesen."
        )
    return secret.encode("utf-8")


def _derive(info: bytes) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=_KEY_BYTES, salt=None, info=info).derive(
        _secret()
    )


def _associated(household_id: UUID, connection_id: UUID, field: str) -> bytes:
    return f"{household_id}|{connection_id}|{field}".encode()


def seal(household_id: UUID, connection_id: UUID, field: str, plaintext: bytes) -> str:
    nonce = os.urandom(_NONCE_BYTES)
    sealed = AESGCM(_derive(_INFO)).encrypt(
        nonce, plaintext, _associated(household_id, connection_id, field)
    )
    return base64.b64encode(nonce + sealed).decode("ascii")


def unseal(household_id: UUID, connection_id: UUID, field: str, blob: str) -> bytes:
    # Ausserhalb des try: ein fehlendes Servergeheimnis ist ein eigener Grund.
    key = _derive(_INFO)
    try:
        raw = base64.b64decode(blob, validate=True)
        return AESGCM(key).decrypt(
            raw[:_NONCE_BYTES], raw[_NONCE_BYTES:], _associated(household_id, connection_id, field)
        )
    except (InvalidTag, ValueError) as exc:
        raise BankSecretError(
            "Der hinterlegte Bankzugang ist nicht lesbar (beschädigt oder das Servergeheimnis "
            "wurde erneuert) – bitte unter Einstellungen › Bankverbindungen die PIN neu eingeben."
        ) from exc


def seal_pin(
    household_id: UUID, connection_id: UUID, pin: str, max_length: int = PIN_MAX_LENGTH
) -> str:
    return seal(household_id, connection_id, "pin", check_pin(pin, max_length).encode("utf-8"))


def unseal_pin(household_id: UUID, connection_id: UUID, blob: str) -> Pin:
    try:
        return Pin(unseal(household_id, connection_id, "pin", blob).decode("utf-8"))
    except UnicodeDecodeError as exc:
        raise BankSecretError("Die hinterlegte PIN ist beschädigt – bitte neu eingeben.") from exc


def account_key(household_id: UUID, connection_id: UUID, identity: str) -> str:
    """Wiedererkennungsmerkmal eines Bankkontos (HMAC statt Klartext).

    Ein schlichter Hash einer IBAN liesse sich bei bekannter Bankleitzahl
    durchprobieren; der HMAC braucht dafuer das Servergeheimnis."""
    message = f"{household_id}|{connection_id}|{identity}".encode()
    return hmac.new(_derive(_KEY_INFO), message, hashlib.sha256).hexdigest()


def mask_iban(iban: str | None) -> str | None:
    """'DE…1234' - genug, um das Konto wiederzuerkennen, zu wenig, um es zu nutzen."""
    cleaned = "".join(str(iban or "").split()).upper()
    if len(cleaned) < 8:
        return None
    return f"{cleaned[:2]}…{cleaned[-4:]}"
