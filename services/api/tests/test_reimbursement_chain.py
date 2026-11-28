"""Erstattungskette (docs/THEA.md 4.4) gegen die echte Datenbank.

Geprueft wird GET /v1/reimbursements/cases/{id}/chain - dieselbe Funktion,
die Thea im Werkzeug reimbursement_case liest:

  * Einordnung je Rechnungsposition nur aus vorhandenen Daten: voll,
    gekuerzt, abgelehnt, offen, nicht eingereicht; mehrere Kostentraeger;
    Entscheidung am Fall ohne Bescheiddokument.
  * Summen: berechnet, eingereicht, genehmigt, eingegangen, offen,
    ungeklaerte Differenz; Bankseite auf Fallebene ohne Aufteilung.
  * Fundstellen in der Form von field_evidence - nur, wenn der gezeigte Wert
    dem ausgelesenen entspricht; Bildlesung als "ungefaehr".
  * Seit wann eingereicht (Beleg, Statuswechsel, Anlage) und die
    Wartezeit-Schwelle.
  * RLS: fremder Haushalt und Mitglied ohne Gesundheitsfreigabe bekommen 404,
    ein Mitglied mit Freigabe fuer eine Person sieht nur deren Faelle.

Anmeldung wie tests/test_pkv_pdf_workflow.py ueber eine ueberschriebene
Identitaet (Bearer <uuid>) - Haushalts- und Gesundheitsrechte prueft trotzdem
die echte API samt PostgreSQL-RLS. Die Helfer nutzt auch
tests/test_thea_tools_reimbursements.py.
"""

import hashlib
import json
import os
from collections.abc import Iterator
from datetime import date, timedelta
from typing import Annotated, Any
from uuid import UUID, uuid4

import psycopg
import pytest
from fastapi import Header
from fastapi.testclient import TestClient

from app.auth.dependencies import get_current_user
from app.auth.jwt import AuthenticatedUser
from app.main import app
from app.services.reimbursement_chain_service import DECISION_WAIT_DAYS

DSN = os.environ.get(
    "TEST_DIRECT_DATABASE_URL", "postgresql://postgres:postgres@127.0.0.1:55322/postgres"
)
client = TestClient(app)

TODAY = date.today()
INVOICE_DATE = TODAY - timedelta(days=60)
BASIS = "/v1/reimbursements"


# ---------------------------------------------------------------------------
# Helfer (auch fuer die Thea-Werkzeugtests)
# ---------------------------------------------------------------------------


def new_user() -> UUID:
    user_id = uuid4()
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            "insert into auth.users (id, email) values (%s, %s)",
            (user_id, f"kette-{user_id}@example.test"),
        )
    return user_id


def install_identity() -> None:
    """Bearer <uuid> ist die Identitaet - ohne Supabase-Anmeldung."""

    def identity(authorization: Annotated[str | None, Header()] = None) -> AuthenticatedUser:
        assert authorization, "Testanfrage ohne Bearer"
        return AuthenticatedUser(id=UUID(authorization.removeprefix("Bearer ")))

    app.dependency_overrides[get_current_user] = identity


def remove_identity() -> None:
    app.dependency_overrides.pop(get_current_user, None)


def headers_for(user_id: UUID, household_id: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {user_id}", "X-Household-Id": household_id}


def make_household(owner: UUID, name: str) -> str:
    response = client.post(
        "/v1/households", json={"name": name}, headers={"Authorization": f"Bearer {owner}"}
    )
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def add_member(household_id: str, user_id: UUID, role: str = "editor") -> None:
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            "insert into household_members (household_id, user_id, role, status) "
            "values (%s, %s, %s, 'active')",
            (household_id, user_id, role),
        )


def grant_health(household_id: str, person_id: str, user_id: UUID) -> None:
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            "insert into health_access_grants (household_id, insured_person_id, user_id, "
            "permission) values (%s, %s, %s, 'read')",
            (household_id, person_id, user_id),
        )


def make_person(headers: dict[str, str], name: str) -> str:
    response = client.post(f"{BASIS}/people", json={"display_name": name}, headers=headers)
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def make_account(headers: dict[str, str]) -> str:
    response = client.post(
        "/v1/accounts", json={"name": "Girokonto", "account_type": "checking"}, headers=headers
    )
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def make_case(
    headers: dict[str, str], person_id: str, number: str, billed: int, **extra: Any
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "insured_person_id": person_id,
        "provider_name": "Praxis Beispiel",
        "invoice_number": number,
        "invoice_date": INVOICE_DATE.isoformat(),
        "billed_minor": billed,
        "payment_status": "paid",
    }
    body.update(extra)
    response = client.post(f"{BASIS}/cases", json=body, headers=headers)
    assert response.status_code == 201, response.text
    return dict(response.json())


def location(page: int = 1, method: str = "pdf_text") -> dict[str, Any]:
    return {"page_number": page, "box": [0.1, 0.2, 0.3, 0.25], "method": method,
            "confidence": None}


def make_document(
    household_id: str,
    person_id: str,
    document_type: str,
    data: dict[str, Any],
    *,
    structured: dict[str, Any] | None = None,
    evidence: dict[str, Any] | None = None,
    confirmed: bool = True,
) -> str:
    """Beleg samt Extraktion direkt in der Datenbank - ohne Upload und Worker.
    `structured` ist das Ausgelesene (Standard: wie bestaetigt)."""
    document_id = uuid4()
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            "insert into reimbursement_documents (id, household_id, insured_person_id, "
            "document_type, original_filename, object_key, sha256, mime_type, size_bytes, "
            "page_count, processing_status) values (%s, %s, %s, %s, %s, %s, %s, "
            "'application/pdf', 1234, 1, %s)",
            (
                document_id,
                household_id,
                person_id,
                document_type,
                f"{document_type}-{document_id.hex[:6]}.pdf",
                f"test/{document_id}",
                hashlib.sha256(document_id.bytes).hexdigest(),
                "confirmed" if confirmed else "needs_review",
            ),
        )
        connection.execute(
            "insert into document_extractions (household_id, insured_person_id, document_id, "
            "extractor_version, schema_version, status, structured_data, field_evidence, "
            "confirmed_data, confirmed_at) values (%s, %s, %s, 'test', '2.0', 'success', "
            "%s::jsonb, %s::jsonb, %s::jsonb, "
            + ("now()" if confirmed else "null")
            + ")",
            (
                household_id,
                person_id,
                document_id,
                json.dumps(structured if structured is not None else data),
                json.dumps(evidence or {}),
                json.dumps(data) if confirmed else None,
            ),
        )
    return str(document_id)


def link(headers: dict[str, str], document_id: str, case_id: str, **options: Any) -> None:
    response = client.post(
        f"{BASIS}/documents/{document_id}/case",
        json={"case_id": case_id, **options},
        headers=headers,
    )
    assert response.status_code == 200, response.text


def statement_data(
    case: dict[str, Any], *, approved: int, payer: str = "Muster PKV",
    reference: str = "B-1", deductible: int = 0, noncovered: int = 0,
) -> dict[str, Any]:
    return {
        "document_type": "benefit_statement",
        "person_name": case["person_name"],
        "invoice_number": case["invoice_number"],
        "invoice_date": case["invoice_date"],
        "billed_minor": case["billed_minor"],
        "approved_minor": approved,
        "deductible_minor": deductible,
        "noncovered_minor": noncovered,
        "statement_number": reference,
        "statement_date": (TODAY - timedelta(days=20)).isoformat(),
        "payer_name": payer,
        "payer_type": "beihilfe" if payer == "Beihilfe" else "pkv",
        "currency": "EUR",
        "items": [],
    }


def decide(
    headers: dict[str, str],
    household_id: str,
    case: dict[str, Any],
    *,
    approved: int,
    method: str = "pdf_text",
    structured_approved: int | None = None,
    **options: Any,
) -> str:
    """Leistungsabrechnung mit Fundstelle anlegen und am Fall uebernehmen."""
    data = statement_data(case, approved=approved, **options)
    structured = {**data, "approved_minor": structured_approved} if structured_approved else data
    evidence = {
        "_pages": [{"page_number": 1, "rotation": 90}],
        "approved_minor": {"source": "text_rule", "locations": [location(1, method)]},
    }
    document_id = make_document(
        household_id, case["person_id"], "benefit_statement", data,
        structured=structured, evidence=evidence,
    )
    link(headers, document_id, case["id"])
    return document_id


def attach_invoice(headers: dict[str, str], household_id: str, case: dict[str, Any]) -> str:
    data = {
        "document_type": "invoice",
        "person_name": case["person_name"],
        "provider_name": case["provider_name"],
        "invoice_number": case["invoice_number"],
        "invoice_date": case["invoice_date"],
        "billed_minor": case["billed_minor"],
        "currency": "EUR",
        "items": [],
    }
    evidence = {
        "_pages": [{"page_number": 2, "rotation": 0}],
        "billed_minor": {"source": "local_ai", "locations": [location(2)]},
    }
    document_id = make_document(
        household_id, case["person_id"], "invoice", data, evidence=evidence
    )
    link(headers, document_id, case["id"])
    return document_id


def allocate(headers: dict[str, str], account_id: str, case_id: str, amount: int) -> str:
    transaction = client.post(
        "/v1/transactions",
        json={
            "account_id": account_id,
            "booked_date": (TODAY - timedelta(days=5)).isoformat(),
            "amount_minor": amount,
            "payee_label": "Muster PKV",
        },
        headers=headers,
    )
    assert transaction.status_code == 201, transaction.text
    transaction_id = str(transaction.json()["id"])
    response = client.post(
        f"{BASIS}/cases/{case_id}/allocations",
        json={"transaction_id": transaction_id, "allocation_type": "reimbursement",
              "amount_minor": amount},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return transaction_id


def get_chain(headers: dict[str, str], case_id: str) -> dict[str, Any]:
    response = client.get(f"{BASIS}/cases/{case_id}/chain", headers=headers)
    assert response.status_code == 200, response.text
    return dict(response.json())


# ---------------------------------------------------------------------------
# Aufbau
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def world() -> Iterator[dict[str, Any]]:
    """Haushalt mit zwei versicherten Personen, Konto, einem Mitglied ohne
    und einem mit Freigabe fuer Ben; dazu ein fremder Haushalt.

    Modulweit: die Daten entstehen vor dem ersten Funktions-Aufraeumen und
    werden am Laufende entfernt (packages/test-fixtures/dbcleanup.py)."""
    install_identity()
    owner = new_user()
    household = make_household(owner, "Kette Testhaushalt")
    headers = headers_for(owner, household)
    anna = make_person(headers, "Anna Muster")
    ben = make_person(headers, "Ben Muster")
    account = make_account(headers)

    stranger = new_user()
    add_member(household, stranger)
    ben_reader = new_user()
    add_member(household, ben_reader)
    grant_health(household, ben, ben_reader)

    other_owner = new_user()
    other_household = make_household(other_owner, "Kette fremd")
    try:
        yield {
            "household": household,
            "owner": owner,
            "headers": headers,
            "anna": anna,
            "ben": ben,
            "account": account,
            "stranger": stranger,
            "ben_reader": ben_reader,
            "other_owner": other_owner,
            "other_household": other_household,
        }
    finally:
        remove_identity()


# ---------------------------------------------------------------------------
# Einordnung und Summen
# ---------------------------------------------------------------------------


def test_full_decision_with_bank_payment_reconciles(world: dict[str, Any]) -> None:
    headers, household = world["headers"], world["household"]
    case = make_case(headers, world["anna"], "R-FULL", 40000)
    invoice_document = attach_invoice(headers, household, case)
    statement = decide(headers, household, case, approved=40000, reference="S-FULL")
    transaction = allocate(headers, world["account"], case["id"], 40000)

    chain = get_chain(headers, case["id"])
    (line,) = chain["lines"]
    assert line["outcome"] == "full"
    assert line["approved_minor"] == 40000
    assert line["difference_minor"] == 0 and line["unexplained_minor"] == 0

    invoice = line["invoice"]
    assert invoice["document_id"] == invoice_document
    assert invoice["label"] == "Rechnung R-FULL"
    assert invoice["billed_minor"] == 40000
    assert invoice["evidence"] == {
        "document_id": invoice_document, "field": "billed_minor", "page_number": 2,
        "box": [0.1, 0.2, 0.3, 0.25], "method": "pdf_text", "rotation": 0,
        "approximate": False,
    }

    (decision,) = line["decisions"]
    assert decision["source"] == "document"
    assert decision["payer_name"] == "Muster PKV" and decision["payer_type"] == "pkv"
    assert decision["reference"] == "S-FULL"
    assert decision["statement_date"] == (TODAY - timedelta(days=20)).isoformat()
    assert decision["document_id"] == statement
    assert decision["evidence"]["field"] == "approved_minor"
    assert decision["evidence"]["rotation"] == 90

    (entry,) = chain["bank"]
    assert entry["transaction_id"] == transaction
    assert entry["amount_minor"] == 40000 and entry["allocation_type"] == "reimbursement"

    totals = chain["totals"]
    assert totals["billed_minor"] == totals["submitted_minor"] == 40000
    assert totals["approved_minor"] == totals["received_minor"] == 40000
    assert totals["outstanding_minor"] == totals["excess_received_minor"] == 0
    assert totals["bank_received_minor"] == 40000
    assert totals["received_without_booking_minor"] == 0
    assert chain["overall_status"] == "reconciled"
    assert chain["notes"] == []


def test_reduced_decision_explains_only_what_the_data_says(world: dict[str, Any]) -> None:
    headers, household = world["headers"], world["household"]
    case = make_case(headers, world["anna"], "R-RED", 40000)
    decide(
        headers, household, case, approved=25000, deductible=5000, noncovered=6000,
        method="vision_crop", reference="S-RED",
    )
    allocate(headers, world["account"], case["id"], 10000)

    chain = get_chain(headers, case["id"])
    (line,) = chain["lines"]
    assert line["outcome"] == "reduced"
    assert line["approved_minor"] == 25000
    assert line["difference_minor"] == 15000
    assert line["deductible_minor"] == 5000 and line["noncovered_minor"] == 6000
    # 15.000 Differenz - 5.000 Selbstbehalt - 6.000 nicht erstattungsfaehig
    assert line["unexplained_minor"] == 4000
    assert line["decisions"][0]["evidence"]["approximate"] is True
    # Ohne Rechnungsbeleg: keine Fundstelle, aber die Rechnung aus dem Fall.
    assert line["invoice"]["document_id"] is None and line["invoice"]["evidence"] is None

    totals = chain["totals"]
    assert totals["received_minor"] == 10000
    assert totals["outstanding_minor"] == 15000
    assert totals["unexplained_minor"] == 4000


def test_zero_decision_is_rejected(world: dict[str, Any]) -> None:
    headers, household = world["headers"], world["household"]
    case = make_case(headers, world["anna"], "R-REJ", 20000)
    decide(headers, household, case, approved=0, noncovered=20000, reference="S-REJ")

    (line,) = get_chain(headers, case["id"])["lines"]
    assert line["outcome"] == "rejected"
    assert line["difference_minor"] == 20000
    assert line["unexplained_minor"] == 0


def test_two_payers_add_up_and_are_listed_separately(world: dict[str, Any]) -> None:
    headers, household = world["headers"], world["household"]
    case = make_case(headers, world["anna"], "R-SPLIT", 40000)
    decide(headers, household, case, approved=20000, reference="P-1")
    decide(headers, household, case, approved=20000, payer="Beihilfe", reference="BH-1")

    chain = get_chain(headers, case["id"])
    (line,) = chain["lines"]
    assert line["outcome"] == "full"
    assert sorted(item["payer_name"] for item in line["decisions"]) == ["Beihilfe", "Muster PKV"]
    assert chain["totals"]["approved_minor"] == 40000
    # Bescheide sind kein Geld: nichts eingegangen, alles offen.
    assert chain["totals"]["received_minor"] == 0
    assert chain["totals"]["outstanding_minor"] == 40000


def test_decision_on_the_case_without_document_is_manual(world: dict[str, Any]) -> None:
    headers = world["headers"]
    case = make_case(
        headers, world["anna"], "R-MAN", 30000, expected_minor=24000, deductible_minor=6000,
        submission_status="submitted", decision_status="partial",
        reimbursement_status="expected",
    )
    (line,) = get_chain(headers, case["id"])["lines"]
    (decision,) = line["decisions"]
    assert decision["source"] == "manual"
    assert decision["payer_name"] is None and decision["evidence"] is None
    assert decision["approved_minor"] == 24000
    assert line["outcome"] == "reduced"
    assert line["unexplained_minor"] == 0


def test_open_and_not_submitted_have_no_approval(world: dict[str, Any]) -> None:
    headers = world["headers"]
    submitted = make_case(headers, world["ben"], "R-OPEN", 15000, submission_status="submitted",
                          expected_minor=12000, reimbursement_status="expected")
    fresh = make_case(headers, world["ben"], "R-NEW", 9000)

    chain = get_chain(headers, submitted["id"])
    (line,) = chain["lines"]
    assert line["outcome"] == "open"
    assert line["approved_minor"] is None and line["difference_minor"] is None
    assert chain["totals"]["submitted_minor"] == 15000
    assert chain["totals"]["approved_minor"] == 0
    # Ohne Bescheid misst "offen" an der Erwartung des Falls.
    assert chain["totals"]["outstanding_minor"] == 12000
    assert chain["submitted_on"] == TODAY.isoformat()
    assert chain["submitted_on_basis"] == "case_created"
    assert chain["waiting_days"] == 0
    assert chain["waiting_threshold_days"] == DECISION_WAIT_DAYS

    chain = get_chain(headers, fresh["id"])
    assert chain["lines"][0]["outcome"] == "not_submitted"
    assert chain["totals"]["submitted_minor"] == 0
    assert chain["submitted_on"] is None and chain["waiting_days"] is None


def test_submission_date_comes_from_receipt_then_status_change(world: dict[str, Any]) -> None:
    headers, household = world["headers"], world["household"]
    with_receipt = make_case(headers, world["ben"], "R-RCPT", 12000)
    submitted_on = TODAY - timedelta(days=DECISION_WAIT_DAYS + 15)
    receipt = make_document(household, world["ben"], "submission_receipt", {
        "document_type": "submission_receipt",
        "invoice_date": (TODAY - timedelta(days=90)).isoformat(),
        "submission_date": submitted_on.isoformat(),
        "items": [],
    })
    link(headers, receipt, with_receipt["id"])
    chain = get_chain(headers, with_receipt["id"])
    assert chain["decision_status"] == "processing"
    assert chain["submitted_on"] == submitted_on.isoformat()
    assert chain["submitted_on_basis"] == "submission_receipt"
    assert chain["waiting_days"] == DECISION_WAIT_DAYS + 15
    assert "decision_overdue" in chain["notes"]

    # Mit Erwartung: ohne sie gilt ein bezahlter, eingereichter Fall als
    # abgeschlossen (reimbursement_service._derive_overall_status) und wartet
    # auf nichts.
    changed = make_case(headers, world["ben"], "R-CHG", 8000, expected_minor=6000,
                        reimbursement_status="expected")
    response = client.patch(
        f"{BASIS}/cases/{changed['id']}", json={"submission_status": "submitted"}, headers=headers
    )
    assert response.status_code == 200, response.text
    chain = get_chain(headers, changed["id"])
    assert chain["submitted_on_basis"] == "status_change"
    assert chain["waiting_days"] == 0
    assert "decision_overdue" not in chain["notes"]


def test_corrected_value_has_no_evidence(world: dict[str, Any]) -> None:
    """Der Worker sucht die Fundstelle zum ausgelesenen Wert. Wurde der Betrag
    bei der Bestaetigung korrigiert, zeigte sie auf eine andere Zahl."""
    headers, household = world["headers"], world["household"]
    case = make_case(headers, world["anna"], "R-COR", 40000)
    decide(headers, household, case, approved=25000, structured_approved=26000,
           reference="S-COR")
    (decision,) = get_chain(headers, case["id"])["lines"][0]["decisions"]
    assert decision["approved_minor"] == 25000
    assert decision["evidence"] is None


def test_collective_statement_points_to_the_item(world: dict[str, Any]) -> None:
    headers, household = world["headers"], world["household"]
    first = make_case(headers, world["anna"], "R-I1", 20000)
    second = make_case(headers, world["anna"], "R-I2", 20000)
    items = [
        {"person_name": "Anna Muster", "invoice_number": "R-I1", "billed_minor": 20000,
         "approved_minor": 12000, "source_index": 0},
        {"person_name": "Anna Muster", "invoice_number": "R-I2", "billed_minor": 20000,
         "approved_minor": 20000, "source_index": 1},
    ]
    data = {**statement_data(first, approved=32000, reference="S-SAMMEL"),
            "invoice_number": None, "billed_minor": 40000, "items": items}
    evidence = {
        "_pages": [{"page_number": 1, "rotation": 0}, {"page_number": 3, "rotation": 0}],
        "items.0.approved_minor": {"source": "text_rule", "locations": [location(1)]},
        "items.1.approved_minor": {"source": "text_rule", "locations": [location(3)]},
    }
    document = make_document(household, world["anna"], "benefit_statement", data,
                             evidence=evidence)
    link(headers, document, first["id"], item_index=0)
    link(headers, document, second["id"], item_index=1)

    (line,) = get_chain(headers, first["id"])["lines"]
    assert line["outcome"] == "reduced"
    assert line["decisions"][0]["item_index"] == 0
    assert line["decisions"][0]["evidence"]["field"] == "items.0.approved_minor"
    (line,) = get_chain(headers, second["id"])["lines"]
    assert line["outcome"] == "full"
    assert line["decisions"][0]["evidence"]["page_number"] == 3


def test_manual_cash_without_booking_is_flagged(world: dict[str, Any]) -> None:
    headers = world["headers"]
    case = make_case(headers, world["anna"], "R-HAND", 10000, expected_minor=8000,
                     reimbursed_minor=9000, submission_status="submitted",
                     decision_status="received", reimbursement_status="mismatch")
    chain = get_chain(headers, case["id"])
    totals = chain["totals"]
    assert totals["received_minor"] == 9000 and totals["bank_received_minor"] == 0
    assert totals["received_without_booking_minor"] == 9000
    assert totals["excess_received_minor"] == 1000 and totals["outstanding_minor"] == 0
    assert set(chain["notes"]) >= {"received_exceeds_approved", "received_without_booking"}


# ---------------------------------------------------------------------------
# RLS
# ---------------------------------------------------------------------------


def test_other_household_and_member_without_grant_get_404(world: dict[str, Any]) -> None:
    case = make_case(world["headers"], world["anna"], "R-RLS", 5000)
    path = f"{BASIS}/cases/{case['id']}/chain"

    foreign = headers_for(world["other_owner"], world["other_household"])
    assert client.get(path, headers=foreign).status_code == 404
    # Fremder Nutzer mit dem Haushaltskopf von A: kein Mitglied.
    intruder = headers_for(world["other_owner"], world["household"])
    assert client.get(path, headers=intruder).status_code in (403, 404)
    # Mitglied ohne Gesundheitsfreigabe: der Fall existiert fuer ihn nicht.
    stranger = headers_for(world["stranger"], world["household"])
    assert client.get(path, headers=stranger).status_code == 404


def test_member_with_grant_sees_only_that_person(world: dict[str, Any]) -> None:
    anna_case = make_case(world["headers"], world["anna"], "R-ANNA", 5000)
    ben_case = make_case(world["headers"], world["ben"], "R-BEN", 6000)
    reader = headers_for(world["ben_reader"], world["household"])
    assert get_chain(reader, ben_case["id"])["person_name"] == "Ben Muster"
    response = client.get(f"{BASIS}/cases/{anna_case['id']}/chain", headers=reader)
    assert response.status_code == 404
