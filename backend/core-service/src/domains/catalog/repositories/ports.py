from __future__ import annotations

import datetime
import uuid
from typing import Protocol

from domains.catalog.dbt import DbtSnapshot
from domains.catalog.dbt_asset_telemetry import DbtAssetBinding, DbtAssetTelemetry
from domains.catalog.dbt_history import (
    DbtModelPerformance,
    DbtRunDetail,
    DbtRunHistory,
    DbtRunPage,
    DbtScopeSummary,
)
from domains.catalog.models import (
    Asset,
    AssetColumn,
    AssetCountSummary,
    AssetListEntry,
    AssetQuery,
    AssetSnapshot,
    ChangeCountSummary,
    ChangeEvent,
    ChangeQuery,
    CollectionRun,
    DiscoveryDiagnostic,
    Relationship,
    RelationshipType,
    StorageSummary,
)
from domains.catalog.snapshot_retention import Retention


class PortalStore(Protocol):
    """Snapshot persistence used by Portal API and collectors."""

    def upsert_asset(self, asset: Asset) -> Asset: ...

    def get_asset(self, asset_id: uuid.UUID, *, include_deleted: bool = True) -> Asset | None: ...

    def panorama_assets(self) -> list[Asset]: ...

    def dbt_producer_ids(self) -> set[uuid.UUID]: ...

    def get_assets(self, asset_ids: set[uuid.UUID]) -> list[Asset]: ...

    def find_by_identity(self, source_provider: str, identity_key: str) -> Asset | None: ...

    def find_by_qualified_name(
        self, qualified_name: str, *, include_deleted: bool = False
    ) -> Asset | None: ...

    def list_assets(self, query: AssetQuery) -> tuple[list[Asset], int]: ...

    def list_asset_page(self, query: AssetQuery) -> tuple[list[AssetListEntry], int]: ...

    def count_assets(self) -> AssetCountSummary: ...

    def summarize_storage(self, *, largest_limit: int = 20) -> StorageSummary: ...

    def count_changes(
        self,
        *,
        since: datetime.datetime | None = None,
        until: datetime.datetime | None = None,
    ) -> ChangeCountSummary: ...

    def schema_descriptions(self) -> dict[str, str]: ...

    def replace_columns(self, asset_id: uuid.UUID, columns: list[AssetColumn]) -> None: ...

    def get_columns(self, asset_id: uuid.UUID) -> list[AssetColumn]: ...

    def maintain_snapshots(self, today: datetime.date, *, prune: bool) -> Retention: ...

    def add_snapshot(self, snapshot: AssetSnapshot) -> AssetSnapshot: ...

    def latest_snapshot(self, asset_id: uuid.UUID) -> AssetSnapshot | None: ...

    def recent_snapshots(self, asset_id: uuid.UUID, *, limit: int = 2) -> list[AssetSnapshot]: ...

    def list_snapshots(
        self,
        *,
        asset_id: uuid.UUID | None = None,
        since: datetime.datetime | None = None,
        until: datetime.datetime | None = None,
    ) -> list[AssetSnapshot]: ...

    def aggregate_storage_history(
        self,
        *,
        since: datetime.datetime | None = None,
        until: datetime.datetime | None = None,
    ) -> list[dict]: ...

    def known_dbt_run_ids(self, candidates: set[uuid.UUID] | None = None) -> set[uuid.UUID]: ...

    def add_dbt_run(self, run: DbtRunHistory) -> bool:
        """Insert one immutable run with its results; false for an existing run ID."""
        ...

    def has_dbt_invocation(self, key: uuid.UUID) -> bool: ...

    def get_dbt_run(self, run_id: uuid.UUID) -> DbtRunHistory | None: ...

    def list_dbt_runs(
        self,
        *,
        project: str | None = None,
        environment: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> list[DbtRunHistory]: ...

    def dbt_monitoring_overview(self, since: datetime.datetime) -> list[DbtScopeSummary]: ...

    def dbt_run_page(
        self,
        *,
        project: str | None,
        environment: str | None,
        since: datetime.datetime,
        limit: int,
        offset: int,
    ) -> DbtRunPage: ...

    def dbt_run_detail(
        self, run_id: uuid.UUID, *, limit: int, offset: int
    ) -> DbtRunDetail | None: ...

    def dbt_model_performance(
        self, *, project: str, environment: str, since: datetime.datetime, limit: int
    ) -> list[DbtModelPerformance]: ...

    def list_dbt_asset_bindings(self, asset_id: uuid.UUID) -> list[DbtAssetBinding]: ...

    def get_dbt_asset_telemetry(
        self,
        asset_id: uuid.UUID,
        *,
        project: str,
        environment: str,
        unique_id: str,
        run_id: uuid.UUID | None = None,
    ) -> DbtAssetTelemetry | None: ...

    def dbt_run_manifest_hash(self, run_id: uuid.UUID) -> str | None: ...

    def latest_dbt_lineage_run(self, project: str) -> uuid.UUID | None: ...

    def replace_dbt_snapshot(self, snapshot: DbtSnapshot) -> None: ...

    def upsert_relationship(self, relationship: Relationship) -> Relationship: ...

    def delete_relationships(self, ids: set[uuid.UUID], *, source_provider: str) -> None: ...

    def list_relationships(
        self,
        *,
        asset_id: uuid.UUID | None = None,
        asset_ids: set[uuid.UUID] | None = None,
        types: set[RelationshipType] | None = None,
    ) -> list[Relationship]:
        """List edges touching any selected endpoint, optionally filtered by type."""
        ...

    def add_change(self, event: ChangeEvent) -> ChangeEvent: ...

    def get_change(self, change_id: uuid.UUID) -> ChangeEvent | None: ...

    def list_changes(self, query: ChangeQuery) -> tuple[list[ChangeEvent], int]: ...

    def add_diagnostic(self, diagnostic: DiscoveryDiagnostic) -> DiscoveryDiagnostic: ...

    def list_diagnostics(self, asset_id: uuid.UUID | None = None) -> list[DiscoveryDiagnostic]: ...

    def add_collection_run(self, run: CollectionRun) -> CollectionRun: ...

    def latest_runs(self) -> list[CollectionRun]: ...

    def mark_missing_as_deleted(
        self,
        source_provider: str,
        seen_ids: set[uuid.UUID],
        deleted_at: datetime.datetime,
        asset_types: set[str] | None = None,
    ) -> list[Asset]: ...

    def is_empty(self) -> bool: ...

    def purge(self) -> None: ...
