"""Read-only dbt monitoring over the Portal store; never calls dbt or the DWH."""

import datetime as dt
from uuid import UUID

from pydantic import BaseModel

from domains.catalog.dbt_asset_telemetry import DbtAssetBinding, DbtAssetTelemetry
from domains.catalog.dbt_history import (
    DbtModelPerformance, DbtRunDetail, DbtRunPage, DbtScopeSummary,
)
from domains.catalog.repositories.ports import PortalStore


class DbtImportStatus(BaseModel):
    finished_at: dt.datetime
    status: str
    imported: int | None = None
    skipped: int | None = None
    rejected: int | None = None


class DbtMonitoringOverview(BaseModel):
    since: dt.datetime
    as_of: dt.datetime
    scopes: list[DbtScopeSummary]
    performance: list[DbtModelPerformance]
    last_import: DbtImportStatus | None = None


class DbtMonitoringService:
    """Orchestrate summary, bounded pages, and period performance reads."""

    def __init__(self, store: PortalStore):
        self.store = store

    def overview(self, *, days: int, project: str | None, environment: str | None):
        now = dt.datetime.now(dt.timezone.utc)
        since = now - dt.timedelta(days=days)
        scopes = self.store.dbt_monitoring_overview(since)
        performance = (
            self.store.dbt_model_performance(
                project=project, environment=environment, since=since, limit=100
            ) if project is not None and environment is not None else []
        )
        last = next((r for r in self.store.latest_runs() if r.collector_name == "dbt:history"), None)
        last_import = DbtImportStatus(
            finished_at=last.finished_at or last.started_at, status=last.status.value,
            **{k: last.details.get(k) for k in ("imported", "skipped", "rejected")},
        ) if last else None
        return DbtMonitoringOverview(since=since, as_of=now, scopes=scopes,
                                     performance=performance, last_import=last_import)

    def runs(self, *, days: int, project: str | None, environment: str | None,
             offset: int, limit: int) -> DbtRunPage:
        since = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)
        return self.store.dbt_run_page(project=project, environment=environment, since=since,
                                       limit=limit, offset=offset)

    def detail(self, run_id: UUID, *, limit: int, offset: int) -> DbtRunDetail | None:
        return self.store.dbt_run_detail(run_id, limit=limit, offset=offset)

    def asset_bindings(self, asset_id: UUID) -> list[DbtAssetBinding]:
        """Find producer bindings without reading history or the DWH."""
        return self.store.list_dbt_asset_bindings(asset_id)

    def asset_telemetry(
        self, asset_id: UUID, *, project: str, environment: str, unique_id: str,
        run_id: UUID | None = None,
    ) -> DbtAssetTelemetry | None:
        """Read bounded telemetry only for a currently bound physical object."""
        return self.store.get_dbt_asset_telemetry(
            asset_id, project=project, environment=environment, unique_id=unique_id, run_id=run_id
        )
