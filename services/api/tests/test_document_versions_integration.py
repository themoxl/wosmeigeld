"""Real DMS/API version flow, for the local Postgres integration suite."""

from tests.test_household_documents import (
    _household,
    _pdf,
    _process,
    _upload,
    client,
)
from tests.test_household_documents import storage_root as storage_root


def test_version_proposal_comparison_and_household_scope() -> None:
    owner = _household()
    foreign = _household()
    title = "Mietvertrag Nord"
    old = _upload(
        owner,
        _pdf([title, "Datum 01.11.2025", "Miete 100 EUR"]),
        filename="Alt.pdf",
        title=title,
        doc_type="contract",
    )
    new = _upload(
        owner,
        _pdf([title, "Datum 01.11.2026", "Miete 120 EUR"]),
        filename="Neu.pdf",
        title=title,
        doc_type="contract",
    )
    outsider = _upload(
        foreign,
        _pdf([title, "Miete 999 EUR"]),
        filename="Fremd.pdf",
        title=title,
        doc_type="contract",
    )
    assert old.status_code == new.status_code == outsider.status_code == 201
    older_id, newer_id = old.json()["document"]["id"], new.json()["document"]["id"]
    other_id = outsider.json()["document"]["id"]
    _process()
    for item, day in ((older_id, "2025-11-01"), (newer_id, "2026-11-01")):
        updated = client.patch(f"/v1/documents/{item}", headers=owner, json={"document_date": day})
        assert updated.status_code == 200, updated.text

    suggestion = client.get(f"/v1/documents/versions/{newer_id}/suggestions", headers=owner)
    assert suggestion.status_code == 200, suggestion.text
    assert [row["id"] for row in suggestion.json()["candidates"]] == [older_id]
    assert suggestion.json()["candidates"][0]["reason"] == "same_title_type"

    diff = client.get(
        "/v1/documents/versions/compare",
        headers=owner,
        params={"older_id": older_id, "newer_id": newer_id},
    )
    assert diff.status_code == 200, diff.text
    body = diff.json()
    assert body["older"]["document"]["id"] == older_id
    assert body["newer"]["document"]["id"] == newer_id
    assert body["older"]["page_available"] and body["newer"]["page_available"]
    assert any(
        "Miete 100 EUR" in line for change in body["changes"] for line in change["older_lines"]
    )
    assert any(
        "Miete 120 EUR" in line for change in body["changes"] for line in change["newer_lines"]
    )
    assert client.get(f"/v1/documents/{newer_id}", headers=owner).json()["supersedes_id"] is None
    assert (
        client.get(
            "/v1/documents/versions/compare",
            headers=owner,
            params={"older_id": other_id, "newer_id": newer_id},
        ).status_code
        == 404
    )
    assert (
        client.get(f"/v1/documents/versions/{newer_id}/suggestions", headers=foreign).status_code
        == 404
    )

    saved = client.patch(
        f"/v1/documents/{newer_id}", headers=owner, json={"supersedes_id": older_id}
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["supersedes_id"] == older_id
    assert (
        client.get(f"/v1/documents/versions/{newer_id}/suggestions", headers=owner).json()[
            "candidates"
        ]
        == []
    )
    assert client.get(f"/v1/documents/{older_id}", headers=owner).status_code == 200
