"""Extraction versions (Story 13.7).

Every extraction of a meeting is stored as an ``ExtractionRun``; its items carry the run's
id. One run per source is active and only its items are listed. Items without a run
(manual items, email/document items) are always listed.

Story 13.23: a run also keeps its metrics (duration, model calls, tokens, cost and its source), and an
extraction that failed after the model answered is kept as a ``failed`` run (never active, no items),
so what it cost stays visible.
"""

import hashlib
from typing import Any, Dict, List, Optional, Tuple

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.database.models import ExtractionRun, ProjectItem, Source
from app.services.prompt_loader import PROMPTS_DIR


def active_items_filter():
    """SQL condition on ``ProjectItem``: not from a run, or from its source's active run.

    Add it to every query that lists or counts items.
    """
    return or_(
        ProjectItem.extraction_run_id.is_(None),
        ProjectItem.extraction_run_id.in_(select(ExtractionRun.id).where(ExtractionRun.is_active.is_(True))),
    )


def prompt_version(name: str = "extract_meeting") -> Optional[str]:
    """Short hash of the prompt file, to tell runs made with different prompts apart."""
    path = PROMPTS_DIR / f"{name}.md"
    if not path.exists():
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()[:12]


def _set_active(db: Session, source: Source, run: ExtractionRun) -> None:
    """Make ``run`` the source's only active run and restore its summary (no commit).

    The old run is deactivated by a bulk UPDATE issued before the new one is flagged, so the
    one-active-run unique index is never violated inside the transaction.
    """
    db.query(ExtractionRun).filter(
        ExtractionRun.source_id == source.id, ExtractionRun.id != run.id, ExtractionRun.is_active.is_(True)
    ).update({ExtractionRun.is_active: False}, synchronize_session="fetch")
    run.is_active = True
    if run.meeting_summary:
        source.ai_summary = run.meeting_summary


def create_run(
    db: Session,
    source: Source,
    items: List[Dict[str, Any]],
    *,
    model: Optional[str] = None,
    meeting_summary: Optional[str] = None,
    input_tokens: Optional[int] = None,
    output_tokens: Optional[int] = None,
    created_by: Optional[Any] = None,
    activate: bool = True,
    metrics: Optional[Any] = None,
) -> ExtractionRun:
    """Store a new run for ``source`` (next version number); active by default. No commit.

    ``items`` are the validated item dicts; the caller attaches ``run.id`` to the ProjectItems.
    ``metrics``: the extraction's ``ExtractionMetrics`` (Story 13.23), when it was a model call.
    """
    latest = db.query(func.max(ExtractionRun.version)).filter(ExtractionRun.source_id == source.id).scalar() or 0
    run = ExtractionRun(
        source_id=source.id,
        version=latest + 1,
        created_by=created_by,
        model=model,
        prompt_version=prompt_version(),
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        meeting_summary=meeting_summary,
        raw_output={"items": items},
        is_active=False,
    )
    if metrics is not None:
        _apply_metrics(run, metrics)
    db.add(run)
    db.flush()
    if activate:
        _set_active(db, source, run)
        db.flush()
    return run


def _apply_metrics(run: ExtractionRun, metrics) -> None:
    run.started_at = metrics.started_at
    run.finished_at = metrics.finished_at
    run.model_calls = len(metrics.calls)
    run.calls = [c.as_dict() for c in metrics.calls]
    run.input_tokens = metrics.input_tokens
    run.output_tokens = metrics.output_tokens
    run.cost_usd = metrics.cost_usd
    run.cost_source = metrics.cost_source


def record_failed_run(
    db: Session, source: Source, metrics, failure_reason: Optional[str], created_by: Optional[Any] = None
) -> ExtractionRun:
    """Keep a failed extraction as a ``failed`` run with its metrics (Story 13.23). No commit.

    Never active and without items: the source's active run and items stay as they were.
    """
    latest = db.query(func.max(ExtractionRun.version)).filter(ExtractionRun.source_id == source.id).scalar() or 0
    run = ExtractionRun(
        source_id=source.id,
        version=latest + 1,
        created_by=created_by,
        model=metrics.model,
        prompt_version=prompt_version(),
        status="failed",
        failure_reason=failure_reason,
        is_active=False,
    )
    _apply_metrics(run, metrics)
    db.add(run)
    db.flush()
    return run


def run_cost(run: ExtractionRun) -> Tuple[Optional[float], Optional[str]]:
    """``(cost_usd, source)``: the stored cost (13.23), else the MODEL_PRICING estimate from the run's
    tokens (runs made before 13.23); ``(None, None)`` when neither is known."""
    from app.services.extraction_cost import ESTIMATED, estimate_cost

    if run.cost_usd is not None:
        return run.cost_usd, run.cost_source or ESTIMATED
    estimate = estimate_cost(run.model, run.input_tokens, run.output_tokens)
    return (estimate, ESTIMATED) if estimate is not None else (None, None)


def run_duration_seconds(run: ExtractionRun) -> Optional[float]:
    if run.started_at is None or run.finished_at is None:
        return None
    return round(max((run.finished_at - run.started_at).total_seconds(), 0.0), 1)


def run_thinking_tokens(run: ExtractionRun) -> Optional[int]:
    """Output tokens minus the estimated JSON tokens, summed over the calls; None before 13.23."""
    if not run.calls:
        return None
    return sum(int(c.get("thinking_tokens") or 0) for c in run.calls if isinstance(c, dict))


def run_metrics(run: ExtractionRun) -> Dict[str, Any]:
    """The run's metrics as API fields (Versões list, platform admin view)."""
    cost, source = run_cost(run)
    return {
        "started_at": run.started_at.isoformat() + "Z" if run.started_at else None,
        "finished_at": run.finished_at.isoformat() + "Z" if run.finished_at else None,
        "duration_seconds": run_duration_seconds(run),
        "model_calls": run.model_calls,
        "thinking_tokens": run_thinking_tokens(run),
        "cost_usd": cost,
        "cost_source": source,
        "failure_reason": run.failure_reason,
    }


def activate_run(db: Session, source: Source, run: ExtractionRun) -> ExtractionRun:
    """Switch the source's active run (rollback / roll forward) in one transaction."""
    if run.source_id != source.id:
        raise ValueError("Run does not belong to this source")
    if run.status == "failed":
        raise ValueError("A failed run has no items to show")
    _set_active(db, source, run)
    db.commit()
    return run
