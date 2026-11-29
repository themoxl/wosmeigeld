"""Der Worker benutzt pro Actor eine neue asyncio-Ereignisschleife."""

import asyncio
from concurrent.futures import ThreadPoolExecutor

import psycopg
import pytest
from sqlalchemy import text
from sqlalchemy.pool import NullPool

from worker.db import get_engine, get_session_factory


def test_worker_engine_does_not_reuse_async_connections() -> None:
    # Ein einziger AsyncEngine pro Prozess ist nur dann loop-uebergreifend
    # nutzbar, wenn keine Verbindungen fuer spaetere Jobs im Pool verbleiben.
    assert isinstance(get_engine().pool, NullPool)
    assert get_engine() is get_engine()
    assert get_session_factory() is get_session_factory()


async def _query() -> int:
    async with get_session_factory()() as session:
        return int((await session.execute(text("select 1"))).scalar_one())


def _run_query() -> int:
    return asyncio.run(_query())


def test_worker_database_queries_across_actor_loops(
    _cleanup_connection: psycopg.Connection | None,
) -> None:
    if _cleanup_connection is None:
        pytest.skip("Lokale PostgreSQL-Testdatenbank nicht erreichbar")

    # Erst nacheinander (geschlossene Schleife), dann in verschiedenen
    # Threads mit jeweils eigener Schleife wie bei Dramatiq.
    assert [_run_query(), _run_query()] == [1, 1]
    with ThreadPoolExecutor(max_workers=2) as executor:
        futures = [executor.submit(_run_query) for _ in range(4)]
        assert [future.result(timeout=10) for future in futures] == [1, 1, 1, 1]
