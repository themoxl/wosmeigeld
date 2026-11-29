"""Schnelle Tests für Vorhaben-/Förderwerkzeuge, ohne Modell oder Live-Datenbank."""

from datetime import UTC, date, datetime
from types import SimpleNamespace
from typing import cast
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant.tools.base import ToolContext, ToolRejected
from app.assistant.tools.projects import _funding_check, _match_row
from app.schemas.funding import CriterionResultSchema, FundingMatch
from app.services import funding_catalog_service, project_service
from app.services.funding_matching_service import EligibilityFacts


def test_funding_reply_excludes_personal_values_and_calculated_amounts() -> None:
    checked_at = datetime(2026, 11, 29, tzinfo=UTC)
    match = FundingMatch(
        id=uuid4(),
        program_version_id=uuid4(),
        program_id=uuid4(),
        program_semantic_key="test",
        program_title="Beispielprogramm",
        provider_name="Test",
        status="potentially_eligible",
        estimated_grant_min_minor=None,
        estimated_grant_max_minor=987654321,
        estimated_loan_min_minor=None,
        estimated_loan_max_minor=None,
        criteria_met=[
            CriterionResultSchema(
                key="income",
                field="household_income_year_minor",
                label="Einkommen",
                input_value=123456789,
            )
        ],
        criteria_violated=[],
        criteria_missing=[
            CriterionResultSchema(
                key="children",
                field="children_count",
                label="Kinder",
                input_value=None,
            )
        ],
        criteria_manual=[
            CriterionResultSchema(
                key="proof",
                field=None,
                label="Nachweis",
                input_value="privat",
            )
        ],
        catalog_age_days=2,
        checked_at=checked_at,
    )
    result = _match_row(match)
    assert result["status"] == "potentially_eligible"
    assert result["missing_fields"] == ["children_count"]
    assert result["manual_checks_open"] == ["Nachweis"]
    rendered = str(result)
    assert "123456789" not in rendered and "987654321" not in rendered
    assert "privat" not in rendered and "input_value" not in rendered
    assert "Einkommen" not in rendered


async def test_funding_check_does_not_start_runs_or_accept_foreign_scenarios(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project_id, scenario_id = uuid4(), uuid4()
    ctx = ToolContext(cast(AsyncSession, object()), uuid4(), uuid4(), date(2026, 11, 29))
    project = SimpleNamespace(id=project_id, name="Test")
    scenario = SimpleNamespace(id=scenario_id, status="selected")
    monkeypatch.setattr(project_service, "require_project", AsyncMock(return_value=project))
    monkeypatch.setattr(project_service, "list_scenarios", AsyncMock(return_value=[scenario]))
    get_run = AsyncMock(return_value=None)
    start_run = AsyncMock(side_effect=AssertionError("Thea darf keine Prüfung schreiben"))
    monkeypatch.setattr(funding_catalog_service, "get_latest_funding_check", get_run)
    monkeypatch.setattr(funding_catalog_service, "run_funding_check", start_run)
    with pytest.raises(ToolRejected, match="Szenario gehört nicht"):
        await _funding_check(ctx, {"project_id": str(project_id), "scenario_id": str(uuid4())})
    get_run.assert_not_called()
    reply = await _funding_check(
        ctx, {"project_id": str(project_id), "scenario_id": str(scenario_id)}
    )
    assert reply.status == "ok" and "Kein gespeicherter Fördercheck" in (reply.text or "")
    assert f"scenario_id={scenario_id}" in reply.links[0].path
    get_run.assert_awaited_once_with(ctx.session, ctx.household_id, scenario_id)
    start_run.assert_not_called()


def test_check_fingerprint_includes_location_profile_and_eligible_costs() -> None:
    def key(*, region: str = "DE-BY", profile_version: int = 1, cost: int = 100) -> str:
        return funding_catalog_service._input_fingerprint(
            1,
            EligibilityFacts(),
            ["version"],
            project_version=1,
            region_code=region,
            profile_version=profile_version,
            as_of=date(2026, 11, 29),
            eligible_costs={"version": cost},
        )

    original = key()
    assert key() == original
    assert key(region="DE-NW") != original
    assert key(cost=200) != original
    assert key(profile_version=2) != original
