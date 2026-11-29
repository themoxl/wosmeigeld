"""API/DB: neue Fachverknuepfungen auf echte Gericht- und Programmversionen."""

import uuid

from httpx import Response

from tests.test_household_documents import (
    INVOICE_LINES,
    Headers,
    _household,
    _pdf,
    _sql,
    _upload,
    client,
    storage_root,  # noqa: F401 - die importierte autouse-Ablagefixitur
)


def _document(headers: Headers) -> str:
    response = _upload(headers, _pdf(INVOICE_LINES), filename="Fachunterlage.pdf")
    assert response.status_code == 201, response.text
    return str(response.json()["document"]["id"])


def _link(headers: Headers, document_id: str, entity_type: str, entity_id: str) -> Response:
    return client.post(
        f"/v1/documents/{document_id}/links",
        json={"entity_type": entity_type, "entity_id": entity_id},
        headers=headers,
    )


def _linked_ids(headers: Headers, entity_type: str, entity_id: str) -> set[str]:
    response = client.get(
        "/v1/documents",
        params={"entity_type": entity_type, "entity_id": entity_id},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    return {str(item["id"]) for item in response.json()["items"]}


def test_dish_links_are_bidirectional_and_household_scoped() -> None:
    headers = _household()
    foreign_headers = _household()
    document_id = _document(headers)
    dish = client.post("/v1/dishes", json={"name": "Apfelkuchen"}, headers=headers)
    assert dish.status_code == 201, dish.text
    dish_id = str(dish.json()["id"])
    foreign = client.post("/v1/dishes", json={"name": "Fremd"}, headers=foreign_headers)
    assert foreign.status_code == 201, foreign.text
    foreign_id = str(foreign.json()["id"])

    link = _link(headers, document_id, "dish", dish_id)
    assert link.status_code == 201, link.text
    assert link.json()["entity_label"] == "Apfelkuchen"
    assert link.json()["entity_parent_id"] is None
    assert _linked_ids(headers, "dish", dish_id) == {document_id}
    assert _linked_ids(foreign_headers, "dish", dish_id) == set()
    assert _link(headers, document_id, "dish", foreign_id).status_code == 404

    assert client.delete(f"/v1/dishes/{dish_id}", headers=headers).status_code == 204
    detail = client.get(f"/v1/documents/{document_id}", headers=headers)
    assert detail.status_code == 200  # Original bleibt erhalten.
    assert detail.json()["links"] == []


def _funding_program(program_id: str, household_id: str | None) -> None:
    _sql(
        "insert into funding_programs "
        "(id, household_id, semantic_key, provider_key, provider_name, title, country_code, "
        "scope, official_url) values (%s, %s, %s, 'test', 'Test', 'Testförderung', 'DE', "
        "'national', 'https://example.invalid')",
        program_id,
        household_id,
        f"test-{program_id}",
    )


def _version(program_id: str, household_id: str | None, source_version: str) -> str:
    version_id = str(uuid.uuid4())
    _sql(
        "insert into funding_program_versions "
        "(id, program_id, household_id, source_version, review_due_at, benefit_type, "
        "source_url, source_content_hash) values (%s, %s, %s, %s, now(), 'information', "
        "'https://example.invalid', %s)",
        version_id,
        program_id,
        household_id,
        source_version,
        f"hash-{version_id}",
    )
    return version_id


def test_funding_version_links_preserve_exact_versions_and_private_scope() -> None:
    a, b = _household(), _household()
    a_doc, b_doc = _document(a), _document(b)
    own_hh = a["X-Household-Id"]
    shared_program, private_program = str(uuid.uuid4()), str(uuid.uuid4())
    try:
        _funding_program(shared_program, None)
        _funding_program(private_program, own_hh)
        shared_old = _version(shared_program, None, "2026-10")
        shared_new = _version(shared_program, None, "2026-11")
        private = _version(private_program, own_hh, "privat-2026-11")

        for headers, doc in ((a, a_doc), (b, b_doc)):
            linked = _link(headers, doc, "funding_program_version", shared_old)
            assert linked.status_code == 201, linked.text
            assert linked.json()["entity_label"] == "Testförderung · 2026-10"
            assert linked.json()["entity_parent_id"] == shared_program
            assert _linked_ids(headers, "funding_program_version", shared_old) == {doc}
        assert _link(a, a_doc, "funding_program_version", shared_new).status_code == 201
        assert _link(a, a_doc, "funding_program_version", private).status_code == 201
        assert _link(b, b_doc, "funding_program_version", private).status_code == 404
        assert _linked_ids(b, "funding_program_version", private) == set()

        # Nur diese eine, global geloeschte Version entfernen. Eine neue
        # Version des Programms und die eigene private Version bleiben erhalten.
        _sql("delete from funding_program_versions where id = %s", shared_old)
        first = client.get(f"/v1/documents/{a_doc}", headers=a)
        second = client.get(f"/v1/documents/{b_doc}", headers=b)
        assert first.status_code == second.status_code == 200
        assert {row["entity_id"] for row in first.json()["links"]} == {shared_new, private}
        assert second.json()["links"] == []
    finally:
        # Ausschliesslich die IDs dieser Testfixture aufraeumen; der
        # allgemein ausgelieferte Katalog bleibt unangetastet.
        _sql("delete from funding_programs where id in (%s, %s)", shared_program, private_program)
