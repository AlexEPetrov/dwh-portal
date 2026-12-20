"""Allow unknown process outcomes without rewriting published history."""

from alembic import op

revision = "0005_dbt_unknown_exit"
down_revision = "0004_dbt_monitoring"
SCHEMA = "sol_dwh_portal"


def upgrade() -> None:
    op.alter_column("portal_dbt_runs", "exit_code", nullable=True, schema=SCHEMA)
    op.create_index("ix_dbt_invocation", "portal_dbt_runs", ["invocation_id"], schema=SCHEMA)


def downgrade() -> None:
    # Refuse a lossy downgrade while unknown outcomes exist.
    op.alter_column("portal_dbt_runs", "exit_code", nullable=False, schema=SCHEMA)
    op.drop_index("ix_dbt_invocation", table_name="portal_dbt_runs", schema=SCHEMA)
