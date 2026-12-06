from typing import Literal
from unittest.mock import Mock

import pytest
from pydantic import ValidationError

from worker import launcher
from worker.config import Settings
from worker.launcher import Pool, pools


@pytest.mark.parametrize(("profile", "total_slots", "groups"), [
    ("sparsam", 3, 2),
    ("balanced", 6, 5),
    ("performance", 11, 5),
])
def test_each_profile_reserves_interactive_capacity_and_consumes_all_queues(
    profile: Literal["sparsam", "balanced", "performance"], total_slots: int, groups: int,
) -> None:
    settings = Settings(worker_profile=profile, _env_file=None)
    plan = pools(settings)
    assert len(plan) == groups
    assert sum(pool.processes * pool.threads for pool in plan) == total_slots
    assert plan[0].queues == ("interactive",)
    actual_queues = [name for pool in plan for name in pool.queues]
    assert sorted(actual_queues) == [
        "bank", "default", "documents", "finance", "interactive", "maintenance",
    ]


def test_per_pool_overrides_and_worker_queue_filter() -> None:
    settings = Settings(worker_profile="performance", worker_documents_processes=3,
                        worker_documents_threads=2, worker_interactive_threads=1, _env_file=None)
    plan = pools(settings)
    docs = next(pool for pool in plan if pool.name == "documents")
    assert docs == Pool("documents", ("documents",), 3, 2)
    argv = docs.argv()
    assert argv[argv.index("--processes") + 1] == "3"
    assert argv[argv.index("--threads") + 1] == "2"
    assert argv[argv.index("--queues") + 1:] == ["documents"]
    assert plan[0].threads == 1


def test_low_memory_override_does_not_change_thea_pool() -> None:
    settings = Settings(worker_profile="sparsam", worker_background_threads=1, _env_file=None)
    plan = pools(settings)
    assert plan[1].threads == 1
    assert plan[1].processes == 1
    assert plan[0] == Pool("interactive", ("interactive",), 1, 1)


@pytest.mark.parametrize("value", [0, -1, 9])
def test_reject_invalid_worker_process_count(value: int) -> None:
    with pytest.raises(ValidationError):
        Settings(worker_interactive_processes=value, _env_file=None)


def test_supervisor_shuts_down_all_pools_if_a_consumer_exits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = Settings(worker_profile="balanced", _env_file=None)
    plan = pools(settings)
    children = [Mock() for _ in plan]
    for child in children:
        child.poll.return_value = None
    children[1].poll.return_value = 7
    start = Mock(side_effect=children)
    stop = Mock()
    monkeypatch.setattr(launcher, "_start", start)
    monkeypatch.setattr(launcher, "_stop_all", stop)
    monkeypatch.setattr(launcher.signal, "signal", Mock())
    assert launcher.supervise(plan) == 7
    assert start.call_count == len(plan)
    stop.assert_called_once_with(children)
