"""Ingestion API endpoints for listing, approving, and rejecting sources.

Provides admin control over what content enters the system. Sources arrive
via webhooks (pending status) and must be approved before ETL processing.

Story 7.9: Unified workflow — included auto-set on approve/reject,
           history endpoint, cascade delete, retry for failed sources.
"""

from datetime import datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import and_, func, or_
from sqlalchemy import exists as db_exists
from sqlalchemy.orm import Session

from app.api.models.ingestion import IngestionBatchAction, IngestionUndo, IngestionUpdate
from app.config import settings
from app.database.models import ExtractionRun, Job, Project, ProjectItem, Source, User
from app.database.session import get_db
from app.services.extraction_runs import active_items_filter
from app.services.access import (
    ADMIN,
    REVIEW,
    guest_project_ids,
    has_access,
    project_access_level,
    project_capabilities,
    require_project_access,
    require_source_access,
    source_visible,
    visible_items_filter,
    visible_sources_filter,
)
from app.services.failure_reasons import customer_code
from app.services.jobs import enqueue, latest_job_for_source
from app.services.thumbnails import thumbnail_url
from app.services.ingestion_insights import insights

router = APIRouter()


def _get_user(request: Request):
    """Get authenticated user from request state."""
    user = getattr(request.state, "user", None)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Not authenticated",
        )
    return user


def _require_source_admin(request: Request, db: Session, source_id: str):
    """Story 12.2: organization admin of the source's project (404 if the source is not visible)."""
    user = _get_user(request)
    return user, require_source_access(db, user, source_id, ADMIN)


def _require_source_reviewer(request: Request, db: Session, source_id: str):
    """Story 12.7: approve / reject / retry need ``review`` on the source's project (owning organization's
    owner/admin or assigned reviewer); 404 if the source is not visible."""
    user = _get_user(request)
    return user, require_source_access(db, user, source_id, REVIEW)


def _capabilities(db: Session, user):
    """Story 12.7: per-project ``can_review`` / ``can_manage`` for source rows (one access check per project)."""
    cache: dict = {}

    def of(source) -> dict:
        key = str(source.project_id)
        if key not in cache:
            level = project_access_level(db, user, source.project)
            cache[key] = {"can_review": has_access(level, REVIEW), "can_manage": has_access(level, ADMIN)}
        return cache[key]

    return of


# Story 12.15: ingestion states an external person may see (not pending / rejected / failed review work)
GUEST_STATUSES = ("approved", "processed")
# Story 12.15: who reviewed and why it failed are the owning organization's business
_GUEST_HIDDEN = ("approved_by_name", "rejected_by_name", "extraction_error", "job", "failure", "failure_reason")


def _visible_sources(user):
    """Story 12.2: sources of projects the user can access; Story 12.4: minus other organizations'
    internal sources. Story 12.15: on projects reached only as an external person, only meetings past
    review (approved / processed)."""
    return and_(
        visible_sources_filter(user),
        or_(Source.project_id.notin_(guest_project_ids(user)), Source.ingestion_status.in_(GUEST_STATUSES)),
    )


def _guest_redaction(db: Session, user):
    """Story 12.15: drops reviewer-only fields from a source row on a project reached only as an external person."""
    cache: dict = {}

    def redact(source, row: dict) -> dict:
        key = str(source.project_id)
        if key not in cache:
            cache[key] = bool(project_capabilities(db, user, source.project)["is_external"])
        if cache[key]:
            row.update({field: None for field in _GUEST_HIDDEN})
        return row

    return redact


def _format_job(job, operator: bool = False) -> dict | None:
    """Latest background job of a source (Story 13.2), for showing processing state.

    Story 13.19: ``started_at`` (running jobs) drives "Processando… 2:15"; the raw error is for
    platform operators only.
    """
    if job is None:
        return None
    return {
        "status": job.status,
        "attempts": job.attempts,
        "max_attempts": job.max_attempts,
        "run_after": job.run_after.isoformat() if job.run_after else None,
        "started_at": job.locked_at.isoformat() + "Z" if job.status == "running" and job.locked_at else None,  # naive UTC
        "last_error": job.last_error if operator else None,
    }


def _is_operator(user) -> bool:
    return bool(getattr(user, "is_platform_operator", False))


def _format_source(source, project_name: str, item_count: int = 0, approved_by_name: str | None = None, rejected_by_name: str | None = None, job=None, operator: bool = False) -> dict:
    """Format a Source ORM object into the frontend API contract.

    Story 13.19: a failure reaches customers as ``failure`` (a message key picked by who can fix it,
    ``generic`` for platform problems); the reason code and the raw error only reach operators.
    """
    base = {
        "id": str(source.id),
        "project_id": str(source.project_id),
        "project_name": project_name or "",
        "source_type": source.source_type,
        "status": source.ingestion_status,
        "ai_summary": source.ai_summary,
        "included": source.included if source.included is not None else False,
        "created_at": source.created_at.isoformat() if source.created_at else None,
        "approved_by_name": approved_by_name,
        "approved_at": source.approved_at.isoformat() if source.approved_at else None,
        "rejected_by_name": rejected_by_name,
        "rejected_at": source.rejected_at.isoformat() if source.rejected_at else None,
        "extraction_error": source.extraction_error if operator else None,
        "failure": customer_code(source.failure_reason or ("other" if source.ingestion_status == "failed" else None)),
        "failure_reason": source.failure_reason if operator else None,
        "extracted_item_count": item_count,
        "visibility": source.visibility,  # Story 12.4
        "thumbnail_url": thumbnail_url(source),  # Story 13.12 (both lists are visibility-filtered)
        "job": _format_job(job, operator),
    }

    if source.source_type == "meeting":
        base.update({
            "call_id": source.webhook_id or "",
            "title": source.title or "",
            "meeting_date": source.occurred_at.isoformat() if source.occurred_at else None,
            "meeting_type": source.meeting_type or "",
            "source_label": source.source_label or "Fireflies",
            "transcript_url": source.file_url,
        })
    elif source.source_type == "email":
        email_to = source.email_to or []
        email_cc = source.email_cc or []
        base.update({
            "email_id": source.email_thread_id or "",
            "email_date": source.occurred_at.isoformat() if source.occurred_at else None,
            "subject": source.title or "",
            "from_address": source.email_from or "",
            "recipient_count": len(email_to) + len(email_cc),
            "thread_url": source.file_url,
        })
    elif source.source_type == "document":
        base.update({
            "document_id": source.drive_file_id or "",
            "upload_date": source.occurred_at.isoformat() if source.occurred_at else None,
            "file_name": source.title or "",
            "file_type": source.file_type or "",
            "file_size_bytes": source.file_size or 0,
            "file_url": source.file_url,
        })

    return base


INBOX = "inbox"
INBOX_STATUSES = ("pending", "approved", "failed")


def _inbox_filter():
    """Story 13.19: pending, failed, and approved sources whose processing job has not finished
    (queued — including a retry waiting for its backoff — or running)."""
    in_progress = (
        db_exists()
        .where(Job.source_id == Source.id, Job.type == "process_source", Job.status.in_(["queued", "running"]))
    )
    return or_(
        Source.ingestion_status.in_(["pending", "failed"]),
        and_(Source.ingestion_status == "approved", in_progress),
    )


def _approve(db: Session, user, source) -> None:
    """Approve and queue the extraction after the undo window (Promem revamp G5)."""
    source.ingestion_status = "approved"
    source.included = True
    source.approved_by = user.id
    source.approved_at = datetime.utcnow()
    source.rejected_by = None
    source.rejected_at = None
    source.extraction_error = None
    source.failure_reason = None  # Story 13.19
    job = enqueue(db, "process_source", {"source_id": str(source.id)}, source_id=source.id)  # Story 13.2
    job.run_after = datetime.utcnow() + timedelta(seconds=settings.ingestion_undo_seconds)


def _reject(db: Session, user, source) -> None:
    source.ingestion_status = "rejected"
    source.included = False
    source.rejected_by = user.id
    source.rejected_at = datetime.utcnow()
    source.approved_by = None
    source.approved_at = None


def _undo(db: Session, source) -> bool:
    """Back to pending, if the extraction has not started. False when it is too late."""
    if source.ingestion_status == "rejected":
        pass
    elif source.ingestion_status == "approved":
        jobs_ = db.query(Job).filter(Job.source_id == source.id, Job.type == "process_source").all()
        if any(j.status != "queued" for j in jobs_):
            return False
        for j in jobs_:
            db.delete(j)
    else:
        return False
    source.ingestion_status = "pending"
    source.included = False
    source.approved_by = source.approved_at = source.rejected_by = source.rejected_at = None
    return True


@router.get("/ingestion")
async def list_sources(
    request: Request,
    project_id: Optional[str] = Query(None, description="Filter by project ID"),
    source_type: Optional[str] = Query(None, description="Filter by source type"),
    ingestion_status: Optional[str] = Query("pending", description="Filter by ingestion status, or 'inbox'"),
    date_from: Optional[str] = Query(None, description="Filter by occurred_at >= date"),
    date_to: Optional[str] = Query(None, description="Filter by occurred_at <= date"),
    limit: int = Query(50, ge=1, le=200, description="Results per page"),
    offset: int = Query(0, ge=0, description="Pagination offset"),
    db: Session = Depends(get_db),
):
    """
    List sources with pagination and filters.

    Default filter: ingestion_status=pending.
    Story 13.19: ``inbox`` = the Ingestão list — pending, approved while its processing job is
    queued / running / retrying, and failed. Processed and rejected stay in the history.
    Returns sources joined with project_name from the Project table.
    JWT authentication required.
    """
    user = _get_user(request)

    # Build query with project name join
    query = db.query(Source, Project.name.label("project_name")).outerjoin(
        Project, Source.project_id == Project.id
    ).filter(_visible_sources(user))

    # Apply filters
    if ingestion_status == INBOX:
        query = query.filter(_inbox_filter())
    elif ingestion_status:
        query = query.filter(Source.ingestion_status == ingestion_status)

    if project_id:
        query = query.filter(Source.project_id == project_id)

    if source_type:
        query = query.filter(Source.source_type == source_type)

    if date_from:
        try:
            date_from_dt = datetime.fromisoformat(date_from)
            query = query.filter(Source.occurred_at >= date_from_dt)
        except (ValueError, TypeError):
            pass

    if date_to:
        try:
            date_to_dt = datetime.fromisoformat(date_to)
            query = query.filter(Source.occurred_at <= date_to_dt)
        except (ValueError, TypeError):
            pass

    # Get total count before pagination
    total = query.count()

    # Apply ordering and pagination
    query = query.order_by(Source.created_at.desc())
    query = query.limit(limit).offset(offset)

    rows = query.all()

    # Count total pending (unfiltered) for badge
    pending_count = (
        db.query(Source).filter(Source.ingestion_status == "pending", _visible_sources(user)).count()
    )

    # Format response to match frontend TypeScript contract
    capabilities = _capabilities(db, user)
    redact = _guest_redaction(db, user)  # Story 12.15
    operator = _is_operator(user)
    sources_list = []
    for source, project_name in rows:
        job = latest_job_for_source(db, source.id) if source.ingestion_status in ("approved", "failed") else None
        row = {**_format_source(source, project_name, job=job, operator=operator), **capabilities(source)}
        if source.ingestion_status in INBOX_STATUSES:
            row.update(insights(db, source))  # Promem revamp G2: reasons, flags, preview, candidates
        sources_list.append(redact(source, row))

    return {
        "sources": sources_list,
        "total": total,
        "pending_count": pending_count,
    }


@router.get("/ingestion/history")
async def list_history(
    request: Request,
    project_id: Optional[str] = Query(None, description="Filter by project ID"),
    source_type: Optional[str] = Query(None, description="Filter by source type"),
    date_from: Optional[str] = Query(None, description="Filter by occurred_at >= date"),
    date_to: Optional[str] = Query(None, description="Filter by occurred_at <= date"),
    limit: int = Query(50, ge=1, le=200, description="Results per page"),
    offset: int = Query(0, ge=0, description="Pagination offset"),
    db: Session = Depends(get_db),
):
    """
    Story 7.9: List processed, rejected, and failed sources with approval metadata.

    Returns sources that are no longer pending, along with who approved/rejected,
    when, and how many items were extracted.
    """
    user = _get_user(request)

    # Subquery for item counts per source
    item_count_sq = (
        db.query(
            ProjectItem.source_id,
            func.count(ProjectItem.id).label("item_count"),
        )
        .filter(active_items_filter(), visible_items_filter(user))  # 13.7: active run only; 12.6: reviewed items the user sees
        .group_by(ProjectItem.source_id)
        .subquery()
    )

    # Alias for approved_by and rejected_by user names
    ApprovedUser = db.query(User.id, User.name).subquery()
    RejectedUser = db.query(User.id, User.name).subquery()

    query = (
        db.query(
            Source,
            Project.name.label("project_name"),
            func.coalesce(item_count_sq.c.item_count, 0).label("item_count"),
            ApprovedUser.c.name.label("approved_by_name"),
            RejectedUser.c.name.label("rejected_by_name"),
        )
        .outerjoin(Project, Source.project_id == Project.id)
        .outerjoin(item_count_sq, Source.id == item_count_sq.c.source_id)
        .outerjoin(ApprovedUser, Source.approved_by == ApprovedUser.c.id)
        .outerjoin(RejectedUser, Source.rejected_by == RejectedUser.c.id)
        # Story 13.2: "approved" = queued or being processed by the worker
        .filter(Source.ingestion_status.in_(["approved", "processed", "rejected", "failed"]))
        .filter(_visible_sources(user))
    )

    if project_id:
        query = query.filter(Source.project_id == project_id)
    if source_type:
        query = query.filter(Source.source_type == source_type)
    if date_from:
        try:
            query = query.filter(Source.occurred_at >= datetime.fromisoformat(date_from))
        except (ValueError, TypeError):
            pass
    if date_to:
        try:
            query = query.filter(Source.occurred_at <= datetime.fromisoformat(date_to))
        except (ValueError, TypeError):
            pass

    total = query.count()
    query = query.order_by(Source.updated_at.desc()).limit(limit).offset(offset)
    rows = query.all()

    capabilities = _capabilities(db, user)
    redact = _guest_redaction(db, user)  # Story 12.15
    operator = _is_operator(user)
    sources_list = []
    for source, project_name, item_count, approved_name, rejected_name in rows:
        job = latest_job_for_source(db, source.id) if source.ingestion_status in ("approved", "failed") else None
        sources_list.append(redact(source, {
            **_format_source(source, project_name, item_count, approved_name, rejected_name, job, operator),
            **capabilities(source),  # Story 12.7
        }))

    return {
        "sources": sources_list,
        "total": total,
    }


@router.patch("/ingestion/{source_id}")
async def update_source_status(
    source_id: str,
    update: IngestionUpdate,
    request: Request,
    db: Session = Depends(get_db),
):
    """
    Update source ingestion status (approve or reject).

    Story 7.9: Auto-sets `included` flag — approve sets True, reject sets False.
    No standalone included toggle anymore.
    Story 12.7: owning organization's owner/admin or assigned reviewer.
    """
    user, source = _require_source_reviewer(request, db, source_id)

    if source.ingestion_status == update.ingestion_status:
        pass  # already decided this way: no second extraction job
    elif update.ingestion_status == "approved":
        if update.project_id and update.project_id != str(source.project_id):
            # Promem revamp G2c: approve into the project the reviewer chose
            target = require_project_access(db, user, update.project_id, REVIEW)
            source.project_id = target.id
        _approve(db, user, source)
        db.commit()
    elif update.ingestion_status == "rejected":
        _reject(db, user, source)
        db.commit()

    return {
        "id": str(source.id),
        "ingestion_status": source.ingestion_status,
        "included": source.included,
    }


@router.post("/ingestion/{source_id}/retry")
async def retry_source(
    source_id: str,
    request: Request,
    db: Session = Depends(get_db),
):
    """
    Story 7.9: Retry a failed source — resets to approved and re-triggers pipeline.
    Story 12.7: owning organization's owner/admin or assigned reviewer.
    """
    user, source = _require_source_reviewer(request, db, source_id)

    if source.ingestion_status != "failed":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only failed sources can be retried",
        )

    source.ingestion_status = "approved"
    source.included = True
    source.extraction_error = None
    source.failure_reason = None  # Story 13.19
    source.approved_by = user.id
    source.approved_at = datetime.utcnow()
    enqueue(db, "process_source", {"source_id": str(source.id)}, source_id=source.id)  # Story 13.2
    db.commit()

    return {
        "id": str(source.id),
        "ingestion_status": "approved",
        "message": "Source queued for retry",
    }


@router.delete("/ingestion/{source_id}")
async def delete_source(
    source_id: str,
    request: Request,
    db: Session = Depends(get_db),
):
    """
    Story 7.9: Cascade delete a source and all its extracted ProjectItems + embeddings.

    Only processed or failed sources can be deleted (not pending — those should be rejected).
    """
    _user, source = _require_source_admin(request, db, source_id)

    if source.ingestion_status == "pending":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Pending sources should be rejected, not deleted",
        )

    # Delete all extracted ProjectItems (embeddings are a column on ProjectItem, deleted automatically)
    deleted_items = db.query(ProjectItem).filter(ProjectItem.source_id == source_id, active_items_filter()).delete(
        synchronize_session=False
    )
    # Story 13.7: other versions' items go with their runs
    db.query(ProjectItem).filter(ProjectItem.source_id == source_id).delete(synchronize_session=False)
    db.query(ExtractionRun).filter(ExtractionRun.source_id == source_id).delete(synchronize_session=False)

    # Delete the source itself
    db.delete(source)
    db.commit()

    return {
        "deleted_source_id": source_id,
        "deleted_items_count": deleted_items,
    }


@router.post("/ingestion/batch")
async def batch_update_sources(
    batch: IngestionBatchAction,
    request: Request,
    db: Session = Depends(get_db),
):
    """
    Batch approve or reject multiple sources.

    Story 7.9: Auto-sets included flag per source.
    Story 12.2: sources the user does not administer are skipped (like missing ones).
    Story 12.7: ``review`` on the source's project is enough (assigned reviewers).
    """
    user = _get_user(request)

    updated_count = 0
    new_status = "approved" if batch.action == "approve" else "rejected"

    for sid in batch.source_ids:
        source = db.query(Source).filter(Source.id == sid).first()
        if not source_visible(db, user, source) or not has_access(project_access_level(db, user, source.project), REVIEW):
            continue

        if source.ingestion_status == new_status:
            continue
        if new_status == "approved":
            _approve(db, user, source)
        else:
            _reject(db, user, source)

        updated_count += 1

    db.commit()

    return {
        "updated": updated_count,
        "action": batch.action,
    }


@router.post("/ingestion/undo")
async def undo_decisions(
    body: IngestionUndo,
    request: Request,
    db: Session = Depends(get_db),
):
    """Promem revamp G5: "Desfazer" after approve / reject — the sources go back to pending.

    An approval can only be undone while its extraction is still queued (the undo window,
    ``settings.ingestion_undo_seconds``); later ones are reported in ``too_late``.
    """
    user = _get_user(request)
    undone, too_late = [], []
    for sid in body.source_ids:
        source = db.query(Source).filter(Source.id == sid).first()
        if not source_visible(db, user, source) or not has_access(project_access_level(db, user, source.project), REVIEW):
            continue
        (undone if _undo(db, source) else too_late).append(str(source.id))
    db.commit()
    return {"undone": undone, "too_late": too_late}


@router.get("/ingestion/count")
async def pending_count(
    request: Request,
    db: Session = Depends(get_db),
):
    """
    Get count of pending sources.

    Used by the frontend navigation badge.
    JWT authentication required.
    """
    user = _get_user(request)

    count = db.query(Source).filter(Source.ingestion_status == "pending", _visible_sources(user)).count()

    return {"pending": count}
