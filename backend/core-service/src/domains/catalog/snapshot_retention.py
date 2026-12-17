"""Calendar retention for portal asset snapshots, independent of the DWH."""

import calendar
import datetime as dt
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from uuid import UUID
from zoneinfo import ZoneInfo

MOSCOW = ZoneInfo("Europe/Moscow")
SnapshotKey = tuple[UUID, dt.datetime, UUID]


def deletion_day(day: dt.date) -> dt.date:
    """Keep the matching day next month, clamped to the end of shorter months."""
    year = day.year + int(day.month == 12)
    month = day.month % 12 + 1
    last = calendar.monthrange(year, month)[1]
    return dt.date(year, month, min(day.day, last)) + dt.timedelta(days=1)


@dataclass
class Retention:
    """Nearest eligible batch, not a promise that the collector will run that day."""

    deleted: int = 0
    next_day: dt.date | None = None
    dates: set[dt.date] = field(default_factory=set)
    snapshots: int = 0
    assets: int = 0

    def message(self) -> str:
        """Summarize the next batch without logging individual asset identifiers."""
        prefix = f"Снимки каталога: удалено {self.deleted}. "
        if self.next_day is None:
            return prefix + "По текущим данным удалений не ожидается."
        dates = ", ".join(map(str, sorted(self.dates)))
        return (
            prefix + f"Ближайшее удаление при успешном сборе с {self.next_day} (МСК): "
            f"снимков {self.snapshots} за {dates}, объектов {self.assets}."
        )


def retain_snapshots(
    rows: Iterable[SnapshotKey], today: dt.date, remove: Callable[[list[UUID]], int] | None
) -> Retention:
    """Process ascending (asset, time, id) keys. Only a successor proves redundancy."""
    result = Retention()
    pending: list[UUID] = []
    previous = None
    counted_asset = None
    for asset, timestamp, key in rows:
        if timestamp.tzinfo is None:
            raise ValueError("Snapshot retention requires timezone-aware timestamps")
        day = timestamp.astimezone(MOSCOW).date()
        prior = previous
        previous = (asset, day, key)
        if prior is None or prior[0] != asset:
            continue
        _, old_day, old_id = prior
        if (old_day.year, old_day.month) != (day.year, day.month):
            continue
        due = deletion_day(old_day)
        if due <= today and remove is not None:
            pending.append(old_id)
            if len(pending) == 1000:
                result.deleted += remove(pending)
                pending = []
            continue
        # A failed collection defers overdue work to the next nightly attempt.
        if due <= today:
            due = today + dt.timedelta(days=1)
        if result.next_day is None or due < result.next_day:
            result = Retention(deleted=result.deleted, next_day=due)
            counted_asset = None
        if due == result.next_day:
            result.dates.add(old_day)
            result.snapshots += 1
            if counted_asset != asset:
                result.assets += 1
                counted_asset = asset
    if pending and remove is not None:
        result.deleted += remove(pending)
    return result
