from uuid import uuid4

from fastapi.testclient import TestClient

from relay import create_app


def test_clicks_and_opens_are_persisted_and_read_by_cursor(tmp_path):
    token = "test-token-for-local-verification-only"
    db = tmp_path / "relay.sqlite3"
    auth = {"Authorization": f"Bearer {token}"}
    browser = {"User-Agent": "Mozilla/5.0", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document"}
    click_token, open_token = str(uuid4()), str(uuid4())
    article_url = "https://example.com/article"
    registrations = {"targets": [
        {"token": click_token, "destination": article_url},
        {"token": open_token},
    ]}
    with TestClient(create_app(db, token), follow_redirects=False) as client:
        assert client.post("/v1/targets", json=registrations).status_code == 401
        response = client.post("/v1/targets", json=registrations, headers=auth)
        assert response.status_code == 204
        assert client.post("/v1/targets", json=registrations, headers=auth).status_code == 204
        assert client.head(f"/r/{click_token}", headers=browser).status_code == 302
        assert client.get(f"/r/{click_token}", headers={"User-Agent": "Mozilla/5.0 Scanner"}).status_code == 302
        redirect = client.get(f"/r/{click_token}", headers=browser)
        assert redirect.status_code == 302 and redirect.headers["location"] == article_url
        assert client.get(f"/r/{click_token}", headers=browser).status_code == 302
        assert client.get(f"/r/{uuid4()}", headers=browser).status_code == 404
        assert client.get(f"/o/{click_token}.gif").headers["content-type"] == "image/gif"
        assert client.get(f"/o/{open_token}.gif").content.startswith(b"GIF")
        assert client.get(f"/o/{open_token}.gif").status_code == 200
        assert client.get("/v1/events").status_code == 401

    with TestClient(create_app(db, token)) as client:
        events = client.get("/v1/events", headers=auth).json()["events"]
        assert [(item["kind"], item["token"]) for item in events] == [
            ("click", click_token), ("click", click_token), ("open", open_token),
        ]
        assert client.get(f"/v1/events?after={events[1]['id']}", headers=auth).json() == {"events": events[2:]}


def test_invalid_destination_or_conflicting_token_cannot_change_target(tmp_path):
    token = "test-token-for-local-verification-only"
    auth = {"Authorization": f"Bearer {token}"}
    target = str(uuid4())
    with TestClient(create_app(tmp_path / "relay.sqlite3", token), follow_redirects=False) as client:
        def register(destination):
            return client.post("/v1/targets", headers=auth, json={"targets": [
                {"token": target, "destination": destination},
            ]})

        assert register("javascript:alert(1)").status_code == 422
        assert register("https://example.com/original").status_code == 204
        assert register("https://example.com/other").status_code == 409
        assert client.get(f"/r/{target}").headers["location"] == "https://example.com/original"
