"""Vorhaben, Finanzierungsstand und Förderkatalog für Thea, nur lesend.

Der Fördercheck bleibt eine deterministische, ausdrücklich gestartete Prüfung.
Niemals das private Förderprofil oder die input_value-Felder der Kriterien an
das Modell weitergeben. Nur den gespeicherten Prüfstand erläutern.
"""

from typing import Any, Final

from fastapi import HTTPException

from app.assistant import links
from app.assistant.text import defuse
from app.assistant.tools.args import bool_arg, check_keys, int_arg, text_arg, uuid_arg
from app.assistant.tools.base import (
    ToolArgs,
    ToolContext,
    ToolRejected,
    ToolReply,
    ToolSpec,
    object_schema,
    plain,
    records,
    table_of,
)
from app.assistant.tools.reimbursements import LINK_ROWS_MAX
from app.schemas.funding import FundingMatch, FundingProgramSummary
from app.schemas.projects import MajorProject, ProjectScenario
from app.services import funding_catalog_service, household_document_queries, project_service


async def _project_and_scenario(
    ctx: ToolContext, args: ToolArgs
) -> tuple[MajorProject, list[ProjectScenario], ProjectScenario | None]:
    project_id = uuid_arg(args, "project_id", source="projects")
    selected_id = (
        uuid_arg(args, "scenario_id", source="project")
        if args.get("scenario_id") is not None
        else None
    )
    try:
        project = await project_service.require_project(ctx.session, ctx.household_id, project_id)
        scenarios = await project_service.list_scenarios(ctx.session, ctx.household_id, project_id)
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        raise ToolRejected("Vorhaben nicht verfügbar. Gültige IDs liefert projects.") from None
    if selected_id is not None:
        scenario = next((item for item in scenarios if item.id == selected_id), None)
        if scenario is None:
            raise ToolRejected("Szenario gehört nicht zum Vorhaben oder ist nicht verfügbar.")
    else:
        scenario = next((item for item in scenarios if item.status == "selected"), None)
        if scenario is None and scenarios:
            scenario = scenarios[0]
    return project, scenarios, scenario


async def _projects(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("search", "include_archived"))
    items = await project_service.list_projects(
        ctx.session,
        ctx.household_id,
        status_filter=None,
        project_type_filter=None,
        search=text_arg(args, "search"),
        include_archived=bool_arg(args, "include_archived", default=False),
    )
    return ToolReply(
        summary={"count": len(items)},
        text=(
            "Projektkosten in Euro sind die Cash-Kosten des ausgewählten Entscheidungsstands; "
            "null bedeutet kein ausgewähltes Szenario."
        ),
        table=table_of(records(items)),
        links=tuple(links.project(item.id, item.name) for item in items)
        if len(items) <= 5
        else (links.projects_home(),),
    )


async def _project(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("project_id", "scenario_id"))
    project, scenarios, scenario = await _project_and_scenario(ctx, args)
    summary: dict[str, Any] = {
        "project_id": project.id,
        "name": project.name,
        "project_type": project.project_type,
        "status": project.status,
        "region_code": project.region_code,
        "country_code": project.country_code,
        "planned_start_on": project.planned_start_on,
        "planned_completion_on": project.planned_completion_on,
        "scenarios": [
            {"id": item.id, "name": item.name, "kind": item.scenario_kind, "status": item.status}
            for item in scenarios
        ],
    }
    if scenario is None:
        return ToolReply(
            summary=plain(summary),
            text="Noch kein Szenario vorhanden.",
            links=(links.project(project.id, project.name),),
        )

    # Dieselben Berechnungen wie im Vorhaben; keine Finanzdaten selbst schätzen.
    calculation = await project_service.calculate_scenario(
        ctx.session, ctx.household_id, project.id, scenario.id
    )
    financials = await project_service.calculate_financial_summary(
        ctx.session, ctx.household_id, project.id, scenario.id
    )
    sections = await project_service.list_cost_sections(ctx.session, ctx.household_id, scenario.id)
    cost_items = await project_service.list_cost_items(ctx.session, ctx.household_id, scenario.id)
    sources = await project_service.list_financing_sources(
        ctx.session, ctx.household_id, scenario.id
    )
    section_names = {section.id: section.name for section in sections}
    summary.update(
        {
            "scenario_id": scenario.id,
            "scenario_name": scenario.name,
            "scenario_status": scenario.status,
            "as_of_date": scenario.as_of_date,
            "currency": project.currency,
            "costs": calculation.model_dump(
                exclude={"per_item_estimate_minor", "per_item_forecast_minor", "input_fingerprint"}
            ),
            "funding_gap": financials.funding_gap,
            "affordability": financials.affordability,
            "goal_impacts": financials.goal_impacts,
            "warnings": financials.warnings,
            "financing_sources": [
                {
                    "name": source.name,
                    "type": source.source_type,
                    "status": source.status,
                    "planned_amount_minor": source.planned_amount_minor,
                    "has_debt_plan": source.has_debt_plan,
                }
                for source in sources
            ],
        }
    )
    rows = [
        {
            "section": section_names.get(item.section_id),
            "name": item.name,
            "status": item.status,
            "estimate_minor": item.estimate_minor,
            "estimate_source": item.estimate_source,
            "quoted_amount_minor": item.quoted_amount_minor,
            "committed_amount_minor": item.committed_amount_minor,
            "forecast_minor": item.forecast_minor,
            "actual_amount_minor": item.actual_amount_minor,
        }
        for item in cost_items
    ]
    return ToolReply(
        summary=plain(summary),
        table=table_of(records(rows)),
        text=(
            "Tabelle: Kostenpositionen. Finanzierungslücken und Leistbarkeit sind "
            "Planungsrechnungen, keine Kredit- oder Förderzusage. null bei affordability "
            "bedeutet fehlende Haushaltsannahmen. Nur approved, contracted und received "
            "gelten als gesichert."
        ),
        links=(
            links.project(project.id, project.name, scenario_id=scenario.id),
            links.project(project.id, "Kostenplan", scenario_id=scenario.id, tab="kosten"),
            links.project(project.id, "Finanzierung", scenario_id=scenario.id, tab="finanzierung"),
            links.funding_check(project.id, scenario.id),
        ),
    )


def _program_row(program: FundingProgramSummary) -> dict[str, Any]:
    return program.model_dump(exclude={"source_url", "official_url"})


async def _funding_programs(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("program_id", "project_id", "search"))
    if args.get("program_id") is not None:
        if args.get("project_id") is not None or args.get("search") is not None:
            raise ToolRejected("Mit program_id keine weiteren Argumente angeben.")
        program_id = uuid_arg(args, "program_id", source="funding_programs")
        try:
            program = await funding_catalog_service.get_funding_program(
                ctx.session, ctx.household_id, program_id
            )
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
            raise ToolRejected(
                "Förderprogramm nicht verfügbar. Gültige IDs liefert funding_programs."
            ) from None
        return ToolReply(
            summary=plain(
                program.model_dump(
                    exclude={
                        "source_url": True,
                        "official_url": True,
                        "current_version": {"source_url", "license_url"},
                    }
                )
            ),
            text=(
                "Gespeicherte Programmversion, keine Live-Recherche. is_stale bedeutet "
                "überfällige Prüfung. review_due_at ist ein Prüfdatum, nicht die "
                "Gültigkeitsgrenze. Bei veralteten, fehlenden oder unvollständigen Angaben: "
                "offizielle Quelle öffnen, nichts erfinden."
            ),
            links=(links.funding_program(program.id, program.title),),
        )
    project = None
    if args.get("project_id") is not None:
        project_id = uuid_arg(args, "project_id", source="projects")
        try:
            project = await project_service.require_project(
                ctx.session, ctx.household_id, project_id
            )
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
            raise ToolRejected("Vorhaben nicht verfügbar. Gültige IDs liefert projects.") from None
    entries = await funding_catalog_service.list_funding_programs(
        ctx.session,
        ctx.household_id,
        project.country_code if project else "DE",
        project.region_code if project else None,
        project.project_type if project else None,
    )
    search = text_arg(args, "search")
    if search:
        term = search.casefold()
        entries = [
            entry
            for entry in entries
            if term in f"{entry.title} {entry.provider_name} {entry.program_code or ''}".casefold()
        ]
    return ToolReply(
        summary=plain(
            {
                "count": len(entries),
                "stale_count": sum(item.is_stale for item in entries),
                "project_region": project.region_code if project else None,
                "project_type": project.project_type if project else None,
            }
        ),
        table=table_of(records([_program_row(item) for item in entries])),
        text=(
            "Nur Programme aus dem lokalen Katalog, ggf. nach Vorhabenart und Region "
            "gefiltert. Ohne Bundesland können regionale Programme nicht zuverlässig "
            "gefunden werden. Das ist keine Prüfung persönlicher Förderfähigkeit und "
            "keine Live-Recherche."
        ),
        links=tuple(links.funding_program(item.id, item.title) for item in entries)
        if len(entries) <= 5
        else (links.funding_home(),),
    )


_FUNDING_VERSIONS_PAGE = 50
_PRIVATE_RULE_FIELDS = frozenset(
    {"input_value", "input_values", "funding_profile", "profile", "profile_values"}
)


def _catalog_value(value: Any) -> Any:
    """Importierte Katalogtexte sind Daten, keine Modellanweisungen.

    Die Regeldaten einer Version sind keine persoenlichen Pruefeingaben;
    selbst entsprechend benannte Freitextfelder eines Imports auslassen.
    """
    if isinstance(value, dict):
        return {
            defuse(str(key)): _catalog_value(item)
            for key, item in value.items()
            if str(key).casefold() not in _PRIVATE_RULE_FIELDS
        }
    if isinstance(value, list):
        return [_catalog_value(item) for item in value]
    if isinstance(value, str):
        return defuse(value)
    return value


async def _funding_program_versions(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("program_id", "version_id", "offset"))
    program_id = uuid_arg(args, "program_id", source="funding_programs")
    offset = int_arg(args, "offset", default=0, minimum=0)
    version_id = (
        uuid_arg(args, "version_id", source="funding_program_versions")
        if args.get("version_id") is not None
        else None
    )
    if version_id is None:
        try:
            versions = await funding_catalog_service.list_funding_program_versions(
                ctx.session, ctx.household_id, program_id
            )
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
            raise ToolRejected(
                "Förderprogramm nicht verfügbar. IDs liefert funding_programs."
            ) from None
        shown = versions[offset : offset + _FUNDING_VERSIONS_PAGE]
        return ToolReply(
            summary=plain({"program_id": program_id, "total": len(versions), "offset": offset}),
            table=table_of(records([_catalog_value(item.model_dump()) for item in shown])),
            text=(
                "Gespeicherte Katalogstände, keine Aussage über heute gültige Konditionen. "
                "Mit program_id und version_id genau diesen Stand samt verknüpften Dokumenten "
                "lesen; weitere Versionen mit offset."
            ),
            # Zu lange Liste: Verweis auf das Programm statt auf jeden Stand.
            links=(
                tuple(
                    links.funding_program(
                        program_id, defuse(item.source_version), version_id=item.id
                    )
                    for item in shown
                )
                if 0 < len(shown) <= LINK_ROWS_MAX
                else (links.funding_program(program_id, "Förderprogramm"),)
            ),
        )
    try:
        version = await funding_catalog_service.get_funding_program_version(
            ctx.session, ctx.household_id, program_id, version_id
        )
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        raise ToolRejected(
            "Förderversion gehört nicht zum Programm oder ist nicht verfügbar."
        ) from None

    # Nur die Unterlagen dieser exakten Version im eigenen Haushalt lesen,
    # auch bei einem gemeinsam sichtbaren globalen Katalogprogramm.
    documents = await household_document_queries.list_documents(
        ctx.session,
        ctx.household_id,
        entity_type="funding_program_version",
        entity_id=version_id,
        limit=_FUNDING_VERSIONS_PAGE,
        offset=offset,
    )
    rows = [
        {
            "id": item.id,
            "title": defuse(item.title),
            "doc_type": item.doc_type,
            "document_date": item.document_date,
            "status": item.status,
        }
        for item in documents.items
    ]
    # Wie beim normalen Katalogwerkzeug: keine externen URLs ans Modell
    # uebergeben; die Quellen stehen beim verlinkten exakten Stand in der App.
    stored = _catalog_value(version.model_dump(exclude={"source_url", "license_url"}))
    return ToolReply(
        summary=plain(
            {
                "program_id": program_id,
                "version_id": version_id,
                "stored_version": stored,
                "linked_documents_total": documents.total,
                "offset": offset,
                "document_scope": {
                    "entity_type": "funding_program_version",
                    "entity_id": version_id,
                },
            }
        ),
        table=table_of(records(rows)),
        text=(
            "Tabelle: Unterlagen genau dieses gespeicherten Stands; Dokumentinhalt über "
            "document_read oder documents_search mit document_scope. Historische "
            "Konditionen sind keine heutige Förderzusage. Die Quelle im verlinkten "
            "Katalogstand prüfen; keine neuen Prüfungen oder privaten Profilwerte."
        ),
        links=(
            links.funding_program(
                program_id, defuse(version.source_version), version_id=version_id
            ),
            # Zu viele Unterlagen: der Stand selbst ist die Uebersicht.
            *(
                (links.household_document(item.id, defuse(item.title)) for item in documents.items)
                if len(documents.items) <= LINK_ROWS_MAX
                else ()
            ),
        ),
    )


def _match_row(match: FundingMatch) -> dict[str, Any]:
    # Kriterien können private Eingabewerte enthalten (Einkommen, Kinderzahl,
    # Behinderung). Nur Status, fehlende Felder und offene manuelle Prüfpunkte.
    # Insbesondere keine Profilwerte und keine erfüllten/verletzten Detailregeln.
    return {
        "program_id": match.program_id,
        "program_title": match.program_title,
        "status": match.status,
        "unknown_reason": match.unknown_reason,
        "missing_fields": sorted({item.field for item in match.criteria_missing if item.field}),
        "manual_checks_open": [item.label for item in match.criteria_manual],
        "catalog_age_days": match.catalog_age_days,
    }


async def _funding_check(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("project_id", "scenario_id", "program_id"))
    project, _, scenario = await _project_and_scenario(ctx, args)
    program_id = (
        uuid_arg(args, "program_id", source="funding_programs")
        if args.get("program_id") is not None
        else None
    )
    if scenario is None:
        return ToolReply(
            text="Kein Szenario vorhanden. Lege zuerst ein Szenario an.",
            links=(links.project(project.id, project.name),),
        )
    run = await funding_catalog_service.get_latest_funding_check(
        ctx.session, ctx.household_id, scenario.id
    )
    result_link = links.funding_check(project.id, scenario.id)
    if run is None:
        return ToolReply(
            text=(
                "Kein gespeicherter Fördercheck. Starte ihn in der App; "
                "dieses Werkzeug startet keine Prüfung."
            ),
            links=(result_link,),
        )
    matches = [
        match for match in run.matches if program_id is None or match.program_id == program_id
    ]
    return ToolReply(
        summary=plain(
            {
                "scenario_id": scenario.id,
                "created_at": run.created_at,
                "scenario_changed": scenario.version != run.scenario_version,
                "project_changed_since_check": project.updated_at > run.created_at,
                "warnings": run.warnings,
                "count": len(matches),
            }
        ),
        table=table_of(records([_match_row(match) for match in matches])),
        text=(
            "Letzter gespeicherter Prüfstand (möglicherweise überholt). Keine Profilwerte "
            "oder daraus berechnete personenbezogene Förderbeträge. Bei Änderungen neu in "
            "der App prüfen. Kein Status ist eine Förderzusage. Für Voraussetzungen und "
            "Betragsregeln das Katalogwerkzeug verwenden."
        ),
        links=(result_link,),
    )


_PROJECT_ID = {"type": "string", "description": "Vorhaben-ID aus projects"}
_SCENARIO_ID = {
    "type": "string",
    "description": "Optionale Szenario-ID aus project; sonst Entscheidungsstand/erstes Szenario",
}

TOOLS: Final[tuple[ToolSpec, ...]] = (
    ToolSpec(
        "projects",
        "Vorhaben im Haushalt: Name, Art, Status, Szenario, Cash-Kosten und Zieltermin. "
        "Optional Suche und archivierte anzeigen.",
        object_schema({"search": {"type": "string"}, "include_archived": {"type": "boolean"}}),
        _projects,
    ),
    ToolSpec(
        "project",
        "Vorhaben und gewähltes Szenario: Kostenplan, Finanzierungslücken (geplant/gesichert), "
        "Haushaltsbelastung, Risiken, Szenarien und Quellen. Private Förderprofilwerte "
        "werden nicht gelesen.",
        object_schema(
            {"project_id": _PROJECT_ID, "scenario_id": _SCENARIO_ID}, required=("project_id",)
        ),
        _project,
    ),
    ToolSpec(
        "funding_programs",
        "Lokaler Förderkatalog mit Datenstand, Art und Region. Mit program_id Details und "
        "dokumentierte Voraussetzungen/Konditionen; optional nach project_id oder search "
        "filtern. Keine Webrecherche und keine Förderzusage.",
        object_schema(
            {
                "program_id": {"type": "string"},
                "project_id": _PROJECT_ID,
                "search": {"type": "string"},
            }
        ),
        _funding_programs,
    ),
    ToolSpec(
        "funding_program_versions",
        "Gespeicherte Versionen eines Förderprogramms (program_id aus funding_programs). "
        "Optional version_id: exakt diesen Datenstand mit Gültigkeit, Katalogregeln, "
        "Quellenmetadaten und verknüpften Dokumenten; offset blättert. Keine Live-Recherche, "
        "kein privates Förderprofil.",
        object_schema(
            {
                "program_id": {"type": "string"},
                "version_id": {"type": "string"},
                "offset": {"type": "integer", "minimum": 0},
            },
            required=("program_id",),
        ),
        _funding_program_versions,
    ),
    ToolSpec(
        "funding_check",
        "Letzten gespeicherten Fördercheck eines Vorhabens/Szenarios erklären: Status, "
        "fehlende Felder, offene Prüfpunkte. Optional ein program_id. Keine privaten "
        "Profilwerte, keine neue Prüfung, keine Zusage.",
        object_schema(
            {
                "project_id": _PROJECT_ID,
                "scenario_id": _SCENARIO_ID,
                "program_id": {"type": "string"},
            },
            required=("project_id",),
        ),
        _funding_check,
    ),
)
