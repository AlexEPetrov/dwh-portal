"""Keep operator-managed Atlas visibility independent of collection."""

import sqlalchemy as sa

from alembic import op

revision = "0003_atlas_visibility"
down_revision = "0002_dbt_enrichment"
branch_labels = None
depends_on = None
SCHEMA = "sol_dwh_portal"


def upgrade() -> None:
    op.add_column(
        "portal_assets",
        sa.Column("atlas_visible", sa.Boolean(), nullable=False, server_default=sa.true()),
        schema=SCHEMA,
    )


def downgrade() -> None:
    op.drop_column("portal_assets", "atlas_visible", schema=SCHEMA)
