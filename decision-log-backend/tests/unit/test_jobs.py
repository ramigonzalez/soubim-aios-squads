"""Tests for the background job queue and worker (Story 13.2; concurrent lanes and re-scheduling, 13.21)."""

import asyncio
import json
import threading
import time
from collections import Counter
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy.orm import Session, sessionmaker

from app import worker
from app.api.models.ingestion import IngestionUpdate
from app.api.routes import ingestion as ingestion_routes
from app.database.models import Job, Project, ProjectItem, Source, User
from app.services import extraction_v2, ingestion_pipeline, jobs
from tests.org_helpers import default_org_id, make_org_member
from tests.unit.test_meeting_extraction import OUTPUT, FakeClient, _message

T0 = datetime(2026, 10, 5, 12, 0, 0)


@pytest.fixture
def source(db_session: Session) -> Source:
    project = Project(owner_organization_id=default_org_id(db_session), name="Edifício Aurora")
    db_session.add(project)
    db_session.flush()
    src = Source(
        project_id=project.id, source_type="meeting", title="Quinzenal", occurred_at=datetime(2026, 9, 4),
        duration_minutes=98, raw_content="33:40 - Ana\n  Piso do hall igual à calçada.",
        ingestion_status="approved", included=True,
    )
    db_session.add(src)
    db_session.commit()
    return src


@pytest.fixture
def factory(db_session: Session):
    return sessionmaker(bind=db_session.get_bind())


class TestQueue:
    def test_claim_marks_the_oldest_due_job_running(self, db_session: Session):
        first = jobs.enqueue(db_session, "process_source", {"n": 1})
        first.run_after = T0
        jobs.enqueue(db_session, "process_source", {"n": 2}).run_after = T0 + timedelta(seconds=1)
        db_session.commit()

        claimed = jobs.claim_next(db_session, "w1", now=T0 + timedelta(minutes=1))

        assert claimed.id == first.id
        assert (claimed.status, claimed.attempts, claimed.locked_by) == ("running", 1, "w1")

    def test_jobs_scheduled_for_later_are_not_claimed(self, db_session: Session):
        jobs.enqueue(db_session, "process_source").run_after = T0 + timedelta(hours=1)
        db_session.commit()
        assert jobs.claim_next(db_session, "w1", now=T0) is None

    def test_retry_with_exponential_backoff_then_final_failure(self, db_session: Session):
        job = jobs.enqueue(db_session, "process_source", max_attempts=3)
        job.run_after = T0
        db_session.commit()

        delays = []
        for attempt in range(1, 4):
            now = job.run_after
            claimed = jobs.claim_next(db_session, "w1", now=now)
            assert claimed.attempts == attempt
            final = jobs.mark_failed(db_session, claimed, "API timeout", now=now)
            if not final:
                delays.append((claimed.run_after - now).total_seconds())

        assert delays == [30, 60]  # 30 s, then 60 s
        assert final is True and job.status == "failed" and job.last_error == "API timeout"

    def test_permanent_error_fails_immediately(self, db_session: Session):
        jobs.enqueue(db_session, "process_source").run_after = T0
        db_session.commit()
        job = jobs.claim_next(db_session, "w1", now=T0)

        assert jobs.mark_failed(db_session, job, "bad input", retryable=False) is True
        assert job.status == "failed" and job.attempts == 1

    def test_stale_running_job_is_requeued(self, db_session: Session):
        jobs.enqueue(db_session, "process_source").run_after = T0
        db_session.commit()
        job = jobs.claim_next(db_session, "dead-worker", now=T0)

        assert jobs.requeue_stale(db_session, now=T0 + timedelta(minutes=10)) == 0
        assert jobs.requeue_stale(db_session, now=T0 + timedelta(minutes=31)) == 1
        db_session.refresh(job)
        assert (job.status, job.locked_by) == ("queued", None)

    def test_reschedule_gives_the_attempt_back_and_merges_the_payload(self, db_session: Session):
        """Story 13.21: waiting is not a failure — attempts already used by real failures are kept."""
        job = jobs.enqueue(db_session, "fathom_import", {"import_id": "x"}, max_attempts=2)
        job.run_after = T0
        db_session.commit()
        claimed = jobs.claim_next(db_session, "w1", now=T0)
        jobs.mark_failed(db_session, claimed, "Fathom 503", now=T0)  # attempt 1 used by a real failure

        claimed = jobs.claim_next(db_session, "w1", now=T0 + timedelta(minutes=1))
        assert claimed.attempts == 2
        jobs.reschedule(db_session, claimed, 15, {"checks": 1}, now=T0 + timedelta(minutes=1))

        db_session.refresh(job)
        assert (job.status, job.attempts, job.locked_by, job.locked_at) == ("queued", 1, None, None)
        assert job.run_after == T0 + timedelta(minutes=1, seconds=15)
        assert job.payload == {"import_id": "x", "checks": 1}


@pytest.mark.postgresql
class TestConcurrentWorkers:
    def test_a_locked_job_is_skipped_by_another_worker(self, pg_engine):
        Session_ = sessionmaker(bind=pg_engine)
        setup = Session_()
        a = jobs.enqueue(setup, "process_source", {"n": 1})
        a.run_after = T0
        b = jobs.enqueue(setup, "process_source", {"n": 2})
        b.run_after = T0 + timedelta(seconds=1)
        setup.commit()
        a_id, b_id = a.id, b.id
        setup.close()

        holder = Session_()
        locked = (holder.query(Job).filter(Job.id == a_id).with_for_update().one())  # worker 1 mid-claim
        other = Session_()
        try:
            claimed = jobs.claim_next(other, "w2", now=T0 + timedelta(minutes=1))
            assert locked.id == a_id
            assert claimed.id == b_id  # skipped the locked row instead of waiting or taking it
            assert jobs.claim_next(other, "w2", now=T0 + timedelta(minutes=1)) is None
        finally:
            holder.rollback()
            holder.close()
            other.close()


@pytest.mark.postgresql
class TestConcurrentLanes:
    """Story 13.21: one worker process runs WORKER_CONCURRENCY jobs at a time, never the same job twice."""

    @pytest.fixture(autouse=True)
    def fast_poll(self, monkeypatch):
        monkeypatch.setattr(worker, "POLL_SECONDS", 0.05)

    def _enqueue(self, Session_, count: int) -> list:
        db = Session_()
        ids = [jobs.enqueue(db, "lane_test", {"n": n}).id for n in range(count)]
        db.commit()
        db.close()
        return ids

    def _statuses(self, Session_) -> Counter:
        db = Session_()
        try:
            return Counter(status for (status,) in db.query(Job.status).filter(Job.type == "lane_test"))
        finally:
            db.close()

    def _start(self, Session_, concurrency: int):
        stop = threading.Event()
        runner = threading.Thread(target=worker.run_worker, args=(stop,),
                                  kwargs={"concurrency": concurrency, "session_factory": Session_, "worker_id": "test"})
        runner.start()
        return stop, runner

    def _wait_for(self, condition, timeout: float = 20.0) -> None:
        deadline = time.monotonic() + timeout
        while not condition():
            assert time.monotonic() < deadline, "timed out"
            time.sleep(0.05)

    def test_two_jobs_run_at_the_same_time(self, pg_engine, monkeypatch):
        Session_ = sessionmaker(bind=pg_engine)
        both_running = threading.Barrier(2, timeout=10)  # breaks unless both handlers are inside at once
        ran = []

        def handler(payload):
            ran.append((payload["n"], threading.current_thread().name))
            both_running.wait()

        monkeypatch.setitem(worker.HANDLERS, "lane_test", handler)
        self._enqueue(Session_, 2)
        stop, runner = self._start(Session_, concurrency=2)
        try:
            self._wait_for(lambda: self._statuses(Session_)["succeeded"] == 2)
        finally:
            stop.set()
            runner.join(timeout=20)

        assert not runner.is_alive()
        assert sorted(n for n, _ in ran) == [0, 1]
        assert {lane for _, lane in ran} == {"worker-lane-1", "worker-lane-2"}

    def test_lanes_never_claim_the_same_job(self, pg_engine, monkeypatch):
        Session_ = sessionmaker(bind=pg_engine)
        ran, lock = [], threading.Lock()

        def handler(payload):
            with lock:
                ran.append(payload["n"])
            time.sleep(0.01)

        monkeypatch.setitem(worker.HANDLERS, "lane_test", handler)
        self._enqueue(Session_, 40)
        stop, runner = self._start(Session_, concurrency=4)
        try:
            self._wait_for(lambda: self._statuses(Session_)["succeeded"] == 40)
        finally:
            stop.set()
            runner.join(timeout=20)

        assert sorted(ran) == list(range(40))  # each job ran exactly once
        db = Session_()
        assert {j.attempts for j in db.query(Job).filter(Job.type == "lane_test")} == {1}
        db.close()

    def test_stopping_finishes_the_job_in_progress_and_claims_no_more(self, pg_engine, monkeypatch):
        Session_ = sessionmaker(bind=pg_engine)
        started, release = threading.Event(), threading.Event()

        def handler(payload):
            started.set()
            assert release.wait(10)

        monkeypatch.setitem(worker.HANDLERS, "lane_test", handler)
        self._enqueue(Session_, 2)
        stop, runner = self._start(Session_, concurrency=1)
        try:
            assert started.wait(10)
            stop.set()  # SIGTERM while a job runs
            runner.join(timeout=0.5)
            assert runner.is_alive()  # waits for the job in progress
        finally:
            release.set()
            runner.join(timeout=20)

        assert not runner.is_alive()
        assert self._statuses(Session_) == Counter({"succeeded": 1, "queued": 1})


@pytest.fixture
def fake_claude(monkeypatch, factory):
    def _set(message):
        monkeypatch.setattr(extraction_v2, "_client", lambda: FakeClient(message))
        monkeypatch.setattr(ingestion_pipeline, "SessionLocal", factory)
    return _set


class TestWorker:
    def test_processes_an_approved_meeting(self, db_session: Session, source, factory, fake_claude):
        fake_claude(_message(json.dumps(OUTPUT)))
        jobs.enqueue(db_session, "process_source", {"source_id": str(source.id)}, source_id=source.id)
        db_session.commit()

        assert worker.run_once("w1", session_factory=factory) is True
        assert worker.run_once("w1", session_factory=factory) is False  # queue empty

        db_session.expire_all()
        job = db_session.query(Job).one()
        assert job.status == "succeeded"
        assert db_session.get(Source, source.id).ingestion_status == "processed"
        assert db_session.query(ProjectItem).filter(ProjectItem.source_id == source.id).count() == 2

    def test_extraction_error_fails_job_and_source_without_retry(self, db_session: Session, source, factory,
                                                                 fake_claude):
        fake_claude(_message("not json"))
        jobs.enqueue(db_session, "process_source", {"source_id": str(source.id)}, source_id=source.id)
        db_session.commit()

        worker.run_once("w1", session_factory=factory)

        db_session.expire_all()
        job = db_session.query(Job).one()
        src = db_session.get(Source, source.id)
        assert (job.status, job.attempts) == ("failed", 1)
        assert src.ingestion_status == "failed"
        assert src.extraction_error.startswith("Model response is not valid JSON")

    def test_transient_error_is_retried_and_source_fails_only_at_the_end(self, db_session: Session, source,
                                                                         factory, monkeypatch):
        calls = []

        def flaky(payload):
            calls.append(payload)
            raise RuntimeError("Anthropic API overloaded")

        monkeypatch.setitem(worker.HANDLERS, "process_source", flaky)
        job = jobs.enqueue(db_session, "process_source", {"source_id": str(source.id)},
                           source_id=source.id, max_attempts=2)
        db_session.commit()

        worker.run_once("w1", session_factory=factory)
        db_session.expire_all()
        job = db_session.get(Job, job.id)
        assert job.status == "queued" and db_session.get(Source, source.id).ingestion_status == "approved"

        job.run_after = datetime.utcnow() - timedelta(seconds=1)  # skip the backoff wait
        db_session.commit()
        worker.run_once("w1", session_factory=factory)

        db_session.expire_all()
        assert len(calls) == 2
        assert db_session.get(Job, job.id).status == "failed"
        src = db_session.get(Source, source.id)
        assert src.ingestion_status == "failed" and src.extraction_error == "Anthropic API overloaded"

    @pytest.mark.parametrize("job_type, message", [
        ("fathom_import", "import_id"), ("transcribe", "Story 14.1"), ("nonsense", "Unknown job type"),
    ])
    def test_unimplemented_and_unknown_job_types_fail_permanently(self, db_session: Session, factory,
                                                                  job_type, message):
        jobs.enqueue(db_session, job_type, {})
        db_session.commit()

        worker.run_once("w1", session_factory=factory)

        db_session.expire_all()
        job = db_session.query(Job).one()
        assert job.status == "failed" and message in job.last_error

    def test_a_handler_that_waits_is_rescheduled_without_using_attempts(self, db_session: Session, factory,
                                                                        monkeypatch):
        """Story 13.21: RescheduleJob puts the job back in the queue — even with max_attempts=1."""
        calls = []

        def waits_then_succeeds(payload):
            calls.append(dict(payload))
            if len(calls) < 4:
                raise jobs.RescheduleJob(15, {"checks": len(calls)}, reason="still preparing")

        monkeypatch.setitem(worker.HANDLERS, "fathom_import", waits_then_succeeds)
        job = jobs.enqueue(db_session, "fathom_import", {"import_id": "x"}, max_attempts=1)
        db_session.commit()

        for check in range(1, 4):
            before = datetime.utcnow()
            assert worker.run_once("w1", session_factory=factory) is True
            db_session.expire_all()
            job = db_session.get(Job, job.id)
            assert (job.status, job.attempts, job.locked_by, job.last_error) == ("queued", 0, None, None)
            assert job.payload == {"import_id": "x", "checks": check}
            assert 14 <= (job.run_after - before).total_seconds() <= 16
            assert worker.run_once("w1", session_factory=factory) is False  # not due yet: the lane is free
            job.run_after = datetime.utcnow() - timedelta(seconds=1)
            db_session.commit()

        assert worker.run_once("w1", session_factory=factory) is True
        db_session.expire_all()
        job = db_session.get(Job, job.id)
        assert (job.status, job.attempts) == ("succeeded", 1)
        assert calls[-1] == {"import_id": "x", "checks": 3}  # the handler sees what it was waiting for

    def test_concurrency_comes_from_the_setting(self, monkeypatch):
        """Story 13.21: WORKER_CONCURRENCY lanes (default 2), each with its own worker id."""
        from app.config import Settings, settings

        assert Settings.model_fields["worker_concurrency"].default == 2
        monkeypatch.setattr(settings, "worker_concurrency", 3)
        names = set()
        monkeypatch.setattr(worker, "_lane", lambda worker_id, stop, factory: names.add(worker_id))
        stop = threading.Event()
        stop.set()
        worker.run_worker(stop, worker_id="host:1")
        assert names == {"host:1:1", "host:1:2", "host:1:3"}


class TestIngestionRoutes:
    def _director(self, db_session: Session) -> User:
        user = User(email="dir@ateliernorte.com", password_hash="x", name="Gabriela", role="director")
        db_session.add(user)
        make_org_member(db_session, user, "admin")  # Story 12.2
        db_session.commit()
        return user

    def test_approving_enqueues_a_job_instead_of_running_in_the_web_process(self, db_session: Session, source):
        source.ingestion_status = "pending"
        db_session.commit()
        request = SimpleNamespace(state=SimpleNamespace(user=self._director(db_session)))

        asyncio.run(ingestion_routes.update_source_status(
            str(source.id), IngestionUpdate(ingestion_status="approved"), request, db=db_session))

        job = db_session.query(Job).one()
        assert (job.type, job.status, job.source_id) == ("process_source", "queued", source.id)
        assert job.payload == {"source_id": str(source.id)}
        assert db_session.get(Source, source.id).ingestion_status == "approved"

    def test_history_shows_approved_sources_with_their_job(self, db_session: Session, source):
        jobs.enqueue(db_session, "process_source", {"source_id": str(source.id)}, source_id=source.id)
        db_session.commit()

        request = SimpleNamespace(state=SimpleNamespace(user=self._director(db_session)))
        data = asyncio.run(ingestion_routes.list_history(
            request, project_id=None, source_type=None, date_from=None, date_to=None, limit=50, offset=0,
            db=db_session))

        row = next(s for s in data["sources"] if s["id"] == str(source.id))
        assert row["status"] == "approved"
        assert row["job"]["status"] == "queued" and row["job"]["attempts"] == 0
