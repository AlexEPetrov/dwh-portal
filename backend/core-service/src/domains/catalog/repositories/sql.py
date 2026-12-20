from __future__ import annotations

import datetime
import uuid
from collections.abc import Callable
from contextlib import contextmanager
from typing import Iterator

from sqlalchemy import (
    Text,
    and_,
    any_,
    bindparam,
    case,
    column,
    delete,
    func,
    literal,
    null,
    or_,
    select,
    text,
    true,
    tuple_,
    update,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB, UUID
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from domains.catalog.dbt import DbtSnapshot
from domains.catalog.dbt_asset_telemetry import (
    ASSET_HISTORY_LIMIT,
    ASSET_TEST_LIMIT,
    DBT_PRODUCERS,
    DBT_TEST_TYPES,
    TEST_STATUS_PRIORITY,
    DbtAssetBinding,
    DbtAssetExecution,
    DbtAssetTelemetry,
    physical_relation,
)
from domains.catalog.dbt_history import (
    DbtManifestSnapshot,
    DbtModelPerformance,
    DbtNodeResult,
    DbtPublication,
    DbtResourceDefinition,
    DbtRunCounts,
    DbtRunDetail,
    DbtRunHistory,
    DbtRunPage,
    DbtRunSummary,
    DbtScopeSummary,
)
from domains.catalog.models import (
    Asset,
    AssetColumn,
    AssetCountSummary,
    AssetListEntry,
    AssetQuery,
    AssetSnapshot,
    AssetStatus,
    AssetType,
    ChangeCountSummary,
    ChangeEvent,
    ChangeQuery,
    ChangeType,
    CollectionRun,
    CollectorStatus,
    DiscoveryDiagnostic,
    Relationship,
    RelationshipType,
    SchemaStorageRow,
    StorageObjectRow,
    StorageSummary,
)
from domains.catalog.search import SEARCH_WHITESPACE, compact_catalog_text
from domains.catalog.snapshot_retention import Retention, retain_snapshots
from infrastructure.db.models.portal import (
    PORTAL_SCHEMA,
    PortalAssetColumnDbModel,
    PortalAssetDbModel,
    PortalAssetSnapshotDbModel,
    PortalChangeEventDbModel,
    PortalCollectionRunDbModel,
    PortalDbtBinding,
    PortalDbtEvidence,
    PortalDbtManifestSnapshot,
    PortalDbtNodeResult,
    PortalDbtRun,
    PortalDiscoveryDiagnosticDbModel,
    PortalRelationshipDbModel,
)
from infrastructure.db.session_management import SessionProvider

_ASSET_SORT_COLUMNS = {
    "id": PortalAssetDbModel.id,
    "asset_type": PortalAssetDbModel.asset_type,
    "qualified_name": PortalAssetDbModel.qualified_name,
    "name": PortalAssetDbModel.name,
    "description": PortalAssetDbModel.description,
    "source_provider": PortalAssetDbModel.source_provider,
    "native_id": PortalAssetDbModel.native_id,
    "identity_key": PortalAssetDbModel.identity_key,
    "first_seen_at": PortalAssetDbModel.first_seen_at,
    "last_seen_at": PortalAssetDbModel.last_seen_at,
    "deleted_at": PortalAssetDbModel.deleted_at,
}

_STORAGE_TYPE_VALUES = (
    AssetType.TABLE.value,
    AssetType.VIEW.value,
    AssetType.MATERIALIZED_VIEW.value,
    AssetType.STORAGE_LOCATION.value,
)


class _SqlCollectionTransaction:
    def __init__(self, session: Session, store: SqlPortalStore) -> None:
        self._session = session
        self.store = store

    @contextmanager
    def stage(self) -> Iterator[None]:
        with self._session.begin_nested():
            self.store._defer_collection_runs = True
            try:
                yield
            finally:
                self.store._defer_collection_runs = False


class SqlPortalStore:
    """Portal snapshot store backed by app DB schema `sol_dwh_portal` (portal_* tables)."""

    def __init__(
        self,
        session_factory: Callable[[], Session] | None = None,
        *,
        session: Session | None = None,
    ) -> None:
        self._session_factory = session_factory or SessionProvider.create_session
        self._bound_session = session
        self._defer_collection_runs = False

    @contextmanager
    def collection_transaction(self) -> Iterator[_SqlCollectionTransaction]:
        with self._session_factory() as session, session.begin():
            store = SqlPortalStore(session=session)
            yield _SqlCollectionTransaction(session, store)

    @contextmanager
    def _session(self, *, commit: bool = False) -> Iterator[Session]:
        if self._bound_session is not None:
            yield self._bound_session
            if commit:
                self._bound_session.flush()
            return
        session = self._session_factory()
        try:
            yield session
            if commit:
                session.commit()
        except Exception:
            session.rollback()
            raise
        finally:
            session.close()

    def upsert_asset(self, asset: Asset) -> Asset:
        with self._session(commit=True) as session:
            existing = session.scalar(
                select(PortalAssetDbModel).where(
                    PortalAssetDbModel.source_provider == asset.source_provider,
                    PortalAssetDbModel.identity_key == asset.identity_key,
                )
            )
            if existing is not None:
                asset.id = existing.id
                asset.first_seen_at = existing.first_seen_at
                existing.asset_type = asset.asset_type.value
                existing.qualified_name = asset.qualified_name
                existing.name = asset.name
                existing.description = asset.description
                existing.native_id = asset.native_id
                existing.last_seen_at = asset.last_seen_at
                existing.deleted_at = asset.deleted_at
                existing.attributes = dict(asset.attributes or {})
                session.flush()
                return self._asset_from_row(existing)
            row = PortalAssetDbModel(
                id=asset.id,
                asset_type=asset.asset_type.value,
                qualified_name=asset.qualified_name,
                name=asset.name,
                description=asset.description,
                source_provider=asset.source_provider,
                native_id=asset.native_id,
                identity_key=asset.identity_key,
                first_seen_at=asset.first_seen_at,
                last_seen_at=asset.last_seen_at,
                deleted_at=asset.deleted_at,
                attributes=dict(asset.attributes or {}),
            )
            session.add(row)
            session.flush()
            return self._asset_from_row(row)

    def get_asset(self, asset_id: uuid.UUID, *, include_deleted: bool = True) -> Asset | None:
        with self._session() as session:
            row = session.get(PortalAssetDbModel, asset_id)
            if row is None:
                return None
            if not include_deleted and row.deleted_at is not None:
                return None
            return self._asset_from_row(row)

    def panorama_assets(self) -> list[Asset]:
        """Read active non-database nodes without paging or counting."""
        stmt = (
            select(PortalAssetDbModel)
            .where(
                PortalAssetDbModel.deleted_at.is_(None),
                PortalAssetDbModel.asset_type != AssetType.DATABASE.value,
            )
            .execution_options(yield_per=200)
        )
        with self._session() as session:
            return [self._asset_from_row(row) for row in session.scalars(stmt)]

    def get_assets(self, asset_ids: set[uuid.UUID]) -> list[Asset]:
        """Load many assets, including soft-deleted rows, in one query."""
        if not asset_ids:
            return []
        with self._session() as session:
            rows = session.scalars(
                select(PortalAssetDbModel).where(PortalAssetDbModel.id.in_(list(asset_ids)))
            ).all()
            return [self._asset_from_row(row) for row in rows]

    def find_by_identity(self, source_provider: str, identity_key: str) -> Asset | None:
        with self._session() as session:
            row = session.scalar(
                select(PortalAssetDbModel).where(
                    PortalAssetDbModel.source_provider == source_provider,
                    PortalAssetDbModel.identity_key == identity_key,
                )
            )
            return self._asset_from_row(row) if row else None

    def find_by_qualified_name(
        self, qualified_name: str, *, include_deleted: bool = False
    ) -> Asset | None:
        with self._session() as session:
            stmt = select(PortalAssetDbModel).where(
                PortalAssetDbModel.qualified_name == qualified_name
            )
            if not include_deleted:
                stmt = stmt.where(PortalAssetDbModel.deleted_at.is_(None))
            row = session.scalar(stmt)
            return self._asset_from_row(row) if row else None

    def list_assets(self, query: AssetQuery) -> tuple[list[Asset], int]:
        with self._session() as session:
            filtered = self._filtered_assets(query)
            total = session.scalar(select(func.count()).select_from(filtered.subquery())) or 0
            stmt = self._paged(filtered, query)
            rows = session.scalars(stmt).all()
            return [self._asset_from_row(row) for row in rows], int(total)

    def list_asset_page(self, query: AssetQuery) -> tuple[list[AssetListEntry], int]:
        """Load one grid page, its latest snapshot, and its latest change time.

        The page is a single SELECT. The total is a separate COUNT of the same
        filter so an empty page still reports how many rows matched.
        """
        with self._session() as session:
            filtered = self._filtered_assets(query)
            total = session.scalar(select(func.count()).select_from(filtered.subquery())) or 0
            stmt = self._asset_page_stmt(query)
            entries = [
                AssetListEntry(
                    asset=self._asset_from_row(asset_row),
                    snapshot=(
                        self._snapshot_from_row(snapshot_row) if snapshot_row is not None else None
                    ),
                    last_changed_at=changed_at,
                )
                for asset_row, snapshot_row, changed_at in session.execute(stmt).all()
            ]
            return entries, int(total)

    def count_assets(self) -> AssetCountSummary:
        """Count every active asset. Not bounded by list page size."""
        with self._session() as session:
            rows = session.execute(
                select(PortalAssetDbModel.asset_type, func.count())
                .where(PortalAssetDbModel.deleted_at.is_(None))
                .group_by(PortalAssetDbModel.asset_type)
            ).all()
        by_type = {kind.value: 0 for kind in AssetType}
        by_type.update({asset_type: int(count) for asset_type, count in rows})
        tables = by_type.get(AssetType.TABLE.value, 0)
        views = by_type.get(AssetType.VIEW.value, 0) + by_type.get(
            AssetType.MATERIALIZED_VIEW.value, 0
        )
        return AssetCountSummary(
            total=sum(by_type.values()), tables=tables, views=views, by_type=by_type
        )

    def summarize_storage(self, *, largest_limit: int = 20) -> StorageSummary:
        """Aggregate the latest snapshot of each sized active object."""
        with self._session() as session:
            # Reverse index lookup per active asset; preserve all timestamp ties.
            snapshot = PortalAssetSnapshotDbModel
            latest = (
                select(
                    snapshot.asset_id,
                    snapshot.snapshot_at,
                    snapshot.table_bytes,
                    snapshot.index_bytes,
                    snapshot.total_bytes,
                    snapshot.row_estimate,
                )
                .where(snapshot.asset_id == PortalAssetDbModel.id)
                .order_by(snapshot.snapshot_at.desc())
                .fetch(1, with_ties=True)
                .correlate(PortalAssetDbModel)
                .lateral()
            )
            item_total = func.coalesce(
                latest.c.total_bytes,
                func.coalesce(latest.c.table_bytes, 0) + func.coalesce(latest.c.index_bytes, 0),
            )
            schema_name = func.coalesce(
                PortalAssetDbModel.attributes["schema"].astext,
                PortalAssetDbModel.asset_type,
            )
            sized = (
                PortalAssetDbModel.deleted_at.is_(None),
                PortalAssetDbModel.asset_type.in_(_STORAGE_TYPE_VALUES),
            )
            grouped = session.execute(
                select(
                    schema_name,
                    func.max(latest.c.snapshot_at),
                    func.coalesce(func.sum(latest.c.table_bytes), 0),
                    func.coalesce(func.sum(latest.c.index_bytes), 0),
                    func.coalesce(func.sum(item_total), 0),
                )
                .select_from(PortalAssetDbModel)
                .join(latest, latest.c.asset_id == PortalAssetDbModel.id)
                .where(*sized)
                .group_by(func.rollup(schema_name))
                .order_by(func.sum(item_total).desc())
            )
            schema_rows = []
            # schema_name falls back to the non-null asset type; only the rollup is NULL.
            for name, as_of, table_bytes, index_bytes, size in grouped:
                if name is None:
                    totals = (as_of, table_bytes, index_bytes, size)
                else:
                    schema_rows.append(
                        SchemaStorageRow(schema_name=str(name), total_bytes=int(size))
                    )
            largest_stmt = (
                select(
                    PortalAssetDbModel,
                    latest.c.table_bytes,
                    latest.c.index_bytes,
                    latest.c.total_bytes,
                    latest.c.row_estimate,
                )
                .join(latest, latest.c.asset_id == PortalAssetDbModel.id)
                .where(*sized)
                .order_by(item_total.desc(), PortalAssetDbModel.qualified_name.asc())
                .limit(largest_limit)
            )
            largest_rows = session.execute(largest_stmt).all() if largest_limit else []
            largest = []
            for asset_row, table_b, index_b, total_b, row_estimate in largest_rows:
                item_total_bytes = int(
                    total_b if total_b is not None else (table_b or 0) + (index_b or 0)
                )
                largest.append(
                    StorageObjectRow(
                        asset_id=asset_row.id,
                        qualified_name=asset_row.qualified_name,
                        display_name=str(
                            (asset_row.attributes or {}).get("display_name")
                            or asset_row.qualified_name
                        ),
                        asset_type=AssetType(asset_row.asset_type),
                        total_bytes=item_total_bytes,
                        table_bytes=table_b,
                        index_bytes=index_b,
                        row_estimate=row_estimate,
                    )
                )
            return StorageSummary(
                as_of=totals[0],
                table_bytes=int(totals[1] or 0),
                index_bytes=int(totals[2] or 0),
                total_bytes=int(totals[3] or 0),
                by_schema=schema_rows,
                largest_objects=largest,
            )

    def count_changes(
        self,
        *,
        since: datetime.datetime | None = None,
        until: datetime.datetime | None = None,
    ) -> ChangeCountSummary:
        with self._session() as session:
            stmt = select(PortalChangeEventDbModel.change_type, func.count())
            if since is not None:
                stmt = stmt.where(PortalChangeEventDbModel.detected_at >= since)
            if until is not None:
                stmt = stmt.where(PortalChangeEventDbModel.detected_at <= until)
            rows = session.execute(stmt.group_by(PortalChangeEventDbModel.change_type)).all()
        by_type = {change_type: int(count) for change_type, count in rows}
        added = by_type.get(ChangeType.ADDED.value, 0)
        removed = by_type.get(ChangeType.REMOVED.value, 0)
        total = sum(by_type.values())
        return ChangeCountSummary(
            total=total,
            added=added,
            changed=total - added - removed,
            removed=removed,
        )

    def schema_descriptions(self) -> dict[str, str]:
        with self._session() as session:
            rows = session.scalars(
                select(PortalAssetDbModel).where(
                    PortalAssetDbModel.deleted_at.is_(None),
                    PortalAssetDbModel.asset_type == AssetType.SCHEMA.value,
                )
            ).all()
        descriptions: dict[str, str] = {}
        for row in rows:
            if not row.description:
                continue
            name = (row.attributes or {}).get("schema") or row.name
            if isinstance(name, str):
                descriptions[name] = row.description
        return descriptions

    def _asset_page_stmt(self, query: AssetQuery):
        latest_change_at = (
            select(PortalChangeEventDbModel.detected_at)
            .where(PortalChangeEventDbModel.asset_id == PortalAssetDbModel.id)
            .order_by(PortalChangeEventDbModel.detected_at.desc())
            .limit(1)
            .correlate(PortalAssetDbModel)
            .scalar_subquery()
        )
        latest_snapshot_id = (
            select(PortalAssetSnapshotDbModel.id)
            .where(PortalAssetSnapshotDbModel.asset_id == PortalAssetDbModel.id)
            .order_by(PortalAssetSnapshotDbModel.snapshot_at.desc())
            .limit(1)
            .correlate(PortalAssetDbModel)
            .scalar_subquery()
        )
        stmt = select(
            PortalAssetDbModel,
            PortalAssetSnapshotDbModel,
            latest_change_at.label("last_changed_at"),
        ).outerjoin(
            PortalAssetSnapshotDbModel,
            PortalAssetSnapshotDbModel.id == latest_snapshot_id,
        )
        clauses = self._asset_clauses(query)
        if clauses:
            stmt = stmt.where(*clauses)
        return self._paged(stmt, query)

    def _filtered_assets(self, query: AssetQuery):
        stmt = select(PortalAssetDbModel)
        clauses = self._asset_clauses(query)
        if clauses:
            stmt = stmt.where(*clauses)
        return stmt

    @staticmethod
    def _asset_clauses(query: AssetQuery) -> list:
        model = PortalAssetDbModel
        clauses = []
        if query.status == AssetStatus.ACTIVE:
            clauses.append(model.deleted_at.is_(None))
        elif query.status == AssetStatus.DELETED:
            clauses.append(model.deleted_at.is_not(None))
        if query.asset_types:
            clauses.append(model.asset_type.in_([item.value for item in query.asset_types]))
        elif query.asset_type is not None:
            clauses.append(model.asset_type == query.asset_type.value)
        if query.source:
            clauses.append(model.source_provider == query.source)
        if query.q:
            needle = f"%{compact_catalog_text(query.q)}%"

            def matches(column):
                return func.translate(
                    func.lower(func.coalesce(column, "")), SEARCH_WHITESPACE, ""
                ).like(needle)

            clauses.append(
                or_(
                    matches(model.qualified_name),
                    matches(model.name),
                    matches(model.description),
                    select(PortalAssetColumnDbModel.asset_id)
                    .where(
                        PortalAssetColumnDbModel.asset_id == model.id,
                        matches(PortalAssetColumnDbModel.description),
                    )
                    .exists(),
                )
            )
        if query.changed_since is not None:
            changed_ids = select(PortalChangeEventDbModel.asset_id).where(
                PortalChangeEventDbModel.detected_at >= query.changed_since
            )
            clauses.append(model.id.in_(changed_ids))
        if query.database:
            clauses.append(
                or_(
                    model.attributes["database"].astext == query.database,
                    model.qualified_name.startswith(f"{query.database}.", autoescape=True),
                    model.name == query.database,
                )
            )
        if query.schema_name:
            dotted = func.concat(".", model.qualified_name, ".")
            clauses.append(
                or_(
                    model.attributes["schema"].astext == query.schema_name,
                    dotted.contains(f".{query.schema_name}.", autoescape=True),
                )
            )
        return clauses

    @staticmethod
    def _asset_order(query: AssetQuery) -> list:
        reverse = query.sort.startswith("-")
        key = query.sort.lstrip("-")
        if key == "exact_name_first" and query.q:
            model = PortalAssetDbModel
            needle = query.q.strip().lower()
            rank = case(
                (func.lower(model.qualified_name) == needle, 0),
                (func.lower(model.name) == needle, 1),
                else_=2,
            )
            return [rank.asc(), model.qualified_name.asc(), model.id.asc()]
        if key == "status":
            column = case((PortalAssetDbModel.deleted_at.is_(None), 0), else_=1)
        else:
            column = _ASSET_SORT_COLUMNS.get(key, PortalAssetDbModel.qualified_name)
        primary = column.desc() if reverse else column.asc()
        tie = PortalAssetDbModel.id.desc() if reverse else PortalAssetDbModel.id.asc()
        return [primary, tie]

    @staticmethod
    def _paged(stmt, query: AssetQuery):
        offset = max(query.page - 1, 0) * query.page_size
        return (
            stmt.order_by(*SqlPortalStore._asset_order(query)).offset(offset).limit(query.page_size)
        )

    @staticmethod
    def _change_filters(query: ChangeQuery) -> list:
        filters = []
        if query.change_type is not None:
            filters.append(PortalChangeEventDbModel.change_type == query.change_type.value)
        if query.since is not None:
            filters.append(PortalChangeEventDbModel.detected_at >= query.since)
        if query.until is not None:
            filters.append(PortalChangeEventDbModel.detected_at <= query.until)
        if query.asset_id is not None:
            filters.append(PortalChangeEventDbModel.asset_id == query.asset_id)
        return filters

    @staticmethod
    def _changes_count_stmt(query: ChangeQuery):
        stmt = select(func.count()).select_from(PortalChangeEventDbModel)
        filters = SqlPortalStore._change_filters(query)
        if filters:
            stmt = stmt.where(*filters)
        return stmt

    @staticmethod
    def _changes_page_stmt(query: ChangeQuery):
        offset = max(query.page - 1, 0) * query.page_size
        stmt = select(PortalChangeEventDbModel)
        filters = SqlPortalStore._change_filters(query)
        if filters:
            stmt = stmt.where(*filters)
        return (
            stmt.order_by(PortalChangeEventDbModel.detected_at.desc())
            .offset(offset)
            .limit(query.page_size)
        )

    @staticmethod
    def _latest_runs_stmt():
        return (
            select(PortalCollectionRunDbModel)
            .distinct(PortalCollectionRunDbModel.collector_name)
            .order_by(
                PortalCollectionRunDbModel.collector_name,
                PortalCollectionRunDbModel.started_at.desc(),
                PortalCollectionRunDbModel.id.desc(),
            )
        )

    @staticmethod
    def _storage_history_stmt(
        *,
        since: datetime.datetime | None = None,
        until: datetime.datetime | None = None,
    ):
        """Group size snapshots by time. ``NULLIF(..., 0)`` matches ``value or fallback``."""
        table_expr = func.coalesce(func.nullif(PortalAssetSnapshotDbModel.table_bytes, 0), 0)
        index_expr = func.coalesce(func.nullif(PortalAssetSnapshotDbModel.index_bytes, 0), 0)
        total_expr = case(
            (
                and_(
                    PortalAssetSnapshotDbModel.total_bytes.is_not(None),
                    PortalAssetSnapshotDbModel.total_bytes != 0,
                ),
                PortalAssetSnapshotDbModel.total_bytes,
            ),
            else_=table_expr + index_expr,
        )
        stmt = select(
            PortalAssetSnapshotDbModel.snapshot_at,
            func.sum(table_expr).label("table_bytes"),
            func.sum(index_expr).label("index_bytes"),
            func.sum(total_expr).label("total_bytes"),
        ).group_by(PortalAssetSnapshotDbModel.snapshot_at)
        if since is not None:
            stmt = stmt.where(PortalAssetSnapshotDbModel.snapshot_at >= since)
        if until is not None:
            stmt = stmt.where(PortalAssetSnapshotDbModel.snapshot_at <= until)
        return stmt.order_by(PortalAssetSnapshotDbModel.snapshot_at)

    def replace_columns(self, asset_id: uuid.UUID, columns: list[AssetColumn]) -> None:
        with self._session(commit=True) as session:
            session.execute(
                delete(PortalAssetColumnDbModel).where(
                    PortalAssetColumnDbModel.asset_id == asset_id
                )
            )
            for column in columns:
                session.add(
                    PortalAssetColumnDbModel(
                        asset_id=asset_id,
                        ordinal=column.ordinal,
                        name=column.name,
                        data_type=column.data_type,
                        nullable=column.nullable,
                        description=column.description,
                    )
                )

    def get_columns(self, asset_id: uuid.UUID) -> list[AssetColumn]:
        with self._session() as session:
            rows = session.scalars(
                select(PortalAssetColumnDbModel)
                .where(PortalAssetColumnDbModel.asset_id == asset_id)
                .order_by(PortalAssetColumnDbModel.ordinal)
            ).all()
            return [self._column_from_row(row) for row in rows]

    def maintain_snapshots(self, today: datetime.date, *, prune: bool) -> Retention:
        """Stream narrow keys and delete redundant rows in one rollback-safe transaction."""
        snapshot = PortalAssetSnapshotDbModel
        keys = (snapshot.asset_id, snapshot.snapshot_at, snapshot.id)
        stmt = select(*keys).order_by(*keys).execution_options(yield_per=1000)
        with self._session(commit=prune) as session:

            def remove(ids: list[uuid.UUID]) -> int:
                command = delete(snapshot.__table__).where(snapshot.id.in_(ids))
                return session.execute(command).rowcount

            with session.execute(stmt) as rows:
                return retain_snapshots(rows, today, remove if prune else None)

    def add_snapshot(self, snapshot: AssetSnapshot) -> AssetSnapshot:
        with self._session(commit=True) as session:
            row = PortalAssetSnapshotDbModel(
                id=snapshot.id,
                asset_id=snapshot.asset_id,
                snapshot_at=snapshot.snapshot_at,
                table_bytes=snapshot.table_bytes,
                index_bytes=snapshot.index_bytes,
                total_bytes=snapshot.total_bytes,
                row_estimate=snapshot.row_estimate,
                object_count=snapshot.object_count,
                structure_hash=snapshot.structure_hash,
            )
            session.add(row)
            session.flush()
            return self._snapshot_from_row(row)

    def latest_snapshot(self, asset_id: uuid.UUID) -> AssetSnapshot | None:
        rows = self.recent_snapshots(asset_id, limit=1)
        return rows[0] if rows else None

    def recent_snapshots(self, asset_id: uuid.UUID, *, limit: int = 2) -> list[AssetSnapshot]:
        """Return the newest snapshots for one asset, newest first."""
        with self._session() as session:
            rows = session.scalars(self._recent_snapshots_stmt(asset_id, limit)).all()
            return [self._snapshot_from_row(row) for row in rows]

    @staticmethod
    def _recent_snapshots_stmt(asset_id: uuid.UUID, limit: int):
        return (
            select(PortalAssetSnapshotDbModel)
            .where(PortalAssetSnapshotDbModel.asset_id == asset_id)
            .order_by(PortalAssetSnapshotDbModel.snapshot_at.desc())
            .limit(limit)
        )

    def list_snapshots(
        self,
        *,
        asset_id: uuid.UUID | None = None,
        since: datetime.datetime | None = None,
        until: datetime.datetime | None = None,
    ) -> list[AssetSnapshot]:
        with self._session() as session:
            stmt = select(PortalAssetSnapshotDbModel)
            if asset_id is not None:
                stmt = stmt.where(PortalAssetSnapshotDbModel.asset_id == asset_id)
            if since is not None:
                stmt = stmt.where(PortalAssetSnapshotDbModel.snapshot_at >= since)
            if until is not None:
                stmt = stmt.where(PortalAssetSnapshotDbModel.snapshot_at <= until)
            stmt = stmt.order_by(PortalAssetSnapshotDbModel.snapshot_at)
            return [self._snapshot_from_row(row) for row in session.scalars(stmt).all()]

    def aggregate_storage_history(
        self,
        *,
        since: datetime.datetime | None = None,
        until: datetime.datetime | None = None,
    ) -> list[dict]:
        """Sum snapshot bytes by time in SQL. Zero bytes count as missing."""
        with self._session() as session:
            rows = session.execute(self._storage_history_stmt(since=since, until=until)).all()
        return [
            {
                "snapshot_at": row.snapshot_at,
                "table_bytes": int(row.table_bytes or 0),
                "index_bytes": int(row.index_bytes or 0),
                "total_bytes": int(row.total_bytes or 0),
            }
            for row in rows
        ]

    def known_dbt_run_ids(self, candidates: set[uuid.UUID] | None = None) -> set[uuid.UUID]:
        """Probe only retained publication IDs, never read historical artifact contents."""
        if candidates is not None and not candidates:
            return set()
        stmt = select(PortalDbtRun.run_id)
        with self._session() as session:
            if candidates is None:
                return set(session.scalars(stmt))
            ids = list(candidates)
            known = set()
            for start in range(0, len(ids), 1000):
                known.update(
                    session.scalars(stmt.where(PortalDbtRun.run_id.in_(ids[start : start + 1000])))
                )
            return known

    def add_dbt_run(self, run: DbtRunHistory) -> bool:
        """Atomically insert header and result rows; concurrent imports cannot duplicate them."""
        p = run.publication
        header = p.model_dump(exclude={"version"})
        header.update(
            lineage_candidate=p.lineage_candidate,
            invocation_id=run.invocation_id,
            graph_hash=run.graph_hash,
            graph_complete=run.graph_complete,
            counts=run.counts.model_dump(),
            dbt_version=run.dbt_version,
            manifest_sha256=run.manifest_sha256,
            elapsed_time=run.elapsed_time,
            imported_at=run.imported_at,
        )
        with self._session(commit=True) as session:
            if run.snapshot is not None:
                session.execute(
                    pg_insert(PortalDbtManifestSnapshot.__table__)
                    .values(**run.snapshot.model_dump(mode="json"))
                    .on_conflict_do_nothing(index_elements=["graph_hash"])
                )
            stmt = (
                pg_insert(PortalDbtRun.__table__)
                .values(**header)
                .on_conflict_do_nothing(index_elements=["run_id"])
                .returning(PortalDbtRun.run_id)
            )
            if session.scalar(stmt) is None:
                return False
            for start in range(0, len(run.results), 500):
                session.execute(
                    PortalDbtNodeResult.__table__.insert(),
                    [
                        {
                            "run_id": p.run_id,
                            **r.model_dump(exclude={"timing"}),
                            "timing": [t.model_dump(mode="json") for t in r.timing],
                        }
                        for r in run.results[start : start + 500]
                    ],
                )
            return True

    @staticmethod
    def _dbt_run_from_row(row, results=(), snapshot=None):
        publication = DbtPublication(
            version=1,
            run_id=row.run_id,
            project=row.project,
            environment=row.environment,
            command=row.command,
            started_at=row.started_at,
            finished_at=row.finished_at,
            exit_code=row.exit_code,
            git_commit=row.git_commit,
            artifacts=row.artifacts,
            artifact_error=row.artifact_error,
        )
        return DbtRunHistory(
            publication=publication,
            invocation_id=row.invocation_id,
            dbt_version=row.dbt_version,
            manifest_sha256=row.manifest_sha256,
            graph_hash=row.graph_hash,
            graph_complete=row.graph_complete,
            snapshot=snapshot,
            counts=DbtRunCounts.model_validate(row.counts),
            elapsed_time=row.elapsed_time,
            imported_at=row.imported_at,
            results=[DbtNodeResult.model_validate(r, from_attributes=True) for r in results],
        )

    def get_dbt_run(self, run_id: uuid.UUID) -> DbtRunHistory | None:
        """Return one invocation with its result rows."""
        with self._session() as session:
            row = session.get(PortalDbtRun, run_id)
            if row is None:
                return None
            results = session.scalars(
                select(PortalDbtNodeResult)
                .where(PortalDbtNodeResult.run_id == run_id)
                .order_by(PortalDbtNodeResult.unique_id)
            )
            graph = (
                session.get(PortalDbtManifestSnapshot, row.graph_hash) if row.graph_hash else None
            )
            snapshot = (
                DbtManifestSnapshot.model_validate(graph, from_attributes=True) if graph else None
            )
            return self._dbt_run_from_row(row, results, snapshot)

    def list_dbt_runs(
        self,
        *,
        project: str | None = None,
        environment: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> list[DbtRunHistory]:
        """Page run headers without fetching large result sets."""
        stmt = select(PortalDbtRun)
        if project is not None:
            stmt = stmt.where(PortalDbtRun.project == project)
        if environment is not None:
            stmt = stmt.where(PortalDbtRun.environment == environment)
        stmt = (
            stmt.order_by(PortalDbtRun.finished_at.desc(), PortalDbtRun.run_id.desc())
            .offset(max(0, offset))
            .limit(min(200, max(1, limit)))
        )
        with self._session() as session:
            return [self._dbt_run_from_row(row) for row in session.scalars(stmt)]

    def dbt_monitoring_overview(self, since: datetime.datetime) -> list[DbtScopeSummary]:
        """Read latest header by scope and aggregate only period headers, not result rows."""
        run = PortalDbtRun
        latest = (
            select(run)
            .distinct(run.project, run.environment)
            .order_by(run.project, run.environment, run.finished_at.desc(), run.run_id.desc())
        )
        count_columns = ["model_errors", "test_failed", "test_errors", "test_warned"]
        period = (
            select(
                run.project,
                run.environment,
                func.count().label("runs"),
                func.count().filter(run.exit_code == 0).label("successful_runs"),
                func.count().filter(run.exit_code.is_(None)).label("unknown_runs"),
                func.count().filter(run.artifact_error.is_not(None)).label("incomplete_runs"),
                *(func.sum(run.counts[name].as_integer()).label(name) for name in count_columns),
            )
            .where(run.finished_at >= since)
            .group_by(run.project, run.environment)
        )
        with self._session() as session:
            sums = {(r.project, r.environment): r._mapping for r in session.execute(period)}
            out = []
            for row in session.scalars(latest):
                stats = dict(sums.get((row.project, row.environment), {}))
                stats.pop("project", None)
                stats.pop("environment", None)
                out.append(
                    DbtScopeSummary(
                        project=row.project,
                        environment=row.environment,
                        latest=DbtRunSummary.from_run(self._dbt_run_from_row(row)),
                        **{k: int(v or 0) for k, v in stats.items()},
                    )
                )
            return out

    def dbt_run_page(self, *, project, environment, since, limit, offset) -> DbtRunPage:
        run = PortalDbtRun
        predicates = [run.finished_at >= since]
        if project is not None:
            predicates.append(run.project == project)
        if environment is not None:
            predicates.append(run.environment == environment)
        stmt = (
            select(run)
            .where(*predicates)
            .order_by(run.finished_at.desc(), run.run_id.desc())
            .offset(offset)
            .limit(limit)
        )
        with self._session() as session:
            total = session.scalar(select(func.count()).select_from(run).where(*predicates))
            items = [
                DbtRunSummary.from_run(self._dbt_run_from_row(row)) for row in session.scalars(stmt)
            ]
        return DbtRunPage(items=items, total=total or 0, limit=limit, offset=offset)

    def dbt_run_detail(self, run_id, *, limit, offset) -> DbtRunDetail | None:
        """Read only a bounded result page and its graph definitions."""
        node = PortalDbtNodeResult
        with self._session() as session:
            row = session.get(PortalDbtRun, run_id)
            if row is None:
                return None
            stmt = (
                select(node)
                .where(node.run_id == run_id)
                .order_by(node.started_at.asc().nulls_last(), node.unique_id)
                .offset(offset)
                .limit(limit)
            )
            results = [
                DbtNodeResult.model_validate(r, from_attributes=True) for r in session.scalars(stmt)
            ]
            resources = {}
            if row.graph_hash and results:
                graph = PortalDbtManifestSnapshot
                entries = (
                    func.jsonb_each(graph.nodes)
                    .table_valued(column("key", Text), column("value", JSONB))
                    .lateral()
                )
                graph_stmt = (
                    select(entries.c.key, entries.c.value)
                    .select_from(graph)
                    .join(entries, true())
                    .where(
                        graph.graph_hash == row.graph_hash,
                        entries.c.key.in_([r.unique_id for r in results]),
                    )
                )
                resources = {
                    key: DbtResourceDefinition.model_validate(value)
                    for key, value in session.execute(graph_stmt)
                }
            return DbtRunDetail(
                run=DbtRunSummary.from_run(self._dbt_run_from_row(row)),
                results=results,
                resources=resources,
                total=int(row.counts["results"]),
                limit=limit,
                offset=offset,
            )

    def dbt_model_performance(self, *, project, environment, since, limit):
        """Exact period aggregates of successful executions, excluding skipped/failed rows."""
        run, result = PortalDbtRun, PortalDbtNodeResult
        samples = (
            select(
                result.unique_id,
                result.execution_time,
                run.finished_at,
                func.row_number()
                .over(
                    partition_by=result.unique_id,
                    order_by=(run.finished_at.desc(), run.run_id.desc()),
                )
                .label("rank"),
            )
            .join(run, result.run_id == run.run_id)
            .where(
                run.project == project,
                run.environment == environment,
                run.finished_at >= since,
                run.command.in_(("build", "run")),
                result.resource_type == "model",
                result.status == "success",
                result.execution_time.is_not(None),
            )
            .subquery()
        )
        seconds = samples.c.execution_time
        stmt = (
            select(
                samples.c.unique_id,
                func.count().label("executions"),
                func.avg(seconds).label("mean_seconds"),
                func.percentile_cont(0.95).within_group(seconds).label("p95_seconds"),
                func.max(seconds).label("max_seconds"),
                func.max(seconds).filter(samples.c.rank == 1).label("latest_seconds"),
                func.max(samples.c.finished_at).label("latest_at"),
            )
            .group_by(samples.c.unique_id)
            .order_by(text("p95_seconds DESC"), samples.c.unique_id)
            .limit(limit)
        )
        with self._session() as session:
            return [DbtModelPerformance.model_validate(r._mapping) for r in session.execute(stmt)]

    @staticmethod
    def _dbt_producer_filters():
        attrs = PortalDbtBinding.attributes
        return (
            attrs["resource_type"].as_string().in_(DBT_PRODUCERS),
            attrs["materialized"].as_string().is_distinct_from("ephemeral"),
        )

    def dbt_producer_ids(self) -> set[uuid.UUID]:
        """Read current producer claims in one query, independent of run history."""
        stmt = select(PortalDbtBinding.asset_id).where(*self._dbt_producer_filters()).distinct()
        with self._session() as session:
            return set(session.scalars(stmt))

    @staticmethod
    def _dbt_asset_binding_stmt(asset_id):
        binding, asset = PortalDbtBinding, PortalAssetDbModel
        return (
            select(binding, asset)
            .join(asset, asset.id == binding.asset_id)
            .where(
                binding.asset_id == asset_id,
                *SqlPortalStore._dbt_producer_filters(),
            )
        )

    def list_dbt_asset_bindings(self, asset_id: uuid.UUID) -> list[DbtAssetBinding]:
        """Use the asset binding index; never scan dbt run history for tab discovery."""
        binding = PortalDbtBinding
        stmt = self._dbt_asset_binding_stmt(asset_id).order_by(
            binding.project, binding.environment, binding.unique_id
        )
        with self._session() as session:
            return [
                DbtAssetBinding.from_attributes(
                    row.project, row.environment, row.unique_id, row.attributes
                )
                for row, asset in session.execute(stmt)
                if physical_relation(asset) is not None
            ]

    def get_dbt_asset_telemetry(
        self,
        asset_id: uuid.UUID,
        *,
        project: str,
        environment: str,
        unique_id: str,
        run_id: uuid.UUID | None = None,
    ) -> DbtAssetTelemetry | None:
        """Read bounded producer and test-only history, with exact historical relation."""
        binding, run, result, graph = (
            PortalDbtBinding,
            PortalDbtRun,
            PortalDbtNodeResult,
            PortalDbtManifestSnapshot,
        )
        with self._session() as session:
            current = session.execute(
                self._dbt_asset_binding_stmt(asset_id).where(
                    binding.project == project,
                    binding.environment == environment,
                    binding.unique_id == unique_id,
                )
            ).one_or_none()
            if current is None:
                return None
            row, asset = current
            relation = physical_relation(asset)
            if relation is None:
                return None
            bound = DbtAssetBinding.from_attributes(project, environment, unique_id, row.attributes)
            definition = graph.nodes[unique_id]
            scope = (
                run.project == project,
                run.environment == environment,
                run.graph_complete.is_(True),
            )
            physical = (
                definition["relation"] == literal(relation, type_=JSONB),
                definition["resource_type"].as_string() == bound.resource_type,
                definition["materialization"].as_string().is_distinct_from("ephemeral"),
            )
            common = (
                run.run_id,
                run.finished_at.label("run_finished_at"),
                run.command,
                run.artifact_error,
            )
            producer_stmt = (
                select(
                    *common,
                    result.status,
                    result.execution_time,
                    result.finished_at,
                    run.graph_hash,
                )
                .select_from(result)
                .join(run, result.run_id == run.run_id)
                .join(graph, graph.graph_hash == run.graph_hash)
                .where(
                    result.unique_id == unique_id,
                    result.resource_type == bound.resource_type,
                    run.command.in_(("build", "run")),
                    *scope,
                    *physical,
                )
            )
            # Test-only invocations have no model-result row. Resolve directly dependent
            # test IDs once per distinct archived graph used by an actual test run.
            test_graph_hashes = (
                select(run.graph_hash).where(*scope, run.command == "test").distinct()
            )
            entries = (
                func.jsonb_each(graph.nodes)
                .table_valued(column("key", Text), column("value", JSONB))
                .lateral()
            )
            test_kind = entries.c.value["resource_type"].as_string()
            test_resources = (
                select(
                    graph.graph_hash,
                    entries.c.key.label("unique_id"),
                    test_kind.label("resource_type"),
                )
                .select_from(graph)
                .join(entries, true())
                .where(
                    graph.project == project,
                    graph.environment == environment,
                    graph.graph_hash.in_(test_graph_hashes),
                    *physical,
                    test_kind.in_(DBT_TEST_TYPES),
                    func.jsonb_exists(entries.c.value["depends_on"], unique_id),
                )
                .cte("asset_test_resources")
                .prefix_with("MATERIALIZED", dialect="postgresql")
            )
            has_tests = (
                select(literal(1))
                .select_from(result)
                .join(
                    test_resources,
                    and_(
                        test_resources.c.unique_id == result.unique_id,
                        test_resources.c.resource_type == result.resource_type,
                    ),
                )
                .where(result.run_id == run.run_id, test_resources.c.graph_hash == run.graph_hash)
                .correlate(run)
                .exists()
            )
            test_stmt = (
                select(
                    *common,
                    null().label("status"),
                    null().label("execution_time"),
                    null().label("finished_at"),
                    run.graph_hash,
                )
                .select_from(run)
                .where(*scope, run.command == "test", has_tests)
            )
            # Each indexed stream is bounded independently; the merged page is
            # exactly the newest ASSET_HISTORY_LIMIT relevant invocations.
            order = (run.finished_at.desc(), run.run_id.desc())
            records = sorted(
                [
                    *session.execute(
                        producer_stmt.order_by(*order).limit(ASSET_HISTORY_LIMIT)
                    ).all(),
                    *session.execute(test_stmt.order_by(*order).limit(ASSET_HISTORY_LIMIT)).all(),
                ],
                key=lambda r: (r.run_finished_at, r.run_id),
                reverse=True,
            )[:ASSET_HISTORY_LIMIT]
            telemetry = DbtAssetTelemetry(
                binding=bound,
                history=[DbtAssetExecution.model_validate(r._mapping) for r in records],
            )
            selected = (
                next((r for r in records if r.run_id == run_id), None)
                if run_id
                else (records[0] if records else None)
            )
            # A previously selected invocation may have moved out of the recent
            # page while new results arrived. Still validate it against its graph.
            if run_id is not None and selected is None:
                selected = session.execute(producer_stmt.where(run.run_id == run_id)).one_or_none()
                if selected is None:
                    selected = session.execute(test_stmt.where(run.run_id == run_id)).one_or_none()
                if selected is None:
                    return None
            if selected is None:
                return telemetry
            telemetry.selected = DbtAssetExecution.model_validate(selected._mapping)
            # Expand only the selected invocation's archived graph; counts are
            # exact and the displayed detail page is bounded independently.
            related = (
                select(entries.c.key.label("unique_id"), test_kind.label("resource_type"))
                .select_from(graph)
                .join(entries, true())
                .where(
                    graph.graph_hash == selected.graph_hash,
                    test_kind.in_(DBT_TEST_TYPES),
                    func.jsonb_exists(entries.c.value["depends_on"], unique_id),
                )
                .cte("related_tests")
                .prefix_with("MATERIALIZED", dialect="postgresql")
            )
            matches = and_(
                related.c.unique_id == result.unique_id,
                related.c.resource_type == result.resource_type,
            )
            counts = (
                select(result.status, func.count())
                .select_from(result)
                .join(related, matches)
                .where(result.run_id == selected.run_id)
                .group_by(result.status)
            )
            telemetry.test_status_counts = dict(session.execute(counts).all())
            tests = (
                select(result)
                .join(related, matches)
                .where(result.run_id == selected.run_id)
                .order_by(
                    case(TEST_STATUS_PRIORITY, value=result.status, else_=3), result.unique_id
                )
                .limit(ASSET_TEST_LIMIT)
            )
            telemetry.tests = [
                DbtNodeResult.model_validate(r, from_attributes=True)
                for r in session.scalars(tests)
            ]
            return telemetry

    def has_dbt_invocation(self, key: uuid.UUID) -> bool:
        """Check invocation identity without reading node telemetry."""
        with self._session() as session:
            return (
                session.scalar(
                    select(PortalDbtRun.run_id).where(PortalDbtRun.invocation_id == key).limit(1)
                )
                is not None
            )

    def dbt_run_manifest_hash(self, run_id: uuid.UUID) -> str | None:
        """Read the archived digest without materializing the node result list."""
        with self._session() as session:
            return session.scalar(
                select(PortalDbtRun.manifest_sha256).where(PortalDbtRun.run_id == run_id)
            )

    def latest_dbt_lineage_run(self, project: str) -> uuid.UUID | None:
        """Prevent archived or out-of-order bundles from replacing a newer snapshot."""
        with self._session() as session:
            return session.scalar(
                select(PortalDbtRun.run_id)
                .where(
                    PortalDbtRun.project == project,
                    PortalDbtRun.environment == "prod",
                    PortalDbtRun.lineage_candidate.is_(True),
                )
                .order_by(PortalDbtRun.finished_at.desc(), PortalDbtRun.run_id.desc())
                .limit(1)
            )

    def replace_dbt_snapshot(self, snapshot: DbtSnapshot) -> None:
        """Publish one complete target atomically, never overwriting another provider."""
        binding = PortalDbtBinding.__table__
        evidence = PortalDbtEvidence.__table__
        edge = PortalRelationshipDbModel.__table__
        project, environment = snapshot.scope
        kind = RelationshipType.DERIVED_FROM.value
        with self._session(commit=True) as session:
            assets = PortalAssetDbModel.__table__

            def scope(table):
                return (
                    table.c.attributes["project"].as_string() == project,
                    table.c.attributes["environment"].as_string() == environment,
                )

            session.execute(
                delete(edge).where(edge.c.source_provider == "dbt_catalog", *scope(edge))
            )
            session.execute(
                assets.update()
                .where(
                    assets.c.source_provider == "dbt",
                    *scope(assets),
                    assets.c.deleted_at.is_(None),
                    assets.c.id.not_in([a.id for a in snapshot.catalog]),
                )
                .values(
                    deleted_at=snapshot.catalog[0].last_seen_at if snapshot.catalog else func.now()
                )
            )
            if snapshot.catalog:
                insert_asset = pg_insert(assets)
                session.execute(
                    insert_asset.on_conflict_do_update(
                        index_elements=[assets.c.source_provider, assets.c.identity_key],
                        set_={
                            k: insert_asset.excluded[k]
                            for k in (
                                "name",
                                "qualified_name",
                                "last_seen_at",
                                "deleted_at",
                                "attributes",
                            )
                        },
                    ),
                    [item.model_dump() for item in snapshot.catalog],
                )
            if snapshot.links:
                session.execute(
                    pg_insert(edge).on_conflict_do_nothing(),
                    [link.model_dump() for link in snapshot.links],
                )
            for table in (binding, evidence):
                session.execute(
                    delete(table).where(
                        table.c.project == project, table.c.environment == environment
                    )
                )
            bindings = list(snapshot.bindings.items())
            for start in range(0, len(bindings), 500):
                session.execute(
                    binding.insert(),
                    [
                        dict(
                            project=project,
                            environment=environment,
                            unique_id=uid,
                            asset_id=asset_id,
                            attributes=attrs,
                        )
                        for uid, (asset_id, attrs) in bindings[start : start + 500]
                    ],
                )
            pairs = sorted(snapshot.edges)
            endpoints = (edge.c.from_asset_id, edge.c.to_asset_id)
            for start in range(0, len(pairs), 500):
                batch = pairs[start : start + 500]
                insert = pg_insert(edge).on_conflict_do_nothing(
                    index_elements=[*endpoints, edge.c.relationship_type]
                )
                session.execute(
                    insert,
                    [
                        dict(
                            id=uuid.uuid4(),
                            from_asset_id=src,
                            to_asset_id=dst,
                            relationship_type=kind,
                            source_provider="dbt",
                            attributes={},
                        )
                        for src, dst in batch
                    ],
                )
                claims = select(literal(project), literal(environment), edge.c.id).where(
                    edge.c.relationship_type == kind, tuple_(*endpoints).in_(batch)
                )
                session.execute(
                    evidence.insert().from_select(
                        ["project", "environment", "relationship_id"], claims
                    )
                )
            claimed = (
                select(evidence.c.relationship_id)
                .where(evidence.c.relationship_id == edge.c.id)
                .exists()
            )
            session.execute(delete(edge).where(edge.c.source_provider == "dbt", ~claimed))

    def upsert_relationship(self, relationship: Relationship) -> Relationship:
        with self._session(commit=True) as session:
            existing = session.scalar(
                select(PortalRelationshipDbModel).where(
                    PortalRelationshipDbModel.from_asset_id == relationship.from_asset_id,
                    PortalRelationshipDbModel.to_asset_id == relationship.to_asset_id,
                    PortalRelationshipDbModel.relationship_type
                    == relationship.relationship_type.value,
                )
            )
            if existing is not None:
                relationship.id = existing.id
                existing.source_provider = relationship.source_provider
                existing.native_id = relationship.native_id
                existing.attributes = dict(relationship.attributes or {})
                session.flush()
                return self._relationship_from_row(existing)
            row = PortalRelationshipDbModel(
                id=relationship.id,
                from_asset_id=relationship.from_asset_id,
                to_asset_id=relationship.to_asset_id,
                relationship_type=relationship.relationship_type.value,
                source_provider=relationship.source_provider,
                native_id=relationship.native_id,
                attributes=dict(relationship.attributes or {}),
            )
            session.add(row)
            session.flush()
            return self._relationship_from_row(row)

    def delete_relationships(self, ids: set[uuid.UUID], *, source_provider: str) -> None:
        if not ids:
            return
        ordered = sorted(ids, key=str)
        with self._session(commit=True) as session:
            for start in range(0, len(ordered), 500):
                edge = PortalRelationshipDbModel.__table__
                claims = PortalDbtEvidence.__table__
                selected = (
                    edge.c.id.in_(ordered[start : start + 500]),
                    edge.c.source_provider == source_provider,
                )
                claimed = (
                    select(claims.c.relationship_id)
                    .where(claims.c.relationship_id == edge.c.id)
                    .exists()
                )
                session.execute(
                    update(edge)
                    .where(*selected, claimed)
                    .values(source_provider="dbt", native_id=None, attributes={})
                )
                session.execute(delete(edge).where(*selected, ~claimed))

    def list_relationships(
        self,
        *,
        asset_id: uuid.UUID | None = None,
        asset_ids: set[uuid.UUID] | None = None,
        types: set[RelationshipType] | None = None,
    ) -> list[Relationship]:
        """Filter edges by either endpoint in PostgreSQL before loading rows."""
        if asset_ids is not None and asset_id is not None:
            asset_ids = asset_ids & {asset_id}
        if asset_ids is not None and not asset_ids:
            return []
        with self._session() as session:
            stmt = select(PortalRelationshipDbModel)
            if asset_ids is not None:
                # One array bind keeps wide frontiers below PostgreSQL's parameter limit.
                endpoints = bindparam("endpoint_ids", list(asset_ids), type_=ARRAY(UUID()))
                stmt = stmt.where(
                    or_(
                        PortalRelationshipDbModel.from_asset_id == any_(endpoints),
                        PortalRelationshipDbModel.to_asset_id == any_(endpoints),
                    )
                )
            elif asset_id is not None:
                stmt = stmt.where(
                    or_(
                        PortalRelationshipDbModel.from_asset_id == asset_id,
                        PortalRelationshipDbModel.to_asset_id == asset_id,
                    )
                )
            if types is not None:
                stmt = stmt.where(
                    PortalRelationshipDbModel.relationship_type.in_([item.value for item in types])
                )
            rows = session.scalars(stmt.execution_options(yield_per=200))
            return [self._relationship_from_row(row) for row in rows]

    def add_change(self, event: ChangeEvent) -> ChangeEvent:
        with self._session(commit=True) as session:
            row = PortalChangeEventDbModel(
                id=event.id,
                asset_id=event.asset_id,
                detected_at=event.detected_at,
                change_type=event.change_type.value,
                details=dict(event.details or {}),
            )
            session.add(row)
            session.flush()
            return self._change_from_row(row)

    def get_change(self, change_id: uuid.UUID) -> ChangeEvent | None:
        with self._session() as session:
            row = session.get(PortalChangeEventDbModel, change_id)
            return self._change_from_row(row) if row else None

    def list_changes(self, query: ChangeQuery) -> tuple[list[ChangeEvent], int]:
        with self._session() as session:
            total = int(session.scalar(self._changes_count_stmt(query)) or 0)
            rows = session.scalars(self._changes_page_stmt(query)).all()
            return [self._change_from_row(row) for row in rows], total

    def add_diagnostic(self, diagnostic: DiscoveryDiagnostic) -> DiscoveryDiagnostic:
        with self._session(commit=True) as session:
            row = PortalDiscoveryDiagnosticDbModel(
                id=diagnostic.id,
                asset_id=diagnostic.asset_id,
                detected_at=diagnostic.detected_at,
                severity=diagnostic.severity,
                code=diagnostic.code,
                message=diagnostic.message,
                details=dict(diagnostic.details or {}),
            )
            session.add(row)
            session.flush()
            return self._diagnostic_from_row(row)

    def list_diagnostics(self, asset_id: uuid.UUID | None = None) -> list[DiscoveryDiagnostic]:
        with self._session() as session:
            stmt = select(PortalDiscoveryDiagnosticDbModel)
            if asset_id is not None:
                stmt = stmt.where(PortalDiscoveryDiagnosticDbModel.asset_id == asset_id)
            return [self._diagnostic_from_row(row) for row in session.scalars(stmt).all()]

    def add_collection_run(self, run: CollectionRun) -> CollectionRun:
        if self._defer_collection_runs:
            # The workflow writes the returned status after releasing or rolling back the savepoint.
            # A failed SQL operation may leave the stage session unusable until that rollback.
            return run
        with self._session(commit=True) as session:
            row = PortalCollectionRunDbModel(
                id=run.id,
                collector_name=run.collector_name,
                started_at=run.started_at,
                finished_at=run.finished_at,
                status=run.status.value,
                message=run.message,
                details=dict(run.details or {}),
            )
            session.add(row)
            session.flush()
            return self._run_from_row(row)

    def latest_runs(self) -> list[CollectionRun]:
        """Return the newest run of each collector without reading older runs."""
        with self._session() as session:
            rows = session.scalars(self._latest_runs_stmt()).all()
            return [self._run_from_row(row) for row in rows]

    def purge(self) -> None:
        """Reset current catalog snapshots without deleting independent dbt history."""
        tables = (
            "portal_asset_columns",
            "portal_asset_snapshots",
            "portal_relationships",
            "portal_change_events",
            "portal_discovery_diagnostics",
            "portal_collection_runs",
            "portal_assets",
        )
        qualified = ", ".join(f'"{PORTAL_SCHEMA}".{name}' for name in tables)
        with self._session(commit=True) as session:
            session.execute(text(f"TRUNCATE TABLE {qualified} RESTART IDENTITY CASCADE"))

    def mark_missing_as_deleted(
        self,
        source_provider: str,
        seen_ids: set[uuid.UUID],
        deleted_at: datetime.datetime,
        asset_types: set[str] | None = None,
    ) -> list[Asset]:
        with self._session(commit=True) as session:
            stmt = select(PortalAssetDbModel).where(
                PortalAssetDbModel.source_provider == source_provider,
                PortalAssetDbModel.deleted_at.is_(None),
            )
            if asset_types:
                stmt = stmt.where(PortalAssetDbModel.asset_type.in_(list(asset_types)))
            removed: list[Asset] = []
            for row in session.scalars(stmt).all():
                if row.id in seen_ids:
                    continue
                row.deleted_at = deleted_at
                removed.append(self._asset_from_row(row))
            return removed

    def is_empty(self) -> bool:
        with self._session() as session:
            return session.scalar(select(func.count()).select_from(PortalAssetDbModel)) == 0

    @staticmethod
    def _asset_from_row(row: PortalAssetDbModel) -> Asset:
        return Asset(
            id=row.id,
            atlas_visible=row.atlas_visible,
            asset_type=AssetType(row.asset_type),
            qualified_name=row.qualified_name,
            name=row.name,
            description=row.description,
            source_provider=row.source_provider,
            native_id=row.native_id,
            identity_key=row.identity_key,
            first_seen_at=row.first_seen_at,
            last_seen_at=row.last_seen_at,
            deleted_at=row.deleted_at,
            attributes=dict(row.attributes or {}),
        )

    @staticmethod
    def _column_from_row(row: PortalAssetColumnDbModel) -> AssetColumn:
        return AssetColumn(
            asset_id=row.asset_id,
            ordinal=row.ordinal,
            name=row.name,
            data_type=row.data_type,
            nullable=row.nullable,
            description=row.description,
        )

    @staticmethod
    def _snapshot_from_row(row: PortalAssetSnapshotDbModel) -> AssetSnapshot:
        return AssetSnapshot(
            id=row.id,
            asset_id=row.asset_id,
            snapshot_at=row.snapshot_at,
            table_bytes=row.table_bytes,
            index_bytes=row.index_bytes,
            total_bytes=row.total_bytes,
            row_estimate=row.row_estimate,
            object_count=row.object_count,
            structure_hash=row.structure_hash,
        )

    @staticmethod
    def _relationship_from_row(row: PortalRelationshipDbModel) -> Relationship:
        return Relationship(
            id=row.id,
            from_asset_id=row.from_asset_id,
            to_asset_id=row.to_asset_id,
            relationship_type=RelationshipType(row.relationship_type),
            source_provider=row.source_provider,
            native_id=row.native_id,
            attributes=dict(row.attributes or {}),
        )

    @staticmethod
    def _change_from_row(row: PortalChangeEventDbModel) -> ChangeEvent:
        return ChangeEvent(
            id=row.id,
            asset_id=row.asset_id,
            detected_at=row.detected_at,
            change_type=ChangeType(row.change_type),
            details=dict(row.details or {}),
        )

    @staticmethod
    def _diagnostic_from_row(row: PortalDiscoveryDiagnosticDbModel) -> DiscoveryDiagnostic:
        return DiscoveryDiagnostic(
            id=row.id,
            asset_id=row.asset_id,
            detected_at=row.detected_at,
            severity=row.severity,
            code=row.code,
            message=row.message,
            details=dict(row.details or {}),
        )

    @staticmethod
    def _run_from_row(row: PortalCollectionRunDbModel) -> CollectionRun:
        return CollectionRun(
            id=row.id,
            collector_name=row.collector_name,
            started_at=row.started_at,
            finished_at=row.finished_at,
            status=CollectorStatus(row.status),
            message=row.message,
            details=dict(row.details or {}),
        )
