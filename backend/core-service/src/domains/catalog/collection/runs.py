from __future__ import annotations

import datetime

from domains.catalog.models import CollectionRun, CollectorStatus
from domains.catalog.repositories.ports import PortalStore


def record_run(store: PortalStore, *, name: str, started: datetime.datetime,
               status: CollectorStatus, message: str, details: dict | None = None) -> CollectionRun:
    return store.add_collection_run(CollectionRun(
        collector_name=name, started_at=started,
        finished_at=datetime.datetime.now(datetime.timezone.utc), status=status,
        message=message, details=details or {},
    ))


def skipped_run(store: PortalStore, *, name: str, started: datetime.datetime,
                reason: str, message: str) -> CollectionRun:
    return record_run(store, name=name, started=started, status=CollectorStatus.SUCCESS,
                      message=message, details={"skipped": True, "reason": reason})
