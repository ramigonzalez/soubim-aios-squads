"""Ingestion pipeline — processes approved sources into project items.

Story 7.1: Base pipeline for meeting transcripts.
Story 10.1: Added email source handling via EmailExtractor.
Story 10.2: Added document source handling via DocumentExtractor.
"""

import logging
from typing import Optional

from app.database.models import ProjectItem, ProjectParticipant, Source
from app.database.session import SessionLocal

logger = logging.getLogger(__name__)


def process_approved_source(
    source_id: str, raise_errors: bool = False, re_extract: bool = False, created_by: Optional[str] = None
) -> None:
    """Process an approved source and extract project items.

    Dispatches to the appropriate extractor based on source_type:
    - 'email' -> EmailExtractor
    - 'document' -> DocumentExtractor
    - 'meeting' / 'manual_input' -> extraction_v2.extract_meeting (Story 7.11)

    Args:
        source_id: UUID string of the Source record to process.
        raise_errors: re-raise failures instead of marking the source failed — the worker
            (Story 13.2) decides between retrying and failing the source.
    """
    db = SessionLocal()
    try:
        source = db.query(Source).filter(Source.id == source_id).first()
        if not source:
            return
        if source.ingestion_status != "approved" and not (re_extract and source.ingestion_status == "processed"):
            return
        # Story 7.9: Defense-in-depth — included must be True before processing
        if not source.included:
            logger.warning(f"Source {source_id} is approved but included=False, skipping")
            return

        participants = (
            db.query(ProjectParticipant)
            .filter_by(project_id=source.project_id)
            .all()
        )

        # Story 10.1: Email source handling
        if source.source_type == "email":
            from app.services.email_extractor import EmailExtractor

            extractor = EmailExtractor(db)
            extracted_items = extractor.extract(source, list(participants))

        # Story 10.2: Document source handling
        elif source.source_type == "document":
            from app.services.document_extractor import DocumentExtractor

            participant_dicts = [
                {
                    "name": p.name,
                    "email": p.email,
                    "discipline": p.discipline or "general",
                    "role": p.role or "",
                }
                for p in participants
            ]
            extractor = DocumentExtractor(db)
            extracted_items = extractor.extract(source, participant_dicts)

        else:
            # Meetings and manual input (Story 7.11): full meeting context, items keep every
            # extracted field (same mapping as the import script, Story 7.10), meeting summary stored
            from app.services.extraction_v2 import extract_meeting
            from app.services.extraction_runs import create_run
            from app.services.item_import import build_project_item

            result = extract_meeting(
                transcript_text=source.raw_content or "",
                meeting_title=source.title or "Untitled Meeting",
                meeting_date=source.occurred_at.date().isoformat() if source.occurred_at else "",
                meeting_type=source.meeting_type or "General",
                duration_minutes=source.duration_minutes or 0,
                participants=[
                    {"name": p.name, "discipline": p.discipline or "general", "role": p.role or ""}
                    for p in participants
                ],
            )
            run = create_run(
                db,
                source,
                result.items,
                model=result.model,
                meeting_summary=result.meeting_summary,
                input_tokens=result.input_tokens,
                output_tokens=result.output_tokens,
                created_by=created_by,
                metrics=result.metrics,  # Story 13.23
            )
            for item_data in result.items:
                db.add(build_project_item(source, item_data, run.id))
            extracted_items = []  # already stored

        # Store items from the email / document extractors
        for item_data in extracted_items:
            if isinstance(item_data, dict):
                item = ProjectItem(
                    project_id=source.project_id,
                    source_id=source.id,
                    source_type=source.source_type,
                    review_status="pending",  # Story 12.6
                    item_type=item_data.get("item_type", "information"),
                    statement=item_data.get("statement", ""),
                    decision_statement=item_data.get("statement", ""),
                    who=item_data.get("who", source.email_from or "Unknown"),
                    timestamp=str(source.occurred_at or ""),
                    discipline=",".join(
                        item_data.get("affected_disciplines", [])
                    )
                    or "general",
                    affected_disciplines=item_data.get(
                        "affected_disciplines", []
                    ),
                    owner=item_data.get("owner"),
                    why=item_data.get("context", "Extracted from source"),
                    consensus={},
                    confidence=item_data.get("confidence"),
                )
                db.add(item)

        source.ingestion_status = "processed"
        db.commit()
    except Exception as e:
        logger.error(f"Error processing source {source_id}: {e}")
        db.rollback()
        _record_failed_run(db, source_id, e, created_by)
        if raise_errors:
            raise
        # Story 7.9: Set failed status so UI can show error + retry
        try:
            source = db.query(Source).filter(Source.id == source_id).first()
            if source:
                source.ingestion_status = "failed"
                source.extraction_error = (str(e) or e.__class__.__name__)[:2000]
                from app.services.failure_reasons import classify

                source.failure_reason = classify(e).reason  # Story 13.19
                db.commit()
        except Exception as status_err:
            logger.error(f"Failed to set failed status for source {source_id}: {status_err}")
            db.rollback()
    finally:
        db.close()


def _record_failed_run(db, source_id: str, exc: Exception, created_by: Optional[str]) -> None:
    """Story 13.23: an extraction that failed after the model answered is kept as a failed run with
    its duration, calls, tokens and cost (they were billed). Failures before any answer (empty
    transcript, 402, network) record nothing. Never hides the original error."""
    from app.services.extraction_runs import record_failed_run
    from app.services.extraction_v2 import metrics_of
    from app.services.failure_reasons import classify

    metrics = metrics_of(exc)
    if metrics is None or not metrics.calls:
        return
    try:
        source = db.query(Source).filter(Source.id == source_id).first()
        if source is None:
            return
        record_failed_run(db, source, metrics, classify(exc).reason, created_by=created_by)
        db.commit()
    except Exception as record_err:  # noqa: BLE001 — the extraction error matters more
        logger.error(f"Could not record the failed extraction run of source {source_id}: {record_err}")
        db.rollback()
