"""OpenRouter credit left, for the platform admin page (Story 13.20).

OpenRouter reserves a request's maximum cost up front, so an account near zero fails every long
extraction with 402. The operator sees the credit left and a warning below
``settings.llm_credit_warning_usd`` (US$ 5).

Two OpenRouter endpoints (docs: openrouter.ai/docs/api/api-reference/credits, .../limits):
- ``GET /api/v1/credits`` → ``data.total_credits`` / ``data.total_usage`` for the whole account.
  It needs a **management key** (``OPENROUTER_MANAGEMENT_KEY``).
- ``GET /api/v1/key`` → the API key's own ``limit_remaining`` (``null`` when the key has no limit).
  Works with the regular ``OPENROUTER_API_KEY``; used when no management key is set.

Keys only go in the Authorization header: they are never logged or returned.
"""

import logging
from typing import Any, Dict, Optional

import httpx

from app.services.llm_client import DEFAULT_OPENROUTER_BASE_URL, OPENROUTER

logger = logging.getLogger(__name__)

TIMEOUT_SECONDS = 10.0


def _settings(settings=None):
    if settings is not None:
        return settings
    from app.config import settings as app_settings

    return app_settings


def _get(http: httpx.Client, url: str, key: str) -> Dict[str, Any]:
    response = http.get(url, headers={"Authorization": f"Bearer {key}"}, timeout=TIMEOUT_SECONDS)
    response.raise_for_status()
    data = response.json().get("data")
    if not isinstance(data, dict):
        raise ValueError("unexpected response")
    return data


def _number(value) -> Optional[float]:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def credit_status(settings=None, http: Optional[httpx.Client] = None) -> Dict[str, Any]:
    """``{provider, available, scope, remaining_usd, warning_below_usd, low, reason}``.

    ``available`` is False with a ``reason`` (``not_openrouter``, ``no_limit``, ``unauthorized``,
    ``unreachable``) when the number cannot be shown.
    """
    s = _settings(settings)
    threshold = float(s.llm_credit_warning_usd)
    result: Dict[str, Any] = {
        "provider": s.llm_provider,
        "available": False,
        "scope": None,
        "remaining_usd": None,
        "warning_below_usd": threshold,
        "low": False,
        "reason": None,
    }
    if s.llm_provider != OPENROUTER:
        return {**result, "reason": "not_openrouter"}

    base = (s.openrouter_base_url or DEFAULT_OPENROUTER_BASE_URL).rstrip("/") + "/v1"
    management_key = (s.openrouter_management_key or "").strip()
    client = http or httpx.Client()
    try:
        if management_key:
            data = _get(client, f"{base}/credits", management_key)
            total, used = _number(data.get("total_credits")), _number(data.get("total_usage"))
            remaining = None if total is None or used is None else total - used
            scope = "account"
        else:
            data = _get(client, f"{base}/key", (s.openrouter_api_key or "").strip())
            remaining = _number(data.get("limit_remaining"))
            scope = "key"
    except httpx.HTTPStatusError as e:
        code = e.response.status_code
        logger.warning(f"OpenRouter credit check failed: HTTP {code}")
        return {**result, "reason": "unauthorized" if code in (401, 403) else "unreachable"}
    except (httpx.HTTPError, ValueError) as e:
        logger.warning(f"OpenRouter credit check failed: {e.__class__.__name__}")
        return {**result, "reason": "unreachable"}
    finally:
        if http is None:
            client.close()

    if remaining is None:
        return {**result, "scope": scope, "reason": "no_limit"}
    return {
        **result,
        "available": True,
        "scope": scope,
        "remaining_usd": round(remaining, 2),
        "low": remaining < threshold,
    }
