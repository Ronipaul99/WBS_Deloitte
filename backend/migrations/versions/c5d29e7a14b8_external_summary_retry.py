"""Persist summary retry limits and provider replay eligibility.

Revision ID: c5d29e7a14b8
Revises: f05c8e31b742
"""

import sqlalchemy as sa
from alembic import op

revision = "c5d29e7a14b8"
down_revision = "f05c8e31b742"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "summary_api_requests",
        sa.Column("manual_retry_count", sa.Integer(), nullable=False, server_default="0"),
    )
    op.add_column(
        "summary_api_requests",
        sa.Column("provider_idempotency", sa.Boolean(), nullable=False, server_default=sa.false()),
    )


def downgrade():
    op.drop_column("summary_api_requests", "provider_idempotency")
    op.drop_column("summary_api_requests", "manual_retry_count")
