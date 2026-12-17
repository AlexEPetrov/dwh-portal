import datetime
import uuid
from unittest.mock import Mock

from domains.catalog.models import (
    Asset,
    AssetSnapshot,
    AssetType,
    ChangeEvent,
    ChangeType,
)
from domains.catalog.services.overview_service import OverviewService
from domains.catalog.services.storage_service import StorageService


def _table(store, now: datetime.datetime, name: str, *, bytes_: int, schema: str = "raw"):
    asset = store.upsert_asset(
        Asset(
            asset_type=AssetType.TABLE,
            qualified_name=f"dwh.{schema}.{name}",
            name=name,
            source_provider="postgres",
            identity_key=f"postgres:dwh.{schema}.{name}",
            first_seen_at=now,
            last_seen_at=now,
            attributes={"database": "dwh", "schema": schema},
        )
    )
    store.add_snapshot(
        AssetSnapshot(
            asset_id=asset.id,
            snapshot_at=now,
            table_bytes=bytes_,
            total_bytes=bytes_,
        )
    )
    return asset


def test_overview_counts_every_active_asset(store, now):
    for index in range(12):
        _table(store, now, f"table_{index}", bytes_=100)
    store.upsert_asset(
        Asset(
            asset_type=AssetType.VIEW,
            qualified_name="dwh.raw.v_sample",
            name="v_sample",
            source_provider="postgres",
            identity_key="postgres:dwh.raw.v_sample",
            first_seen_at=now,
            last_seen_at=now,
            attributes={"database": "dwh", "schema": "raw"},
        )
    )

    overview = OverviewService(store).get_overview()

    assert overview["asset_counts"]["total"] == 13
    assert overview["asset_counts"]["tables"] == 12
    assert overview["asset_counts"]["views"] == 1
    assert overview["asset_counts"]["by_type"]["TABLE"] == 12
    assert overview["asset_counts"]["by_type"]["VIEW"] == 1
    assert overview["asset_counts"]["by_type"]["PROCESS"] == 0
    assert overview["storage_totals"]["total_bytes"] == 1_200


def test_storage_totals_ignore_list_page_cap(store, now):
    for index in range(30):
        _table(store, now, f"big_{index}", bytes_=1_000, schema="raw" if index < 20 else "hist")

    storage = StorageService(store).current()

    assert storage["total_bytes"] == 30_000
    assert sum(row["total_bytes"] for row in storage["by_schema"]) == 30_000
    assert len(storage["largest_objects"]) == 20
    assert {row["schema_name"] for row in storage["by_schema"]} == {"raw", "hist"}


def test_overview_change_totals_are_not_capped_by_recent_list(store, now):
    asset = _table(store, now, "watched", bytes_=10)
    recent = datetime.datetime.now(datetime.timezone.utc)
    for index in range(25):
        store.add_change(
            ChangeEvent(
                id=uuid.uuid4(),
                asset_id=asset.id,
                detected_at=recent - datetime.timedelta(minutes=index),
                change_type=ChangeType.ADDED if index % 2 == 0 else ChangeType.STRUCTURE_CHANGED,
            )
        )

    tracked = Mock(wraps=store)
    overview = OverviewService(tracked).get_overview()
    tracked.get_asset.assert_not_called()
    tracked.get_assets.assert_called_once_with({asset.id})
    tracked.summarize_storage.assert_called_once_with(largest_limit=0)
    assert all(obj.id == asset.id for _, obj in overview["recent_changes"]["items"])

    assert overview["recent_changes"]["total"] == 25
    assert overview["recent_changes"]["added"] == 13
    assert overview["recent_changes"]["changed"] == 12
    assert overview["recent_changes"]["removed"] == 0
    assert len(overview["recent_changes"]["items"]) == 8


def test_changes_batches_only_page_assets(store, now, monkeypatch):
    from api.portal.changes import list_changes

    asset = _table(store, now, "watched", bytes_=10)
    missing = uuid.uuid4()
    events = [
        ChangeEvent(asset_id=key, detected_at=now, change_type=ChangeType.ADDED)
        for key in (asset.id, missing, asset.id)
    ]
    tracked = Mock(wraps=store)
    monkeypatch.setattr("api.portal.changes.get_portal_store", lambda: tracked)
    service, status = Mock(), Mock()
    status.list_status.return_value = []
    service.list_changes.return_value = (events, 3)
    response = list_changes(service, status, page=1, page_size=200)
    assert [item.asset_id for item in response.items] == [event.asset_id for event in events]
    tracked.get_assets.assert_called_once_with({asset.id, missing})
    tracked.get_asset.assert_not_called()
    tracked.reset_mock()
    service.list_changes.return_value = ([], 3)
    assert not list_changes(service, status, page=2, page_size=200).items
    tracked.get_assets.assert_not_called()
    tracked.get_asset.assert_not_called()


def test_counts_break_down_every_type_and_exclude_deleted_assets(store, now):
    for kind in AssetType:
        for deleted in (False, True):
            store.upsert_asset(
                Asset(
                    asset_type=kind,
                    qualified_name=f"{kind.value}.{deleted}",
                    name=kind.value,
                    source_provider="test",
                    identity_key=f"{kind.value}.{deleted}",
                    first_seen_at=now,
                    last_seen_at=now,
                    deleted_at=now if deleted else None,
                )
            )
    counts = store.count_assets()
    assert counts.by_type == {kind.value: 1 for kind in AssetType}
    assert counts.total == sum(counts.by_type.values()) == len(AssetType)
    assert counts.views == 2  # Legacy aggregate still includes materialized views.
