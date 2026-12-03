"""Story 13.23: dynamic output cap, one escalation retry on a cut-off answer, run metrics and cost
(real when the provider returns it), the platform admin view. The model is always a fake client."""

import json
import logging
import math
from datetime import datetime, timedelta
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session, sessionmaker

from app import worker
from app.api.routes import extraction_runs as runs_routes
from app.config import settings
from app.database.models import ExtractionRun, Job, Project, Source
from app.services import extraction_cost, extraction_v2, ingestion_pipeline, jobs, platform
from app.services.extraction_v2 import ExtractionError, metrics_of, output_cap, run_meeting_extraction
from tests.org_helpers import default_org_id
from tests.unit.test_ingestion_failures import _auth, _project, _source, _user, api_error
from tests.unit.test_meeting_extraction import OUTPUT, FakeClient, _message

CUT_OFF = '{"meeting_summary": "Resumo", "items": ['
TRANSCRIPT_LINE = "Segredo do cliente: a fachada muda."


def cap_settings(**overrides):
    values = dict(extraction_max_tokens_base=8000, extraction_max_tokens_factor=0.55,
                  extraction_max_tokens_min=24000, extraction_max_tokens_max=48000)
    return SimpleNamespace(**{**values, **overrides})


def delta(cost):
    """An OpenRouter message_delta event carrying the request's cost."""
    return SimpleNamespace(type="message_delta", usage=SimpleNamespace(output_tokens=9000, cost=cost))


def long_prompt(input_tokens: int) -> str:
    return "x" * int(input_tokens * extraction_v2.PROMPT_CHARS_PER_TOKEN)


# ─── cap formula ────────────────────────────────────────────────────────────


class TestOutputCap:
    def test_formula_from_the_calibration_eval(self):
        s = cap_settings()
        assert output_cap(51_000, s) == 36_050  # 8000 + 0.55 × 51k
        assert output_cap(61_000, s) == 41_550

    def test_clamped_to_min_and_max(self):
        s = cap_settings()
        assert output_cap(0, s) == 24_000
        assert output_cap(20_000, s) == 24_000  # 19k → MIN
        assert output_cap(200_000, s) == 48_000  # 118k → MAX
        assert output_cap(51_000, cap_settings(extraction_max_tokens_max=30_000)) == 30_000

    def test_input_tokens_estimated_from_the_prompt_length(self):
        # the 13.22 eval prompt: ~108k characters, ~51k input tokens
        assert extraction_v2.estimate_input_tokens("x" * 108_000) == pytest.approx(51_000, rel=0.02)
        assert extraction_v2.estimate_input_tokens("") == 0

    def test_request_uses_the_cap_for_the_prompt(self):
        client = FakeClient(_message(json.dumps(OUTPUT)))
        run_meeting_extraction(long_prompt(51_000), client=client)
        assert client.calls[0]["max_tokens"] == pytest.approx(36_050, abs=2)

    def test_min_above_max_fails_at_startup(self):
        from pydantic import ValidationError

        from app.config import Settings

        with pytest.raises(ValidationError, match="EXTRACTION_MAX_TOKENS_MIN"):
            Settings(_env_file=None, database_url="sqlite://", jwt_secret_key="x" * 32, tactiq_webhook_secret="x",
                     anthropic_api_key="sk-ant", extraction_max_tokens_min=50_000, extraction_max_tokens_max=48_000)


# ─── escalation ─────────────────────────────────────────────────────────────


class TestEscalation:
    def test_cut_off_retries_once_at_max_and_succeeds(self, caplog):
        client = FakeClient([_message(CUT_OFF, stop_reason="max_tokens"), _message(json.dumps(OUTPUT))])
        with caplog.at_level(logging.WARNING):
            result = run_meeting_extraction("short prompt", client=client)

        assert [c["max_tokens"] for c in client.calls] == [settings.extraction_max_tokens_min, settings.extraction_max_tokens_max]
        assert len(result.items) == 2
        assert [c.max_tokens for c in result.metrics.calls] == [24_000, 48_000]
        assert (result.input_tokens, result.output_tokens) == (60_000, 18_000)  # both calls are billed
        assert any("retrying once at 48000" in r.getMessage() for r in caplog.records)

    def test_second_cut_off_fails_with_output_cut_off(self):
        client = FakeClient(_message(CUT_OFF, stop_reason="max_tokens"))
        with pytest.raises(ExtractionError, match="after one retry") as exc:
            run_meeting_extraction("p", client=client)

        assert len(client.calls) == 2
        assert exc.value.reason == "output_cut_off"
        assert (exc.value.evidence["max_tokens"], exc.value.evidence["model_calls"]) == (48_000, 2)
        assert len(metrics_of(exc.value).calls) == 2

    def test_no_escalation_when_the_first_cap_is_already_max(self):
        client = FakeClient(_message(CUT_OFF, stop_reason="max_tokens"))
        with pytest.raises(ExtractionError, match="cut off at the 48000-token limit"):
            run_meeting_extraction(long_prompt(120_000), client=client)
        assert [c["max_tokens"] for c in client.calls] == [48_000]

    @pytest.mark.parametrize("message", [
        _message("not json"),
        _message('{"meeting_summary": "x"}'),
        _message("", stop_reason="refusal", stop_details=SimpleNamespace(category="cyber")),
    ])
    def test_no_escalation_on_other_failures(self, message):
        client = FakeClient(message)
        with pytest.raises(ExtractionError) as exc:
            run_meeting_extraction("p", client=client)
        assert len(client.calls) == 1 and exc.value.reason is None

    def test_provider_error_is_unchanged_and_carries_metrics(self):
        class Failing(FakeClient):
            def stream(self, **kwargs):
                self.calls.append(kwargs)
                raise api_error(402)

        client = Failing(_message("unused"))
        with pytest.raises(Exception) as exc:
            run_meeting_extraction("p", client=client)
        assert getattr(exc.value, "status_code", None) == 402 and len(client.calls) == 1
        metrics = metrics_of(exc.value)
        assert metrics.calls == [] and metrics.finished_at is not None


# ─── cost ───────────────────────────────────────────────────────────────────


def openrouter_settings(**overrides):
    values = dict(llm_provider="openrouter", openrouter_api_key="sk-or-secret-key", openrouter_base_url="https://openrouter.ai/api",
                  model_pricing={"claude-opus-5-5": {"input": 4.0, "output": 20.0}})
    return SimpleNamespace(**{**values, **overrides})


class TestCost:
    def test_estimate_when_the_provider_returns_no_cost(self):
        result = run_meeting_extraction("p", client=FakeClient(_message(json.dumps(OUTPUT))))
        call = result.metrics.calls[0]
        assert (call.cost_usd, call.cost_source) == (0.3, "estimated")  # 30k × $4/M + 9k × $20/M
        assert (result.metrics.cost_usd, result.metrics.cost_source) == (0.3, "estimated")

    def test_real_cost_from_the_stream(self):
        client = FakeClient(_message(json.dumps(OUTPUT)), events=[[SimpleNamespace(type="message_start"), delta(0.4123)]])
        result = run_meeting_extraction("p", client=client)
        assert (result.metrics.cost_usd, result.metrics.cost_source) == (0.4123, "actual")

    def test_real_cost_on_the_final_usage(self):
        message = _message(json.dumps(OUTPUT))
        message.usage.cost = 0.25
        result = run_meeting_extraction("p", client=FakeClient(message))
        assert (result.metrics.cost_usd, result.metrics.cost_source) == (0.25, "actual")

    def test_escalation_total_is_both_calls_and_mixed_source_is_estimated(self):
        client = FakeClient([_message(CUT_OFF, stop_reason="max_tokens"), _message(json.dumps(OUTPUT))], events=[[delta(0.5)], []])
        result = run_meeting_extraction("p", client=client)
        assert [(c.cost_usd, c.cost_source) for c in result.metrics.calls] == [(0.5, "actual"), (0.3, "estimated")]
        assert (result.metrics.cost_usd, result.metrics.cost_source) == (0.8, "estimated")

    def test_unknown_model_has_no_cost(self, monkeypatch):
        monkeypatch.setattr(settings, "model_pricing", {})
        result = run_meeting_extraction("p", client=FakeClient(_message(json.dumps(OUTPUT))))
        assert (result.metrics.cost_usd, result.metrics.cost_source) == (None, None)

    def test_generation_lookup_by_id(self):
        seen = {}

        def handler(request: httpx.Request):
            seen["url"], seen["auth"] = str(request.url), request.headers["Authorization"]
            return httpx.Response(200, json={"data": {"id": "gen-123", "total_cost": 0.6612}})

        http = httpx.Client(transport=httpx.MockTransport(handler))
        cost = extraction_cost.call_cost("anthropic/claude-opus-5.5", 51_000, 24_000, None, "gen-123", openrouter_settings(), http)
        assert cost == (0.6612, "actual")
        assert seen["url"] == "https://openrouter.ai/api/v1/generation?id=gen-123"
        assert seen["auth"] == "Bearer sk-or-secret-key"

    @pytest.mark.parametrize("generation_id,provider", [("msg_01abc", "openrouter"), (None, "openrouter"), ("gen-1", "anthropic")])
    def test_no_lookup_without_a_generation_id_or_off_openrouter(self, generation_id, provider):
        def handler(request):  # pragma: no cover - must not be called
            raise AssertionError("unexpected lookup")

        http = httpx.Client(transport=httpx.MockTransport(handler))
        cost = extraction_cost.call_cost("claude-opus-5-5", 30_000, 9_000, None, generation_id,
                                         openrouter_settings(llm_provider=provider), http)
        assert cost == (0.3, "estimated")

    @pytest.mark.parametrize("response", [httpx.Response(404), httpx.Response(401), httpx.Response(200, text="nope")])
    def test_lookup_failure_falls_back_to_the_estimate_without_logging_the_key(self, response, caplog):
        http = httpx.Client(transport=httpx.MockTransport(lambda request: response))
        with caplog.at_level(logging.WARNING):
            cost = extraction_cost.call_cost("claude-opus-5-5", 30_000, 9_000, None, "gen-1", openrouter_settings(), http)
        assert cost == (0.3, "estimated")
        assert "sk-or-secret-key" not in caplog.text


# ─── metrics stored on the run (worker) ─────────────────────────────────────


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


def run_job(db_session, source, factory, monkeypatch, client) -> Job:
    monkeypatch.setattr(extraction_v2, "_client", lambda: client)
    monkeypatch.setattr(ingestion_pipeline, "SessionLocal", factory)
    jobs.enqueue(db_session, "process_source", {"source_id": str(source.id)}, source_id=source.id)
    db_session.commit()
    worker.run_once("w1", session_factory=factory)
    db_session.expire_all()
    return db_session.query(Job).one()


def runs_of(db, source):
    return db.query(ExtractionRun).filter(ExtractionRun.source_id == source.id).order_by(ExtractionRun.version).all()


class TestMetricsStored:
    def test_success_stores_duration_calls_tokens_and_cost(self, db_session, approved, factory, monkeypatch):
        client = FakeClient(_message(json.dumps(OUTPUT)), events=[[delta(0.42)]])
        job = run_job(db_session, approved, factory, monkeypatch, client)

        (run,) = runs_of(db_session, approved)
        assert (job.status, run.status, run.is_active) == ("succeeded", "completed", True)
        assert run.started_at and run.finished_at and run.finished_at >= run.started_at
        assert (run.model_calls, run.input_tokens, run.output_tokens) == (1, 30_000, 9_000)
        assert (run.cost_usd, run.cost_source, run.failure_reason) == (0.42, "actual", None)
        (call,) = run.calls
        assert call["max_tokens"] == 24_000 and call["stop_reason"] == "end_turn"
        assert call["json_tokens"] == math.ceil(len(json.dumps(OUTPUT)) / 3.2)  # estimated from the text length
        assert call["thinking_tokens"] == 9_000 - call["json_tokens"]
        assert (call["cost_usd"], call["cost_source"]) == (0.42, "actual")

    def test_escalation_does_not_use_a_job_attempt(self, db_session, approved, factory, monkeypatch):
        client = FakeClient([_message(CUT_OFF, stop_reason="max_tokens"), _message(json.dumps(OUTPUT))])
        job = run_job(db_session, approved, factory, monkeypatch, client)

        (run,) = runs_of(db_session, approved)
        assert (job.status, job.attempts) == ("succeeded", 1)
        assert db_session.get(Source, approved.id).ingestion_status == "processed"
        assert run.model_calls == 2 and [c["max_tokens"] for c in run.calls] == [24_000, 48_000]
        assert [c["stop_reason"] for c in run.calls] == ["max_tokens", "end_turn"]
        assert (run.cost_usd, run.cost_source) == (0.6, "estimated")

    def test_second_cut_off_fails_and_keeps_a_failed_run(self, db_session, approved, factory, monkeypatch):
        job = run_job(db_session, approved, factory, monkeypatch, FakeClient(_message(CUT_OFF, stop_reason="max_tokens")))

        source = db_session.get(Source, approved.id)
        (run,) = runs_of(db_session, approved)
        assert (job.status, job.attempts) == ("failed", 1)
        assert (source.ingestion_status, source.failure_reason) == ("failed", "output_cut_off")
        assert (run.status, run.is_active, run.failure_reason, run.model_calls) == ("failed", False, "output_cut_off", 2)
        assert (run.cost_usd, run.cost_source) == (0.6, "estimated")
        assert run.raw_output is None and run.meeting_summary is None
        assert TRANSCRIPT_LINE not in json.dumps(run.calls)

    def test_invalid_json_keeps_a_failed_run_with_one_call(self, db_session, approved, factory, monkeypatch):
        run_job(db_session, approved, factory, monkeypatch, FakeClient(_message("not json")))
        (run,) = runs_of(db_session, approved)
        assert (run.status, run.failure_reason, run.model_calls) == ("failed", "other", 1)

    def test_no_run_when_the_model_never_answered(self, db_session, approved, factory, monkeypatch):
        class Failing(FakeClient):
            def stream(self, **kwargs):
                raise api_error(402)

        job = run_job(db_session, approved, factory, monkeypatch, Failing(_message("unused")))
        assert (job.status, job.attempts) == ("failed", 1)  # 402 is still permanent (13.20)
        assert db_session.get(Source, approved.id).failure_reason == "ai_credits_exhausted"
        assert runs_of(db_session, approved) == []


# ─── Versões list ───────────────────────────────────────────────────────────


class TestVersionsList:
    def test_versions_show_duration_and_real_cost(self, db_session, approved, factory, monkeypatch):
        from tests.org_helpers import make_org_member
        from app.database.models import User

        run_job(db_session, approved, factory, monkeypatch, FakeClient(_message(json.dumps(OUTPUT)), events=[[delta(0.42)]]))
        run = runs_of(db_session, approved)[0]
        run.started_at, run.finished_at = datetime(2026, 12, 3, 10, 0, 0), datetime(2026, 12, 3, 10, 3, 5)
        db_session.commit()
        admin = User(email="admin@ateliernorte.com", password_hash="x", name="Admin", role="director")
        db_session.add(admin)
        make_org_member(db_session, admin, "admin")
        db_session.commit()

        import asyncio

        data = asyncio.run(runs_routes.list_extraction_runs(approved.id, db=db_session, user=admin))
        (row,) = data["runs"]
        assert (row["duration_seconds"], row["model_calls"]) == (185.0, 1)
        assert (row["cost_usd"], row["cost_source"]) == (0.42, "actual")
        assert row["estimated_cost_usd"] == 0.3  # 13.6 field kept
        assert row["started_at"] == "2026-12-03T10:00:00Z"

    def test_older_runs_fall_back_to_the_estimate(self, db_session, approved):
        run = ExtractionRun(source_id=approved.id, version=1, model="claude-opus-5-5", input_tokens=30_000, output_tokens=9_000)
        from app.services.extraction_runs import run_metrics

        metrics = run_metrics(run)
        assert (metrics["cost_usd"], metrics["cost_source"], metrics["duration_seconds"], metrics["thinking_tokens"]) == (
            0.3, "estimated", None, None)

    def test_a_failed_run_cannot_be_activated(self, db_session, approved, factory, monkeypatch):
        from tests.org_helpers import make_org_member
        from app.database.models import User

        run_job(db_session, approved, factory, monkeypatch, FakeClient(_message("not json")))
        (failed,) = runs_of(db_session, approved)
        admin = User(email="admin@ateliernorte.com", password_hash="x", name="Admin", role="director")
        db_session.add(admin)
        make_org_member(db_session, admin, "admin")
        db_session.commit()

        import asyncio

        with pytest.raises(HTTPException) as exc:
            asyncio.run(runs_routes.activate_extraction_run(approved.id, failed.id, db=db_session, user=admin))
        assert exc.value.status_code == 400


# ─── platform admin view ────────────────────────────────────────────────────


def _run(db, source, version, created_at, cost, calls=1, status="completed", source_kind="actual", tokens=(50_000, 20_000)):
    run = ExtractionRun(
        source_id=source.id, version=version, created_at=created_at, model="anthropic/claude-opus-5.5", status=status,
        input_tokens=tokens[0], output_tokens=tokens[1], model_calls=calls, cost_usd=cost, cost_source=source_kind,
        started_at=created_at, finished_at=created_at + timedelta(seconds=180),
        calls=[{"thinking_tokens": 8_000, "max_tokens": 36_000}] * calls,
        failure_reason="output_cut_off" if status == "failed" else None,
        meeting_summary="Resumo secreto", raw_output={"items": [{"statement": "Item secreto"}]},
    )
    db.add(run)
    db.commit()
    return run


class TestPlatformTotals:
    def test_totals_for_7_and_30_days(self, db_session, approved):
        now = datetime(2026, 12, 3, 12, 0)
        other = Source(project_id=approved.project_id, source_type="meeting", title="Semanal", raw_content="x", occurred_at=now,
                       ingestion_status="processed", included=True)
        db_session.add(other)
        db_session.commit()
        _run(db_session, approved, 1, now - timedelta(days=1), 0.60, calls=2)
        _run(db_session, approved, 2, now - timedelta(days=2), 1.20, calls=2, status="failed")
        _run(db_session, other, 1, now - timedelta(days=3), 0.40)
        _run(db_session, other, 2, now - timedelta(days=20), 0.80, source_kind="estimated")
        _run(db_session, other, 3, now - timedelta(days=40), 9.99)  # outside both windows
        imported = ExtractionRun(source_id=other.id, version=4, created_at=now - timedelta(days=1))  # no model call
        db_session.add(imported)
        db_session.commit()

        data = platform.extraction_metrics(db_session, now=now)

        week, month = data["totals"]["7d"], data["totals"]["30d"]
        assert (week["extractions"], week["meetings"], week["failed"]) == (3, 2, 1)
        assert week["total_cost_usd"] == 2.2 and week["avg_cost_per_meeting_usd"] == 1.1
        assert (week["escalated"], week["escalated_share"]) == (2, round(2 / 3, 4))
        assert (month["extractions"], month["total_cost_usd"], month["avg_cost_per_meeting_usd"]) == (4, 3.0, 1.5)
        assert (month["escalated_share"], month["estimated_runs"]) == (0.5, 1)
        assert len(data["runs"]) == 4
        first = data["runs"][0]
        assert (first["meeting_title"], first["project"], first["organization"]) == ("Quinzenal", "Edifício Aurora", "Test Org")
        assert (first["duration_seconds"], first["model_calls"], first["thinking_tokens"]) == (180.0, 2, 16_000)
        assert (first["cost_usd"], first["cost_source"], first["status"]) == (0.6, "actual", "completed")
        assert data["runs"][1]["failure_reason"] == "output_cut_off"
        text = json.dumps(data)
        assert TRANSCRIPT_LINE not in text and "Resumo secreto" not in text and "Item secreto" not in text

    def test_empty(self, db_session):
        data = platform.extraction_metrics(db_session)
        assert data["runs"] == []
        assert data["totals"]["7d"] == {
            "extractions": 0, "meetings": 0, "failed": 0, "total_cost_usd": 0, "avg_cost_per_meeting_usd": None,
            "escalated": 0, "escalated_share": None, "estimated_runs": 0, "unknown_cost_runs": 0,
        }


@pytest.fixture
def client(pg_session):
    from fastapi.testclient import TestClient

    from app.main import app

    return TestClient(app)


class TestPlatformEndpoint:
    def test_operator_sees_runs_and_totals(self, client, pg_session: Session):
        operator = _user(pg_session, "ops@promem.app", operator=True)
        source = _source(pg_session, _project(pg_session), "processed", "Reunião de obra")
        _run(pg_session, source, 1, datetime.utcnow() - timedelta(hours=1), 0.66)

        response = client.get("/api/platform/extraction-metrics", headers=_auth(operator))
        assert response.status_code == 200
        body = response.json()
        assert body["runs"][0]["meeting_title"] == "Reunião de obra"
        assert body["totals"]["7d"]["total_cost_usd"] == 0.66
        assert "Texto." not in json.dumps(body)  # the source's raw_content

    def test_non_operators_get_403(self, client, pg_session: Session):
        member = _user(pg_session)
        assert client.get("/api/platform/extraction-metrics", headers=_auth(member)).status_code == 403
