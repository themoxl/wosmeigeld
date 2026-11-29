"""Gemeinsame, rein lesende Gerichte- und Wochenplan-Sichten.

HTTP-API und Thea benutzen dieselben Kostenmodelle. Die Session stammt vom
Aufrufer und laeuft unter dessen Haushalts-RLS; keine Schreiboperationen.
"""

from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.grocery import (
    DishIngredientResponse,
    DishResponse,
    MealResponse,
    MealWeekResponse,
)
from app.services import grocery_pricing_service as pricing

_DISH_SELECT_COLUMNS = (
    "d.id, d.name, d.default_meal_type, d.default_servings, d.estimated_cost_minor, "
    "d.category, d.note, d.created_at, d.updated_at, "
    "(select count(*) from meals m where m.dish_id = d.id and "
    "m.household_id = d.household_id)::int as usage_count, "
    "(select count(*) from dish_ingredients i where i.dish_id = d.id and "
    "i.household_id = d.household_id)::int as ingredient_count"
)
_DISH_INGREDIENT_COLUMNS = (
    "id, dish_id, name, quantity, unit, category, note, sort_order, created_at, updated_at"
)
_MEAL_WEEK_COLUMNS = "id, week_start, budget_minor, note, created_at"
_MEAL_COLUMNS = (
    "id, meal_week_id, meal_date, meal_type, dish_name, dish_id, servings, "
    "estimated_cost_minor, note, created_at, updated_at"
)


def to_dish_response(row: Any, costs: dict[UUID, pricing.DishCost]) -> DishResponse:
    """Hand-Gesamtschaetzung hat Vorrang vor den Zutatenkosten; None bleibt None."""
    cost = costs.get(row.id)
    computed = cost.computed_cost_minor if cost and cost.priced_ingredients > 0 else None
    effective = row.estimated_cost_minor if row.estimated_cost_minor is not None else computed
    return DishResponse(
        **row._mapping,
        computed_cost_minor=computed,
        unpriced_ingredients=cost.unpriced_ingredients if cost else 0,
        priced_ingredients=cost.priced_ingredients if cost else 0,
        unquantified_ingredients=cost.unquantified_ingredients if cost else 0,
        effective_cost_minor=effective,
        cost_per_serving_minor=(
            None if effective is None else round(effective / row.default_servings)
        ),
    )


async def fetch_dish(
    session: AsyncSession, household_id: UUID, dish_id: UUID
) -> DishResponse | None:
    row = (
        await session.execute(
            text(
                f"select {_DISH_SELECT_COLUMNS} from dishes d "
                "where d.id = :id and d.household_id = :household_id"
            ),
            {"id": str(dish_id), "household_id": str(household_id)},
        )
    ).first()
    if row is None:
        return None
    costs = await pricing.load_dish_costs(session, household_id)
    return to_dish_response(row, costs)


async def list_dishes(session: AsyncSession, household_id: UUID) -> list[DishResponse]:
    rows = (
        await session.execute(
            text(
                f"select {_DISH_SELECT_COLUMNS} from dishes d "
                "where d.household_id = :household_id order by lower(d.name), d.id"
            ),
            {"household_id": str(household_id)},
        )
    ).all()
    costs = await pricing.load_dish_costs(session, household_id)
    return [to_dish_response(row, costs) for row in rows]


def to_ingredient_response(
    row: Any,
    prices: dict[str, pricing.PriceEntry],
    conversions: dict[str, pricing.Conversion] | None = None,
) -> DishIngredientResponse:
    key = row.name.strip().lower()
    price = prices.get(key)
    result = pricing.cost_detail(row.quantity, row.unit, price, (conversions or {}).get(key))
    cost = None if result is None else result.minor
    return DishIngredientResponse(
        **row._mapping,
        cost_minor=cost,
        has_price=price is not None,
        unit_mismatch=price is not None and row.quantity is not None and cost is None,
        cost_is_estimated=result is not None and result.used_conversion,
    )


async def list_dish_ingredients(
    session: AsyncSession, household_id: UUID, dish_id: UUID
) -> list[DishIngredientResponse]:
    """Das sichtbare Gericht wird vom Aufrufer auf Existenz geprueft."""
    rows = (
        await session.execute(
            text(
                f"select {_DISH_INGREDIENT_COLUMNS} from dish_ingredients "
                "where household_id = :household_id and dish_id = :dish_id "
                "order by sort_order, created_at, id"
            ),
            {"household_id": str(household_id), "dish_id": str(dish_id)},
        )
    ).all()
    prices = await pricing.load_price_lookup(session, household_id)
    conversions = await pricing.load_conversions(session, household_id)
    return [to_ingredient_response(row, prices, conversions) for row in rows]


async def list_meal_weeks(session: AsyncSession, household_id: UUID) -> list[MealWeekResponse]:
    rows = await session.execute(
        text(
            f"select {_MEAL_WEEK_COLUMNS} from meal_weeks "
            "where household_id = :household_id order by week_start desc"
        ),
        {"household_id": str(household_id)},
    )
    return [MealWeekResponse(**row._mapping) for row in rows]


async def list_week_meals(
    session: AsyncSession, household_id: UUID, meal_week_id: UUID
) -> list[MealResponse]:
    """Die sichtbare Woche wird vom Aufrufer auf Existenz geprueft."""
    rows = await session.execute(
        text(
            f"select {_MEAL_COLUMNS} from meals "
            "where household_id = :household_id and meal_week_id = :meal_week_id "
            "order by meal_date, created_at, id"
        ),
        {"household_id": str(household_id), "meal_week_id": str(meal_week_id)},
    )
    return [MealResponse(**row._mapping) for row in rows]
