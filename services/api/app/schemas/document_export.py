"""Vorschau eines begrenzten, portablen DMS-Exports."""

from pydantic import BaseModel


class DocumentExportInfo(BaseModel):
    total_documents: int
    total_size_bytes: int
    offset: int
    limit: int
    batch_documents: int
    batch_size_bytes: int
    max_size_bytes: int
    exportable: bool
    # Bindet den Download an die gerade betrachtete Auswahl. Aendert sich der
    # Bestand zwischen Vorschau und Klick, muss zunaechst neu geprueft werden.
    selection: str
