"""Platform operator views of organizations (Story 12.13, Part A).

The operator sees **counts only**, never tenant content (Rami, 2026-10-14): name, slug, status,
created date, member / project counts, last activity, and the member list (name, email, role).
No project, meeting or item data leaves this module — except, by Story 13.20's decision, the
evidence of a failed extraction (token usage and the head / tail of the model's output) that the
operator needs to diagnose it, and, by Story 13.23's decision (Rami, 2026-12-03), the meeting title
and project name of each extraction in the run metrics table, so the operator can tell what cost what.
Never transcript text, items or summaries.
"""

from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional

from fastapi import HTTPException, status
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.database.models import ExtractionRun, Job, Lead, Organization, OrganizationInvitation, OrganizationMember, Project, Source, User
from app.services import invitations as inv
from app.services.failure_reasons import OPERATOR_ALERT, OTHER
from app.services.organizations import ORGANIZATION_STATUSES, list_members


def _naive_utc(value: Optional[datetime]) -> Optional[datetime]:
    """Naive UTC. Some columns are timestamptz and some are not, and Postgres keeps both kinds."""
    if value is not None and value.tzinfo is not None:
        return value.astimezone(timezone.utc).replace(tzinfo=None)
    return value


def _iso(value: Optional[datetime]) -> Optional[str]:
    value = _naive_utc(value)
    return value.isoformat() + "Z" if value is not None else None


def _grouped(db: Session, column, *filters) -> Dict[str, object]:
    """``{organization_id: aggregate}`` for a ``(organization_id, aggregate)`` query."""
    return {str(org_id): value for org_id, value in db.query(*column).filter(*filters).group_by(column[0]).all()}


def _stats(db: Session, org_ids: Optional[List] = None) -> Dict[str, Dict[str, object]]:
    """Member count, project count and last activity per organization (a few grouped queries)."""
    member_filters = [User.deleted_at.is_(None)]
    project_filters = [Project.archived_at.is_(None)]
    if org_ids is not None:
        member_filters.append(OrganizationMember.organization_id.in_(org_ids))
        project_filters.append(Project.owner_organization_id.in_(org_ids))
    members = {
        str(org_id): count
        for org_id, count in db.query(OrganizationMember.organization_id, func.count(OrganizationMember.user_id))
        .join(User, User.id == OrganizationMember.user_id)
        .filter(*member_filters)
        .group_by(OrganizationMember.organization_id)
        .all()
    }
    projects = _grouped(db, (Project.owner_organization_id, func.count(Project.id)), *project_filters)
    # last activity: newest membership, project or meeting/document of the organization (timestamps only)
    scope = (lambda col: [col.in_(org_ids)]) if org_ids is not None else (lambda col: [])
    latest = [
        _grouped(db, (OrganizationMember.organization_id, func.max(OrganizationMember.created_at)),
                 *scope(OrganizationMember.organization_id)),
        _grouped(db, (Project.owner_organization_id, func.max(Project.created_at)), *scope(Project.owner_organization_id)),
        _grouped(db, (Source.owner_organization_id, func.max(Source.created_at)), *scope(Source.owner_organization_id)),
    ]
    keys = set(members) | set(projects) | {k for d in latest for k in d}
    return {
        key: {
            "member_count": members.get(key, 0),
            "project_count": projects.get(key, 0),
            "last_activity": max((_naive_utc(d[key]) for d in latest if d.get(key) is not None), default=None),
        }
        for key in keys
    }


def _summary(org: Organization, stats: Dict[str, object]) -> dict:
    moments = [_naive_utc(m) for m in (stats.get("last_activity"), org.created_at) if m is not None]
    return {
        "id": str(org.id),
        "name": org.name,
        "slug": org.slug,
        "status": org.status,
        "created_at": _iso(org.created_at),
        "member_count": stats.get("member_count", 0),
        "project_count": stats.get("project_count", 0),
        "last_activity_at": _iso(max(moments)) if moments else None,
    }


def list_organizations(db: Session) -> List[dict]:
    stats = _stats(db)
    orgs = db.query(Organization).order_by(Organization.name, Organization.id).all()
    return [_summary(org, stats.get(str(org.id), {})) for org in orgs]


def _organization_or_404(db: Session, organization_id) -> Organization:
    org = db.query(Organization).filter(Organization.id == str(organization_id)).first()
    if org is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Organization not found")
    return org


def organization_detail(db: Session, organization_id) -> dict:
    org = _organization_or_404(db, organization_id)
    summary = _summary(org, _stats(db, [org.id]).get(str(org.id), {}))
    members = [{"name": m["name"], "email": m["email"], "role": m["role"]} for m in list_members(db, org.id)]
    return {**summary, "members": members}


def set_status(db: Session, organization_id, new_status: str) -> dict:
    if new_status not in ORGANIZATION_STATUSES:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Invalid status")
    org = _organization_or_404(db, organization_id)
    org.status = new_status
    db.commit()
    return _summary(org, _stats(db, [org.id]).get(str(org.id), {}))


# ─── New-company invitations (12.5 flow, organization created on acceptance) ─────────────


def pending_company_invitations(db: Session) -> List[OrganizationInvitation]:
    return (
        db.query(OrganizationInvitation)
        .filter(
            OrganizationInvitation.organization_id.is_(None),
            OrganizationInvitation.accepted_at.is_(None),
            OrganizationInvitation.revoked_at.is_(None),
            OrganizationInvitation.expires_at > inv.now(),
        )
        .order_by(OrganizationInvitation.created_at.desc())
        .all()
    )


def revoke_company_invitation(db: Session, invitation_id) -> None:
    """Revoke a new-company invitation (idempotent). 404 for an unknown id or an invitation to an
    existing organization (those are managed by that organization's admins)."""
    invitation = (
        db.query(OrganizationInvitation)
        .filter(OrganizationInvitation.id == str(invitation_id), OrganizationInvitation.organization_id.is_(None))
        .first()
    )
    if invitation is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Invitation not found")
    if invitation.accepted_at is None and invitation.revoked_at is None:
        invitation.revoked_at = inv.now()
        db.commit()


# ─── Promem revamp Phase 5: requests from the landing page ──────────────────


def _lead(lead: Lead, handler: Optional[str]) -> dict:
    return {
        "id": str(lead.id),
        "mode": lead.mode,
        "name": lead.name,
        "company": lead.company,
        "whatsapp": lead.whatsapp,
        "email": lead.email,
        "role": lead.role,
        "team_size": lead.team_size,
        "created_at": _iso(lead.created_at),
        "handled_at": _iso(lead.handled_at),
        "handled_by": handler,
    }


def list_leads(db: Session, limit: int = 200) -> List[dict]:
    rows = (
        db.query(Lead, User.name)
        .outerjoin(User, User.id == Lead.handled_by)
        .order_by(Lead.created_at.desc())
        .limit(limit)
        .all()
    )
    return [_lead(lead, name) for lead, name in rows]


def set_lead_handled(db: Session, lead_id, handled: bool, user) -> dict:
    lead = db.query(Lead).filter(Lead.id == lead_id).first()
    if not lead:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Lead not found")
    lead.handled_at = datetime.utcnow() if handled else None
    lead.handled_by = user.id if handled else None
    db.commit()
    return _lead(lead, user.name if handled else None)


# ─── Stories 13.19 / 13.20: processing failures and alerts ──────────────────

FAILURE_WINDOW = timedelta(days=14)


def processing_failures(db: Session, limit: int = 50) -> List[dict]:
    """Sources that failed processing in the last two weeks, newest first, with the real reason code,
    the raw error and the evidence of a failed extraction (token usage, head / tail of the model
    output). No title or transcript: the organization, a short id and the time identify the case.
    ``alert`` marks platform problems (credits, key) the operator must fix."""
    since = datetime.utcnow() - FAILURE_WINDOW
    rows = (
        db.query(Source, Organization.name)
        .outerjoin(Organization, Organization.id == Source.owner_organization_id)
        .filter(Source.ingestion_status == "failed", Source.updated_at >= since)
        .order_by(Source.updated_at.desc())
        .limit(limit)
        .all()
    )
    failures = []
    for source, organization in rows:
        job = (
            db.query(Job)
            .filter(Job.source_id == source.id, Job.type == "process_source")
            .order_by(Job.created_at.desc())
            .first()
        )
        reason = source.failure_reason or OTHER
        failures.append({
            "source_id": str(source.id),
            "organization": organization,
            "source_type": source.source_type,
            "failed_at": _iso(job.updated_at if job else source.updated_at),
            "reason": reason,
            "alert": reason in OPERATOR_ALERT,
            "error": (source.extraction_error or "")[:500] or None,
            "attempts": job.attempts if job else None,
            "evidence": job.failure_evidence if job else None,
        })
    return failures


# ─── Story 13.23: extraction run metrics ─────────────────────────────────────

METRICS_WINDOWS = {"7d": timedelta(days=7), "30d": timedelta(days=30)}


def _window_totals(runs: List[dict]) -> dict:
    """Totals of a window: extractions, total cost, average cost per meeting, share escalated."""
    count = len(runs)
    costs = [r["cost_usd"] for r in runs if r["cost_usd"] is not None]
    total = round(sum(costs), 4)
    meetings = len({r["source_id"] for r in runs})
    escalated = sum(1 for r in runs if (r["model_calls"] or 0) >= 2)
    return {
        "extractions": count,
        "meetings": meetings,
        "failed": sum(1 for r in runs if r["status"] == "failed"),
        "total_cost_usd": total,
        "avg_cost_per_meeting_usd": round(total / meetings, 4) if meetings else None,
        "escalated": escalated,
        "escalated_share": round(escalated / count, 4) if count else None,
        "estimated_runs": sum(1 for r in runs if r["cost_source"] == "estimated"),
        "unknown_cost_runs": count - len(costs),
    }


def extraction_metrics(db: Session, limit: int = 50, now: Optional[datetime] = None) -> dict:
    """Recent model extractions (newest first, last 30 days) with duration, calls, tokens, cost and
    its source, and the totals for the last 7 and 30 days. Runs without a model call (items
    imported by script) are left out. Meeting title and project / organization names only."""
    from app.services.extraction_runs import run_metrics

    now = now or datetime.utcnow()
    since = now - max(METRICS_WINDOWS.values())
    rows = (
        db.query(ExtractionRun, Source.title, Source.source_type, Project.name, Organization.name)
        .join(Source, Source.id == ExtractionRun.source_id)
        .outerjoin(Project, Project.id == Source.project_id)
        .outerjoin(Organization, Organization.id == func.coalesce(Source.owner_organization_id, Project.owner_organization_id))
        .filter(ExtractionRun.created_at >= since, ExtractionRun.input_tokens.isnot(None))
        .order_by(ExtractionRun.created_at.desc())
        .all()
    )
    runs, created = [], []
    for run, title, source_type, project, organization in rows:
        created.append(_naive_utc(run.created_at))
        runs.append({
            "id": str(run.id),
            "source_id": str(run.source_id),
            "created_at": _iso(run.created_at),
            "meeting_title": title,
            "source_type": source_type,
            "project": project,
            "organization": organization,
            "model": run.model,
            "version": run.version,
            "status": run.status,
            "input_tokens": run.input_tokens,
            "output_tokens": run.output_tokens,
            **run_metrics(run),
        })
    totals = {
        name: _window_totals([r for r, at in zip(runs, created) if at >= now - window])
        for name, window in METRICS_WINDOWS.items()
    }
    return {"runs": runs[:limit], "totals": totals}
