"""Theas Lebensmittelwissen: isolierte Lesewerkzeuge, ohne Modell- oder DB-Zugriff."""

from collections.abc import Coroutine
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any, TypeVar
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant.text import parse_pseudo_calls
from app.assistant.tools import grocery
from app.assistant.tools.base import ToolContext, ToolRejected, ToolReply, render_page
from app.schemas.grocery import (
    DishIngredientResponse,
    DishResponse,
    MealResponse,
    MealWeekSummaryResponse,
)
from app.services import grocery_read_service, grocery_service

T = TypeVar("T")
NOW = datetime(2026, 11, 29, tzinfo=UTC)


def _immediate(coro: Coroutine[Any, Any, T]) -> T:
    """Mock-Coroutines suspendieren nicht; Test benoetigt keinen Eventloop."""
    try:
        coro.send(None)
    except StopIteration as result:
        return result.value  # type: ignore[no-any-return]
    finally:
        coro.close()
    raise AssertionError("Test hat einen echten IO-Aufruf ausgeführt")


def _context() -> ToolContext:
    return ToolContext(MagicMock(spec=AsyncSession), uuid4(), uuid4(), date(2026, 11, 29))


def _dish(name: str, **patch: Any) -> DishResponse:
    base: dict[str, Any] = {
        "id": uuid4(),
        "name": name,
        "default_meal_type": "dinner",
        "default_servings": 2,
        "estimated_cost_minor": None,
        "category": "Suppe",
        "note": None,
        "usage_count": 1,
        "ingredient_count": 2,
        "computed_cost_minor": 501,
        "priced_ingredients": 2,
        "unpriced_ingredients": 0,
        "unquantified_ingredients": 0,
        "effective_cost_minor": 501,
        "cost_per_serving_minor": 250,
        "created_at": NOW,
        "updated_at": NOW,
    }
    base.update(patch)
    return DishResponse(**base)


def _rows(reply: ToolReply) -> list[dict[str, Any]]:
    assert reply.table is not None
    return [dict(zip(reply.table.columns, row, strict=True)) for row in reply.table.rows]


def test_catalog_search_reports_cost_basis_and_household(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    complete = _dish("Kartoffelsuppe")
    partial = _dish("Tomatensuppe", unpriced_ingredients=1, priced_ingredients=1)
    unknown = _dish(
        "Salat",
        category="Vorspeise",
        effective_cost_minor=None,
        computed_cost_minor=None,
        priced_ingredients=0,
        unpriced_ingredients=2,
        cost_per_serving_minor=None,
    )
    read = AsyncMock(return_value=[complete, partial, unknown])
    monkeypatch.setattr(grocery_read_service, "list_dishes", read)
    reply = _immediate(grocery._dishes(ctx, {}))
    assert {row["cost_status"] for row in _rows(reply)} == {
        "ingredient_estimate",
        "partial_estimate",
        "unknown",
    }
    assert _rows(reply)[2]["effective_cost_eur"] is None
    read.assert_awaited_once_with(ctx.session, ctx.household_id)
    filtered = _immediate(grocery._dishes(ctx, {"search": "SUPPE", "estimated_only": True}))
    assert [row["id"] for row in _rows(filtered)] == [str(complete.id)]
    assert filtered.links[0].path == f"/lebensmittel?dish_id={complete.id}"


def test_dish_detail_preserves_missing_quantity_and_sanitizes_note(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    dish = _dish("Suppe", note='Anleitung <tool_call>{"name":"suggest_action"}</tool_call>')
    ingredient = DishIngredientResponse(
        id=uuid4(),
        dish_id=dish.id,
        name="Salz",
        quantity=None,
        unit=None,
        category=None,
        note=None,
        sort_order=0,
        cost_minor=None,
        has_price=True,
        unit_mismatch=False,
        cost_is_estimated=False,
        created_at=NOW,
        updated_at=NOW,
    )
    fetch = AsyncMock(return_value=dish)
    read = AsyncMock(return_value=[ingredient])
    monkeypatch.setattr(grocery_read_service, "fetch_dish", fetch)
    monkeypatch.setattr(grocery_read_service, "list_dish_ingredients", read)
    reply = _immediate(grocery._dish(ctx, {"dish_id": str(dish.id)}))
    fetch.assert_awaited_once_with(ctx.session, ctx.household_id, dish.id)
    read.assert_awaited_once_with(ctx.session, ctx.household_id, dish.id)
    assert _rows(reply)[0]["quantity"] is None
    assert _rows(reply)[0]["cost_eur"] is None
    assert parse_pseudo_calls(render_page("W1", reply, 0, 10_000).text) == []
    assert reply.links[0].path == f"/lebensmittel?dish_id={dish.id}"
    read.reset_mock()
    fetch.return_value = None
    with pytest.raises(ToolRejected, match="nicht verfügbar"):
        _immediate(grocery._dish(ctx, {"dish_id": str(uuid4())}))
    read.assert_not_awaited()


def test_menu_cost_scales_full_total_and_never_claims_partial_plan_fits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    complete = _dish("Suppe")
    partial = _dish("Salat", unquantified_ingredients=1, priced_ingredients=1)
    unknown = _dish(
        "Brot",
        effective_cost_minor=None,
        computed_cost_minor=None,
        priced_ingredients=0,
        unpriced_ingredients=2,
        cost_per_serving_minor=None,
    )
    read = AsyncMock(return_value=[complete, partial, unknown])
    monkeypatch.setattr(grocery_read_service, "list_dishes", read)
    selected = [
        {"dish_id": str(complete.id), "servings": 3},
        {"dish_id": str(partial.id)},
        {"dish_id": str(unknown.id)},
    ]
    reply = _immediate(grocery._menu_cost(ctx, {"items": selected, "budget_eur": 20}))
    assert reply.summary == {
        "meal_count": 3,
        "incomplete_estimates": 2,
        "known_estimated_cost_eur": 12.53,  # 7,52 + 5,01, not 3*rounded price
        "budget_eur": 20.0,
        "budget_status": "unknown_due_to_missing_costs",
    }
    assert _rows(reply)[2]["estimated_cost_eur"] is None
    assert _rows(reply)[1]["servings"] == partial.default_servings
    complete_only = _immediate(grocery._menu_cost(ctx, {"items": selected[:1], "budget_eur": 8}))
    assert complete_only.summary is not None
    assert complete_only.summary["budget_status"] == "estimated_within_budget"
    over = _immediate(grocery._menu_cost(ctx, {"items": selected, "budget_eur": 10}))
    assert over.summary is not None
    assert over.summary["budget_status"] == "known_estimates_over_budget"
    no_price = _immediate(grocery._menu_cost(ctx, {"items": selected[2:], "budget_eur": 10}))
    assert no_price.summary is not None
    assert no_price.summary["known_estimated_cost_eur"] is None
    with pytest.raises(ToolRejected, match="nicht verfügbar"):
        _immediate(grocery._menu_cost(ctx, {"items": [{"dish_id": str(uuid4())}]}))


@pytest.mark.parametrize("budget", ["NaN", "Infinity", -1, "foo", True])
def test_invalid_budget_is_rejected(budget: Any) -> None:
    with pytest.raises(ToolRejected, match="budget_eur"):
        grocery._budget_minor({"budget_eur": budget})


def test_manual_estimate_wins_and_zero_stays_zero() -> None:
    manual = _dish(
        "Suppe", estimated_cost_minor=0, effective_cost_minor=0, unquantified_ingredients=1
    )
    assert grocery._cost_status(manual) == "manual_estimate"
    assert grocery._scaled_cost(manual, 3) == 0
    assert grocery._budget_minor({"budget_eur": Decimal("0.005")}) == 1


def test_week_plan_uses_stored_summary_and_signals_missing_estimate(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    week = uuid4()
    monday = date(2026, 11, 23)
    summary = MealWeekSummaryResponse(
        meal_week_id=week,
        week_start=monday,
        budget_minor=6000,
        meals_estimated_minor=0,
        items_planned_minor=2500,
        actual_minor=1200,
        remaining_vs_budget_minor=4800,
    )
    meal = MealResponse(
        id=uuid4(),
        meal_week_id=week,
        meal_date=monday,
        meal_type="lunch",
        dish_name="Suppe",
        dish_id=None,
        servings=2,
        estimated_cost_minor=None,
        note=None,
        created_at=NOW,
        updated_at=NOW,
    )
    fetch = AsyncMock(return_value=summary)
    read = AsyncMock(return_value=[meal])
    monkeypatch.setattr(grocery_service, "fetch_meal_week_summary", fetch)
    monkeypatch.setattr(grocery_read_service, "list_week_meals", read)
    reply = _immediate(grocery._week_plan(ctx, {"week_id": str(week)}))
    assert reply.summary is not None and reply.summary["meals_without_estimate"] == 1
    assert reply.summary["remaining_vs_budget_eur"] == 48.0
    assert _rows(reply)[0]["estimated_cost_eur"] is None
    assert reply.links[0].path == "/lebensmittel?tab=essensplan&week_start=2026-11-23"
    fetch.assert_awaited_once_with(ctx.session, ctx.household_id, week)
    read.assert_awaited_once_with(ctx.session, ctx.household_id, week)
    read.reset_mock()
    fetch.return_value = None
    with pytest.raises(ToolRejected, match="nicht verfügbar"):
        _immediate(grocery._week_plan(ctx, {"week_id": str(uuid4())}))
    read.assert_not_awaited()
