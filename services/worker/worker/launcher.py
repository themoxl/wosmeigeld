"""Startet voneinander isolierte Dramatiq-Pools in einem Worker-Dienst.

Ein Pool hoert ausschliesslich auf seine Queues. Es reicht gerade NICHT,
mehrere Queues mit demselben Worker zu verbinden: ein langer Import/OCR-Job
koennte dann noch immer den letzten freien Thread fuer Thea belegen.
"""

from __future__ import annotations

import argparse
import os
import signal
import subprocess
import sys
import time
from dataclasses import dataclass

from worker.config import Settings, get_settings

_WORKER_SHUTDOWN_MS = 5000
_SHUTDOWN_GRACE_SECONDS = 8.0


@dataclass(frozen=True)
class Pool:
    name: str
    queues: tuple[str, ...]
    processes: int
    threads: int

    def argv(self) -> list[str]:
        return [
            sys.executable, "-m", "dramatiq", "worker.actors",
            "--processes", str(self.processes), "--threads", str(self.threads),
            "--worker-shutdown-timeout", str(_WORKER_SHUTDOWN_MS),
            "--queues", *self.queues,
        ]


def pools(settings: Settings) -> tuple[Pool, ...]:
    """Startplan: jede Queue (auch die alte `default`) gehoert genau einem Pool."""
    if settings.worker_profile == "sparsam":
        return (
            Pool("interactive", ("interactive",),
                 settings.worker_interactive_processes or 1,
                 settings.worker_interactive_threads or 1),
            Pool("background", ("finance", "documents", "maintenance", "bank", "default"),
                 settings.worker_background_processes or 1,
                 settings.worker_background_threads or 2),
        )

    performance = settings.worker_profile == "performance"
    return (
        Pool("interactive", ("interactive",),
             settings.worker_interactive_processes or 1,
             settings.worker_interactive_threads or (2 if performance else 1)),
        Pool("finance", ("finance", "default"),
             settings.worker_finance_processes or (2 if performance else 1),
             settings.worker_finance_threads or (2 if performance else 1)),
        Pool("documents", ("documents",),
             settings.worker_documents_processes or (2 if performance else 1),
             settings.worker_documents_threads or 1),
        Pool("maintenance", ("maintenance",),
             settings.worker_maintenance_processes or 1,
             settings.worker_maintenance_threads or 1),
        # Bankabruf: ein Durchlauf wartet mitunter Minuten auf die Freigabe in
        # der Banking-App. Zwei Threads, damit zwei Banken (z. B. um 06:00
        # beide faellig) nicht hintereinander auf ihre Freigabe warten. Fast
        # nur Warten auf Netz - ein Prozess genuegt.
        Pool("bank", ("bank",), 1, 2),
    )


def _start(pool: Pool) -> subprocess.Popen[bytes]:
    # Eigene Prozessgruppe pro Pool: der Supervisor leitet den Stopp an den
    # Dramatiq-Elternprozess weiter und kann notfalls die ganze Gruppe beenden.
    flags = 0
    if sys.platform == "win32":
        flags = subprocess.CREATE_NEW_PROCESS_GROUP
    return subprocess.Popen(
        pool.argv(),
        stdin=subprocess.DEVNULL,
        creationflags=flags,
        start_new_session=sys.platform != "win32",
    )


def _stop_all(children: list[subprocess.Popen[bytes]]) -> None:
    for child in children:
        if child.poll() is not None:
            continue
        try:
            if sys.platform == "win32":
                child.send_signal(signal.CTRL_BREAK_EVENT)
            else:
                # Der Dramatiq-CLI-Prozess stoppt seine Arbeiter kontrolliert.
                child.terminate()
        except OSError:
            pass  # Prozess kann zwischen poll() und Signal bereits enden.

    until = time.monotonic() + _SHUTDOWN_GRACE_SECONDS
    while time.monotonic() < until and any(child.poll() is None for child in children):
        time.sleep(0.1)

    for child in children:
        if child.poll() is None:
            try:
                if sys.platform == "win32":
                    # Nur die zuvor gestarteten eigenen Prozessbaeume beenden.
                    result = subprocess.run(["taskkill", "/PID", str(child.pid), "/T", "/F"],
                                            capture_output=True, timeout=2, check=False)
                    if result.returncode != 0 and child.poll() is None:
                        child.kill()
                else:
                    os.killpg(child.pid, signal.SIGKILL)
            except (OSError, subprocess.SubprocessError):
                if child.poll() is None:
                    child.kill()
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            print(f"Worker-Prozess {child.pid} reagiert nicht auf Stopp.", file=sys.stderr)


def supervise(plan: tuple[Pool, ...]) -> int:
    """Beim Stopp Signale weitergeben und beim Ausfall eines Pools alle stoppen.

    Ein Ausfall darf nicht unbemerkt einen halben Worker zuruecklassen (ein
    anderer Pool wuerde weiter den Heartbeat melden). Der Compose-Restart bzw.
    der lokale Dev-Starter erkennt daher den nicht erfolgreichen Exitcode.
    """
    stopped = False

    def request_stop(_signum: int, _frame: object) -> None:
        nonlocal stopped
        stopped = True

    for name in ("SIGINT", "SIGTERM", "SIGBREAK"):
        sig = getattr(signal, name, None)
        if sig is not None:
            signal.signal(sig, request_stop)

    children: list[subprocess.Popen[bytes]] = []
    try:
        for pool in plan:
            if stopped:
                return 0
            children.append(_start(pool))
        while not stopped:
            for pool, child in zip(plan, children, strict=True):
                if (code := child.poll()) is not None:
                    print(f"Worker-Pool {pool.name} beendet (Exit {code}); stoppe Worker.",
                          file=sys.stderr)
                    return code if code > 0 else 1
            time.sleep(0.2)
        return 0
    finally:
        _stop_all(children)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="Nur Startplan anzeigen")
    args = parser.parse_args()
    settings = get_settings()
    plan = pools(settings)
    print(f"Worker-Profil: {settings.worker_profile}", flush=True)
    for pool in plan:
        print(f"  {pool.name}: {pool.processes} Prozess(e) x {pool.threads} Thread(s), "
              f"Queues: {', '.join(pool.queues)}", flush=True)
    if args.dry_run:
        return 0
    return supervise(plan)


if __name__ == "__main__":
    raise SystemExit(main())
