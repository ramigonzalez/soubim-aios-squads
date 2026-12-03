"""V2 Extraction Service — extracts all 5 item types from meeting transcripts.

Story 5.4: AI Extraction Prompt Evolution

Uses Claude API with structured prompts to classify meeting content into:
idea, topic, decision, action_item, information
"""

import json
import logging
import math
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from app.services.prompt_loader import render_prompt

logger = logging.getLogger(__name__)


def format_participant_roster(participants: List[Dict[str, Any]]) -> str:
    """Format participant list for prompt injection."""
    if not participants:
        return "No participant roster available."
    lines = []
    for p in participants:
        name = p.get("name", "Unknown")
        discipline = p.get("discipline", "general")
        role = p.get("role", "")
        line = f"- {name} ({discipline})"
        if role:
            line += f" — {role}"
        lines.append(line)
    return "\n".join(lines)


def build_extraction_prompt(
    transcript_text: str,
    meeting_title: str = "Untitled Meeting",
    meeting_date: str = "",
    meeting_type: str = "General",
    duration_minutes: int = 0,
    participants: Optional[List[Dict[str, Any]]] = None,
) -> str:
    """Build the full extraction prompt with all context variables.

    Args:
        transcript_text: Full meeting transcript
        meeting_title: Meeting title
        meeting_date: Meeting date (ISO format)
        meeting_type: Type of meeting
        duration_minutes: Duration in minutes
        participants: List of participant dicts with name, discipline, role

    Returns:
        Rendered prompt ready for LLM
    """
    participant_roster = format_participant_roster(participants or [])

    # Format participants for the header
    participant_names = ", ".join(
        p.get("name", "Unknown") for p in (participants or [])
    ) or "Unknown"

    variables = {
        "meeting_title": meeting_title,
        "meeting_date": meeting_date,
        "meeting_type": meeting_type,
        "duration_minutes": str(duration_minutes),
        "participants": participant_names,
        "participant_roster": participant_roster,
        "transcript_text": transcript_text,
    }

    return render_prompt("extract_meeting", variables)


class ExtractionError(Exception):
    """Meeting extraction failed in a way retrying will not fix (stored as the source's extraction_error).

    ``reason``: a ``failure_reasons`` code when one applies (cut off, empty transcript), else ``other``.
    ``evidence``: token usage and the head / tail of the model output when the model did answer (13.20).
    """

    def __init__(self, message: str, reason: Optional[str] = None, evidence: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.reason = reason
        self.evidence = evidence


# ─── Story 13.23: output cap and run metrics ─────────────────────────────────

# Rendered extraction prompt (Portuguese transcript + English template): about 2.1 characters per
# token — the 13.22 eval prompt had ~108k characters and ~51k input tokens.
PROMPT_CHARS_PER_TOKEN = 2.1
# Model JSON output: about 3.2 characters per token (calibration eval, 2026-12-03). Output tokens
# minus this estimate = thinking tokens (the API returns only the total).
JSON_CHARS_PER_TOKEN = 3.2


def estimate_input_tokens(prompt: str) -> int:
    """Input tokens of a rendered prompt, estimated from its length before the call."""
    return math.ceil(len(prompt) / PROMPT_CHARS_PER_TOKEN)


def estimate_json_tokens(text: str) -> int:
    return math.ceil(len(text or "") / JSON_CHARS_PER_TOKEN)


def output_cap(estimated_input_tokens: int, settings) -> int:
    """``clamp(BASE + FACTOR × estimated input tokens, MIN, MAX)``: 51k input tokens → 36k, 61k → 41.5k."""
    raw = settings.extraction_max_tokens_base + settings.extraction_max_tokens_factor * estimated_input_tokens
    return int(min(max(round(raw), settings.extraction_max_tokens_min), settings.extraction_max_tokens_max))


def _now() -> datetime:
    return datetime.utcnow()


@dataclass
class CallMetrics:
    """One model call of an extraction (the first, or the escalation after a cut-off)."""

    max_tokens: int
    input_tokens: int
    output_tokens: int
    json_tokens: int  # estimated from the text length
    thinking_tokens: int  # output − JSON
    stop_reason: Optional[str]
    duration_ms: int
    cost_usd: Optional[float]
    cost_source: Optional[str]  # "actual" | "estimated" | None (model without MODEL_PRICING)

    def as_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class ExtractionMetrics:
    """Duration, calls, tokens and cost of one extraction — kept on its run, success or failure."""

    started_at: datetime
    estimated_input_tokens: int = 0
    finished_at: Optional[datetime] = None
    model: Optional[str] = None
    calls: List[CallMetrics] = field(default_factory=list)

    @property
    def input_tokens(self) -> int:
        return sum(c.input_tokens for c in self.calls)

    @property
    def output_tokens(self) -> int:
        return sum(c.output_tokens for c in self.calls)

    @property
    def cost_usd(self) -> Optional[float]:
        """Total of every call (a cut-off call is billed too); None when one call's cost is unknown."""
        if not self.calls or any(c.cost_usd is None for c in self.calls):
            return None
        return round(sum(c.cost_usd for c in self.calls), 6)

    @property
    def cost_source(self) -> Optional[str]:
        """``actual`` only when every call's cost came from the provider."""
        from app.services.extraction_cost import ACTUAL, ESTIMATED

        if self.cost_usd is None:
            return None
        return ACTUAL if all(c.cost_source == ACTUAL for c in self.calls) else ESTIMATED


def metrics_of(exc: BaseException) -> Optional[ExtractionMetrics]:
    """The metrics of a failed extraction (attached to whatever it raised), or None."""
    metrics = getattr(exc, "extraction_metrics", None)
    return metrics if isinstance(metrics, ExtractionMetrics) else None


@dataclass
class ExtractionResult:
    items: List[Dict[str, Any]]
    meeting_summary: Optional[str]
    model: str
    input_tokens: int = 0
    output_tokens: int = 0
    metrics: Optional[ExtractionMetrics] = None


# Server-side refusal fallback (Claude API): a declined request is re-run on a fallback model
# inside the same call. Story 7.11 — opted in by default.
_FALLBACK_BETA = "server-side-fallback-2026-07-01"


def _client():
    """LLM client for the configured provider (patched in tests)."""
    from app.services.llm_client import get_llm_client

    return get_llm_client()


def _stream_options(settings) -> Dict[str, Any]:
    """Provider-specific request fields (Story 13.17).

    effort works on both providers; the server-side refusal fallback (beta header + ``fallbacks``)
    only on the Claude API — OpenRouter rejects ``fallbacks: "default"`` (it expects its own array).
    OpenRouter also gets its provider preferences (13.20: cheapest endpoint first).
    """
    from app.services.llm_client import provider_routing, supports_server_side_fallback

    body: Dict[str, Any] = {"output_config": {"effort": settings.extraction_effort}, **provider_routing(settings)}
    if not supports_server_side_fallback(settings):
        return {"extra_body": body}
    body["fallbacks"] = "default"
    return {"extra_headers": {"anthropic-beta": _FALLBACK_BETA}, "extra_body": body}


def _strip_code_fence(text: str) -> str:
    text = text.strip()
    if text.startswith("```"):
        text = text.split("\n", 1)[1] if "\n" in text else ""
        if text.rstrip().endswith("```"):
            text = text.rstrip()[:-3]
    return text.strip()


def _call(client, prompt: str, max_tokens: int, settings, metrics: ExtractionMetrics) -> Tuple[Any, str]:
    """One streamed model call; its metrics are appended to ``metrics``. Returns (message, text)."""
    from app.services.extraction_cost import call_cost, reported_cost

    started = time.monotonic()
    stream_cost: Optional[float] = None
    with client.messages.stream(
        model=settings.llm_model,
        max_tokens=max_tokens,
        messages=[{"role": "user", "content": prompt}],
        **_stream_options(settings),
    ) as stream:
        for event in stream:  # OpenRouter's usage.cost arrives on message_delta; the SDK drops it from the final message
            cost = reported_cost(getattr(event, "usage", None))
            stream_cost = cost if cost is not None else stream_cost
        message = stream.get_final_message()

    usage = getattr(message, "usage", None)
    input_tokens = getattr(usage, "input_tokens", 0) or 0
    output_tokens = getattr(usage, "output_tokens", 0) or 0
    final_cost = reported_cost(usage)
    stream_cost = final_cost if final_cost is not None else stream_cost
    text = "".join(block.text for block in message.content if getattr(block, "type", None) == "text")
    json_tokens = min(estimate_json_tokens(text), output_tokens)  # an estimate never above the real total
    cost_usd, cost_source = call_cost(
        message.model, input_tokens, output_tokens, stream_cost, getattr(message, "id", None), settings
    )
    metrics.model = message.model
    metrics.calls.append(CallMetrics(
        max_tokens=max_tokens,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        json_tokens=json_tokens,
        thinking_tokens=max(output_tokens - json_tokens, 0),
        stop_reason=message.stop_reason,
        duration_ms=int((time.monotonic() - started) * 1000),
        cost_usd=cost_usd,
        cost_source=cost_source,
    ))
    logger.info(
        f"Extraction model={message.model} max_tokens={max_tokens} input_tokens={input_tokens} "
        f"output_tokens={output_tokens} stop_reason={message.stop_reason} cost_usd={cost_usd} ({cost_source})"
    )
    return message, text


def run_meeting_extraction(prompt: str, client=None) -> ExtractionResult:
    """Send a rendered extraction prompt to Claude and parse the items + meeting summary.

    Streams the response (long meetings produce >10k output tokens) and raises
    ExtractionError on truncation, refusal or invalid JSON instead of returning nothing.

    Story 13.23: the output cap fits the meeting (``output_cap``); an answer cut off at that cap is
    retried once, right away, at ``EXTRACTION_MAX_TOKENS_MAX`` (inside the same job: no job attempt
    used). The metrics (duration, calls, tokens, cost) ride on the result, or on the raised exception
    (``metrics_of``) so a failed run keeps them too.
    """
    from app.config import settings

    client = client or _client()
    metrics = ExtractionMetrics(started_at=_now(), estimated_input_tokens=estimate_input_tokens(prompt))
    try:
        cap = output_cap(metrics.estimated_input_tokens, settings)
        message, text = _call(client, prompt, cap, settings, metrics)
        if message.stop_reason == "max_tokens" and cap < settings.extraction_max_tokens_max:
            logger.warning(
                f"Extraction cut off at {cap} output tokens; retrying once at {settings.extraction_max_tokens_max}"
            )
            cap = settings.extraction_max_tokens_max
            message, text = _call(client, prompt, cap, settings, metrics)
        result = _parse(message, text, cap, metrics)
    except Exception as exc:
        metrics.finished_at = _now()
        exc.extraction_metrics = metrics
        raise
    metrics.finished_at = _now()
    result.metrics = metrics
    return result


def _parse(message, text: str, cap: int, metrics: ExtractionMetrics) -> ExtractionResult:
    """Items and summary of the last call's answer, or ExtractionError (cut off, refusal, bad JSON)."""
    call = metrics.calls[-1]

    def evidence() -> Dict[str, Any]:
        """Story 13.20: kept on the failed job for operators (the model output, not the transcript)."""
        from app.services.failure_reasons import output_evidence

        return {
            **output_evidence(text, call.input_tokens, call.output_tokens, message.stop_reason),
            "max_tokens": cap,
            "model_calls": len(metrics.calls),
        }

    if message.stop_reason == "max_tokens":
        from app.services.failure_reasons import OUTPUT_CUT_OFF

        retried = " after one retry with a higher limit" if len(metrics.calls) > 1 else ""
        raise ExtractionError(
            f"Extraction output was cut off at the {cap}-token limit{retried} "
            f"(EXTRACTION_MAX_TOKENS_MAX); the meeting may be too long for one request",
            reason=OUTPUT_CUT_OFF,
            evidence=evidence(),
        )
    if message.stop_reason == "refusal":
        details = getattr(message, "stop_details", None)
        raise ExtractionError(
            f"The model declined the extraction ({getattr(details, 'category', None) or 'no category'})",
            evidence=evidence(),
        )

    try:
        data = json.loads(_strip_code_fence(text))
    except json.JSONDecodeError as e:
        raise ExtractionError(f"Model response is not valid JSON: {e.msg} at character {e.pos}", evidence=evidence()) from e
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        raise ExtractionError('Model response has no "items" list', evidence=evidence())

    items = [v for v in (_validate_item(i) for i in data["items"] if isinstance(i, dict)) if v]
    summary = data.get("meeting_summary")
    return ExtractionResult(
        items=items,
        meeting_summary=summary.strip() if isinstance(summary, str) and summary.strip() else None,
        model=message.model,
        input_tokens=metrics.input_tokens,
        output_tokens=metrics.output_tokens,
    )


def extract_meeting(
    transcript_text: str,
    meeting_title: str = "Untitled Meeting",
    meeting_date: str = "",
    meeting_type: str = "General",
    duration_minutes: int = 0,
    participants: Optional[List[Dict[str, Any]]] = None,
    client=None,
) -> ExtractionResult:
    """Extract project items and a meeting summary from a meeting transcript (Story 7.11)."""
    if not transcript_text.strip():
        from app.services.failure_reasons import EMPTY_TRANSCRIPT

        raise ExtractionError("The meeting has no transcript text to extract from", reason=EMPTY_TRANSCRIPT)
    prompt = build_extraction_prompt(
        transcript_text=transcript_text,
        meeting_title=meeting_title,
        meeting_date=meeting_date,
        meeting_type=meeting_type,
        duration_minutes=duration_minutes,
        participants=participants,
    )
    result = run_meeting_extraction(prompt, client=client)
    logger.info(f"Extracted {len(result.items)} items from: {meeting_title}")
    return result


VALID_ITEM_TYPES = {"idea", "topic", "decision", "action_item", "information"}
VALID_DISCIPLINES = {
    "architecture", "structural", "mep", "electrical", "plumbing",
    "landscape", "fire_protection", "acoustical", "sustainability",
    "civil", "client", "contractor", "tenant", "engineer", "general",
}


CONSENSUS_STATUSES = ("AGREE", "MIXED", "DISAGREE", "ABSTAIN")
# Promem revamp Phase 4f: words models use for the same four positions
_CONSENSUS_ALIASES = {
    "STRONGLY_AGREE": "AGREE",
    "AGREED": "AGREE",
    "AGREE_WITH_RESERVATIONS": "MIXED",
    "CONDITIONAL": "MIXED",
    "PARTIAL": "MIXED",
    "WITH_RESERVATIONS": "MIXED",
    "STRONGLY_DISAGREE": "DISAGREE",
    "DISSENT": "DISAGREE",
    "NEUTRAL": "ABSTAIN",
}


def normalize_consensus(raw: Any) -> Dict[str, Dict[str, Optional[str]]]:
    """Consensus as ``{discipline: {status, notes}}`` with status in ``CONSENSUS_STATUSES``.

    Accepts the plain-string form (``{"structural": "AGREE"}``) and common synonyms; unknown
    statuses are dropped rather than guessed. ``MIXED`` = "Com ressalvas" (Promem revamp Phase 4f).
    """
    if not isinstance(raw, dict):
        return {}
    result: Dict[str, Dict[str, Optional[str]]] = {}
    for discipline, value in raw.items():
        if not isinstance(discipline, str) or not discipline.strip():
            continue
        status = value.get("status") if isinstance(value, dict) else value
        if not isinstance(status, str):
            continue
        key = status.strip().upper().replace(" ", "_").replace("-", "_")
        key = _CONSENSUS_ALIASES.get(key, key)
        if key not in CONSENSUS_STATUSES:
            continue
        notes = value.get("notes") if isinstance(value, dict) else None
        result[discipline.strip().lower()] = {"status": key, "notes": notes.strip() if isinstance(notes, str) and notes.strip() else None}
    return result


def _validate_item(item: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Validate and normalize an extracted item."""
    item_type = item.get("item_type", "").lower()
    if item_type not in VALID_ITEM_TYPES:
        logger.warning(f"Invalid item_type: {item_type}")
        return None

    statement = item.get("statement", "").strip()
    if not statement:
        logger.warning("Empty statement in extracted item")
        return None

    who = item.get("who", "Unknown").strip()

    # Normalize disciplines
    raw_disciplines = item.get("affected_disciplines", [])
    disciplines = [
        d.lower().strip()
        for d in raw_disciplines
        if d.lower().strip() in VALID_DISCIPLINES
    ]
    if not disciplines:
        disciplines = ["general"]

    validated = {
        "item_type": item_type,
        "statement": statement,
        "who": who,
        "timestamp": item.get("timestamp", ""),
        "affected_disciplines": disciplines,
        "confidence": min(max(float(item.get("confidence", 0.5)), 0.0), 1.0),
        "title": (item.get("title") or "").strip()[:255] or None,
        "source_excerpt": (item.get("source_excerpt") or "").strip() or None,
    }

    # Type-specific fields
    if item_type == "decision":
        validated["why"] = item.get("why", "")
        validated["causation"] = item.get("causation")
        validated["consensus"] = normalize_consensus(item.get("consensus"))
        validated["impacts"] = item.get("impacts")

    elif item_type == "action_item":
        validated["owner"] = item.get("owner", who)
        validated["due_date"] = item.get("due_date")
        validated["is_done"] = False

    elif item_type == "topic":
        validated["discussion_points"] = item.get("discussion_points")

    elif item_type == "idea":
        validated["related_topic"] = item.get("related_topic")

    elif item_type == "information":
        validated["reference_source"] = item.get("reference_source")

    return validated
