"""Lesende, begrenzte Fachsuche im aktuellen Haushalt.

Keine Gesundheitsbelege oder privaten Erstattungsfaelle: diese haben eine
gesonderte Personenfreigabe und verbleiben in ihrem eigenen Arbeitsbereich.
Dokumente verwenden die vorhandene Volltextsuche inklusive Seitenfundstellen.
Fachtreffer kommen aus explizit haushaltsgebundenen, RLS-geschuetzten Tabellen;
es werden weder dynamische Tabellennamen noch benutzerdefinierte SQL-Texte
akzeptiert. Die Quellenabfragen sind feste Bestandteile des Programms.
"""

from dataclasses import dataclass
from urllib.parse import urlencode
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.global_search import (
    GlobalSearchGroup,
    GlobalSearchHit,
    GlobalSearchResult,
    SearchKind,
    SearchScope,
)
from app.services import household_document_queries as documents


@dataclass(frozen=True)
class _Source:
    scope: SearchScope
    kind: SearchKind
    # Konstantes SQL, ausschliesslich mit gebundenen Werten. Jede Teilabfrage
    # hat eigenes ORDER BY/LIMIT, damit grosse Buchungsregister niemals alle
    # anderen Bereiche aus der Trefferliste verdrängen.
    sql: str


_SOURCES = (
    _Source(
        "documents",
        "collection",
        """
        select 'collection' as kind, id, name as title, left(description, 180) as subtitle,
               '' as variant from household_document_collections
        where household_id = :household_id and (name ilike :like or description ilike :like)
        order by (name ilike :prefix) desc, lower(name), id limit :fetch
    """,
    ),
    _Source(
        "contracts",
        "contract",
        """
        select 'contract' as kind, id, name as title, provider_label as subtitle,
               direction as variant from contracts
        where household_id = :household_id and merged_into_id is null
          and status <> 'not_a_contract' and (name ilike :like or provider_label ilike :like)
        order by (name ilike :prefix) desc, lower(name), id limit :fetch
    """,
    ),
    _Source(
        "transactions",
        "transaction",
        """
        select 'transaction' as kind, t.id,
               coalesce(nullif(btrim(t.payee_label), ''), nullif(btrim(p.name), ''),
                        nullif(left(btrim(t.note), 180), ''), 'Buchung') as title,
               concat_ws(' · ', to_char(t.booked_date, 'DD.MM.YYYY'), left(t.note, 150))
                 as subtitle,
               '' as variant from transactions t
        left join payees p on p.id = t.payee_id and p.household_id = t.household_id
        where t.household_id = :household_id and not t.is_archived
          and (t.payee_label ilike :like or p.name ilike :like or t.note ilike :like)
        order by t.booked_date desc, t.id limit :fetch
    """,
    ),
    _Source(
        "insurance",
        "insurance_policy",
        """
        select 'insurance_policy' as kind, id, coalesce(nullif(label, ''), insurer_name) as title,
               concat_ws(' · ', insurer_name, policy_number) as subtitle, '' as variant
        from insurance_policies
        where household_id = :household_id and status <> 'entered_in_error'
          and (label ilike :like or insurer_name ilike :like or policy_number ilike :like)
        order by (coalesce(label, insurer_name) ilike :prefix) desc,
                 lower(coalesce(label, insurer_name)), id limit :fetch
    """,
    ),
    _Source(
        "insurance",
        "insurance_claim",
        """
        select 'insurance_claim' as kind, id, title,
               concat_ws(' · ', to_char(occurred_on, 'DD.MM.YYYY'), claim_number) as subtitle,
               '' as variant from insurance_claims
        where household_id = :household_id and (title ilike :like or claim_number ilike :like)
        order by (title ilike :prefix) desc, occurred_on desc, id limit :fetch
    """,
    ),
    _Source(
        "projects",
        "project",
        """
        select 'project' as kind, id, name as title, null::text as subtitle,
               '' as variant from major_projects
        where household_id = :household_id and name ilike :like
        order by (name ilike :prefix) desc, lower(name), id limit :fetch
    """,
    ),
    _Source(
        "funding",
        "funding_program",
        """
        select 'funding_program' as kind, id, title,
               concat_ws(' · ', provider_name, program_code) as subtitle, '' as variant
        from funding_programs
        where (household_id = :household_id or household_id is null) and is_active
          and (title ilike :like or provider_name ilike :like or program_code ilike :like)
        order by (title ilike :prefix) desc, lower(title), id limit :fetch
    """,
    ),
    _Source(
        "assets",
        "asset",
        """
        select 'asset' as kind, id, name as title, null::text as subtitle, type as variant
        from assets_and_debts where household_id = :household_id and name ilike :like
        order by (name ilike :prefix) desc, lower(name), id limit :fetch
    """,
    ),
    _Source(
        "assets",
        "debt_plan",
        """
        select 'debt_plan' as kind, id, name as title, null::text as subtitle, '' as variant
        from debt_plans where household_id = :household_id and name ilike :like
        order by (name ilike :prefix) desc, lower(name), id limit :fetch
    """,
    ),
    _Source(
        "dishes",
        "dish",
        """
        select 'dish' as kind, id, name as title, null::text as subtitle, '' as variant
        from dishes where household_id = :household_id and (name ilike :like or note ilike :like)
        order by (name ilike :prefix) desc, lower(name), id limit :fetch
    """,
    ),
    _Source(
        "accounts",
        "account",
        """
        select 'account' as kind, id, name as title, institution as subtitle, '' as variant
        from accounts where household_id = :household_id
          and (name ilike :like or institution ilike :like)
        order by (name ilike :prefix) desc, lower(name), id limit :fetch
    """,
    ),
    _Source(
        "goals",
        "goal",
        """
        select 'goal' as kind, id, name as title, null::text as subtitle, '' as variant
        from savings_goals where household_id = :household_id and name ilike :like
        order by (name ilike :prefix) desc, lower(name), id limit :fetch
    """,
    ),
)


def _bounded(value: str | None, fallback: str | None = None, limit: int = 180) -> str | None:
    normalized = " ".join(value.split()) if value else ""
    normalized = normalized or fallback or ""
    if len(normalized) > limit:
        return normalized[: limit - 1] + "…"
    return normalized or None


def _path(base: str, **params: str) -> str:
    return f"{base}?{urlencode(params)}" if params else base


def hit_path(
    kind: SearchKind, object_id: UUID, *, variant: str = "", page: int | None = None
) -> str:
    identifier = str(object_id)
    if kind == "document":
        params = {"document_id": identifier}
        if page is not None and 1 <= page <= 500:
            params["page"] = str(page)
        return _path("/dokumente", **params)
    if kind == "collection":
        return _path("/dokumente", collection_id=identifier)
    if kind == "contract":
        return (
            _path("/fixkosten", richtung="einnahmen", contract_id=identifier)
            if variant == "income"
            else _path("/fixkosten", contract_id=identifier)
        )
    if kind == "transaction":
        return _path("/buchungen", transaction_id=identifier)
    if kind == "insurance_policy":
        return _path("/versicherungen", policy_id=identifier)
    if kind == "insurance_claim":
        return _path("/versicherungen", claim_id=identifier)
    if kind == "project":
        return f"/vorhaben/{identifier}"
    if kind == "funding_program":
        return _path("/foerderungen", program_id=identifier)
    if kind == "asset":
        return _path("/schulden" if variant == "debt" else "/vermoegen", asset_id=identifier)
    if kind == "debt_plan":
        return _path("/schulden", debt_plan_id=identifier)
    if kind == "dish":
        return _path("/lebensmittel", dish_id=identifier)
    if kind == "account":
        return _path("/konten", account_id=identifier)
    if kind == "goal":
        return _path("/sparen", tab="goals", goal_id=identifier)
    raise ValueError("Unbekannter Suchtreffertyp")


async def search_global(
    session: AsyncSession, household_id: UUID, query: str, *, scope: SearchScope, per_domain: int
) -> GlobalSearchResult:
    query = query.strip()
    if len(query) < 2:
        return GlobalSearchResult(query=query, scope=scope)

    groups: list[GlobalSearchGroup] = []
    limit = min(max(1, per_domain), 8)
    if scope in ("all", "documents"):
        # Nur allgemeine Dokumente - Gesundheitsbelege und offene Vorschlaege
        # bleiben in den Erstattungen, auch wenn die RLS sie zeigen wuerde.
        result = await documents.list_documents(
            session, household_id, q=query, area="general", limit=limit
        )
        if result.items:
            groups.append(
                GlobalSearchGroup(
                    kind="document",
                    has_more=result.total > limit,
                    items=[
                        GlobalSearchHit(
                            id=item.id,
                            kind="document",
                            title=_bounded(item.title) or "Dokument",
                            subtitle=_bounded(item.search_snippet or item.original_filename),
                            path=hit_path(
                                "document", item.id, page=next(iter(item.search_pages), None)
                            ),
                        )
                        for item in result.items
                    ],
                )
            )

    sources = tuple(source for source in _SOURCES if scope in ("all", source.scope))
    if not sources:
        return GlobalSearchResult(query=query, scope=scope, groups=groups)
    # Nur serverseitig fest definierte Abfragen zusammenfuegen. Benutzerwerte
    # bleiben gebunden; % und _ sind Suchtext, keine SQL-Wildcards.
    escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    sql = " union all ".join(f"({source.sql})" for source in sources)
    rows = (
        (
            await session.execute(
                text(sql),
                {
                    "household_id": str(household_id),
                    "like": f"%{escaped}%",
                    "prefix": f"{escaped}%",
                    "fetch": limit + 1,
                },
            )
        )
        .mappings()
        .all()
    )

    for source in sources:
        matches = [row for row in rows if row["kind"] == source.kind]
        if not matches:
            continue
        groups.append(
            GlobalSearchGroup(
                kind=source.kind,
                has_more=len(matches) > limit,
                items=[
                    GlobalSearchHit(
                        id=row["id"],
                        kind=source.kind,
                        title=_bounded(row["title"]) or "Eintrag",
                        subtitle=_bounded(row["subtitle"]),
                        path=hit_path(source.kind, row["id"], variant=row["variant"]),
                    )
                    for row in matches[:limit]
                ],
            )
        )
    return GlobalSearchResult(query=query, scope=scope, groups=groups)
