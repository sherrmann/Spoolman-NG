"""Add a revision for assistant usage edits."""

import sqlalchemy as sa
from alembic import op

revision = "a81f470cb629"
down_revision = "d70e33cb9a61"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Keep existing events as history without an assistant undo revision."""
    op.add_column("spool_usage_event", sa.Column("undo_revision", sa.String(length=32), nullable=True))


def downgrade() -> None:
    """Remove the optional assistant undo revision."""
    op.drop_column("spool_usage_event", "undo_revision")
