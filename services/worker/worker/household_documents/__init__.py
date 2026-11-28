"""Haushalts-DMS im Worker: Dokumente lesen, Typ erkennen, Vertragsfelder
mit Fundstellen auslesen.

Die Lesestufen (Textebene, OCR, Bildlesung, Wortgeometrie) kommen per Import
aus worker.health_documents; die Gesundheitstabellen werden hier nie
angefasst. services/api kommt wie dort ueber PYTHONPATH.
"""
