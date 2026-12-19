"""Authenticated, read-only dbt monitoring endpoints."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query

from domains.catalog.dbt_history import DbtRunDetail, DbtRunPage
from domains.catalog.runtime import get_dbt_monitoring_service
from domains.catalog.services.dbt_monitoring_service import DbtMonitoringOverview, DbtMonitoringService

dbt_monitoring_router = APIRouter(prefix="/dbt/monitoring")
Service = Annotated[DbtMonitoringService, Depends(get_dbt_monitoring_service)]


@dbt_monitoring_router.get("/overview", response_model=DbtMonitoringOverview,
                           operation_id="getDbtMonitoringOverview")
def dbt_overview(
    service: Service,
    days: int = Query(default=7, ge=1, le=90),
    project: str | None = Query(default=None, max_length=64),
    environment: str | None = Query(default=None, max_length=48),
) -> DbtMonitoringOverview:
    if (project is None) != (environment is None):
        raise HTTPException(status_code=422, detail="project and environment must be selected together")
    return service.overview(days=days, project=project, environment=environment)


@dbt_monitoring_router.get("/runs", response_model=DbtRunPage,
                           operation_id="listDbtMonitoringRuns")
def dbt_runs(
    service: Service,
    days: int = Query(default=7, ge=1, le=90),
    project: str | None = Query(default=None, max_length=64),
    environment: str | None = Query(default=None, max_length=48),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=200),
) -> DbtRunPage:
    return service.runs(days=days, project=project, environment=environment,
                        offset=offset, limit=limit)


@dbt_monitoring_router.get("/runs/{run_id}", response_model=DbtRunDetail,
                           operation_id="getDbtMonitoringRun")
def dbt_run(
    run_id: UUID,
    service: Service,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=200),
) -> DbtRunDetail:
    detail = service.detail(run_id, limit=limit, offset=offset)
    if detail is None:
        raise HTTPException(status_code=404, detail="dbt run not found")
    return detail
