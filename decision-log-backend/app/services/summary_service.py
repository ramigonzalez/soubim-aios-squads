"""AI summary generation service for ingested sources.

Uses Claude (via the configured LLM provider, Story 13.17) to generate one-line summaries from source content.
Runs as a background task — creates its own DB session.
"""

import logging

from app.config import settings
from app.database.models import Source
from app.database.session import SessionLocal
from app.services.llm_client import get_llm_client
from app.services.llm_client import request_extras, response_text

logger = logging.getLogger(__name__)


def generate_ai_summary(source_id: str) -> None:
    """Generate a one-line AI summary for a source record.

    Opens its own DB session since this runs as a FastAPI BackgroundTask
    (the request session is already closed by the time this executes).

    Args:
        source_id: UUID string of the source to summarize.
    """
    db = SessionLocal()
    try:
        source = db.query(Source).filter(Source.id == source_id).first()
        if not source or not source.raw_content:
            logger.warning(f"Source {source_id} not found or has no raw_content")
            return

        # Use first 2000 chars for summary
        text_preview = source.raw_content[:2000]
        prompt = f"Summarize this meeting transcript in ONE sentence (max 100 words):\n\n{text_preview}"

        client = get_llm_client()
        response = client.messages.create(
            model=settings.llm_model,
            **request_extras(),  # Story 13.20: OpenRouter provider preferences
            max_tokens=150,
            messages=[{"role": "user", "content": prompt}],
        )

        source.ai_summary = response_text(response).strip()
        db.commit()
        logger.info(f"AI summary generated for source {source_id}")

    except Exception as e:
        logger.error(f"Error generating AI summary for source {source_id}: {e}")
        db.rollback()
    finally:
        db.close()
