from __future__ import annotations

from collections.abc import Callable

from domains.catalog.collection.collectors.changes import ChangeCollector
from domains.catalog.collection.collectors.postgres_catalog import CatalogCollector
from domains.catalog.collection.collectors.storage import StorageCollector
from domains.catalog.collection.progress import run_logged
from domains.catalog.collection.protocol import Collector
from domains.catalog.collection.registry import load_lineage_collectors
from domains.catalog.models import CollectionRun
from domains.catalog.providers.postgres import DirectPostgresMetadataProvider
from domains.catalog.providers.protocols import LineageProvider, MetadataProvider
from domains.catalog.repositories.collection_transactions import CollectionStage
from domains.catalog.repositories.ports import PortalStore
from settings.portal import DwhCollectorSettings


def run_daily_collection(
    store: PortalStore,
    *,
    metadata_provider: MetadataProvider | None = None,
    lineage_provider: LineageProvider | None = None,
    lineage_adapters: list[Collector] | None = None,
    settings: DwhCollectorSettings | None = None,
    schemas: tuple[str, ...] | None = None,
    run_stage: Callable[[CollectionStage], CollectionRun] | None = None,
) -> dict[str, CollectionRun]:
    """One stage contract and execution path, preserving the configured collection order.

    Only successfully inventoried objects participate in change detection.
    """
    settings = settings or DwhCollectorSettings()
    metadata_provider = metadata_provider or DirectPostgresMetadataProvider(
        settings, schemas=schemas
    )
    execute = run_stage or _run_stage
    collectors = (
        lineage_adapters
        if lineage_adapters is not None
        else load_lineage_collectors(
            store,
            settings,
            lineage_provider=lineage_provider,
            metadata_provider=metadata_provider,
        )
    )
    catalog = CatalogCollector(store, metadata_provider, settings)
    stages = [
        catalog,
        StorageCollector(store),
        *collectors,
        ChangeCollector(store, scoped_ids=catalog.changed_ids),
    ]
    runs = {}
    names = [stage.name for stage in stages]
    if len(names) != len(set(names)):
        raise ValueError(f"Duplicate collection stage names: {names}")
    for stage in stages:
        runs[stage.name] = run_logged(stage.name, execute, stage.collect)
    return runs


def _run_stage(collect: CollectionStage) -> CollectionRun:
    return collect()
