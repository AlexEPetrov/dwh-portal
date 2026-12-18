from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Body, Depends, Query
from fastapi.responses import JSONResponse

from api.portal.dto import CollectRequest, CollectResponse, CollectRunItem
from domains.catalog.runtime import get_collection_service
from domains.catalog.services.collection_service import (
    CollectionService,
    CollectOptions,
    normalize_schema_names,
)

collect_router = APIRouter()


@collect_router.post(
    "/collect",
    response_model=CollectResponse,
    operation_id="runPortalCollect",
    responses={500: {"model": CollectResponse}},
)
def run_portal_collect(
    service: Annotated[CollectionService, Depends(get_collection_service)],
    reset: bool = Query(False, description="Purge sol_dwh_portal snapshots before collecting"),
    airflow_lineage_mode: Literal["catalog", "code"] | None = Query(
        None,
        description="Airflow WRITES_TO matching: catalog (snapshot tables only) or code (DAG AST)",
    ),
    auto_collect_dependencies: Annotated[
        bool, Query(description="Follow PostgreSQL view sources recursively")
    ] = False,
    schemas: Annotated[
        list[str] | None,
        Query(
            description=(
                "PostgreSQL schemas to collect. Omit to scan every user schema. "
                "Omitted schemas are preserved unless reset is requested."
            )
        ),
    ] = None,
    payload: Annotated[CollectRequest | None, Body()] = None,
) -> CollectResponse | JSONResponse:
    """Trigger snapshot collection. Intended for Airflow DAGs, not UI page loads."""
    if payload is not None:
        if "reset" in payload.model_fields_set:
            reset = payload.reset
        if "auto_collect_dependencies" in payload.model_fields_set:
            auto_collect_dependencies = payload.auto_collect_dependencies
        if payload.airflow_lineage_mode is not None:
            airflow_lineage_mode = payload.airflow_lineage_mode
        if payload.schemas is not None:
            schemas = payload.schemas
    result = service.run(
        CollectOptions(
            reset=reset,
            airflow_lineage_mode=airflow_lineage_mode,
            schemas=normalize_schema_names(schemas),
            auto_collect_dependencies=auto_collect_dependencies,
        )
    )
    response = CollectResponse(
        reset=result.reset,
        airflow_lineage_mode=result.airflow_lineage_mode,
        schemas=result.schemas,
        failed=result.failed,
        runs={
            name: CollectRunItem(status=item.status, message=item.message, details=item.details)
            for name, item in result.runs.items()
        },
    )
    if response.failed:
        return JSONResponse(status_code=500, content=response.model_dump(mode="json"))
    return response
