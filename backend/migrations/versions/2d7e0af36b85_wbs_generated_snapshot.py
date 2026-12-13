"""Preserve the original generated WBS for draft editing and reset."""

import sqlalchemy as sa
from alembic import op

revision = "2d7e0af36b85"
down_revision = "c5d29e7a14b8"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("wbs_versions", sa.Column("generated_snapshot", sa.JSON(), nullable=True))


def downgrade():
    op.drop_column("wbs_versions", "generated_snapshot")
