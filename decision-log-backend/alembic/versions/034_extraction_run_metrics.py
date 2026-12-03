"""Story 13.23: run metrics on extraction runs (duration, model calls, cost and its source).

Revision ID: 034_extraction_run_metrics
Revises: 033_ingestion_failure_reasons
Create Date: 2026-12-03

Changes (additive, nullable; older runs keep NULL and show the MODEL_PRICING estimate):
- extraction_runs.started_at / finished_at: how long the extraction took
- extraction_runs.model_calls: 1, or 2 when a cut-off answer was retried at the higher cap
- extraction_runs.calls: per call cap, tokens (input, output, estimated JSON / thinking), stop reason,
  duration and cost
- extraction_runs.cost_usd / cost_source: total cost in US$, "actual" (provider) or "estimated"
- extraction_runs.failure_reason: reason code of a failed run (runs are now kept on failure too)
"""
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

# revision identifiers
revision = '034_extraction_run_metrics'
down_revision = '033_ingestion_failure_reasons'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('extraction_runs', sa.Column('started_at', sa.DateTime(), nullable=True))
    op.add_column('extraction_runs', sa.Column('finished_at', sa.DateTime(), nullable=True))
    op.add_column('extraction_runs', sa.Column('model_calls', sa.Integer(), nullable=True))
    op.add_column('extraction_runs', sa.Column('calls', postgresql.JSONB(), nullable=True))
    op.add_column('extraction_runs', sa.Column('cost_usd', sa.Float(), nullable=True))
    op.add_column('extraction_runs', sa.Column('cost_source', sa.String(20), nullable=True))
    op.add_column('extraction_runs', sa.Column('failure_reason', sa.String(40), nullable=True))


def downgrade() -> None:
    op.drop_column('extraction_runs', 'failure_reason')
    op.drop_column('extraction_runs', 'cost_source')
    op.drop_column('extraction_runs', 'cost_usd')
    op.drop_column('extraction_runs', 'calls')
    op.drop_column('extraction_runs', 'model_calls')
    op.drop_column('extraction_runs', 'finished_at')
    op.drop_column('extraction_runs', 'started_at')
