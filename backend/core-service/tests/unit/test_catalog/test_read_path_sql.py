import datetime
import uuid
from unittest.mock import MagicMock

from sqlalchemy.dialects import postgresql

from domains.catalog.models import (
    Asset,
    AssetSnapshot,
    AssetType,
    ChangeQuery,
    ChangeType,
    RelationshipType,
)
from domains.catalog.repositories.sql import SqlPortalStore
from domains.catalog.services.storage_service import StorageService


def _sql(statement) -> str:
    return " ".join(str(statement.compile(dialect=postgresql.dialect())).split())


def test_changes_page_is_limited_in_sql():
    query = ChangeQuery(
        change_type=ChangeType.ADDED,
        asset_id=uuid.uuid4(),
        since=datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc),
        page=2,
        page_size=20,
    )
    page = _sql(SqlPortalStore._changes_page_stmt(query))
    count = _sql(SqlPortalStore._changes_count_stmt(query))

    assert "LIMIT" in page
    assert "OFFSET" in page
    assert "ORDER BY" in page
    assert "detected_at" in page
    assert "count" in count
    assert "LIMIT" not in count


def test_latest_runs_reads_one_row_per_collector():
    sql = _sql(SqlPortalStore._latest_runs_stmt())

    assert "DISTINCT ON" in sql
    assert "portal_collection_runs" in sql
    assert "collector_name" in sql
    assert "started_at" in sql


def test_recent_snapshots_reads_newest_first_with_limit():
    statement = SqlPortalStore._recent_snapshots_stmt(uuid.uuid4(), 2)
    sql = _sql(statement).lower()

    assert "portal_asset_snapshots" in sql
    assert "order by" in sql
    assert "snapshot_at desc" in sql
    assert "limit" in sql


def test_storage_without_ranking_reads_only_totals_and_schemas():
    session = MagicMock()
    session.execute.return_value = [(None, None, 10, 2, 12), ("raw", None, 10, 2, 12)]
    summary = SqlPortalStore(session=session).summarize_storage(largest_limit=0)
    assert summary.largest_objects == []
    assert summary.total_bytes == summary.by_schema[0].total_bytes == 12
    session.execute.assert_called_once()
    sql = _sql(session.execute.call_args.args[0]).lower()
    assert "lateral" in sql and "with ties" in sql and "rollup" in sql


def test_panorama_assets_do_not_count_or_page():
    session = MagicMock()
    SqlPortalStore(session=session).panorama_assets()
    session.scalars.assert_called_once()
    sql = _sql(session.scalars.call_args.args[0]).lower()
    assert "deleted_at is null" in sql and "asset_type !=" in sql
    assert "count(" not in sql and "limit" not in sql


def test_storage_history_is_grouped_in_sql():
    statement = SqlPortalStore._storage_history_stmt(
        since=datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)
    )
    sql = _sql(statement).lower()

    assert "group by" in sql
    assert "snapshot_at" in sql
    assert "nullif" in sql
    assert "sum(" in sql
    assert "portal_asset_snapshots" in sql


def test_history_treats_zero_total_bytes_as_missing(store, now):
    first = store.upsert_asset(
        Asset(
            asset_type=AssetType.TABLE,
            qualified_name="dwh.raw.one",
            name="one",
            source_provider="postgres",
            identity_key="postgres:dwh.raw.one",
            first_seen_at=now,
            last_seen_at=now,
        )
    )
    second = store.upsert_asset(
        Asset(
            asset_type=AssetType.TABLE,
            qualified_name="dwh.raw.two",
            name="two",
            source_provider="postgres",
            identity_key="postgres:dwh.raw.two",
            first_seen_at=now,
            last_seen_at=now,
        )
    )
    later = now + datetime.timedelta(days=1)
    store.add_snapshot(
        AssetSnapshot(
            asset_id=first.id,
            snapshot_at=now,
            table_bytes=10,
            index_bytes=2,
            total_bytes=0,
        )
    )
    store.add_snapshot(
        AssetSnapshot(
            asset_id=second.id,
            snapshot_at=now,
            table_bytes=None,
            index_bytes=5,
            total_bytes=None,
        )
    )
    store.add_snapshot(
        AssetSnapshot(
            asset_id=first.id,
            snapshot_at=later,
            table_bytes=1,
            index_bytes=1,
            total_bytes=8,
        )
    )

    points = StorageService(store).history()

    assert points[0]["snapshot_at"] == now
    assert points[0]["table_bytes"] == 10
    assert points[0]["index_bytes"] == 7
    assert points[0]["total_bytes"] == 17
    assert points[1]["total_bytes"] == 8


def test_relationship_frontier_filters_both_endpoints_in_sql():
    session = MagicMock()
    store = SqlPortalStore(session_factory=lambda: session)
    endpoint_ids = {uuid.uuid4(), uuid.uuid4()}

    store.list_relationships(asset_ids=endpoint_ids, types={RelationshipType.DERIVED_FROM})

    statement = session.scalars.call_args.args[0].compile(dialect=postgresql.dialect())
    sql = str(statement)
    assert "from_asset_id = ANY" in sql
    assert "to_asset_id = ANY" in sql
    assert "relationship_type IN" in sql
    assert set(statement.params["endpoint_ids"]) == endpoint_ids

    session.reset_mock()
    assert store.list_relationships(asset_ids=set()) == []
    session.scalars.assert_not_called()
