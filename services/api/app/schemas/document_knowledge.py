"""Manuell erfasste Wissensquellen fuer die Haushalts-Dokumentablage."""

from datetime import date
from urllib.parse import urlsplit
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.schemas.household_document import HouseholdDocumentDetail

MAX_KNOWLEDGE_TEXT_LENGTH = 40_000
MAX_KNOWLEDGE_URL_LENGTH = 2048


class KnowledgeDocumentCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str = Field(min_length=1, max_length=200)
    text: str = Field(min_length=1, max_length=MAX_KNOWLEDGE_TEXT_LENGTH)
    source_url: str | None = Field(default=None, max_length=MAX_KNOWLEDGE_URL_LENGTH)
    source_date: date | None = None
    collection_id: UUID | None = None

    @field_validator("title")
    @classmethod
    def _title(cls, value: str) -> str:
        if not value.strip() or not value.isprintable():
            raise ValueError("Ein lesbarer Titel ist erforderlich.")
        return value.strip()

    @field_validator("text")
    @classmethod
    def _body(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Ein nicht leerer Text ist erforderlich.")
        # Nur die gebraeuchlichen Zeilenumbrueche vereinheitlichen. Der Inhalt
        # wird nicht zusammengefasst oder von einem Modell umgeschrieben.
        return value.replace("\r\n", "\n").replace("\r", "\n")

    @field_validator("source_url")
    @classmethod
    def _url(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        value = value.strip()
        if any(character.isspace() or not character.isprintable() for character in value):
            raise ValueError("Die Quell-URL darf keine Leer- oder Steuerzeichen enthalten.")
        try:
            parts = urlsplit(value)
            # Die URL ist reine Metadatenangabe. Zugangsdaten gehoeren nicht
            # in eine gemeinsam sichtbare Haushaltsnotiz.
            if (
                parts.scheme.lower() not in ("http", "https")
                or not parts.hostname
                or parts.username is not None
                or parts.password is not None
            ):
                raise ValueError("Keine oeffentliche HTTP(S)-Adressform.")
            _ = parts.port  # Erkennt auch syntaktisch ungueltige Portnummern.
        except ValueError as exc:
            raise ValueError("Nur HTTP(S)-Quell-URLs ohne Zugangsdaten.") from exc
        return value


class KnowledgeDocumentResult(BaseModel):
    document: HouseholdDocumentDetail
    reused: bool = False
