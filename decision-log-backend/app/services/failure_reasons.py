"""Why a background job failed, as a closed set of reason codes (Stories 13.19, 13.20).

``classify`` maps an exception to a reason code and decides whether retrying can help. The code is
stored on the source (``sources.failure_reason``). Customers only ever see a message picked by who
can fix the failure (``customer_code``); the real code and the raw error are for platform operators.

Retry rule (13.20): provider answers that retrying will not change fail at once — 402 / billing
(credits), 401 / 403 (key), other 4xx, a cut-off output, an empty transcript. Only 429, 5xx and
network errors retry. Exceptions that do not come from the provider keep the worker's previous
rule: bad-input errors (``PermanentJobError``, ``ExtractionError``, ``KeyError``, ``ValueError``)
are permanent, anything else (database blip, storage hiccup) retries.
"""

import logging
from dataclasses import dataclass
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)

EMPTY_TRANSCRIPT = "empty_transcript"
OUTPUT_CUT_OFF = "output_cut_off"
FATHOM_DISCONNECTED = "fathom_disconnected"
AI_CREDITS_EXHAUSTED = "ai_credits_exhausted"
AI_UNAUTHORIZED = "ai_unauthorized"
AI_UNAVAILABLE = "ai_unavailable"
OTHER = "other"

REASONS = (EMPTY_TRANSCRIPT, OUTPUT_CUT_OFF, FATHOM_DISCONNECTED, AI_CREDITS_EXHAUSTED, AI_UNAUTHORIZED, AI_UNAVAILABLE, OTHER)
# The customer can fix these, so they see what happened; every other code is the platform's problem
CUSTOMER_FIXABLE = (EMPTY_TRANSCRIPT, OUTPUT_CUT_OFF, FATHOM_DISCONNECTED)
GENERIC = "generic"
# Raise an operator alert when a source finally fails for one of these
OPERATOR_ALERT = (AI_CREDITS_EXHAUSTED, AI_UNAUTHORIZED)

EVIDENCE_BYTES = 4096


@dataclass(frozen=True)
class Failure:
    reason: str
    permanent: bool


def customer_code(reason: Optional[str]) -> Optional[str]:
    """The message key a customer sees for a stored reason: the reason itself when they can fix it,
    ``generic`` otherwise (including unknown codes). None when there is no failure."""
    if not reason:
        return None
    return reason if reason in CUSTOMER_FIXABLE else GENERIC


def _provider_status(exc: BaseException) -> Optional[int]:
    """HTTP status of an error answered by the LLM provider (Anthropic SDK, both providers); None for
    anything else — other integrations (Fathom, storage) keep their own retry rules."""
    import anthropic

    if isinstance(exc, anthropic.APIStatusError) and isinstance(exc.status_code, int):
        return exc.status_code
    return None


def _error_type(exc: BaseException) -> Optional[str]:
    """``error.type`` of an Anthropic-format error body (e.g. ``billing_error``)."""
    body = getattr(exc, "body", None)
    if isinstance(body, dict):
        error = body.get("error") if isinstance(body.get("error"), dict) else body
        kind = error.get("type")
        return kind if isinstance(kind, str) else None
    return None


def _is_network_error(exc: BaseException) -> bool:
    import anthropic
    import httpx

    return isinstance(exc, (anthropic.APIConnectionError, httpx.TransportError, ConnectionError, TimeoutError))


def classify(exc: BaseException) -> Failure:
    """Reason code and retry behaviour for an exception raised by a job handler."""
    from app.integrations.fathom import FathomReconnectRequired
    from app.services import jobs
    from app.services.extraction_v2 import ExtractionError

    reason = getattr(exc, "reason", None)
    if isinstance(exc, ExtractionError):
        return Failure(reason if reason in REASONS else OTHER, True)
    if isinstance(exc, FathomReconnectRequired):
        return Failure(FATHOM_DISCONNECTED, True)

    status = _provider_status(exc)
    if status is not None:
        if status == 402 or _error_type(exc) == "billing_error":
            return Failure(AI_CREDITS_EXHAUSTED, True)
        if status in (401, 403):
            return Failure(AI_UNAUTHORIZED, True)
        if status == 429 or status >= 500:
            return Failure(AI_UNAVAILABLE, False)
        return Failure(OTHER, True)  # any other 4xx: the same request fails the same way
    if _is_network_error(exc):
        return Failure(AI_UNAVAILABLE, False)
    if isinstance(exc, (jobs.PermanentJobError, KeyError, ValueError)):
        return Failure(OTHER, True)
    return Failure(OTHER, False)


def output_evidence(text: Optional[str], input_tokens: int = 0, output_tokens: int = 0, stop_reason: Optional[str] = None) -> Dict[str, Any]:
    """What the model answered, for an operator to diagnose a failed extraction: token usage and the
    first and last 4 KB of the output. The output is the model's JSON, never the transcript."""
    data = (text or "").encode("utf-8")
    head = data[:EVIDENCE_BYTES].decode("utf-8", "ignore")
    tail = data[-EVIDENCE_BYTES:].decode("utf-8", "ignore") if len(data) > EVIDENCE_BYTES else ""
    return {
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "stop_reason": stop_reason,
        "output_bytes": len(data),
        "output_head": head,
        "output_tail": tail,
    }


def alert_operator(source_id, reason: str) -> None:
    """Operator alert for a platform problem (13.19): an error log line for the logs/Sentry, and the
    failure is listed on the platform admin page. E-mail waits for 12.14 (13.20 decision)."""
    if reason in OPERATOR_ALERT:
        logger.error(f"OPERATOR ALERT: source {source_id} failed with {reason}; check the LLM key and credits")
