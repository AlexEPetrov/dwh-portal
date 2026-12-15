import json

import pytest
from fastapi.testclient import TestClient

from domains.auth.env_directory import EnvIdentityDirectory, parse_users_spec
from domains.auth.runtime import get_identity_directory, reset_identity_directory_cache
from settings.auth import AuthSettings


@pytest.fixture(autouse=True)
def _reset_directory_cache():
    reset_identity_directory_cache()
    yield
    reset_identity_directory_cache()


def test_parse_users_csv_supports_multiple_roles():
    accounts = parse_users_spec("t01:secret:admin,t02:pass:viewer+admin")
    assert [account.id for account in accounts] == ["t01", "t02"]
    assert accounts[0].roles == ("admin",)
    assert accounts[1].roles == ("viewer", "admin")


def test_parse_users_json():
    payload = json.dumps(
        [
            {"id": "t01", "password": "a", "roles": ["admin"]},
            {"id": "t02", "password": "b", "roles": "viewer"},
        ]
    )
    accounts = parse_users_spec(payload)
    assert accounts[0].id == "t01"
    assert accounts[1].roles == ("viewer",)


def test_env_directory_authenticate_and_resolve():
    directory = EnvIdentityDirectory(parse_users_spec("t01:secret:viewer"))
    assert directory.authenticate("t01", "wrong") is None
    account = directory.authenticate("t01", "secret")
    assert account is not None
    assert account.id == "t01"
    assert directory.resolve("t01") == account
    assert directory.resolve("missing") is None


def test_legacy_accounts_still_resolve(monkeypatch):
    monkeypatch.setenv("APP_AUTH_USERS", "")
    monkeypatch.setenv("APP_AUTH_LOCAL_USERNAME", "dev")
    monkeypatch.setenv("APP_AUTH_LOCAL_PASSWORD", "dev")
    monkeypatch.setenv("APP_AUTH_VIEWER_USERNAME", "viewer")
    monkeypatch.setenv("APP_AUTH_VIEWER_PASSWORD", "viewer")
    reset_identity_directory_cache()

    directory = get_identity_directory()
    admin = directory.authenticate("dev", "dev")
    viewer = directory.authenticate("viewer", "viewer")
    assert admin is not None and admin.roles == ("admin",)
    assert viewer is not None and viewer.roles == ("viewer",)


def test_users_env_overrides_duplicate_legacy_id(monkeypatch):
    monkeypatch.setenv("APP_AUTH_USERS", "dev:custom:viewer")
    monkeypatch.setenv("APP_AUTH_LOCAL_USERNAME", "dev")
    monkeypatch.setenv("APP_AUTH_LOCAL_PASSWORD", "dev")
    reset_identity_directory_cache()

    directory = get_identity_directory()
    assert directory.authenticate("dev", "dev") is None
    account = directory.authenticate("dev", "custom")
    assert account is not None
    assert account.roles == ("viewer",)


def test_login_session_and_portal_require_auth(monkeypatch):
    monkeypatch.setenv("APP_PORTAL_STORE", "memory")
    monkeypatch.setenv("APP_PORTAL_SEED_DEMO", "true")
    monkeypatch.setenv("APP_AUTH_USERS", "t01:secret:admin,t02:pass:viewer")
    monkeypatch.setenv("APP_AUTH_SERVICE_API_KEYS", "svc-key")
    monkeypatch.setenv("APP_AUTH_SESSION_SECRET_KEY", "unit-test-secret")
    # Avoid pulling legacy duplicates into assertions about only USERS
    monkeypatch.setenv("APP_AUTH_LOCAL_USERNAME", "")
    monkeypatch.setenv("APP_AUTH_LOCAL_PASSWORD", "")
    monkeypatch.setenv("APP_AUTH_VIEWER_USERNAME", "")
    monkeypatch.setenv("APP_AUTH_VIEWER_PASSWORD", "")
    reset_identity_directory_cache()

    from api.host import app

    client = TestClient(app)

    denied = client.get("/api/v1/overview")
    assert denied.status_code == 401

    bad_login = client.post("/api/auth/login", json={"username": "t01", "password": "nope"})
    assert bad_login.status_code == 401

    login = client.post("/api/auth/login", json={"username": "t01", "password": "secret"})
    assert login.status_code == 200
    body = login.json()
    assert body["is_authenticated"] is True
    assert body["user"] == {"id": "t01", "roles": ["admin"]}
    assert "email" not in body["user"]
    assert "name" not in body["user"]

    session = client.get("/api/auth/session")
    assert session.status_code == 200
    assert session.json()["user"]["id"] == "t01"

    # Cookie session authorizes portal routes (may 5xx if DB missing; must not be 401)
    portal = client.get("/api/v1/overview")
    assert portal.status_code != 401

    logout = client.post("/api/auth/logout")
    assert logout.status_code == 200
    assert client.get("/api/v1/overview").status_code == 401

    keyed = client.get("/api/v1/overview", headers={"x-api-key": "svc-key"})
    assert keyed.status_code != 401


def test_auth_settings_users_field_defaults_empty():
    assert AuthSettings().users == ""
