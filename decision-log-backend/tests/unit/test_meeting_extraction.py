"""Tests for in-app meeting extraction (Story 7.11) — Claude is replaced by a fake client."""

import json
from datetime import datetime
from types import SimpleNamespace

import pytest
from sqlalchemy.orm import Session, sessionmaker

from app.config import settings
from app.database.models import Project, ProjectItem, ProjectParticipant, Source
from app.services import extraction_v2, ingestion_pipeline
from app.services.extraction_v2 import ExtractionError, extract_meeting, run_meeting_extraction
from tests.org_helpers import default_org_id

TRANSCRIPT = """Atelier Norte + Construtora Horizonte | Edifício Aurora - Quinzenal

---

33:40 - Ana Souza (Construtora Horizonte)
  No hall de entrada, o piso vai ser o mesmo granito da calçada.

1:09:12 - ⚠️ Beatriz / Carla [mixed voices]
  A gente envia o quadro de esquadrias por e-mail.
"""

OUTPUT = {
    "meeting_summary": "Reunião sobre o piso do hall e as esquadrias.",
    "items": [
        {
            "item_type": "decision",
            "title": "Piso do hall igual à calçada",
            "statement": "Piso do hall de entrada no mesmo granito da calçada externa.",
            "who": "Ana Souza",
            "timestamp": "00:33:40",
            "affected_disciplines": ["architecture", "client"],
            "confidence": 0.85,
            "why": "Dá continuidade visual entre a rua e o hall",
            "causation": "Pedido do cliente na visita à obra",
            "consensus": {"client": {"status": "AGREE", "notes": None}},
            "impacts": {"scope_impact": "Ajuste na especificação de pisos", "risk_level": "low"},
            "source_excerpt": "33:40 - Ana Souza: No hall de entrada…",
        },
        {
            "item_type": "action_item",
            "title": "Enviar quadro de esquadrias",
            "statement": "Enviar o quadro de esquadrias por e-mail.",
            "who": "Beatriz / Carla",
            "timestamp": "01:09:12",
            "affected_disciplines": ["client"],
            "confidence": 0.7,
            "owner": "Beatriz / Carla",
            "due_date": "2026-09-11",
        },
        {"item_type": "rumor", "statement": "dropped by validation"},
    ],
}


def _message(text: str, stop_reason: str = "end_turn", **extra):
    return SimpleNamespace(
        content=[SimpleNamespace(type="thinking", thinking=""), SimpleNamespace(type="text", text=text)],
        stop_reason=stop_reason,
        model=settings.llm_model,
        usage=SimpleNamespace(input_tokens=30000, output_tokens=9000),
        **extra,
    )


class FakeClient:
    """Mimics client.messages.stream(...) as a context manager: iterable events, get_final_message().

    ``message`` may be a list: one message per call, the last one repeated (Story 13.23 escalation).
    ``events``: stream events per call (e.g. an OpenRouter message_delta carrying usage.cost).
    """

    def __init__(self, message, events=None):
        self.replies = list(message) if isinstance(message, list) else [message]
        self.events = events or []
        self.calls = []
        self.messages = self

    @property
    def message(self):
        return self.replies[0]

    def stream(self, **kwargs):
        self.calls.append(kwargs)
        n = len(self.calls) - 1
        reply = self.replies[min(n, len(self.replies) - 1)]
        events = self.events[n] if n < len(self.events) else []

        class _Stream:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def __iter__(self):
                return iter(events)

            def get_final_message(self):
                return reply

        return _Stream()


class TestRunMeetingExtraction:
    def test_parses_items_and_summary(self):
        result = run_meeting_extraction("prompt", client=FakeClient(_message(json.dumps(OUTPUT))))

        assert result.meeting_summary == "Reunião sobre o piso do hall e as esquadrias."
        assert [i["item_type"] for i in result.items] == ["decision", "action_item"]  # invalid type dropped
        assert result.items[0]["why"] == "Dá continuidade visual entre a rua e o hall"
        assert result.output_tokens == 9000

    def test_request_uses_settings_streaming_and_fallback(self):
        client = FakeClient(_message(json.dumps(OUTPUT)))
        run_meeting_extraction("the prompt", client=client)

        call = client.calls[0]
        assert call["model"] == settings.llm_model
        assert call["max_tokens"] == settings.extraction_max_tokens_min  # a short prompt gets the minimum cap (13.23)
        assert call["messages"] == [{"role": "user", "content": "the prompt"}]
        assert call["extra_body"]["output_config"] == {"effort": settings.extraction_effort}
        assert call["extra_body"]["fallbacks"] == "default"
        assert call["extra_headers"]["anthropic-beta"] == "server-side-fallback-2026-07-01"

    def test_accepts_json_inside_a_code_fence(self):
        fenced = "```json\n" + json.dumps(OUTPUT) + "\n```"
        assert len(run_meeting_extraction("p", client=FakeClient(_message(fenced))).items) == 2

    def test_truncated_output_is_an_error(self):
        with pytest.raises(ExtractionError, match="cut off"):
            run_meeting_extraction("p", client=FakeClient(_message('{"items": [', stop_reason="max_tokens")))

    def test_invalid_json_is_an_error(self):
        with pytest.raises(ExtractionError, match="not valid JSON"):
            run_meeting_extraction("p", client=FakeClient(_message("Sorry, here are the items: ...")))

    def test_missing_items_list_is_an_error(self):
        with pytest.raises(ExtractionError, match='no "items" list'):
            run_meeting_extraction("p", client=FakeClient(_message('{"meeting_summary": "x"}')))

    def test_refusal_is_an_error(self):
        message = _message("", stop_reason="refusal", stop_details=SimpleNamespace(category="cyber"))
        with pytest.raises(ExtractionError, match="declined.*cyber"):
            run_meeting_extraction("p", client=FakeClient(message))

    def test_empty_transcript_is_an_error(self):
        with pytest.raises(ExtractionError, match="no transcript"):
            extract_meeting("   ", client=FakeClient(_message(json.dumps(OUTPUT))))


class TestPrompt:
    def test_prompt_explains_timestamps_and_uncertain_speakers(self):
        prompt = extraction_v2.build_extraction_prompt(transcript_text=TRANSCRIPT)
        assert "`1:20:05` means 01:20:05" in prompt
        assert "uncertain speaker" in prompt and '"who": "Beatriz / Carla"' in prompt

    def test_prompt_asks_for_a_scannable_summary(self):
        """Story 13.22: a context line, then "Decisões" / "Pendências" as `- ` lists, in the transcript's language."""
        prompt = extraction_v2.build_extraction_prompt(transcript_text=TRANSCRIPT)
        assert '"Decisões"' in prompt and '"Pendências"' in prompt
        assert "one `- ` line per main decision" in prompt
        assert "Leave out a heading and its list when there is nothing for it" in prompt
        assert "no bullet points" not in prompt
        # the example is still a JSON string, laid out with newlines
        example = prompt.split("```json\n", 1)[1].split("\n```", 1)[0]
        summary = json.loads(example)["meeting_summary"]
        assert isinstance(summary, str)
        assert summary.split("\n")[2:4] == ["Decisions", "- Steel frame instead of concrete, keeping the column grid"]

    def test_multi_line_summary_keeps_its_lines(self):
        """Story 13.22: only the ends are trimmed, so the viewer can render the lines and lists."""
        summary = "Reunião sobre o hall.\n\nDecisões\n- Granito da calçada no hall\n\nPendências\n- Beatriz envia as esquadrias"
        output = {**OUTPUT, "meeting_summary": f"  {summary}\n"}
        result = run_meeting_extraction("p", client=FakeClient(_message(json.dumps(output))))
        assert result.meeting_summary == summary


@pytest.fixture
def approved_meeting(db_session: Session) -> Source:
    project = Project(owner_organization_id=default_org_id(db_session), name="Edifício Aurora")
    db_session.add(project)
    db_session.flush()
    db_session.add(ProjectParticipant(project_id=project.id, name="Ana Souza",
                                      discipline="client", role="Construtora Horizonte"))
    source = Source(
        project_id=project.id, source_type="meeting", title="Atelier Norte + Construtora Horizonte | Edifício Aurora - Quinzenal",
        occurred_at=datetime(2026, 9, 4), meeting_type="Quinzenal", duration_minutes=98,
        raw_content=TRANSCRIPT, ingestion_status="approved", included=True,
    )
    db_session.add(source)
    db_session.commit()
    return source


@pytest.fixture
def run_pipeline(db_session: Session, monkeypatch):
    def _run(source: Source, client: FakeClient) -> Source:
        monkeypatch.setattr(extraction_v2, "_client", lambda: client)
        monkeypatch.setattr(ingestion_pipeline, "SessionLocal", sessionmaker(bind=db_session.get_bind()))
        ingestion_pipeline.process_approved_source(str(source.id))
        db_session.expire_all()
        return db_session.get(Source, source.id)
    return _run


class TestPipeline:
    def test_approved_meeting_produces_items_with_all_fields(self, db_session: Session, approved_meeting, run_pipeline):
        client = FakeClient(_message(json.dumps(OUTPUT)))
        source = run_pipeline(approved_meeting, client)

        assert source.ingestion_status == "processed"
        assert source.ai_summary == "Reunião sobre o piso do hall e as esquadrias."
        items = {i.item_type: i for i in db_session.query(ProjectItem).filter(ProjectItem.source_id == source.id)}
        decision, action = items["decision"], items["action_item"]
        assert decision.why == "Dá continuidade visual entre a rua e o hall"
        assert decision.causation == "Pedido do cliente na visita à obra"
        assert decision.consensus == {"client": {"status": "AGREE", "notes": None}}
        assert decision.impacts["scope_impact"] == "Ajuste na especificação de pisos"
        assert decision.timestamp == "00:33:40"
        assert decision.title == "Piso do hall igual à calçada"
        assert decision.source_excerpt.startswith("33:40 - Ana")
        assert action.owner == "Beatriz / Carla" and action.due_date == datetime(2026, 9, 11)

    def test_prompt_carries_meeting_context_and_roles(self, approved_meeting, run_pipeline):
        client = FakeClient(_message(json.dumps(OUTPUT)))
        run_pipeline(approved_meeting, client)

        prompt = client.calls[0]["messages"][0]["content"]
        assert "Atelier Norte + Construtora Horizonte | Edifício Aurora - Quinzenal" in prompt
        assert "2026-09-04" in prompt and "98 minutes" in prompt and "Quinzenal" in prompt
        assert "- Ana Souza (client) — Construtora Horizonte" in prompt
        assert "Untitled Meeting" not in prompt

    def test_invalid_output_marks_the_meeting_failed_with_a_clear_error(self, db_session: Session,
                                                                       approved_meeting, run_pipeline):
        source = run_pipeline(approved_meeting, FakeClient(_message("not json")))

        assert source.ingestion_status == "failed"
        assert source.extraction_error.startswith("Model response is not valid JSON")
        assert db_session.query(ProjectItem).filter(ProjectItem.source_id == source.id).count() == 0

    def test_truncated_output_marks_the_meeting_failed(self, approved_meeting, run_pipeline):
        source = run_pipeline(approved_meeting, FakeClient(_message('{"items": [', stop_reason="max_tokens")))

        assert source.ingestion_status == "failed"
        assert "cut off" in source.extraction_error
