"""Record the other spool involved in a usage transfer."""

import sqlalchemy as sa
from alembic import op

revision = "d70e33cb9a61"
down_revision = "a4b1c7e2d809"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Preserve the other spool's ID even if it is later deleted."""
    op.add_column("spool_usage_event", sa.Column("related_spool_id", sa.BigInteger(), nullable=True))
    op.add_column("spool_usage_event", sa.Column("transfer_request_hash", sa.String(64), nullable=True))


def downgrade() -> None:
    """Remove counterpart references while preserving the history."""
    op.drop_column("spool_usage_event", "transfer_request_hash")
    op.drop_column("spool_usage_event", "related_spool_id")
