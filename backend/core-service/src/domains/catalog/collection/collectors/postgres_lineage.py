from __future__ import annotations

import datetime
from typing import Any

from domains.catalog.collection.evidence import record_diagnostic
from domains.catalog.collection.runs import record_run, skipped_run
from domains.catalog.models import (
    Asset,
    CollectionRun,
    CollectorStatus,
    Relationship,
    RelationshipType,
)
from domains.catalog.providers.protocols import RelationDependency
from domains.catalog.repositories.ports import PortalStore
from domains.catalog.resolution.table_targets import find_relation, unresolved_table
from settings.portal import DwhCollectorSettings

PROVIDER = "postgres"


class PostgresLineageCollector:
    """Restore VIEW/MATERIALIZED_VIEW DERIVED_FROM edges from PostgreSQL catalog."""

    name = "postgres_sql"

    def __init__(
        self,
        store: PortalStore,
        settings: DwhCollectorSettings | None = None,
        *,
        metadata_provider: Any | None = None,
        **_kwargs: Any,
    ):
        self._store = store
        self._settings = settings or DwhCollectorSettings()
        self._provider = metadata_provider

    def collect(self, now: datetime.datetime | None = None) -> CollectionRun:
        started = now or datetime.datetime.now(datetime.timezone.utc)
        provider = self._provider
        if provider is None or not hasattr(provider, "list_relation_dependencies"):
            return skipped_run(
                self._store,
                name=self.name,
                started=started,
                reason="PROVIDER_UNAVAILABLE",
                message="SQL lineage provider does not expose relation dependencies",
            )
        details = {"edges": 0, "unresolved": 0, "diagnostics": 0}
        try:
            dependencies: list[RelationDependency] = provider.list_relation_dependencies()
            for item in dependencies:
                self._ingest(item, started, details)
            message = f"Recorded {details['edges']} SQL derived-from edges"
            status = (
                CollectorStatus.PARTIAL
                if details["diagnostics"] and details["edges"]
                else CollectorStatus.SUCCESS
            )
        except Exception as exc:
            return record_run(
                self._store,
                name=self.name,
                started=started,
                status=CollectorStatus.FAILED,
                message=str(exc),
                details={"error": str(exc)},
            )
        return record_run(
            self._store,
            name=self.name,
            started=started,
            status=status,
            message=message,
            details=details,
        )

    def _ingest(self, item: RelationDependency, now: datetime.datetime, details: dict) -> None:
        connection = self._settings.connection_identity
        database = item.database
        view = find_relation(
            self._store, connection, database, item.dependent_schema, item.dependent_name
        )
        if view is None:
            details["diagnostics"] += 1
            self._diagnostic(
                None,
                now,
                {
                    "code": "VIEW_NOT_IN_CATALOG",
                    "message": (
                        f"{database}.{item.dependent_schema}.{item.dependent_name} "
                        "was not in the catalog snapshot"
                    ),
                },
            )
            return
        source = find_relation(
            self._store, connection, database, item.source_schema, item.source_name
        )
        if source is None:
            source = self._unresolved(database, item.source_schema, item.source_name, now)
            details["unresolved"] += 1
            details["diagnostics"] += 1
            self._diagnostic(
                view.id,
                now,
                {
                    "code": "SOURCE_UNRESOLVED",
                    "message": (
                        f"{database}.{item.source_schema}.{item.source_name} " "was not found"
                    ),
                    "target_ref": {
                        "database": database,
                        "schema": item.source_schema,
                        "name": item.source_name,
                    },
                },
            )
        self._store.upsert_relationship(
            Relationship(
                from_asset_id=view.id,
                to_asset_id=source.id,
                relationship_type=RelationshipType.DERIVED_FROM,
                source_provider=PROVIDER,
            )
        )
        details["edges"] += 1

    def _unresolved(self, database: str, schema: str, name: str, now: datetime.datetime) -> Asset:
        return unresolved_table(
            self._store,
            PROVIDER,
            database,
            schema,
            name,
            now,
            connection=self._settings.connection_identity,
        )

    def _diagnostic(self, asset_id, now: datetime.datetime, payload: dict) -> None:
        record_diagnostic(self._store, asset_id, now, payload)
