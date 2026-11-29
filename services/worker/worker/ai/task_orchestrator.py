"""Session-Grenze fuer die generische KI-Warteschlange."""

from uuid import UUID

from worker.ai.task_processor import AILane, drain_household_queue, recover_stale_tasks
from worker.db import get_session_factory


async def drain_queue(household_id: str | UUID, *, lane: AILane = "background") -> None:
    session_factory = get_session_factory()
    async with session_factory() as session:
        await drain_household_queue(session, UUID(str(household_id)), lane=lane)


async def recover_queues() -> list[tuple[UUID, AILane]]:
    session_factory = get_session_factory()
    async with session_factory() as session:
        return await recover_stale_tasks(session)
