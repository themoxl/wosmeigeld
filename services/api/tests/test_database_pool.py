"""Der Verbindungsbedarf jedes API-Prozesses bleibt konfigurierbar begrenzt."""

from pathlib import Path
from unittest.mock import Mock

import pytest
from pydantic import ValidationError
from pydantic_settings import SettingsConfigDict

from app.core import db
from app.core.config import Settings


@pytest.fixture
def settings_cls(tmp_path: Path) -> type[Settings]:
    class IsolatedSettings(Settings):
        model_config = SettingsConfigDict(env_file=None, extra="ignore", secrets_dir=str(tmp_path))

    return IsolatedSettings


def test_pool_defaults_preserve_existing_sqlalchemy_defaults(
    monkeypatch: pytest.MonkeyPatch, settings_cls: type[Settings]
) -> None:
    monkeypatch.delenv("DATABASE_POOL_SIZE", raising=False)
    monkeypatch.delenv("DATABASE_MAX_OVERFLOW", raising=False)
    settings = settings_cls(environment="test")
    assert (settings.database_pool_size, settings.database_max_overflow) == (5, 10)


def test_engine_uses_pool_limits_from_environment(
    monkeypatch: pytest.MonkeyPatch, settings_cls: type[Settings]
) -> None:
    monkeypatch.setenv("DATABASE_POOL_SIZE", "3")
    monkeypatch.setenv("DATABASE_MAX_OVERFLOW", "0")
    settings = settings_cls(environment="test")
    monkeypatch.setattr(db, "get_settings", lambda: settings)
    create_engine = Mock()
    monkeypatch.setattr(db, "create_async_engine", create_engine)

    # Den echten Engine-Cache (auch anderer Tests) unangetastet lassen.
    assert db.get_engine.__wrapped__() is create_engine.return_value
    create_engine.assert_called_once_with(
        settings.database_url, pool_pre_ping=True, pool_size=3, max_overflow=0
    )


@pytest.mark.parametrize(("pool_size", "max_overflow"), [(0, 0), (33, 0), (1, -1), (1, 33)])
def test_invalid_pool_limits_are_rejected(
    pool_size: int, max_overflow: int, settings_cls: type[Settings]
) -> None:
    with pytest.raises(ValidationError):
        settings_cls(
            environment="test",
            database_pool_size=pool_size,
            database_max_overflow=max_overflow,
        )
