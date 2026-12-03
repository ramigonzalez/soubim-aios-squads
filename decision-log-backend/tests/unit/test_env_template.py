"""The env template (.env.development.example) stays in sync with Settings and loads as copied."""

import re
from pathlib import Path

from app.config import Settings

TEMPLATE = Path(__file__).resolve().parents[2] / ".env.development.example"
# JSON settings documented as a comment in the template, with their defaults in app/config.py
COMMENT_ONLY = {"MODEL_PRICING"}


def _template_keys() -> set:
    return set(re.findall(r"^([A-Z0-9_]+)=", TEMPLATE.read_text(), re.M))


def _setting_names() -> set:
    return {name.upper() for name in Settings.model_fields}


def test_template_lists_every_setting():
    assert sorted(_setting_names() - COMMENT_ONLY - _template_keys()) == []


def test_template_has_no_unknown_keys():
    # Settings rejects unknown keys in the env file, so an extra key would stop the app from starting
    assert sorted(_template_keys() - _setting_names()) == []


def test_template_loads_as_copied(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "test-key")  # the template's provider needs a key
    settings = Settings(_env_file=str(TEMPLATE))
    assert settings.llm_provider == "openrouter"
    assert settings.worker_poll_seconds == 2.0
    assert settings.max_document_size_mb == 10
