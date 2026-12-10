"""Verwahrung des Paperless-Schluessels.

Gleiches Verfahren wie die Bankzugaenge (app/bank/sealing.py): AES-GCM, an
Haushalt, Verbindung und Feld gebunden. Eigenes Feld ("paperless_token"), damit
ein Paperless-Schluessel nie als PIN lesbar ist und umgekehrt.
"""

from __future__ import annotations

from typing import Final
from uuid import UUID

from app.bank import sealing
from app.bank.sealing import Pin

_FIELD: Final = "paperless_token"
# Paperless-Schluessel (Django REST Framework) sind 40 Hexzeichen; etwas Luft
# fuer kuenftige Formate, aber keine ganze Textdatei.
TOKEN_MAX_LENGTH: Final = 200
TOKEN_MIN_LENGTH: Final = 16


class PaperlessSecretError(ValueError):
    """Schluessel fehlt, ist unbrauchbar oder nicht lesbar - der Text sagt, was zu tun ist."""


def check_token(raw: str | None) -> str:
    token = str(raw or "").strip()
    if token.lower().startswith("token "):
        token = token[6:].strip()
    if not token:
        raise PaperlessSecretError("Kein Paperless-Schlüssel eingegeben.")
    if len(token) < TOKEN_MIN_LENGTH or len(token) > TOKEN_MAX_LENGTH:
        raise PaperlessSecretError(
            "Das sieht nicht nach einem Paperless-Schlüssel aus (in Paperless unter "
            "Profil › API-Schlüssel, 40 Zeichen)."
        )
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in token):
        raise PaperlessSecretError(
            "Der Schlüssel enthält Leer- oder Steuerzeichen – beim Einfügen ist vermutlich "
            "etwas mitgekommen."
        )
    return token


def token_hint(token: str) -> str:
    return f"…{token[-4:]}"


def seal_token(household_id: UUID, connection_id: UUID, token: str) -> str:
    try:
        return sealing.seal(
            household_id, connection_id, _FIELD, check_token(token).encode("utf-8")
        )
    except sealing.BankSecretError as exc:
        raise PaperlessSecretError(str(exc)) from exc


def unseal_token(household_id: UUID, connection_id: UUID, blob: str) -> Pin:
    try:
        return Pin(sealing.unseal(household_id, connection_id, _FIELD, blob).decode("utf-8"))
    except (sealing.BankSecretError, UnicodeDecodeError) as exc:
        raise PaperlessSecretError(
            "Der hinterlegte Paperless-Schlüssel ist nicht lesbar (beschädigt oder das "
            "Servergeheimnis wurde erneuert) – bitte unter Einstellungen › Paperless neu "
            "eingeben."
        ) from exc
