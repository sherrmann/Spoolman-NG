"""Store discoverable WebAuthn credentials for built-in accounts."""

import sqlalchemy as sa
from alembic import op

revision = "a4b1c7e2d809"
down_revision = "c8a2f1d4b790"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Allocate user handles lazily so existing accounts need no backfill."""
    op.add_column("user_account", sa.Column("passkey_handle", sa.String(64), nullable=True))
    op.create_index("ix_user_account_passkey_handle", "user_account", ["passkey_handle"], unique=True)
    op.create_table(
        "webauthn_credential",
        sa.Column("id", sa.String(64), primary_key=True),
        # CockroachDB cannot reference a newly added parent column as an FK in
        # this transaction. The existing PK provides cascading deletion. The
        # immutable handle scopes operations even when a numeric ID is reused.
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("user_account.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_handle", sa.String(64), nullable=False),
        sa.Column("origin", sa.String(320), nullable=False),
        sa.Column("attested_data", sa.LargeBinary(), nullable=False),
        sa.Column("transports", sa.Text(), nullable=True),
        sa.Column("sign_count", sa.BigInteger(), nullable=False),
        sa.Column("backup_eligible", sa.Boolean(), nullable=False),
        sa.Column("backed_up", sa.Boolean(), nullable=False),
        sa.Column("label", sa.String(80), nullable=False),
        sa.Column("created", sa.DateTime(), nullable=False),
        sa.Column("last_used", sa.DateTime(), nullable=True),
    )
    op.create_index("ix_webauthn_credential_user_handle", "webauthn_credential", ["user_handle"])


def downgrade() -> None:
    """Remove credentials and account handles."""
    op.drop_table("webauthn_credential")
    op.drop_index("ix_user_account_passkey_handle", table_name="user_account")
    op.drop_column("user_account", "passkey_handle")
