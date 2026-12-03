"""Stories 13.19 / 13.20: failures stay visible in Ingestão with a customer message, permanent errors
are not retried, a failed extraction keeps its evidence, notifications, preview timeout, operator view."""

import json
import logging
from datetime import datetime, timedelta

import anthropic
import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session, sessionmaker

from app import worker
from app.api.routes.ingestion import _format_source
from app.database.models import Job, Project, ProjectItem, Source, User
from app.services import extraction_v2, ingestion_pipeline, jobs
from app.services.ingestion_insights import candidates_unavailable
from app.utils.security import create_access_token, hash_password
from tests.org_helpers import default_org_id, make_org_member
from tests.unit.test_meeting_extraction import FakeClient, _message

TRANSCRIPT_LINE = "Piso do hall igual à calçada, segredo do cliente."
REQUEST = httpx.Request("POST", "https://openrouter.ai/api/v1/messages")


def api_error(status: int) -> anthropic.APIStatusError:
    return anthropic.APIStatusError(f"Error code: {status}", response=httpx.Response(status, request=REQUEST), body=None)


# ─── worker: reason codes, retries, evidence (db_session) ────────────────────


@pytest.fixture
def factory(db_session: Session):
    return sessionmaker(bind=db_session.get_bind())


@pytest.fixture
def approved(db_session: Session) -> Source:
    project = Project(owner_organization_id=default_org_id(db_session), name="Edifício Aurora")
    db_session.add(project)
    db_session.flush()
    source = Source(
        project_id=project.id, source_type="meeting", title="Quinzenal", occurred_at=datetime(2026, 9, 4),
        raw_content=f"33:40 - Ana\n  {TRANSCRIPT_LINE}", ingestion_status="approved", included=True,
    )
    db_session.add(source)
    db_session.commit()
    return source


def _enqueue(db: Session, source: Source, max_attempts: int = 3) -> Job:
    job = jobs.enqueue(db, "process_source", {"source_id": str(source.id)}, source_id=source.id, max_attempts=max_attempts)
    db.commit()
    return job


def _raising(monkeypatch, exc):
    calls = []

    def handler(payload):
        calls.append(payload)
        raise exc

    monkeypatch.setitem(worker.HANDLERS, "process_source", handler)
    return calls


class TestWorkerFailures:
    def test_credits_exhausted_402_is_not_retried_and_alerts(self, db_session, approved, factory, monkeypatch, caplog):
        calls = _raising(monkeypatch, api_error(402))
        job = _enqueue(db_session, approved)

        with caplog.at_level(logging.ERROR):
            worker.run_once("w1", session_factory=factory)

        db_session.expire_all()
        job = db_session.get(Job, job.id)
        source = db_session.get(Source, approved.id)
        assert len(calls) == 1 and (job.status, job.attempts) == ("failed", 1)
        assert (source.ingestion_status, source.failure_reason) == ("failed", "ai_credits_exhausted")
        assert any("OPERATOR ALERT" in r.getMessage() and "ai_credits_exhausted" in r.getMessage() for r in caplog.records)

    def test_unauthorized_401_is_not_retried(self, db_session, approved, factory, monkeypatch):
        _raising(monkeypatch, api_error(401))
        _enqueue(db_session, approved)
        worker.run_once("w1", session_factory=factory)
        db_session.expire_all()
        assert db_session.get(Source, approved.id).failure_reason == "ai_unauthorized"
        assert db_session.query(Job).one().status == "failed"

    @pytest.mark.parametrize("exc", [api_error(429), api_error(500), anthropic.APIConnectionError(request=REQUEST)])
    def test_rate_limit_server_and_network_errors_retry_then_fail(self, db_session, approved, factory, monkeypatch, exc):
        calls = _raising(monkeypatch, exc)
        job = _enqueue(db_session, approved, max_attempts=2)

        worker.run_once("w1", session_factory=factory)
        db_session.expire_all()
        job = db_session.get(Job, job.id)
        assert job.status == "queued" and db_session.get(Source, approved.id).ingestion_status == "approved"

        job.run_after = datetime.utcnow() - timedelta(seconds=1)  # skip the backoff
        db_session.commit()
        worker.run_once("w1", session_factory=factory)

        db_session.expire_all()
        source = db_session.get(Source, approved.id)
        assert len(calls) == 2
        assert (source.ingestion_status, source.failure_reason) == ("failed", "ai_unavailable")

    def test_cut_off_keeps_the_evidence_without_transcript_text(self, db_session, approved, factory, monkeypatch):
        output = '{"meeting_summary": "Resumo", "items": [' + '{"item_type": "decision"},' * 1000
        monkeypatch.setattr(extraction_v2, "_client", lambda: FakeClient(_message(output, stop_reason="max_tokens")))
        monkeypatch.setattr(ingestion_pipeline, "SessionLocal", factory)
        _enqueue(db_session, approved)

        worker.run_once("w1", session_factory=factory)

        db_session.expire_all()
        job = db_session.query(Job).one()
        source = db_session.get(Source, approved.id)
        assert (job.status, job.attempts) == ("failed", 1)
        assert (source.ingestion_status, source.failure_reason) == ("failed", "output_cut_off")
        evidence = job.failure_evidence
        assert (evidence["input_tokens"], evidence["output_tokens"], evidence["stop_reason"]) == (30000, 9000, "max_tokens")
        assert evidence["output_head"].startswith('{"meeting_summary"') and len(evidence["output_head"]) == 4096
        assert evidence["output_tail"].endswith('{"item_type": "decision"},')
        assert TRANSCRIPT_LINE not in json.dumps(evidence)

    def test_invalid_json_keeps_evidence_and_is_other(self, db_session, approved, factory, monkeypatch):
        monkeypatch.setattr(extraction_v2, "_client", lambda: FakeClient(_message("not json")))
        monkeypatch.setattr(ingestion_pipeline, "SessionLocal", factory)
        _enqueue(db_session, approved)
        worker.run_once("w1", session_factory=factory)
        db_session.expire_all()
        assert db_session.query(Job).one().failure_evidence["output_head"] == "not json"
        assert db_session.get(Source, approved.id).failure_reason == "other"

    def test_empty_transcript(self, db_session, approved, factory, monkeypatch):
        approved.raw_content = "   "
        db_session.commit()
        monkeypatch.setattr(ingestion_pipeline, "SessionLocal", factory)
        _enqueue(db_session, approved)
        worker.run_once("w1", session_factory=factory)
        db_session.expire_all()
        source = db_session.get(Source, approved.id)
        assert (source.ingestion_status, source.failure_reason) == ("failed", "empty_transcript")
        assert db_session.query(Job).one().attempts == 1


# ─── API: the Ingestão list, the failed row, notifications (pg_session) ─────


@pytest.fixture
def client(pg_session):
    from app.main import app

    return TestClient(app)


def _user(db: Session, email="gabriela@ateliernorte.com", role="admin", operator=False) -> User:
    user = User(email=email, password_hash=hash_password("password"), name=email.split("@")[0].title(), role="director",
                is_platform_operator=operator)
    db.add(user)
    if not operator:
        make_org_member(db, user, role)
    db.commit()
    return user


def _auth(user):
    return {"Authorization": "Bearer " + create_access_token(str(user.id), user.email, user.role)}


def _project(db: Session, name="Torre Alpha") -> Project:
    project = Project(owner_organization_id=default_org_id(db), name=name)
    db.add(project)
    db.commit()
    return project


def _source(db: Session, project, status="pending", title="Reunião", **fields) -> Source:
    source = Source(project_id=project.id, owner_organization_id=project.owner_organization_id, source_type="meeting", title=title,
                    occurred_at=datetime.utcnow(), ingestion_status=status, raw_content="1:00 - Ana\n  Texto.", **fields)
    db.add(source)
    db.commit()
    return source


def _job(db: Session, source, status, attempts=0, job_type="process_source", **fields) -> Job:
    job = Job(type=job_type, payload={"source_id": str(source.id)}, status=status, attempts=attempts, max_attempts=3,
              run_after=datetime.utcnow(), source_id=source.id if job_type == "process_source" else None, **fields)
    db.add(job)
    db.commit()
    return job


def _inbox(client, user):
    return client.get("/api/ingestion", headers=_auth(user), params={"ingestion_status": "inbox", "limit": 200}).json()


class TestInboxList:
    def test_pending_in_progress_and_failed_stay_listed(self, client, pg_session: Session):
        user = _user(pg_session)
        project = _project(pg_session)
        pending = _source(pg_session, project, title="pending")
        queued = _source(pg_session, project, "approved", "queued")
        _job(pg_session, queued, "queued")
        running = _source(pg_session, project, "approved", "running")
        _job(pg_session, running, "running", attempts=1, locked_at=datetime.utcnow() - timedelta(minutes=2))
        retrying = _source(pg_session, project, "approved", "retrying")
        _job(pg_session, retrying, "queued", attempts=1, last_error="Error code: 529")
        failed = _source(pg_session, project, "failed", "failed", failure_reason="ai_credits_exhausted",
                         extraction_error="Error code: 402 - insufficient credits")
        _job(pg_session, failed, "failed", attempts=1, last_error="Error code: 402 - insufficient credits")
        stuck = _source(pg_session, project, "approved", "approved, job finished")  # edge: nothing in progress
        _job(pg_session, stuck, "succeeded", attempts=1)
        _source(pg_session, project, "processed", "processed")
        _source(pg_session, project, "rejected", "rejected")

        body = _inbox(client, user)
        rows = {r["title"]: r for r in body["sources"]}
        assert set(rows) == {"pending", "queued", "running", "retrying", "failed"}
        assert body["pending_count"] == 1
        assert rows["queued"]["job"]["status"] == "queued" and rows["queued"]["job"]["attempts"] == 0
        assert rows["running"]["job"]["started_at"] is not None
        assert rows["retrying"]["job"]["attempts"] == 1 and rows["retrying"]["job"]["last_error"] is None
        # the customer gets a message key, never the raw provider error or the internal code
        assert rows["failed"]["failure"] == "generic"
        assert rows["failed"]["failure_reason"] is None and rows["failed"]["extraction_error"] is None
        assert "402" not in json.dumps(rows["failed"])
        assert rows["pending"]["failure"] is None

        # the default (no status) is still pending only
        default = client.get("/api/ingestion", headers=_auth(user)).json()
        assert [r["title"] for r in default["sources"]] == ["pending"]

    def test_customer_fixable_failures_show_their_own_message(self, client, pg_session: Session):
        user = _user(pg_session)
        project = _project(pg_session)
        for reason in ("empty_transcript", "output_cut_off", "fathom_disconnected", "ai_unauthorized", "unknown_code"):
            _source(pg_session, project, "failed", reason, failure_reason=reason)
        _source(pg_session, project, "failed", "legacy failure")  # failed before 13.19: no reason stored
        rows = {r["title"]: r["failure"] for r in _inbox(client, user)["sources"]}
        assert rows == {
            "empty_transcript": "empty_transcript", "output_cut_off": "output_cut_off", "fathom_disconnected": "fathom_disconnected",
            "ai_unauthorized": "generic", "unknown_code": "generic", "legacy failure": "generic",
        }

    def test_history_shows_the_customer_message_too(self, client, pg_session: Session):
        user = _user(pg_session)
        _source(pg_session, _project(pg_session), "failed", "cut", failure_reason="output_cut_off", extraction_error="cut off at 24000")
        [row] = client.get("/api/ingestion/history", headers=_auth(user)).json()["sources"]
        assert row["failure"] == "output_cut_off" and row["failure_reason"] is None and row["extraction_error"] is None

    def test_operator_sees_the_reason_code_and_raw_error(self, pg_session: Session):
        project = _project(pg_session)
        source = _source(pg_session, project, "failed", failure_reason="ai_credits_exhausted", extraction_error="Error code: 402")
        job = _job(pg_session, source, "failed", attempts=1, last_error="Error code: 402")
        row = _format_source(source, project.name, job=job, operator=True)
        assert (row["failure"], row["failure_reason"], row["extraction_error"]) == ("generic", "ai_credits_exhausted", "Error code: 402")
        assert row["job"]["last_error"] == "Error code: 402"
        customer = _format_source(source, project.name, job=job)
        assert (customer["failure_reason"], customer["extraction_error"], customer["job"]["last_error"]) == (None, None, None)

    def test_retry_from_the_panel_requeues_and_clears_the_reason(self, client, pg_session: Session):
        user = _user(pg_session)
        source = _source(pg_session, _project(pg_session), "failed", "failed", failure_reason="output_cut_off", extraction_error="cut off")
        assert client.post(f"/api/ingestion/{source.id}/retry", headers=_auth(user)).status_code == 200
        pg_session.expire_all()
        fresh = pg_session.get(Source, source.id)
        assert (fresh.ingestion_status, fresh.failure_reason, fresh.extraction_error) == ("approved", None, None)
        [row] = _inbox(client, user)["sources"]
        assert row["status"] == "approved" and row["job"]["status"] == "queued" and row["failure"] is None

    def test_discard_rejects_a_failed_source(self, client, pg_session: Session):
        user = _user(pg_session)
        source = _source(pg_session, _project(pg_session), "failed", "failed", failure_reason="ai_unavailable")
        response = client.patch(f"/api/ingestion/{source.id}", headers=_auth(user), json={"ingestion_status": "rejected"})
        assert response.json()["ingestion_status"] == "rejected"
        assert _inbox(client, user)["sources"] == []
        [row] = client.get("/api/ingestion/history", headers=_auth(user)).json()["sources"]
        assert row["status"] == "rejected" and row["rejected_by_name"] == user.name

    def test_approving_keeps_the_row_as_queued(self, client, pg_session: Session):
        user = _user(pg_session)
        source = _source(pg_session, _project(pg_session))
        client.patch(f"/api/ingestion/{source.id}", headers=_auth(user), json={"ingestion_status": "approved"})
        [row] = _inbox(client, user)["sources"]
        assert row["status"] == "approved" and row["job"]["status"] == "queued"


class TestPreviewUnavailable:
    def test_ready_preview_is_never_unavailable(self, pg_session: Session):
        source = _source(pg_session, _project(pg_session), candidates=[], candidates_at=datetime.utcnow())
        assert candidates_unavailable(pg_session, source, now=datetime.utcnow() + timedelta(hours=1)) is False

    def test_unavailable_after_ten_minutes(self, pg_session: Session):
        source = _source(pg_session, _project(pg_session))
        assert candidates_unavailable(pg_session, source, now=source.created_at + timedelta(minutes=9)) is False
        assert candidates_unavailable(pg_session, source, now=source.created_at + timedelta(minutes=10, seconds=1)) is True

    def test_unavailable_when_the_preview_job_failed(self, client, pg_session: Session):
        user = _user(pg_session)
        project = _project(pg_session)
        failed, waiting = _source(pg_session, project, title="failed preview"), _source(pg_session, project, title="waiting")
        _job(pg_session, failed, "failed", attempts=2, job_type="preview_candidates")
        _job(pg_session, waiting, "queued", job_type="preview_candidates")
        rows = {r["title"]: r for r in _inbox(client, user)["sources"]}
        assert rows["failed preview"]["candidates_unavailable"] is True and rows["failed preview"]["candidates_ready"] is False
        assert rows["waiting"]["candidates_unavailable"] is False
        # approving still works
        response = client.patch(f"/api/ingestion/{failed.id}", headers=_auth(user), json={"ingestion_status": "approved"})
        assert response.json()["ingestion_status"] == "approved"


class TestNotifications:
    def _setup(self, pg_session):
        approver = _user(pg_session)
        other = _user(pg_session, "carlos@ateliernorte.com")
        project = _project(pg_session)
        done = _source(pg_session, project, "processed", "Reunião processada", approved_by=approver.id)
        _job(pg_session, done, "succeeded", attempts=1)
        for statement in ("Concreto C50", "Viga de transição"):
            pg_session.add(ProjectItem(project_id=project.id, source_id=done.id, owner_organization_id=project.owner_organization_id,
                                       statement=statement, who="Carlos", item_type="decision", source_type="meeting",
                                       affected_disciplines=["structural"], discipline="structural", why="x", consensus={}))
        failed = _source(pg_session, project, "failed", "Reunião com falha", approved_by=approver.id, failure_reason="ai_credits_exhausted")
        _job(pg_session, failed, "failed", attempts=1)
        cut = _source(pg_session, project, "failed", "Reunião longa", approved_by=approver.id, failure_reason="output_cut_off")
        _job(pg_session, cut, "failed", attempts=1)
        pg_session.commit()
        return approver, other

    def test_the_approver_hears_about_success_and_failure(self, client, pg_session: Session):
        approver, _ = self._setup(pg_session)
        body = client.get("/api/notifications", headers=_auth(approver)).json()
        by_title = {n["source"]["title"]: n for n in body["notifications"]}
        assert by_title["Reunião processada"]["kind"] == "processed" and by_title["Reunião processada"]["count"] == 2
        assert by_title["Reunião com falha"]["kind"] == "processing_failed" and by_title["Reunião com falha"]["failure"] == "generic"
        assert by_title["Reunião longa"]["failure"] == "output_cut_off"
        assert "ai_credits_exhausted" not in json.dumps(body)
        # no second "extracted" row for the approver's own source
        assert [n["kind"] for n in body["notifications"]].count("extracted") == 0

    def test_other_members_do_not_get_the_processing_rows(self, client, pg_session: Session):
        _, other = self._setup(pg_session)
        kinds = [n["kind"] for n in client.get("/api/notifications", headers=_auth(other)).json()["notifications"]]
        assert "processed" not in kinds and "processing_failed" not in kinds
        assert "extracted" in kinds  # they still see the items that appeared


class TestPlatformFailures:
    def test_operator_sees_reason_error_and_evidence(self, client, pg_session: Session):
        operator = _user(pg_session, "ops@promem.app", operator=True)
        source = _source(pg_session, _project(pg_session), "failed", "Título confidencial", failure_reason="ai_credits_exhausted",
                         extraction_error="Error code: 402 - Payment Required")
        _job(pg_session, source, "failed", attempts=1, failure_evidence={"input_tokens": 60784, "output_tokens": 0})
        response = client.get("/api/platform/processing-failures", headers=_auth(operator))
        assert response.status_code == 200
        [row] = response.json()["failures"]
        assert (row["reason"], row["alert"], row["attempts"]) == ("ai_credits_exhausted", True, 1)
        assert "402" in row["error"] and row["evidence"]["input_tokens"] == 60784
        assert row["organization"] == "Test Org"
        assert "Título confidencial" not in json.dumps(row)

    def test_members_cannot_see_it(self, client, pg_session: Session):
        member = _user(pg_session)
        assert client.get("/api/platform/processing-failures", headers=_auth(member)).status_code == 403
        assert client.get("/api/platform/llm-credits", headers=_auth(member)).status_code == 403
