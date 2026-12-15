"""Add optional refill and reusable-spool indicators."""

import sqlalchemy as sa
from alembic import op

revision = "f6a3e9d7b121"
down_revision = "a81f470cb629"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Leave indicators unset for previously registered spools."""
    op.add_column("spool", sa.Column("unmounted_refill", sa.Boolean(), nullable=True))
    op.add_column("spool", sa.Column("reusable_spool", sa.Boolean(), nullable=True))


def downgrade() -> None:
    """Remove the optional indicators."""
    op.drop_column("spool", "reusable_spool")
    op.drop_column("spool", "unmounted_refill")
