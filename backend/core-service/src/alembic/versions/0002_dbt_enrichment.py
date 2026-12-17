"""Keep dbt metadata and edge claims independent of PostgreSQL discovery."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB, UUID

from alembic import op

revision = "0002_dbt_enrichment"
down_revision = "0001_portal"
branch_labels = None
depends_on = None
SCHEMA = "sol_dwh_portal"


def _scope():
    return (
        sa.Column("project", sa.String(64), primary_key=True),
        sa.Column("environment", sa.String(48), primary_key=True),
    )


def upgrade() -> None:
    op.create_table(
        "portal_dbt_bindings",
        *_scope(),
        sa.Column("unique_id", sa.Text(), primary_key=True),
        sa.Column("asset_id", UUID(), sa.ForeignKey(f"{SCHEMA}.portal_assets.id"), nullable=False),
        sa.Column("attributes", JSONB(), nullable=False),
        schema=SCHEMA,
    )
    op.create_index("ix_dbt_asset", "portal_dbt_bindings", ["asset_id"], schema=SCHEMA)
    op.create_table(
        "portal_dbt_evidence",
        *_scope(),
        sa.Column(
            "relationship_id",
            UUID(),
            sa.ForeignKey(f"{SCHEMA}.portal_relationships.id"),
            primary_key=True,
        ),
        schema=SCHEMA,
    )
    op.create_index("ix_dbt_edge", "portal_dbt_evidence", ["relationship_id"], schema=SCHEMA)


def downgrade() -> None:
    op.drop_table("portal_dbt_evidence", schema=SCHEMA)
    op.drop_table("portal_dbt_bindings", schema=SCHEMA)
    op.execute(f"DELETE FROM {SCHEMA}.portal_relationships WHERE source_provider = 'dbt'")
