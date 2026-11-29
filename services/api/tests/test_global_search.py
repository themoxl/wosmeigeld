"""API/DB: echte Suchpfade und RLS-Isolation in Fach- und Dokumentenmengen."""

from tests.test_household_documents import (
    _household,
    _pdf,
    _process,
    _upload,
    client,
    storage_root,  # noqa: F401 - importierte autouse-Ablagefixture
)
from tests.test_household_isolation import _invite_member


def test_global_search_scopes_and_returns_real_ids_without_foreign_objects() -> None:
    owner = _household()
    foreign = _household()
    viewer = _invite_member(client, owner, owner["X-Household-Id"], "viewer", "global-search")
    account = client.post(
        "/v1/accounts", headers=owner, json={"name": "Waldkiste Giro", "account_type": "checking"}
    )
    assert account.status_code == 201, account.text
    dish = client.post("/v1/dishes", headers=owner, json={"name": "Waldkiste Rezept"})
    assert dish.status_code == 201, dish.text
    outsider = client.post("/v1/dishes", headers=foreign, json={"name": "Waldkiste Fremd"})
    assert outsider.status_code == 201, outsider.text
    saved = _upload(
        owner, _pdf(["Waldkiste steckt im gelesenen Text einer Quelle."]), filename="Notiz.pdf"
    )
    assert saved.status_code == 201, saved.text
    document_id = saved.json()["document"]["id"]
    _process()

    result = client.get("/v1/search", headers=viewer, params={"q": "Waldkiste"})
    assert result.status_code == 200, result.text
    assert result.headers["Cache-Control"] == "private, no-store"
    groups = {group["kind"]: group for group in result.json()["groups"]}
    assert [hit["id"] for hit in groups["document"]["items"]] == [document_id]
    assert [hit["id"] for hit in groups["dish"]["items"]] == [dish.json()["id"]]
    assert [hit["path"] for hit in groups["account"]["items"]] == [
        f"/konten?account_id={account.json()['id']}"
    ]
    foreign_result = client.get(
        "/v1/search", headers=foreign, params={"q": "Waldkiste", "scope": "dishes"}
    )
    assert foreign_result.status_code == 200, foreign_result.text
    assert [hit["id"] for group in foreign_result.json()["groups"] for hit in group["items"]] == [
        outsider.json()["id"]
    ]
