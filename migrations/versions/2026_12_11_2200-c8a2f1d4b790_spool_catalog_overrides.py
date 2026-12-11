"""Add optional catalogue overrides for physical spools."""

import sqlalchemy as sa
from alembic import op

revision = "c8a2f1d4b790"
down_revision = "d6f2a8c4e1b9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Leave existing spools inheriting their filament's catalogue values."""
    op.add_column("spool", sa.Column("article_number", sa.String(length=64), nullable=True))
    op.add_column("spool", sa.Column("spool_type", sa.String(length=16), nullable=True))


def downgrade() -> None:
    """Remove the per-spool overrides."""
    op.drop_column("spool", "spool_type")
    op.drop_column("spool", "article_number")
