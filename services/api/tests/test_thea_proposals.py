"""Thea: Vorschlagskarten (suggest_action, docs/THEA.md 4.3) gegen die echte
Datenbank.

Je Art: ein gueltiger Vorschlag (Karte mit params), dessen params der echte
Endpunkt so annimmt, wie die Web-App sie schicken wird; danach ist die
Aenderung "schon erledigt" (keine Karte). Dazu ungueltige IDs, Objekte eines
fremden Haushalts (unsichtbar unter RLS) und Betrachter ohne Schreibrecht.

Das Werkzeug laeuft wie in der Schleife in read_only_session() - ein
Schreibversuch scheiterte dort laut.
"""

import json
import uuid
from datetime import date, timedelta
from typing import Any

import psycopg
import pytest
from fastapi.testclient import TestClient

from app.assistant.tools import domain_tools
from app.assistant.tools.base import (
    ToolContext,
    ToolRejected,
    ToolReply,
    read_only_session,
)
from app.core.config import get_settings
from app.core.db import get_session_factory
from app.main import app
from tests.test_household_isolation import (
    _auth_headers,
    _invite_member,
    _signup,
    _user_id_from_token,
)

client = TestClient(app)
_DSN = get_settings().database_url.replace("postgresql+psycopg://", "postgresql://")
_TIMEOUT_MS = 60_000
TODAY = date.today()
INVOICE_DAY = TODAY - timedelta(days=20)


def _headers(token: str, household_id: str) -> dict[str, str]:
    return {**_auth_headers(token), "X-Household-Id": household_id}


def _category_id(headers: dict[str, str], name: str) -> str:
    for group in client.get("/v1/categories", headers=headers).json():
        for category in group["categories"]:
            if category["name"] == name:
                return str(category["id"])
    raise AssertionError(f"Standardkategorie '{name}' nicht gefunden")


def _post(path: str, body: dict[str, Any], headers: dict[str, str]) -> dict[str, Any]:
    response = client.post(path, json=body, headers=headers)
    assert response.status_code == 201, response.text
    return dict(response.json())


def _tx(headers: dict[str, str], account: str, amount_minor: int, **extra: Any) -> str:
    body = {
        "account_id": account,
        "booked_date": TODAY.isoformat(),
        "amount_minor": amount_minor,
        **extra,
    }
    return str(_post("/v1/transactions", body, headers)["id"])


def _case(headers: dict[str, str], person: str, provider: str, expected: int) -> str:
    return str(
        _post(
            "/v1/reimbursements/cases",
            {
                "insured_person_id": person,
                "provider_name": provider,
                "invoice_number": f"RE-{uuid.uuid4().hex[:6]}",
                "invoice_date": INVOICE_DAY.isoformat(),
                "billed_minor": 25000,
                "expected_minor": expected,
            },
            headers,
        )["id"]
    )


def _document(household: str, person: str, data: dict[str, Any] | None) -> str:
    """Gesundheitsbeleg direkt in der Datenbank (Upload und Auslesen sind
    nicht Gegenstand dieses Tests); `data` None = noch nicht ausgelesen."""
    document_id = str(uuid.uuid4())
    with psycopg.connect(_DSN) as conn:
        conn.execute(
            "insert into reimbursement_documents (id, household_id, insured_person_id, "
            "document_type, original_filename, object_key, sha256, mime_type, size_bytes, "
            "processing_status) values (%(id)s, %(h)s, %(p)s, %(type)s, 'Rechnung Praxis.pdf', "
            "%(key)s, %(sha)s, 'application/pdf', 1, 'needs_review')",
            {
                "id": document_id,
                "h": household,
                "p": person,
                "type": (data or {}).get("document_type", "unknown"),
                "key": f"test/{document_id}.pdf",
                "sha": uuid.uuid4().hex + uuid.uuid4().hex,
            },
        )
        if data is not None:
            conn.execute(
                "insert into document_extractions (household_id, insured_person_id, "
                "document_id, extractor_version, schema_version, status, confidence, "
                "structured_data) values (%(h)s, %(p)s, %(d)s, 'test', 'test', 'needs_review', "
                "0.9, %(data)s::jsonb)",
                {"h": household, "p": person, "d": document_id, "data": json.dumps(data)},
            )
        conn.commit()
    return document_id


def _invoice() -> dict[str, Any]:
    return {
        "document_type": "invoice",
        "provider_name": "Praxis Sonnenschein",
        "invoice_date": INVOICE_DAY.isoformat(),
        "billed_minor": 25000,
        "currency": "EUR",
    }


@pytest.fixture(scope="module")
def world() -> dict[str, Any]:
    """Haushalt A (Besitzer + Betrachter) mit Buchungen, Vertrag, Erstattungs-
    fall und Belegen; Haushalt B mit eigenen Objekten derselben Arten."""
    token = _signup(f"thea-p-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-7")
    household = client.post(
        "/v1/households", json={"name": "Thea Vorschläge"}, headers=_auth_headers(token)
    ).json()["id"]
    headers = _headers(token, household)
    account = _post(
        "/v1/accounts", {"name": "Giro Thea", "account_type": "checking"}, headers
    )["id"]
    grocery = _category_id(headers, "Lebensmittel")
    salary = _category_id(headers, "Gehalt & Lohn")
    contract = _post(
        "/v1/contracts",
        {
            "name": "Streaming Thea",
            "amount_minor": 1299,
            "frequency": "monthly",
            "next_due_date": TODAY.isoformat(),
        },
        headers,
    )["id"]
    person = _post("/v1/reimbursements/people", {"display_name": "Kim"}, headers)["id"]
    viewer = _invite_member(client, headers, household, "viewer", "thea-p-viewer")

    token_b = _signup(f"thea-pb-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-8")
    household_b = client.post(
        "/v1/households", json={"name": "Thea Fremd"}, headers=_auth_headers(token_b)
    ).json()["id"]
    headers_b = _headers(token_b, household_b)
    account_b = _post(
        "/v1/accounts", {"name": "Konto B", "account_type": "checking"}, headers_b
    )["id"]
    person_b = _post("/v1/reimbursements/people", {"display_name": "Bo"}, headers_b)["id"]
    return {
        "household": uuid.UUID(household),
        "owner": uuid.UUID(_user_id_from_token(token)),
        "viewer": uuid.UUID(_user_id_from_token(viewer["Authorization"].removeprefix("Bearer "))),
        "headers": headers,
        "account": account,
        "grocery": grocery,
        "salary": salary,
        "contract": contract,
        "person": person,
        "b": {
            "tx": _tx(headers_b, account_b, -999, payee_label="Nur B"),
            "income": _tx(headers_b, account_b, 5000, payee_label="Kasse B"),
            "category": _category_id(headers_b, "Lebensmittel"),
            "contract": _post(
                "/v1/contracts",
                {"name": "Vertrag B", "amount_minor": 500, "frequency": "monthly",
                 "next_due_date": TODAY.isoformat()},
                headers_b,
            )["id"],
            "case": _case(headers_b, person_b, "Praxis B", 10000),
            "document": _document(household_b, person_b, _invoice()),
        },
    }


async def _suggest(
    world: dict[str, Any], args: dict[str, Any], *, user: str = "owner"
) -> ToolReply:
    spec = next(item for item in domain_tools() if item.name == "suggest_action")
    assert spec.handler is not None
    household, user_id = world["household"], world[user]
    async with read_only_session(
        get_session_factory(), household_id=household, user_id=user_id, timeout_ms=_TIMEOUT_MS
    ) as session:
        ctx = ToolContext(session=session, household_id=household, user_id=user_id, today=TODAY)
        try:
            return await spec.handler(ctx, args)
        except ToolRejected as error:
            return ToolReply(status="rejected", text=str(error))


def _rejected(reply: ToolReply, fragment: str) -> None:
    assert reply.status == "rejected", reply
    assert reply.proposal is None
    assert reply.text is not None and fragment in reply.text, reply.text


def _done(reply: ToolReply) -> None:
    assert reply.status == "ok" and reply.proposal is None, reply
    assert reply.text is not None and reply.text.startswith("Schon erledigt"), reply.text


def _apply(method: str, path: str, body: dict[str, Any], headers: dict[str, str]) -> Any:
    """So wird die Web-App die Karte uebernehmen: Endpunkt der Art, params
    unveraendert."""
    response = client.request(method, path, json=body, headers=headers)
    assert response.status_code in (200, 201), response.text
    return response.json()


# ---------------------------------------------------------------- Kategorie


async def test_set_category_proposal_is_accepted_by_the_endpoint(world: dict[str, Any]) -> None:
    tx = _tx(
        world["headers"], world["account"], -2345, category_id=world["grocery"],
        payee_label="Supermarkt DE89370400440532013000",
    )
    reply = await _suggest(
        world, {"kind": "set_category", "transaction_id": tx, "category_id": world["salary"]}
    )
    assert reply.status == "ok" and reply.proposal is not None, reply
    card = reply.proposal
    assert card.kind == "set_category"
    assert card.params["path"] == {"transaction_id": tx}
    assert card.params["body"]["category_id"] == world["salary"]
    assert isinstance(card.params["body"]["expected_version"], int)
    assert "Gehalt & Lohn" in card.title and "-23,45 €" in card.title
    assert "Lebensmittel" in card.explanation
    # IBAN im Empfaenger maskiert - auf der Karte und im Link
    assert "0532013000" not in card.title
    assert [link.path for link in card.links] == [f"/buchungen?transaction_id={tx}"]
    assert all("0532013000" not in link.label for link in card.links)

    _apply("PUT", f"/v1/transactions/{tx}/category", card.params["body"], world["headers"])
    _done(
        await _suggest(
            world, {"kind": "set_category", "transaction_id": tx, "category_id": world["salary"]}
        )
    )


async def test_set_category_rejects_unknown_and_foreign_ids(world: dict[str, Any]) -> None:
    tx = _tx(world["headers"], world["account"], -100, category_id=world["grocery"])
    _rejected(
        await _suggest(
            world,
            {"kind": "set_category", "transaction_id": str(uuid.uuid4()),
             "category_id": world["salary"]},
        ),
        "gibt es in diesem Haushalt nicht",
    )
    _rejected(
        await _suggest(
            world, {"kind": "set_category", "transaction_id": tx, "category_id": "Lebensmittel"}
        ),
        "keine gültige ID",
    )
    # Objekte eines fremden Haushalts sind unsichtbar - wie unbekannte.
    _rejected(
        await _suggest(
            world,
            {"kind": "set_category", "transaction_id": world["b"]["tx"],
             "category_id": world["salary"]},
        ),
        "gibt es in diesem Haushalt nicht",
    )
    _rejected(
        await _suggest(
            world,
            {"kind": "set_category", "transaction_id": tx,
             "category_id": world["b"]["category"]},
        ),
        "Eine Kategorie",
    )


# ---------------------------------------------------------------- Vertrag


async def test_assign_contract_proposal_is_accepted_by_the_endpoint(
    world: dict[str, Any],
) -> None:
    tx = _tx(world["headers"], world["account"], -1299, payee_label="Streamingdienst")
    args = {"kind": "assign_contract", "transaction_id": tx, "contract_id": world["contract"]}
    reply = await _suggest(world, args)
    assert reply.proposal is not None, reply
    card = reply.proposal
    assert card.params == {
        "path": {"transaction_id": tx},
        "body": {"target_contract_id": world["contract"]},
    }
    assert "Streaming Thea" in card.title and "keinem Vertrag" in card.explanation
    assert [link.path for link in card.links] == [
        f"/buchungen?transaction_id={tx}",
        f"/fixkosten?contract_id={world['contract']}",
    ]

    _apply(
        "POST", f"/v1/contracts/transactions/{tx}/reassign", card.params["body"], world["headers"]
    )
    _done(await _suggest(world, args))


async def test_assign_contract_rejects_mismatch_and_foreign_ids(world: dict[str, Any]) -> None:
    income = _tx(world["headers"], world["account"], 1299, payee_label="Gutschrift")
    _rejected(
        await _suggest(
            world,
            {"kind": "assign_contract", "transaction_id": income,
             "contract_id": world["contract"]},
        ),
        "passt nicht",
    )
    _rejected(
        await _suggest(
            world,
            {"kind": "assign_contract", "transaction_id": income,
             "contract_id": world["b"]["contract"]},
        ),
        "Einen Vertrag",
    )
    _rejected(
        await _suggest(
            world,
            {"kind": "assign_contract", "transaction_id": world["b"]["tx"],
             "contract_id": world["contract"]},
        ),
        "Eine Buchung",
    )


# ---------------------------------------------------------------- Erstattung


async def test_allocate_reimbursement_proposal_is_accepted_by_the_endpoint(
    world: dict[str, Any],
) -> None:
    case = _case(world["headers"], world["person"], "Praxis Sonnenschein", 20000)
    tx = _tx(world["headers"], world["account"], 15000, payee_label="Krankenversicherung")
    args = {"kind": "allocate_reimbursement", "case_id": case, "transaction_id": tx}
    reply = await _suggest(world, args)
    assert reply.proposal is not None, reply
    card = reply.proposal
    # Vorbelegung wie in der Web-App: min(frei auf der Buchung, offen im Fall)
    assert card.params == {
        "path": {"case_id": case},
        "body": {"transaction_id": tx, "allocation_type": "reimbursement", "amount_minor": 15000},
    }
    assert "150,00 €" in card.explanation and "200,00 €" in card.explanation
    assert "Kim" in card.title
    assert [link.path for link in card.links] == [
        f"/erstattungen?case_id={case}",
        f"/buchungen?transaction_id={tx}",
    ]

    _apply(
        "POST", f"/v1/reimbursements/cases/{case}/allocations", card.params["body"],
        world["headers"],
    )
    _done(await _suggest(world, args))


async def test_allocate_reimbursement_rejects_expenses_and_foreign_ids(
    world: dict[str, Any],
) -> None:
    case = _case(world["headers"], world["person"], "Praxis Mond", 5000)
    expense = _tx(world["headers"], world["account"], -5000)
    _rejected(
        await _suggest(
            world, {"kind": "allocate_reimbursement", "case_id": case, "transaction_id": expense}
        ),
        "keine Gutschrift",
    )
    _rejected(
        await _suggest(
            world,
            {"kind": "allocate_reimbursement", "case_id": world["b"]["case"],
             "transaction_id": expense},
        ),
        "Einen Erstattungsfall",
    )
    _rejected(
        await _suggest(
            world,
            {"kind": "allocate_reimbursement", "case_id": case,
             "transaction_id": world["b"]["income"]},
        ),
        "Eine Buchung",
    )


# ---------------------------------------------------------------- Beleg


async def test_link_document_case_proposal_is_accepted_by_the_endpoint(
    world: dict[str, Any],
) -> None:
    case = _case(world["headers"], world["person"], "Praxis Sonnenschein", 20000)
    document = _document(str(world["household"]), world["person"], _invoice())
    args = {"kind": "link_document_case", "document_id": document, "case_id": case}
    reply = await _suggest(world, args)
    assert reply.proposal is not None, reply
    card = reply.proposal
    assert card.params["path"] == {"document_id": document}
    body = card.params["body"]
    assert body["case_id"] == case and body["apply_decision"] is True
    assert isinstance(body["expected_case_version"], int) and "item_index" not in body
    assert "Rechnung Praxis.pdf" in card.title and "Rechnung" in card.explanation
    assert [link.path for link in card.links] == [
        f"/erstattungen?document_id={document}",
        f"/erstattungen?case_id={case}",
    ]

    _apply("POST", f"/v1/reimbursements/documents/{document}/case", body, world["headers"])
    _done(await _suggest(world, args))


async def test_link_document_case_rejects_unread_items_and_foreign_ids(
    world: dict[str, Any],
) -> None:
    case = _case(world["headers"], world["person"], "Praxis Stern", 9000)
    unread = _document(str(world["household"]), world["person"], None)
    _rejected(
        await _suggest(
            world, {"kind": "link_document_case", "document_id": unread, "case_id": case}
        ),
        "noch nicht ausgelesen",
    )
    statement = _document(
        str(world["household"]),
        world["person"],
        {**_invoice(), "document_type": "benefit_statement",
         "items": [{"billed_minor": 100}, {"billed_minor": 200}]},
    )
    _rejected(
        await _suggest(
            world, {"kind": "link_document_case", "document_id": statement, "case_id": case}
        ),
        "item_index 0 bis 1",
    )
    _rejected(
        await _suggest(
            world,
            {"kind": "link_document_case", "document_id": world["b"]["document"],
             "case_id": case},
        ),
        "Einen Beleg",
    )
    invoice = _document(str(world["household"]), world["person"], _invoice())
    _rejected(
        await _suggest(
            world,
            {"kind": "link_document_case", "document_id": invoice,
             "case_id": world["b"]["case"]},
        ),
        "Einen Erstattungsfall",
    )


# ---------------------------------------------------------------- Allgemein


async def test_arguments_must_fit_the_kind(world: dict[str, Any]) -> None:
    _rejected(await _suggest(world, {}), "'kind' fehlt")
    _rejected(await _suggest(world, {"kind": "delete_everything"}), "'kind' muss")
    _rejected(
        await _suggest(
            world,
            {"kind": "assign_contract", "transaction_id": str(uuid.uuid4()),
             "contract_id": world["contract"], "category_id": world["grocery"]},
        ),
        "passt nicht zu kind",
    )
    _rejected(await _suggest(world, {"kind": "set_category", "path": "/v1/x"}), "Unbekannte")


async def test_viewers_get_no_cards(world: dict[str, Any]) -> None:
    tx = _tx(world["headers"], world["account"], -700, category_id=world["grocery"])
    reply = await _suggest(
        world,
        {"kind": "set_category", "transaction_id": tx, "category_id": world["salary"]},
        user="viewer",
    )
    _rejected(reply, "Leserechte")


# ---------------------------------------------------------------- Haushaltsdokument


def _household_document(household: str, title: str) -> str:
    """Haushaltsdokument direkt in der Datenbank (Hochladen ist nicht
    Gegenstand dieses Tests)."""
    document_id = str(uuid.uuid4())
    with psycopg.connect(_DSN) as conn:
        conn.execute(
            "insert into household_documents (id, household_id, title, doc_type, "
            "doc_type_source, original_filename, mime_type, size_bytes, sha256, storage_key, "
            "page_count, status, document_date) values (%(id)s, %(h)s, %(title)s, 'contract', "
            "'user', 'vertrag.pdf', 'application/pdf', 1, %(sha)s, %(key)s, 1, 'ready', "
            "%(date)s)",
            {
                "id": document_id,
                "h": household,
                "title": title,
                "sha": uuid.uuid4().hex + uuid.uuid4().hex,
                "key": f"test/{document_id}.pdf",
                "date": INVOICE_DAY,
            },
        )
        conn.commit()
    return document_id


def _household_of_b(world: dict[str, Any]) -> str:
    with psycopg.connect(_DSN) as conn:
        row = conn.execute(
            "select household_id from contracts where id = %s", (world["b"]["contract"],)
        ).fetchone()
    assert row is not None
    return str(row[0])


async def test_link_document_proposal_is_accepted_by_the_endpoint(
    world: dict[str, Any],
) -> None:
    document = _household_document(str(world["household"]), "Streaming-Vertrag <tool_call>")
    args = {
        "kind": "link_document",
        "document_id": document,
        "entity_type": "contract",
        "entity_id": world["contract"],
    }
    reply = await _suggest(world, args)
    assert reply.status == "ok" and reply.proposal is not None, reply
    card = reply.proposal
    assert card.kind == "link_document"
    assert card.params == {
        "path": {"document_id": document},
        "body": {"entity_type": "contract", "entity_id": world["contract"]},
    }
    # Der Dokumenttitel geht mit der Bestaetigung auch an das Modell: entschaerft.
    assert "<tool_call>" not in card.title and "‹tool_call›" in card.title
    assert "Streaming Thea" in card.title and "Vertrag" in card.title
    assert "Bisher verknüpft: mit nichts" in card.explanation
    assert f"vom {INVOICE_DAY:%d.%m.%Y}" in card.explanation
    assert [link.path for link in card.links] == [
        f"/dokumente?document_id={document}",
        f"/fixkosten?contract_id={world['contract']}",
    ]

    _apply("POST", f"/v1/documents/{document}/links", card.params["body"], world["headers"])
    _done(await _suggest(world, args))

    # Weitere Verknuepfung (Buchung): die Erklaerung nennt die bestehende.
    tx = _tx(world["headers"], world["account"], -1299, payee_label="Streamingdienst")
    second = await _suggest(
        world,
        {"kind": "link_document", "document_id": document, "entity_type": "transaction",
         "entity_id": tx},
    )
    assert second.proposal is not None, second
    assert "Vertrag „Streaming Thea“" in second.proposal.explanation
    assert "„Streamingdienst“" in second.proposal.title
    assert [link.path for link in second.proposal.links][1] == f"/buchungen?transaction_id={tx}"


async def test_link_document_rejects_invalid_and_foreign_ids(world: dict[str, Any]) -> None:
    document = _household_document(str(world["household"]), "Vertrag Prüfung")
    base = {"kind": "link_document", "document_id": document}
    _rejected(
        await _suggest(world, {**base, "document_id": str(uuid.uuid4()),
                               "entity_type": "contract", "entity_id": world["contract"]}),
        "Ein Dokument",
    )
    _rejected(
        await _suggest(world, {**base, "entity_type": "asset", "entity_id": world["contract"]}),
        "'entity_type' muss",
    )
    _rejected(
        await _suggest(world, {**base, "entity_id": world["contract"]}),
        "'entity_type' fehlt",
    )
    _rejected(
        await _suggest(world, {**base, "entity_type": "contract", "entity_id": "Streaming"}),
        "keine gültige ID",
    )
    _rejected(
        await _suggest(world, {**base, "entity_type": "insurance_policy",
                               "entity_id": str(uuid.uuid4())}),
        "Eine Police",
    )
    _rejected(
        await _suggest(world, {**base, "entity_type": "insurance_claim",
                               "entity_id": str(uuid.uuid4())}),
        "Einen Schadenfall",
    )
    # Objekte eines fremden Haushalts sind unsichtbar - wie unbekannte.
    foreign_document = _household_document(_household_of_b(world), "Vertrag B")
    _rejected(
        await _suggest(world, {**base, "document_id": foreign_document,
                               "entity_type": "contract", "entity_id": world["contract"]}),
        "Ein Dokument",
    )
    _rejected(
        await _suggest(world, {**base, "entity_type": "contract",
                               "entity_id": world["b"]["contract"]}),
        "Einen Vertrag",
    )
    _rejected(
        await _suggest(world, {**base, "entity_type": "transaction",
                               "entity_id": world["b"]["tx"]}),
        "gibt es in diesem Haushalt nicht",
    )
    _rejected(
        await _suggest(world, {**base, "entity_type": "contract", "entity_id": world["contract"],
                               "case_id": str(uuid.uuid4())}),
        "passt nicht zu kind",
    )
    _rejected(
        await _suggest(
            world,
            {**base, "entity_type": "contract", "entity_id": world["contract"]},
            user="viewer",
        ),
        "Leserechte",
    )
