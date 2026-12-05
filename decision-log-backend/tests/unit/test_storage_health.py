"""Story 13.27: recording storage health on the platform admin page — fake S3 client, no network,
no secret values in the answer or the logs."""

import json
import logging
from contextlib import contextmanager

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError
from fastapi.testclient import TestClient

from app.config import settings
from app.database.models import User
from app.services import storage
from app.utils.security import create_access_token, hash_password

SECRET = "fake-secret-access-key-0000"


class _Collector(logging.Handler):
    def __init__(self):
        super().__init__(logging.DEBUG)
        self.lines = []

    def emit(self, record):
        self.lines.append(self.format(record))

    @property
    def text(self):
        return "\n".join(self.lines)


@contextmanager
def captured_logs(name):
    """Collect a logger's records (works with ``-p no:logging``, where ``caplog`` is unavailable)."""
    logger = logging.getLogger(name)
    handler, level, disabled = _Collector(), logger.level, logging.root.manager.disable
    logging.disable(logging.NOTSET)
    logger.addHandler(handler)
    logger.setLevel(logging.DEBUG)
    try:
        yield handler
    finally:
        logger.removeHandler(handler)
        logger.setLevel(level)
        logging.disable(disabled)


class FakeS3:
    def __init__(self, error=None):
        self.error = error
        self.calls = []

    def list_objects_v2(self, **kwargs):
        self.calls.append(kwargs)
        if self.error:
            raise self.error
        return {"Contents": [{"Key": "org/o1/sources/s1/recording.mp4"}]}


@pytest.fixture
def configured(monkeypatch):
    monkeypatch.setattr(settings, "s3_endpoint", "http://s3.test")
    monkeypatch.setattr(settings, "s3_access_key_id", "fake-key-id")
    monkeypatch.setattr(settings, "s3_secret_access_key", SECRET)
    monkeypatch.setattr(settings, "s3_bucket", "recordings-test")


def use(monkeypatch, fake):
    monkeypatch.setattr(storage, "get_client", lambda: fake)
    return fake


class TestHealthCheck:
    def test_ok_lists_one_object(self, configured, monkeypatch):
        fake = use(monkeypatch, FakeS3())
        result = storage.health_check()
        assert result["status"] == "ok" and result["error_code"] is None and result["checked_at"]
        assert fake.calls == [{"Bucket": "recordings-test", "MaxKeys": 1}]

    def test_failing_with_the_provider_code(self, configured, monkeypatch):
        error = ClientError({"Error": {"Code": "SignatureDoesNotMatch", "Message": f"bad {SECRET}"}}, "ListObjectsV2")
        use(monkeypatch, FakeS3(error))
        with captured_logs("app.services.storage") as logs:
            result = storage.health_check()
        assert (result["status"], result["error_code"]) == ("failing", "SignatureDoesNotMatch")
        assert SECRET not in json.dumps(result) and SECRET not in logs.text
        assert "SignatureDoesNotMatch" in logs.text

    def test_network_failure_uses_the_error_class(self, configured, monkeypatch):
        use(monkeypatch, FakeS3(EndpointConnectionError(endpoint_url="http://s3.test")))
        assert storage.health_check()["error_code"] == "EndpointConnectionError"

    def test_not_configured(self, monkeypatch):
        monkeypatch.setattr(settings, "s3_bucket", None)
        fake = use(monkeypatch, FakeS3())
        assert storage.health_check()["status"] == "not_configured"
        assert fake.calls == []


@pytest.fixture
def client(pg_session):
    from app.main import app

    return TestClient(app)


def _headers(user):
    return {"Authorization": "Bearer " + create_access_token(str(user.id), user.email, user.role)}


def _user(db, email, operator):
    user = User(email=email, password_hash=hash_password("password"), name="Someone", role="client", is_platform_operator=operator)
    db.add(user)
    db.commit()
    return user


class TestEndpoint:
    def test_operator_sees_ok(self, client, pg_session, configured, monkeypatch):
        use(monkeypatch, FakeS3())
        r = client.get("/api/platform/storage-health", headers=_headers(_user(pg_session, "ops@platform.test", True)))
        assert r.status_code == 200 and r.json()["status"] == "ok"

    def test_operator_sees_failing_with_code(self, client, pg_session, configured, monkeypatch):
        use(monkeypatch, FakeS3(ClientError({"Error": {"Code": "SignatureDoesNotMatch", "Message": "bad"}}, "ListObjectsV2")))
        r = client.get("/api/platform/storage-health", headers=_headers(_user(pg_session, "ops@platform.test", True)))
        assert r.status_code == 200
        assert (r.json()["status"], r.json()["error_code"]) == ("failing", "SignatureDoesNotMatch")
        assert SECRET not in r.text

    def test_non_operator_gets_403(self, client, pg_session, configured, monkeypatch):
        fake = use(monkeypatch, FakeS3())
        r = client.get("/api/platform/storage-health", headers=_headers(_user(pg_session, "member@firm.test", False)))
        assert r.status_code == 403
        assert fake.calls == []
        assert client.get("/api/platform/storage-health").status_code == 401
