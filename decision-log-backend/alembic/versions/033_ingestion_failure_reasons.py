"""Stories 13.19 / 13.20: why processing failed, and the evidence of a failed extraction.

Revision ID: 033_ingestion_failure_reasons
Revises: 032_promem_leads
Create Date: 2026-12-03

Changes (additive, nullable):
- sources.failure_reason: closed set of reason codes (app/services/failure_reasons.py); customers
  see a message picked from it, operators see the code
- jobs.failure_evidence: token usage and the first / last 4 KB of the model output when an
  extraction failed after the model answered (operators only)
"""
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

# revision identifiers
revision = '033_ingestion_failure_reasons'
down_revision = '032_promem_leads'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('sources', sa.Column('failure_reason', sa.String(40), nullable=True))
    op.add_column('jobs', sa.Column('failure_evidence', postgresql.JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column('jobs', 'failure_evidence')
    op.drop_column('sources', 'failure_reason')
