"""Bankabruf per FinTS: was API und Worker gemeinsam brauchen.

Kein FastAPI und kein app.services hier: der Worker laedt dieses Paket ueber
den gemeinsamen Kern (PYTHONPATH), so wie app/llm/keys.py."""
