"""Configuration and loading of collection stages; no source-code analysis here."""

from __future__ import annotations

import datetime
import importlib
from typing import Any

from domains.catalog.collection.protocol import Collector
from domains.catalog.collection.runs import record_run
from domains.catalog.models import CollectorStatus
from domains.catalog.repositories.ports import PortalStore
from settings.portal import DwhCollectorSettings

BUILTIN_COLLECTORS = {
    "postgres_sql": "domains.catalog.collection.collectors.postgres_lineage:PostgresLineageCollector",
    "extraction_registry": "domains.catalog.collection.collectors.extraction_registry:ExtractionRegistryCollector",
    "python_modules": "domains.catalog.collection.collectors.python_modules:PythonModulesCollector",
    "airflow_dags": "domains.catalog.collection.collectors.airflow_dags:AirflowDagsCollector",
}
# Preserve existing deployment configuration, not old implementations or imports.
_CONFIG_ALIASES = {
    "domains.catalog.lineage_adapters.postgres_sql:PostgresSqlLineageAdapter": "postgres_sql",
    "domains.catalog.lineage_adapters.extraction_registry:ExtractionRegistryLineageAdapter": "extraction_registry",
    "domains.catalog.lineage_adapters.python_modules:PythonModulesLineageAdapter": "python_modules",
    "domains.catalog.lineage_adapters.airflow_dags:AirflowDagsLineageAdapter": "airflow_dags",
}


def default_collector_specs(settings: DwhCollectorSettings) -> list[str]:
    specs = list(BUILTIN_COLLECTORS)
    if settings.dbt_root or settings.dbt_manifests:
        specs.append("dbt")
    return specs


def parse_collector_specs(settings: DwhCollectorSettings) -> list[str]:
    raw = (settings.lineage_adapters or "").strip()
    return (
        [part.strip() for part in raw.split(",") if part.strip()]
        if raw
        else default_collector_specs(settings)
    )


def resolve_collector_class(spec: str) -> type:
    spec = _CONFIG_ALIASES.get(spec, spec)
    target = BUILTIN_COLLECTORS.get(spec, spec)
    if ":" not in target:
        raise ValueError(f"Unknown lineage collector {spec!r}; use a built-in name or module:Class")
    module_name, class_name = target.split(":", 1)
    return getattr(importlib.import_module(module_name), class_name)


def _collector_name(spec: str) -> str:
    spec = _CONFIG_ALIASES.get(spec, spec)
    return spec if spec in BUILTIN_COLLECTORS else spec.rsplit(":", 1)[-1]


class FailedLoadCollector:
    def __init__(self, name: str, store: PortalStore, error: Exception):
        self.name = name
        self._store = store
        self._error = error

    def collect(self, now: datetime.datetime | None = None):
        return record_run(
            self._store,
            name=self.name,
            started=now or datetime.datetime.now(datetime.timezone.utc),
            status=CollectorStatus.FAILED,
            message=str(self._error),
            details={"error": str(self._error), "code": "ADAPTER_LOAD_FAILED"},
        )


def load_lineage_collectors(
    store: PortalStore,
    settings: DwhCollectorSettings | None = None,
    *,
    lineage_provider: Any | None = None,
    metadata_provider: Any | None = None,
) -> list[Collector]:
    settings = settings or DwhCollectorSettings()
    collectors: list[Collector] = []
    kwargs = {"lineage_provider": lineage_provider, "metadata_provider": metadata_provider}
    for spec in parse_collector_specs(settings):
        if spec == "dbt":
            from domains.catalog.collection.collectors.dbt import dbt_collectors

            collectors.extend(dbt_collectors(store, settings))
            continue
        name = _collector_name(spec)
        try:
            cls = resolve_collector_class(spec)
            if _CONFIG_ALIASES.get(spec, spec) in {
                "extraction_registry",
                BUILTIN_COLLECTORS["extraction_registry"],
            }:
                instance = cls(store, settings=settings, **kwargs)
            else:
                instance = cls(store, settings, **kwargs)
            if not isinstance(instance.name, str) or not callable(instance.collect):
                raise TypeError("Collector must provide name and collect()")
            collectors.append(instance)
        except Exception as exc:
            collectors.append(FailedLoadCollector(name, store, exc))
    return collectors
