"""Application configuration using Pydantic Settings."""

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings
from typing import Optional, List, Dict

from app.services.llm_client import DEFAULT_OPENROUTER_BASE_URL, PROVIDER_SORTS, check_provider_key


class Settings(BaseSettings):
    """Application settings loaded from environment variables."""

    # Database
    database_url: str

    # JWT Configuration
    jwt_secret_key: str
    jwt_algorithm: str = "HS256"
    jwt_expiration_minutes: int = 10080  # 7 days

    # LLM provider (Story 13.17): "anthropic" (Claude API, ANTHROPIC_API_KEY) or "openrouter"
    # (OpenRouter's Anthropic-compatible endpoint, OPENROUTER_API_KEY). Only the chosen provider's key is required.
    llm_provider: str = "anthropic"
    anthropic_api_key: Optional[str] = None
    openrouter_api_key: Optional[str] = None
    openrouter_base_url: str = DEFAULT_OPENROUTER_BASE_URL
    # Story 13.20: OpenRouter provider preference — "price" tries the cheapest endpoint of the model
    # first (Opus 5.5 is 2x on the Anthropic endpoint); "throughput" / "latency", or empty for
    # OpenRouter's default load balancing.
    openrouter_provider_sort: str = "price"
    # Story 13.20: OpenRouter management key, only to read the account's credit left (GET /credits
    # needs a management key). Without it the platform page shows the API key's own limit, if any.
    openrouter_management_key: Optional[str] = None
    llm_credit_warning_usd: float = 5.0  # platform page warns below this
    # Local only, never on Railway: a separate OpenRouter key for eval scripts, so eval spend shows
    # apart from production. The app never uses it.
    openrouter_eval_api_key: Optional[str] = None
    # Story 7.11: one model setting for every Claude call (extraction, summaries, email, documents).
    # With LLM_PROVIDER=openrouter use the OpenRouter id, e.g. anthropic/claude-opus-5.5 (13.17).
    llm_model: str = "claude-opus-5-5"
    # Story 13.23: output cap per meeting = clamp(BASE + FACTOR x estimated input tokens, MIN, MAX)
    # (replaces the fixed EXTRACTION_MAX_TOKENS). Output = thinking + JSON; at effort medium it was
    # 0.37-0.47 x input in the 2026-12-03 calibration eval, and a fixed 24k cut a 51k-token meeting off.
    # A cut-off answer is retried once at MAX; MAX also stops a runaway answer (64k once cost US$ 1.52).
    extraction_max_tokens_base: int = Field(default=8000, ge=0)
    extraction_max_tokens_factor: float = Field(default=0.55, ge=0)
    extraction_max_tokens_min: int = Field(default=24000, ge=1)
    extraction_max_tokens_max: int = Field(default=48000, ge=1)
    extraction_effort: str = "medium"
    # Promem revamp G2: small model for the ingestion preview ("O que deve entrar no projeto")
    # made when a source arrives; the full extraction still runs after approval.
    llm_preview_model: str = "claude-haiku-5-5"
    candidate_preview_enabled: bool = True
    # Promem revamp G5: approving waits this long before extraction starts, so "Desfazer" can cancel it
    ingestion_undo_seconds: int = 8
    # Story 13.6: list prices in USD per million tokens (Claude API docs, 2026-10); estimate only —
    # ignores cache and batch discounts. Override with MODEL_PRICING (JSON) when prices change.
    model_pricing: Dict[str, Dict[str, float]] = {
        "claude-opus-5-5": {"input": 4.00, "output": 20.00},
        "claude-sonnet-5-5": {"input": 2.00, "output": 10.00},
    }

    # Tactiq Webhook
    tactiq_webhook_secret: str

    # Sentry
    sentry_dsn: Optional[str] = None

    # Environment
    environment: str = "development"
    debug: bool = True
    demo_mode: bool = False  # SECURITY: Set to False in production! (enables test data seeding)

    # CORS
    cors_origins: List[str] = ["http://localhost:5173", "http://localhost:3000"]

    # --- Gmail API (Story 7.4) ---
    gmail_credentials_json: Optional[str] = None
    gmail_poll_interval_minutes: int = 15
    gmail_label_filter: str = "INBOX"
    gmail_max_results_per_poll: int = 20

    def is_gmail_configured(self) -> bool:
        """Return True if Gmail API credentials are provided."""
        return self.gmail_credentials_json is not None

    # --- Google Drive API (Story 10.3) ---
    google_drive_enabled: bool = False
    google_drive_service_account_key: Optional[str] = None
    drive_poll_interval_minutes: int = 60

    def is_drive_configured(self) -> bool:
        """Return True if Google Drive monitoring is enabled and configured."""
        return self.google_drive_enabled and self.google_drive_service_account_key is not None

    # --- Source Curation (Story 7.7) ---
    curation_sync_enabled: bool = False
    curation_sync_interval_hours: int = 24

    # --- Recording storage, S3-compatible (Story 13.1) ---
    # Storage is "enabled" only when endpoint, credentials and bucket are all set.
    # SeaweedFS in dev, Cloudflare R2 / Backblaze B2 in production (same code).
    s3_endpoint: Optional[str] = None
    s3_region: str = "us-east-1"
    s3_access_key_id: Optional[str] = None
    s3_secret_access_key: Optional[str] = None
    s3_bucket: Optional[str] = None
    recording_max_bytes: int = 2 * 1024**3  # 2 GB per recording

    def is_storage_configured(self) -> bool:
        """Return True if S3-compatible storage is fully configured."""
        return all([self.s3_endpoint, self.s3_access_key_id, self.s3_secret_access_key, self.s3_bucket])

    # --- Fathom OAuth (Story 13.3) ---
    # The integration is enabled only when the OAuth app credentials, the redirect URI and a
    # valid Fernet key (encrypts stored tokens) are all set.
    fathom_client_id: Optional[str] = None
    fathom_client_secret: Optional[str] = None
    fathom_redirect_uri: Optional[str] = None  # must equal the URL registered in the Fathom app
    token_encryption_key: Optional[str] = None  # Fernet key: Fernet.generate_key()
    # --- Sign in with Google (Story 12.8) ---
    # OpenID Connect (authorization code + PKCE). Enabled only when all three are set; otherwise
    # GET /api/auth/providers reports google: false and the frontend hides the button.
    google_client_id: Optional[str] = None
    google_client_secret: Optional[str] = None
    google_redirect_uri: Optional[str] = None  # {API}/api/auth/google/callback, registered in the OAuth client
    invitation_expire_days: int = 7  # Story 12.5: how long an invitation link works
    frontend_url: str = "http://localhost:5173"  # where the OAuth callback sends the browser back

    # --- Background worker (Story 13.21) ---
    # Jobs run at the same time in one worker process (`python -m app.worker`), so an import never
    # waits behind a long extraction. Each needs a database connection; keep it small.
    worker_concurrency: int = Field(default=2, ge=1, le=16)
    worker_poll_seconds: float = 2.0  # how long an idle lane waits before checking the queue again
    max_document_size_mb: int = 10  # document upload limit

    # --- Rate limiting (Story 13.11) ---
    rate_limit_enabled: bool = True
    # Empty = in-memory (per instance). Set e.g. redis://... so limits are shared across instances.
    rate_limit_storage_uri: Optional[str] = None
    # Trust X-Forwarded-For only behind a proxy you control (Railway); take the entry N hops from the right.
    trusted_proxy: bool = False
    trusted_proxy_hops: int = 1
    rate_limit_login_ip: str = "30/minute"
    rate_limit_login_email_minute: str = "5/minute"
    rate_limit_login_email_hour: str = "20/hour"
    rate_limit_invitation: str = "10/minute"
    rate_limit_oauth_callback: str = "20/minute"
    rate_limit_webhook: str = "120/minute"
    rate_limit_public_link: str = "60/minute"
    rate_limit_leads: str = "5/minute"  # Promem revamp Phase 5: landing contact form, per IP
    rate_limit_default: str = "600/minute"

    @field_validator("llm_provider", mode="before")
    @classmethod
    def _normalize_llm_provider(cls, value):
        return value.strip().lower() if isinstance(value, str) else value

    @field_validator("openrouter_provider_sort", mode="before")
    @classmethod
    def _check_provider_sort(cls, value):
        value = (value or "").strip().lower() if isinstance(value, str) or value is None else value
        if value and value not in PROVIDER_SORTS:
            raise ValueError(f"OPENROUTER_PROVIDER_SORT must be one of {', '.join(PROVIDER_SORTS)} or empty")
        return value

    @model_validator(mode="after")
    def _check_extraction_cap(self):
        if self.extraction_max_tokens_min > self.extraction_max_tokens_max:
            raise ValueError("EXTRACTION_MAX_TOKENS_MIN must not be above EXTRACTION_MAX_TOKENS_MAX")
        return self

    @model_validator(mode="after")
    def _require_llm_provider_key(self):
        # Story 13.17: fail at startup (API and worker) when the chosen provider has no key.
        check_provider_key(self.llm_provider, self.anthropic_api_key, self.openrouter_api_key)
        return self

    class Config:
        # Load from .env.development first (for development), then fall back to .env
        env_file = ".env.development"
        case_sensitive = False
        # Startup errors (e.g. missing LLM key, 13.17) go to logs: never echo setting values (secrets).
        hide_input_in_errors = True


# Try to load settings, falling back to .env if .env.development doesn't exist
import os
if not os.path.exists(".env.development"):
    Settings.model_config = {"env_file": ".env"}

settings = Settings()
