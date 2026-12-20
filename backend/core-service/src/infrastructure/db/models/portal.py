from __future__ import annotations

import datetime
import uuid
from typing import Any, Dict, Optional

from sqlalchemy import (
    BigInteger,
    DateTime,
    Float,
    ForeignKey,
    Index,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from infrastructure.db.models.base import DB_SCHEMA, Base

PORTAL_SCHEMA = DB_SCHEMA


class PortalAssetDbModel(Base):
    __tablename__ = "portal_assets"
    __table_args__ = (
        UniqueConstraint("source_provider", "identity_key", name="uq_portal_asset_identity"),
        Index("ix_portal_assets_type", "asset_type"),
        Index("ix_portal_assets_qualified_name", "qualified_name"),
        Index("ix_portal_assets_deleted_at", "deleted_at"),
        {"schema": PORTAL_SCHEMA},
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    asset_type: Mapped[str] = mapped_column(String(64))
    atlas_visible: Mapped[bool] = mapped_column(server_default=text("true"))
    qualified_name: Mapped[str] = mapped_column(String(512))
    name: Mapped[str] = mapped_column(String(256))
    description: Mapped[Optional[str]] = mapped_column(Text())
    source_provider: Mapped[str] = mapped_column(String(64))
    native_id: Mapped[Optional[str]] = mapped_column(String(256))
    identity_key: Mapped[str] = mapped_column(String(512))
    first_seen_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True))
    last_seen_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True))
    deleted_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(timezone=True))
    attributes: Mapped[Dict[str, Any]] = mapped_column(type_=JSONB, default=dict)


class PortalAssetColumnDbModel(Base):
    __tablename__ = "portal_asset_columns"
    __table_args__ = (
        UniqueConstraint("asset_id", "ordinal", name="uq_portal_column_ordinal"),
        {"schema": PORTAL_SCHEMA},
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    asset_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey(f"{PORTAL_SCHEMA}.portal_assets.id")
    )
    ordinal: Mapped[int]
    name: Mapped[str] = mapped_column(String(256))
    data_type: Mapped[str] = mapped_column(String(256))
    nullable: Mapped[bool] = mapped_column(default=True)
    description: Mapped[Optional[str]] = mapped_column(Text())


class PortalAssetSnapshotDbModel(Base):
    __tablename__ = "portal_asset_snapshots"
    __table_args__ = (
        Index("ix_portal_snapshots_asset_time", "asset_id", "snapshot_at"),
        {"schema": PORTAL_SCHEMA},
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    asset_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey(f"{PORTAL_SCHEMA}.portal_assets.id")
    )
    snapshot_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True))
    table_bytes: Mapped[Optional[int]] = mapped_column(BigInteger())
    index_bytes: Mapped[Optional[int]] = mapped_column(BigInteger())
    total_bytes: Mapped[Optional[int]] = mapped_column(BigInteger())
    row_estimate: Mapped[Optional[int]] = mapped_column(BigInteger())
    object_count: Mapped[Optional[int]] = mapped_column(BigInteger())
    structure_hash: Mapped[Optional[str]] = mapped_column(String(128))


class PortalRelationshipDbModel(Base):
    __tablename__ = "portal_relationships"
    __table_args__ = (
        UniqueConstraint(
            "from_asset_id",
            "to_asset_id",
            "relationship_type",
            name="uq_portal_relationship",
        ),
        Index("ix_portal_rel_from", "from_asset_id"),
        Index("ix_portal_rel_to", "to_asset_id"),
        {"schema": PORTAL_SCHEMA},
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    from_asset_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey(f"{PORTAL_SCHEMA}.portal_assets.id")
    )
    to_asset_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey(f"{PORTAL_SCHEMA}.portal_assets.id")
    )
    relationship_type: Mapped[str] = mapped_column(String(64))
    source_provider: Mapped[str] = mapped_column(String(64))
    native_id: Mapped[Optional[str]] = mapped_column(String(256))
    attributes: Mapped[Dict[str, Any]] = mapped_column(type_=JSONB, default=dict)


class PortalDbtManifestSnapshot(Base):
    """Content-addressed graph projection, independent of Git and physical catalog."""

    __tablename__ = "portal_dbt_manifest_snapshots"
    __table_args__ = ({"schema": PORTAL_SCHEMA},)
    graph_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    project: Mapped[str] = mapped_column(String(64))
    environment: Mapped[str] = mapped_column(String(48))
    nodes: Mapped[dict] = mapped_column(JSONB)


class PortalDbtRun(Base):
    """Immutable dbt execution header; no dependency on mutable catalog assets."""

    __tablename__ = "portal_dbt_runs"
    __table_args__ = (
        Index("ix_dbt_run_scope_time", "project", "environment", "finished_at"),
        Index("ix_dbt_run_finished", "finished_at"),
        {"schema": PORTAL_SCHEMA},
    )
    run_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    project: Mapped[str] = mapped_column(String(64))
    environment: Mapped[str] = mapped_column(String(48))
    command: Mapped[str] = mapped_column(String(16))
    started_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True))
    exit_code: Mapped[int | None]
    lineage_candidate: Mapped[bool]
    invocation_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    git_commit: Mapped[str | None] = mapped_column(String(64))
    dbt_version: Mapped[str | None] = mapped_column(String(64))
    manifest_sha256: Mapped[str | None] = mapped_column(String(64))
    graph_hash: Mapped[str | None] = mapped_column(
        ForeignKey(
            f"{PORTAL_SCHEMA}.portal_dbt_manifest_snapshots.graph_hash",
            name="fk_dbt_run_graph_hash",
        )
    )
    graph_complete: Mapped[bool | None] = mapped_column()
    artifact_error: Mapped[str | None] = mapped_column(String(32))
    counts: Mapped[dict] = mapped_column(JSONB)
    elapsed_time: Mapped[float | None] = mapped_column(Float())
    artifacts: Mapped[list] = mapped_column(JSONB)
    imported_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True))


class PortalDbtNodeResult(Base):
    """History of individual model, test, snapshot, seed and freshness results."""

    __tablename__ = "portal_dbt_node_results"
    __table_args__ = (Index("ix_dbt_result_resource", "unique_id"), {"schema": PORTAL_SCHEMA})
    run_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey(f"{PORTAL_SCHEMA}.portal_dbt_runs.run_id", ondelete="CASCADE"), primary_key=True
    )
    unique_id: Mapped[str] = mapped_column(Text(), primary_key=True)
    resource_type: Mapped[str] = mapped_column(String(32))
    status: Mapped[str] = mapped_column(String(32))
    execution_time: Mapped[float | None] = mapped_column(Float())
    failures: Mapped[int | None] = mapped_column(BigInteger())
    started_at: Mapped[datetime.datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime.datetime | None] = mapped_column(DateTime(timezone=True))
    max_loaded_at: Mapped[datetime.datetime | None] = mapped_column(DateTime(timezone=True))
    age_seconds: Mapped[float | None] = mapped_column(Float())
    thread_id: Mapped[str | None] = mapped_column(String(128))
    timing: Mapped[list] = mapped_column(JSONB)


class PortalDbtBinding(Base):
    """Physical resolution of one dbt resource, independent of catalog attributes."""

    __tablename__ = "portal_dbt_bindings"
    __table_args__ = (Index("ix_dbt_asset", "asset_id"), {"schema": PORTAL_SCHEMA})
    project: Mapped[str] = mapped_column(String(64), primary_key=True)
    environment: Mapped[str] = mapped_column(String(48), primary_key=True)
    unique_id: Mapped[str] = mapped_column(Text(), primary_key=True)
    asset_id: Mapped[uuid.UUID] = mapped_column(ForeignKey(f"{PORTAL_SCHEMA}.portal_assets.id"))
    attributes: Mapped[dict] = mapped_column(JSONB)


class PortalDbtEvidence(Base):
    """One independent claim per project, environment and canonical edge."""

    __tablename__ = "portal_dbt_evidence"
    __table_args__ = (Index("ix_dbt_edge", "relationship_id"), {"schema": PORTAL_SCHEMA})
    project: Mapped[str] = mapped_column(String(64), primary_key=True)
    environment: Mapped[str] = mapped_column(String(48), primary_key=True)
    relationship_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey(f"{PORTAL_SCHEMA}.portal_relationships.id"), primary_key=True
    )


class PortalChangeEventDbModel(Base):
    __tablename__ = "portal_change_events"
    __table_args__ = (
        Index("ix_portal_changes_asset_time", "asset_id", "detected_at"),
        Index("ix_portal_changes_type_time", "change_type", "detected_at"),
        {"schema": PORTAL_SCHEMA},
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    asset_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey(f"{PORTAL_SCHEMA}.portal_assets.id")
    )
    detected_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True))
    change_type: Mapped[str] = mapped_column(String(64))
    details: Mapped[Dict[str, Any]] = mapped_column(type_=JSONB, default=dict)


class PortalDiscoveryDiagnosticDbModel(Base):
    __tablename__ = "portal_discovery_diagnostics"
    __table_args__ = ({"schema": PORTAL_SCHEMA},)

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    asset_id: Mapped[Optional[uuid.UUID]] = mapped_column(
        UUID(as_uuid=True), ForeignKey(f"{PORTAL_SCHEMA}.portal_assets.id")
    )
    detected_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True))
    severity: Mapped[str] = mapped_column(String(32))
    code: Mapped[str] = mapped_column(String(64))
    message: Mapped[str] = mapped_column(Text())
    details: Mapped[Dict[str, Any]] = mapped_column(type_=JSONB, default=dict)


class PortalCollectionRunDbModel(Base):
    __tablename__ = "portal_collection_runs"
    __table_args__ = (
        Index("ix_portal_runs_name_time", "collector_name", "started_at"),
        {"schema": PORTAL_SCHEMA},
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    collector_name: Mapped[str] = mapped_column(String(64))
    started_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime(timezone=True))
    status: Mapped[str] = mapped_column(String(32))
    message: Mapped[Optional[str]] = mapped_column(Text())
    details: Mapped[Dict[str, Any]] = mapped_column(type_=JSONB, default=dict)
