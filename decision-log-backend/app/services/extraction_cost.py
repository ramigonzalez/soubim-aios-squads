"""What a model call cost, in US$ (Story 13.23).

Real cost when the provider returns it, else the ``MODEL_PRICING`` estimate (13.6). The source is
kept with the number: ``actual`` or ``estimated``.

OpenRouter (docs checked 2026-12-03):
- openrouter.ai/docs/api/api-reference/anthropic-messages/create-a-message: the Messages endpoint's
  ``usage`` carries ``cost`` (number or null), the total charged to the account (credits = US$).
  Usage accounting is always on (``usage: {include: true}`` is deprecated and has no effect).
  In a stream the usage comes with the ``message_delta`` event; the Anthropic SDK drops unknown usage
  fields when it builds the final message, so the caller reads it from the stream events.
- ``GET /api/v1/generation?id=gen-…`` returns ``data.total_cost`` (US$) for a generation id. Used when
  the response carried no cost and its id is a generation id.
The Claude API returns token counts only, so its calls are always estimated.

The API key only goes in the Authorization header: it is never logged or returned.
"""

import logging
import re
from typing import Any, Optional, Tuple

import httpx

from app.services.llm_client import DEFAULT_OPENROUTER_BASE_URL, OPENROUTER, lookup_pricing

logger = logging.getLogger(__name__)

ACTUAL = "actual"
ESTIMATED = "estimated"
GENERATION_ID = re.compile(r"^gen-[0-9A-Za-z-]{1,124}$")
TIMEOUT_SECONDS = 10.0


def _number(value: Any) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        return None
    return float(value)


def reported_cost(usage: Any) -> Optional[float]:
    """``usage.cost`` when the provider put one there (OpenRouter), else None."""
    if usage is None:
        return None
    value = usage.get("cost") if isinstance(usage, dict) else getattr(usage, "cost", None)
    return _number(value)


def estimate_cost(model: Optional[str], input_tokens: Optional[int], output_tokens: Optional[int], pricing=None) -> Optional[float]:
    """List-price estimate (13.6): input × input price + output × output price; None when unknown."""
    if not model or input_tokens is None or output_tokens is None:
        return None
    if pricing is None:
        from app.config import settings

        pricing = settings.model_pricing
    prices = lookup_pricing(model, pricing)
    if not prices:
        return None
    return round(input_tokens / 1_000_000 * prices["input"] + output_tokens / 1_000_000 * prices["output"], 5)


def generation_cost(generation_id: Optional[str], settings, http: Optional[httpx.Client] = None) -> Optional[float]:
    """``total_cost`` of an OpenRouter generation, or None (not OpenRouter, no id, any error)."""
    if settings.llm_provider != OPENROUTER or not generation_id or not GENERATION_ID.match(generation_id):
        return None
    key = (settings.openrouter_api_key or "").strip()
    if not key:
        return None
    base = (settings.openrouter_base_url or DEFAULT_OPENROUTER_BASE_URL).rstrip("/") + "/v1"
    client = http or httpx.Client()
    try:
        response = client.get(
            f"{base}/generation", params={"id": generation_id},
            headers={"Authorization": f"Bearer {key}"}, timeout=TIMEOUT_SECONDS,
        )
        response.raise_for_status()
        data = response.json().get("data")
        return _number(data.get("total_cost")) if isinstance(data, dict) else None
    except httpx.HTTPStatusError as e:
        logger.warning(f"OpenRouter generation cost lookup failed: HTTP {e.response.status_code}")
    except (httpx.HTTPError, ValueError) as e:
        logger.warning(f"OpenRouter generation cost lookup failed: {e.__class__.__name__}")
    finally:
        if http is None:
            client.close()
    return None


def call_cost(
    model: Optional[str], input_tokens: int, output_tokens: int, stream_cost: Optional[float],
    generation_id: Optional[str], settings, http: Optional[httpx.Client] = None,
) -> Tuple[Optional[float], Optional[str]]:
    """``(cost_usd, source)`` of one call: the cost the response reported, else the generation lookup,
    else the estimate. ``(None, None)`` when the model has no ``MODEL_PRICING`` entry."""
    if stream_cost is not None:
        return round(stream_cost, 6), ACTUAL
    looked_up = generation_cost(generation_id, settings, http)
    if looked_up is not None:
        return round(looked_up, 6), ACTUAL
    estimate = estimate_cost(model, input_tokens, output_tokens, settings.model_pricing)
    return (estimate, ESTIMATED) if estimate is not None else (None, None)
