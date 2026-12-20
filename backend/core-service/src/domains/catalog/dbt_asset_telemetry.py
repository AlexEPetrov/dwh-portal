"""Asset-scoped dbt read models; independent of the canonical Asset contract."""

import datetime as dt
from uuid import UUID

from pydantic import BaseModel, Field

from domains.catalog.dbt_history import Command, DbtNodeResult

DBT_PRODUCERS = ("model", "seed", "snapshot")
DBT_PHYSICAL_TYPES = ("TABLE", "VIEW", "MATERIALIZED_VIEW")
DBT_TEST_TYPES = ("test", "unit_test")
ASSET_HISTORY_LIMIT = 20
ASSET_TEST_LIMIT = 20
TEST_STATUS_PRIORITY = {"error": 0, "fail": 0, "warn": 1, "skipped": 2}


class DbtAssetBinding(BaseModel):
    """Current declared producer of a resolved physical asset."""

    project: str
    environment: str
    unique_id: str
    resource_type: str
    materialized: str | None = None
    package: str | None = None

    @classmethod
    def from_attributes(cls, project, environment, unique_id, attributes):
        """Expose only the sanitized binding fields, not the raw attribute map."""
        return cls(
            project=project,
            environment=environment,
            unique_id=unique_id,
            resource_type=attributes["resource_type"],
            materialized=attributes.get("materialized"),
            package=attributes.get("package"),
        )


class DbtAssetExecution(BaseModel):
    """A relevant invocation; test-only runs have no producer result."""

    run_id: UUID
    run_finished_at: dt.datetime
    command: Command
    artifact_error: str | None = None
    status: str | None = None
    execution_time: float | None = None
    finished_at: dt.datetime | None = None


class DbtAssetTelemetry(BaseModel):
    """Bounded history and tests of the explicitly selected (or latest) invocation."""

    binding: DbtAssetBinding
    history: list[DbtAssetExecution] = Field(default_factory=list)
    selected: DbtAssetExecution | None = None
    test_status_counts: dict[str, int] = Field(default_factory=dict)
    tests: list[DbtNodeResult] = Field(default_factory=list)


def physical_relation(asset) -> dict[str, str] | None:
    """Match the same physical triple used by the manifest binding collector."""
    if (
        asset is None
        or asset.deleted_at is not None
        or asset.source_provider != "postgres"
        or asset.asset_type not in DBT_PHYSICAL_TYPES
        or asset.attributes.get("unresolved")
    ):
        return None
    relation = {
        "database": asset.attributes.get("database"),
        "schema": asset.attributes.get("schema"),
        "name": asset.name,
    }
    return relation if all(isinstance(v, str) and v for v in relation.values()) else None


def is_producer(attributes: dict) -> bool:
    """A dbt source references an object but does not manage it."""
    return (
        attributes.get("resource_type") in DBT_PRODUCERS
        and attributes.get("materialized") != "ephemeral"
    )
