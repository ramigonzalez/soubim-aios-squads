"""Story 13.20: OpenRouter credit left on the platform admin page — fake HTTP, keys never returned."""

import json
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from app.database.models import User
from app.services import llm_credits
from app.services.llm_credits import credit_status
from app.utils.security import create_access_token, hash_password

API_KEY = "sk-or-v1-secret-api-key"
MANAGEMENT_KEY = "sk-or-v1-secret-management-key"


def _settings(provider="openrouter", management_key=None):
    return SimpleNamespace(
        llm_provider=provider,
        openrouter_api_key=API_KEY,
        openrouter_management_key=management_key,
        openrouter_base_url="https://openrouter.ai/api",
        llm_credit_warning_usd=5.0,
    )


def _http(routes, seen=None):
    def handler(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append((request.url.path, request.headers.get("authorization")))
        status, body = routes[request.url.path]
        return httpx.Response(status, json=body)

    return httpx.Client(transport=httpx.MockTransport(handler))


class TestCreditStatus:
    def test_account_credit_with_a_management_key(self):
        seen = []
        http = _http({"/api/v1/credits": (200, {"data": {"total_credits": 30, "total_usage": 28.49}})}, seen)
        result = credit_status(_settings(management_key=MANAGEMENT_KEY), http=http)
        assert seen == [("/api/v1/credits", f"Bearer {MANAGEMENT_KEY}")]
        assert result["available"] is True and result["scope"] == "account"
        assert result["remaining_usd"] == 1.51 and result["low"] is True  # the 2026-12-02 incident
        assert result["warning_below_usd"] == 5.0

    def test_enough_credit_is_not_low(self):
        http = _http({"/api/v1/credits": (200, {"data": {"total_credits": 50, "total_usage": 10}})})
        result = credit_status(_settings(management_key=MANAGEMENT_KEY), http=http)
        assert (result["remaining_usd"], result["low"]) == (40.0, False)

    def test_key_limit_without_a_management_key(self):
        seen = []
        http = _http({"/api/v1/key": (200, {"data": {"limit": 20, "limit_remaining": 4.2, "usage": 15.8}})}, seen)
        result = credit_status(_settings(), http=http)
        assert seen == [("/api/v1/key", f"Bearer {API_KEY}")]
        assert (result["scope"], result["remaining_usd"], result["low"]) == ("key", 4.2, True)

    def test_key_without_a_limit_cannot_tell(self):
        http = _http({"/api/v1/key": (200, {"data": {"limit": None, "limit_remaining": None, "usage": 15.8}})})
        result = credit_status(_settings(), http=http)
        assert (result["available"], result["reason"]) == (False, "no_limit")

    @pytest.mark.parametrize("status, reason", [(401, "unauthorized"), (403, "unauthorized"), (500, "unreachable")])
    def test_errors_are_reported_not_raised(self, status, reason):
        http = _http({"/api/v1/credits": (status, {"error": {"message": "nope"}})})
        result = credit_status(_settings(management_key=MANAGEMENT_KEY), http=http)
        assert (result["available"], result["reason"]) == (False, reason)

    def test_network_error(self):
        def boom(request):
            raise httpx.ConnectError("down")

        result = credit_status(_settings(), http=httpx.Client(transport=httpx.MockTransport(boom)))
        assert result["reason"] == "unreachable"

    def test_not_openrouter(self):
        result = credit_status(_settings(provider="anthropic"), http=_http({}))
        assert (result["available"], result["reason"]) == (False, "not_openrouter")

    def test_keys_never_leave(self, caplog):
        http = _http({"/api/v1/credits": (401, {"error": {"message": f"bad key {MANAGEMENT_KEY}"}})})
        result = credit_status(_settings(management_key=MANAGEMENT_KEY), http=http)
        assert API_KEY not in json.dumps(result) and MANAGEMENT_KEY not in json.dumps(result)
        assert MANAGEMENT_KEY not in caplog.text and API_KEY not in caplog.text


@pytest.fixture
def client(pg_session):
    from app.main import app

    return TestClient(app)


def test_operator_endpoint(client, pg_session, monkeypatch):
    operator = User(email="ops@promem.app", password_hash=hash_password("password"), name="Ops", role="client", is_platform_operator=True)
    pg_session.add(operator)
    pg_session.commit()
    monkeypatch.setattr(llm_credits, "credit_status", lambda: {"available": True, "remaining_usd": 1.51, "low": True})
    headers = {"Authorization": "Bearer " + create_access_token(str(operator.id), operator.email, operator.role)}
    response = client.get("/api/platform/llm-credits", headers=headers)
    assert response.status_code == 200 and response.json()["low"] is True
