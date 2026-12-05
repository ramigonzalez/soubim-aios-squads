"""Platform operator endpoints (Story 12.13, Part A): ``/api/platform/*``.

Every endpoint needs ``users.is_platform_operator`` (403 otherwise, router dependency). The operator
belongs to no organization and gets no access to tenant data: these endpoints return counts and
member lists only, never projects, meetings or items — except failure evidence (13.20) and the
meeting title / project name of each extraction's run metrics (13.23). Never transcript text.
"""

from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends
from pydantic import BaseModel, EmailStr
from sqlalchemy.orm import Session

from app.api.middleware.auth import get_current_user
from app.api.routes.organizations import invitation_dict
from app.database.session import get_db
from app.services import invitations as inv
from app.services import llm_credits as llm_credits_service
from app.services import platform
from app.services import storage as storage_service
from app.services.access import require_platform_operator


def require_operator(user=Depends(get_current_user)):
    require_platform_operator(None, user)
    return user


router = APIRouter(prefix="/api/platform", tags=["platform"], dependencies=[Depends(require_operator)])


class StatusUpdate(BaseModel):
    status: Literal["active", "payment_pending", "blocked"]


class CompanyInvitationCreate(BaseModel):
    """First owner of a company that has no organization yet (12.5 flow): the organization is created
    when the invitation is accepted and the invitee becomes its ``owner``."""

    email: EmailStr
    organization_name: str


class LeadUpdate(BaseModel):
    handled: bool


@router.get("/leads")
def list_leads(db: Session = Depends(get_db)):
    """Promem revamp Phase 5: requests from the landing page, newest first."""
    return {"leads": platform.list_leads(db)}


@router.patch("/leads/{lead_id}")
def update_lead(lead_id: UUID, body: LeadUpdate, db: Session = Depends(get_db), user=Depends(require_operator)):
    return platform.set_lead_handled(db, lead_id, body.handled, user)


@router.get("/processing-failures")
def list_processing_failures(db: Session = Depends(get_db)):
    """Stories 13.19 / 13.20: failed sources with the real reason, error and extraction evidence."""
    return {"failures": platform.processing_failures(db)}


@router.get("/extraction-metrics")
def extraction_metrics(db: Session = Depends(get_db)):
    """Story 13.23: recent extractions with duration, calls, tokens and cost (real or estimated), and
    totals for the last 7 and 30 days. Meeting title and project / organization names; no transcript."""
    return platform.extraction_metrics(db)


@router.get("/llm-credits")
def llm_credits():
    """Story 13.20: OpenRouter credit left, with a warning below LLM_CREDIT_WARNING_USD. Never the key."""
    return llm_credits_service.credit_status()


@router.get("/storage-health")
def storage_health():
    """Story 13.27: recording storage OK / failing, with the error code and when it was checked.

    One list-objects call (one key) per page load; no background job. Never a key or the provider message."""
    return storage_service.health_check()


@router.get("/organizations")
def list_organizations(db: Session = Depends(get_db)):
    return {"organizations": platform.list_organizations(db)}


@router.get("/organizations/{organization_id}")
def get_organization(organization_id: UUID, db: Session = Depends(get_db)):
    return platform.organization_detail(db, organization_id)


@router.patch("/organizations/{organization_id}")
def update_organization(organization_id: UUID, body: StatusUpdate, db: Session = Depends(get_db)):
    return platform.set_status(db, organization_id, body.status)


@router.post("/invitations", status_code=201)
def create_company_invitation(
    body: CompanyInvitationCreate, db: Session = Depends(get_db), user=Depends(require_operator)
):
    """The response carries the invite link once (no email provider yet, Story 12.14): the page shows
    it with a copy button. Only the token's hash is stored."""
    invitation, token = inv.create_invitation(db, user, body.email, "owner", organization_name=body.organization_name)
    return {**invitation_dict(invitation), "invite_url": inv.invite_url(token)}


@router.get("/invitations")
def list_company_invitations(db: Session = Depends(get_db)):
    """Pending new-company invitations (the link is not stored, so it is not returned here)."""
    return {"invitations": [invitation_dict(i) for i in platform.pending_company_invitations(db)]}


@router.delete("/invitations/{invitation_id}", status_code=204)
def revoke_company_invitation(invitation_id: UUID, db: Session = Depends(get_db)):
    platform.revoke_company_invitation(db, invitation_id)
