"""Stories 13.19 / 13.20: exception → reason code, retry or not, and what the customer sees."""

import logging

import anthropic
import httpx
import pytest

from app.integrations.fathom import FathomAPIError, FathomReconnectRequired
from app.services import failure_reasons as fr
from app.services.extraction_v2 import ExtractionError
from app.services.jobs import PermanentJobError

REQUEST = httpx.Request("POST", "https://openrouter.ai/api/v1/messages")


def api_error(status: int, body=None) -> anthropic.APIStatusError:
    return anthropic.APIStatusError(f"Error code: {status}", response=httpx.Response(status, request=REQUEST), body=body)


class TestClassify:
    @pytest.mark.parametrize("exc, reason", [
        (api_error(402), fr.AI_CREDITS_EXHAUSTED),
        (api_error(400, {"type": "error", "error": {"type": "billing_error", "message": "credit balance too low"}}), fr.AI_CREDITS_EXHAUSTED),
        (api_error(401), fr.AI_UNAUTHORIZED),
        (api_error(403), fr.AI_UNAUTHORIZED),
        (api_error(400), fr.OTHER),
        (api_error(404), fr.OTHER),
        (ExtractionError("cut off", reason=fr.OUTPUT_CUT_OFF), fr.OUTPUT_CUT_OFF),
        (ExtractionError("no transcript", reason=fr.EMPTY_TRANSCRIPT), fr.EMPTY_TRANSCRIPT),
        (ExtractionError("Model response is not valid JSON"), fr.OTHER),
        (ExtractionError("x", reason="made_up_code"), fr.OTHER),
        (FathomReconnectRequired("grant revoked"), fr.FATHOM_DISCONNECTED),
        (PermanentJobError("Unknown job type"), fr.OTHER),
        (KeyError("source_id"), fr.OTHER),
        (ValueError("bad"), fr.OTHER),
    ])
    def test_permanent_failures_are_not_retried(self, exc, reason):
        assert fr.classify(exc) == fr.Failure(reason, permanent=True)

    @pytest.mark.parametrize("exc", [
        api_error(429),
        api_error(500),
        api_error(503),
        api_error(529),
        anthropic.APIConnectionError(request=REQUEST),
        anthropic.APITimeoutError(request=REQUEST),
        httpx.ConnectError("connection refused"),
    ])
    def test_rate_limit_server_and_network_errors_retry(self, exc):
        assert fr.classify(exc) == fr.Failure(fr.AI_UNAVAILABLE, permanent=False)

    def test_other_integrations_keep_their_own_retry_rule(self):
        # an HTTP status from Fathom is not an AI-provider answer: still retried as before 13.20
        assert fr.classify(FathomAPIError(401, action="download")) == fr.Failure(fr.OTHER, permanent=False)
        assert fr.classify(RuntimeError("database briefly unavailable")) == fr.Failure(fr.OTHER, permanent=False)


class TestCustomerMessage:
    @pytest.mark.parametrize("reason, code", [
        (fr.EMPTY_TRANSCRIPT, "empty_transcript"),
        (fr.OUTPUT_CUT_OFF, "output_cut_off"),
        (fr.FATHOM_DISCONNECTED, "fathom_disconnected"),
        (fr.AI_CREDITS_EXHAUSTED, "generic"),
        (fr.AI_UNAUTHORIZED, "generic"),
        (fr.AI_UNAVAILABLE, "generic"),
        (fr.OTHER, "generic"),
        ("something_new", "generic"),  # unknown code → generic message
    ])
    def test_platform_problems_become_the_generic_message(self, reason, code):
        assert fr.customer_code(reason) == code

    def test_no_failure_no_message(self):
        assert fr.customer_code(None) is None


class TestEvidence:
    def test_head_and_tail_of_a_long_output(self):
        text = "H" * 5000 + "M" * 3000 + "T" * 5000
        evidence = fr.output_evidence(text, input_tokens=60784, output_tokens=24000, stop_reason="max_tokens")
        assert evidence["output_head"] == "H" * 4096
        assert evidence["output_tail"] == "T" * 4096
        assert (evidence["input_tokens"], evidence["output_tokens"], evidence["stop_reason"]) == (60784, 24000, "max_tokens")
        assert evidence["output_bytes"] == 13000

    def test_short_output_has_no_separate_tail(self):
        evidence = fr.output_evidence('{"items": [')
        assert evidence["output_head"] == '{"items": [' and evidence["output_tail"] == ""

    def test_multibyte_text_is_cut_safely(self):
        evidence = fr.output_evidence("ç" * 5000)
        assert set(evidence["output_head"]) == {"ç"} and set(evidence["output_tail"]) == {"ç"}


class TestOperatorAlert:
    def test_alert_for_credits_and_key_only(self, caplog):
        with caplog.at_level(logging.ERROR, logger="app.services.failure_reasons"):
            fr.alert_operator("src-1", fr.AI_CREDITS_EXHAUSTED)
            fr.alert_operator("src-2", fr.AI_UNAUTHORIZED)
            fr.alert_operator("src-3", fr.OUTPUT_CUT_OFF)
        alerts = [r.getMessage() for r in caplog.records if "OPERATOR ALERT" in r.getMessage()]
        assert len(alerts) == 2 and "ai_credits_exhausted" in alerts[0] and "ai_unauthorized" in alerts[1]
