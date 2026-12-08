from unittest.mock import Mock, call, patch
from uuid import uuid4

from worker import actors
from worker.actors import ping


def test_ping_actor_runs_synchronously() -> None:
    # .fn ruft die reine Funktion direkt auf, ohne Broker/Redis-Verbindung -
    # ausreichend fuer einen Unit-Test des Referenzactors.
    ping.fn("hallo")


def test_worker_queues_are_isolated() -> None:
    expected_queues = {
        "default": (actors.ping, actors.drain_legacy_ai_task_queue),
        "interactive": (actors.drain_interactive_ai_task_queue,),
        "finance": (
            actors.process_import,
            actors.process_classification_batch,
            actors.drain_ai_task_queue,
            actors.reconcile_contracts,
        ),
        "documents": (actors.process_household_document,),
        "maintenance": (
            actors.recover_stale_import_runs,
            actors.recover_ai_task_queues,
            actors.recover_household_documents,
            actors.detect_health_documents,
            actors.enqueue_document_filing,
            actors.migrate_reimbursement_documents,
            actors.reconcile_all_contracts,
            actors.scan_insurance_policies,
            actors.notify_due_recurring,
            actors.notify_contract_alerts,
            actors.notify_insurance_alerts,
            actors.notify_forecast_alerts,
        ),
    }
    for queue, registered_actors in expected_queues.items():
        assert all(actor.queue_name == queue for actor in registered_actors)


def test_drain_actors_use_separate_lanes() -> None:
    household_id = str(uuid4())
    # Die Actor-Schicht soll nur die korrekte Lane an den Orchestrator
    # uebergeben. Keine echte Ereignisschleife oder DB-Verbindung noetig.
    with (
        patch("worker.actors.drain_queue", new_callable=Mock) as drain,
        patch("worker.actors.asyncio.run") as run,
    ):
        actors.drain_ai_task_queue.fn(household_id)
        actors.drain_interactive_ai_task_queue.fn(household_id)

    assert drain.call_args_list == [
        call(household_id, lane="background"),
        call(household_id, lane="interactive"),
    ]
    assert run.call_args_list == [call(drain.return_value), call(drain.return_value)]


def test_recovery_wakes_only_queued_lanes() -> None:
    interactive, background, both = uuid4(), uuid4(), uuid4()
    waiting = [
        (interactive, "interactive"), (background, "background"),
        (both, "interactive"), (both, "background"),
    ]
    with (
        patch("worker.actors.recover_queues", new_callable=Mock),
        patch("worker.actors.asyncio.run", return_value=waiting),
        patch.object(actors.drain_ai_task_queue, "send") as send_background,
        patch.object(actors.drain_interactive_ai_task_queue, "send") as send_interactive,
    ):
        actors.recover_ai_task_queues.fn()

    assert send_interactive.call_args_list == [call(str(interactive)), call(str(both))]
    assert send_background.call_args_list == [call(str(background)), call(str(both))]


def test_legacy_actor_wakes_both_lanes() -> None:
    household_id = str(uuid4())
    # Der alte Actor-Name bleibt im Broker registriert, damit Redis-Nachrichten
    # vor dem Update zuverlaessig verarbeitet werden.
    assert actors.drain_legacy_ai_task_queue.actor_name == "drain_ai_task_queue"
    assert actors.drain_ai_task_queue.actor_name == "drain_background_ai_task_queue"
    assert actors.broker.get_actor("drain_ai_task_queue") is actors.drain_legacy_ai_task_queue
    assert actors.broker.get_actor("drain_background_ai_task_queue") is actors.drain_ai_task_queue
    with (
        patch.object(actors.drain_ai_task_queue, "send") as send_background,
        patch.object(actors.drain_interactive_ai_task_queue, "send") as send_interactive,
    ):
        actors.drain_legacy_ai_task_queue.fn(household_id)

    send_interactive.assert_called_once_with(household_id)
    send_background.assert_called_once_with(household_id)
