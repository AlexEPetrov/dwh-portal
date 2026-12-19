"""Create dbt execution history and monitoring tables in their final form."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB, UUID

from alembic import op

revision = "0004_dbt_monitoring"
down_revision = "0003_atlas_visibility"
branch_labels = None
depends_on = None
SCHEMA = "sol_dwh_portal"


def upgrade() -> None:
    op.create_table(
        "portal_dbt_manifest_snapshots",
        sa.Column("graph_hash", sa.String(64), primary_key=True),
        sa.Column("project", sa.String(64), nullable=False),
        sa.Column("environment", sa.String(48), nullable=False),
        sa.Column("nodes", JSONB(), nullable=False),
        schema=SCHEMA,
    )
    op.create_table(
        "portal_dbt_runs",
        sa.Column("run_id", UUID(as_uuid=True), primary_key=True),
        sa.Column("project", sa.String(64), nullable=False),
        sa.Column("environment", sa.String(48), nullable=False),
        sa.Column("command", sa.String(16), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("exit_code", sa.Integer(), nullable=False),
        sa.Column("lineage_candidate", sa.Boolean(), nullable=False),
        sa.Column("invocation_id", UUID(as_uuid=True)),
        sa.Column("git_commit", sa.String(64)),
        sa.Column("dbt_version", sa.String(64)),
        sa.Column("manifest_sha256", sa.String(64)),
        sa.Column(
            "graph_hash", sa.String(64),
            sa.ForeignKey(f"{SCHEMA}.portal_dbt_manifest_snapshots.graph_hash",
                          name="fk_dbt_run_graph_hash"),
        ),
        sa.Column("graph_complete", sa.Boolean()),
        sa.Column("artifact_error", sa.String(32)),
        sa.Column("counts", JSONB(), nullable=False),
        sa.Column("elapsed_time", sa.Float()),
        sa.Column("artifacts", JSONB(), nullable=False),
        sa.Column("imported_at", sa.DateTime(timezone=True), nullable=False),
        schema=SCHEMA,
    )
    op.create_index(
        "ix_dbt_run_scope_time", "portal_dbt_runs",
        ["project", "environment", "finished_at"], schema=SCHEMA,
    )
    op.create_index("ix_dbt_run_finished", "portal_dbt_runs", ["finished_at"], schema=SCHEMA)
    op.create_table(
        "portal_dbt_node_results",
        sa.Column(
            "run_id", UUID(as_uuid=True),
            sa.ForeignKey(f"{SCHEMA}.portal_dbt_runs.run_id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("unique_id", sa.Text(), primary_key=True),
        sa.Column("resource_type", sa.String(32), nullable=False),
        sa.Column("status", sa.String(32), nullable=False),
        sa.Column("execution_time", sa.Float()),
        sa.Column("failures", sa.BigInteger()),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
        sa.Column("max_loaded_at", sa.DateTime(timezone=True)),
        sa.Column("age_seconds", sa.Float()),
        sa.Column("thread_id", sa.String(128)),
        sa.Column("timing", JSONB(), nullable=False),
        schema=SCHEMA,
    )
    op.create_index(
        "ix_dbt_result_resource", "portal_dbt_node_results", ["unique_id"], schema=SCHEMA,
    )


def downgrade() -> None:
    op.drop_table("portal_dbt_node_results", schema=SCHEMA)
    op.drop_table("portal_dbt_runs", schema=SCHEMA)
    op.drop_table("portal_dbt_manifest_snapshots", schema=SCHEMA)
