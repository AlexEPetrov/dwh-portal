import datetime as dt
import logging
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest

from domains.catalog.models import AssetSnapshot, CollectorStatus
from domains.catalog.services import collection_service as service
from domains.catalog.snapshot_retention import MOSCOW, deletion_day, retain_snapshots
from settings.portal import PortalSettings


@pytest.mark.parametrize(
    "day,expected",
    [
        ("2026-11-10", "2026-12-11"),
        ("2026-12-31", "2027-02-01"),
        ("2024-01-31", "2024-03-01"),
        ("2026-01-29", "2026-03-01"),
    ],
)
def test_inclusive_month(day, expected):
    assert deletion_day(dt.date.fromisoformat(day)).isoformat() == expected


def test_retention_forecast_and_repeat(store):
    a, b, c = uuid4(), uuid4(), uuid4()
    for asset, day in [(a, 30), (a, 10), (a, 10), (b, 10), (b, 21), (c, 10)]:
        store.add_snapshot(
            AssetSnapshot(asset_id=asset, snapshot_at=dt.datetime(2026, 11, day, tzinfo=MOSCOW))
        )
    forecast = store.maintain_snapshots(dt.date(2026, 12, 10), prune=True)
    assert forecast.deleted == 0
    assert forecast.next_day == dt.date(2026, 12, 11)
    assert forecast.dates == {dt.date(2026, 11, 10)}
    assert (forecast.snapshots, forecast.assets) == (3, 2)
    assert store.maintain_snapshots(dt.date(2026, 12, 11), prune=True).deleted == 3
    assert {(s.asset_id, s.snapshot_at.day) for s in store.snapshots} == {(a, 30), (b, 21), (c, 10)}
    assert store.maintain_snapshots(dt.date(2027, 2, 1), prune=True).next_day is None


def test_moscow_boundary_ties_and_batches():
    asset = uuid4()
    before = dt.datetime(2026, 11, 30, 20, 59, tzinfo=dt.timezone.utc)
    keys = [(asset, before, UUID(int=i)) for i in range(1002)]
    keys.append((asset, before + dt.timedelta(minutes=1), uuid4()))
    batches = []

    def remove(ids):
        batches.append(ids)
        return len(ids)

    result = retain_snapshots(keys, dt.date(2027, 3, 1), remove)
    assert result.deleted == 1001
    assert [len(batch) for batch in batches] == [1000, 1]
    assert batches[-1] == [UUID(int=1000)]


@pytest.mark.parametrize("failed", [True, False])
def test_collection_logs_and_only_prunes_on_success(store, monkeypatch, caplog, failed):
    asset = uuid4()
    for day in (1, 2):
        store.add_snapshot(
            AssetSnapshot(asset_id=asset, snapshot_at=dt.datetime(2020, 1, day, tzinfo=MOSCOW))
        )
    runs = {
        "catalog": SimpleNamespace(status=CollectorStatus.SUCCESS, message=None, details={}),
        "changes": SimpleNamespace(
            status=CollectorStatus.FAILED if failed else CollectorStatus.SUCCESS,
            message=None,
            details={},
        ),
    }
    monkeypatch.setattr(service, "run_daily_collection", lambda *args, **kwargs: runs)
    with caplog.at_level(logging.INFO):
        service.CollectionService(
            store, PortalSettings(store="memory", reset_on_collect=False)
        ).run()
    assert len(store.snapshots) == (2 if failed else 1)
    assert ("Ближайшее удаление" if failed else "удалений не ожидается") in caplog.text
