from __future__ import annotations

import datetime
import logging
import uuid

from domains.catalog.collection.evidence import record_diagnostic, record_relationship
from domains.catalog.collection.runs import skipped_run
from domains.catalog.identity import (
    data_source_identity,
    extraction_source_identity,
    process_identity,
    strip_secrets,
    unresolved_target_identity,
)
from domains.catalog.models import (
    Asset,
    AssetType,
    CollectionRun,
    CollectorStatus,
    LineageStatus,
    MetadataStatus,
    RelationshipType,
)
from domains.catalog.providers.extraction_registry import (
    ExtractionRegistryMissing,
    ExtractionRegistryProvider,
)
from domains.catalog.providers.protocols import (
    STORAGE_TARGET_TYPES,
    VIEW_TARGET_TYPES,
    WRITE_RELATION_TYPES,
    ExtractionSourceRecord,
    LineageProvider,
    LoaderMetadata,
    LoaderTarget,
)
from domains.catalog.repositories.ports import PortalStore
from domains.catalog.resolution.storage_targets import upsert_storage
from domains.catalog.resolution.table_targets import active_assets, find_relation, unresolved_table
from settings.portal import DwhCollectorSettings

PROVIDER = "extraction_registry"
logger = logging.getLogger(__name__)


def _is_dotted_identifier(value: object) -> bool:
    return isinstance(value, str) and all(part.isidentifier() for part in value.split("."))


def _log_identifier(value: object) -> str:
    if isinstance(value, str) and len(value) <= 256 and _is_dotted_identifier(value):
        return value
    return "<missing>" if value is None else "<invalid>"


def _is_derived_view_target(target: LoaderTarget) -> bool:
    """Views are not PROCESS write targets; they DERIVED_FROM a base table."""
    return str(target.type).lower() in VIEW_TARGET_TYPES


def _is_storage_write_target(target: LoaderTarget) -> bool:
    """PROCESS may WRITES_TO S3 / file / object-store locations."""
    return str(target.type).lower() in STORAGE_TARGET_TYPES


class ExtractionRegistryCollector:
    """Materialize source-to-DWH lineage without failing the whole catalog."""

    name = "extraction_registry"

    def __init__(
        self,
        store: PortalStore,
        provider: LineageProvider | None = None,
        settings: DwhCollectorSettings | None = None,
        *,
        lineage_provider: LineageProvider | None = None,
        **_kwargs,
    ):
        self._store = store
        self._settings = settings or DwhCollectorSettings()
        self._provider = lineage_provider or provider or ExtractionRegistryProvider(self._settings)

    def collect(self, now: datetime.datetime | None = None) -> CollectionRun:
        started = now or datetime.datetime.now(datetime.timezone.utc)
        details = {"sources": 0, "diagnostics": 0, "unresolved": 0}
        status = CollectorStatus.SUCCESS
        try:
            records = self._provider.list_extraction_sources()
            seen: set[uuid.UUID] = set()
            incomplete: set[str] = set()
            for record in records:
                self._ingest_record(record, started, details, seen, incomplete)
                details["sources"] += 1
            self._reconcile_registry(seen, started, incomplete)
            if details["diagnostics"] and details["sources"]:
                status = CollectorStatus.PARTIAL
            message = f"Ingested {details['sources']} extraction sources"
        except ExtractionRegistryMissing as exc:
            return skipped_run(
                self._store,
                name="extraction_registry",
                started=started,
                reason="REGISTRY_ABSENT",
                message=str(exc),
            )
        except Exception as exc:
            status = CollectorStatus.FAILED
            message = str(exc)
            details["error"] = str(exc)
        run = CollectionRun(
            collector_name="extraction_registry",
            started_at=started,
            finished_at=datetime.datetime.now(datetime.timezone.utc),
            status=status,
            message=message,
            details=details,
        )
        return self._store.add_collection_run(run)

    def _reconcile_registry(
        self, seen: set[uuid.UUID], now: datetime.datetime, incomplete: set[str]
    ) -> None:
        # Only a completed inventory proves absence; metadata resolution is independent.
        kinds = {AssetType.EXTRACTION_SOURCE.value, AssetType.PROCESS.value}
        if incomplete:
            seen.update(
                item.id
                for item in active_assets(self._store, kinds={AssetType.PROCESS})
                if item.source_provider == PROVIDER
                and item.attributes.get("extraction_source_id") in incomplete
            )
        removed = self._store.mark_missing_as_deleted(PROVIDER, seen, now, asset_types=kinds)
        if not removed:
            return
        edges = self._store.list_relationships(asset_ids={asset.id for asset in removed})
        for owner in (PROVIDER, "python_modules"):
            ids = {edge.id for edge in edges if edge.source_provider == owner}
            if ids:
                self._store.delete_relationships(ids, source_provider=owner)

    def _ingest_record(
        self,
        record: ExtractionSourceRecord,
        now: datetime.datetime,
        details: dict,
        seen: set[uuid.UUID],
        incomplete: set[str],
    ) -> None:
        extraction = self._upsert_extraction(record, now)
        seen.add(extraction.id)
        if record.data_source_id:
            source = self._upsert_data_source(record, now)
            self._rel(source.id, extraction.id, RelationshipType.EXTRACTS_TO)
        storage = None
        if record.storage_options:
            storage = self._upsert_storage(record, now)
            self._rel(extraction.id, storage.id, RelationshipType.EXTRACTS_TO)
        if record.parent_id:
            parent_qn, parent_key = extraction_source_identity(record.parent_id)
            parent = self._store.find_by_identity(PROVIDER, parent_key)
            if parent is None:
                parent = self._store.upsert_asset(
                    Asset(
                        asset_type=AssetType.EXTRACTION_SOURCE,
                        qualified_name=parent_qn,
                        name=record.parent_id,
                        source_provider=PROVIDER,
                        native_id=record.parent_id,
                        identity_key=parent_key,
                        first_seen_at=now,
                        last_seen_at=now,
                    )
                )
            self._rel(parent.id, extraction.id, RelationshipType.PARENT_OF)

        options = record.load_options or {}
        handlers = options.get("handlers")
        if handlers is None:
            handlers = []
        elif not isinstance(handlers, list):
            incomplete.add(record.id)
            return
        if "handlers" not in options and ("handler" in options or "module" in options):
            incomplete.add(record.id)
            logger.warning(
                "extraction_registry: source=%s NO_HANDLERS: expected load_options.handlers, "
                "module=%s entry_point=%s",
                record.id,
                _log_identifier(options.get("module") or options.get("handler")),
                _log_identifier(options.get("entry_point")),
            )
        for index, handler in enumerate(handlers):
            if not isinstance(handler, dict):
                incomplete.add(record.id)
                logger.warning(
                    "extraction_registry: source=%s handler[%d] INVALID_HANDLER", record.id, index
                )
                continue
            # Legacy registry entries default to Python; entry point inference stays in the analyzer.
            if handler.get("handler_type") in (None, ""):
                handler = {**handler, "handler_type": "Python"}
                if "module" not in handler and _is_dotted_identifier(handler.get("handler")):
                    handler["module"] = handler["handler"]
            handler_key = str(handler.get("name") or handler.get("module") or index)
            process = self._upsert_process(record, handler, handler_key, now)
            seen.add(process.id)
            if storage is not None:
                self._rel(process.id, storage.id, RelationshipType.READS_FROM)
            handler_type = str(handler.get("handler_type") or "")
            if (
                handler_type in {"Python", "PythonV0"}
                or "module" in handler
                or "handler" in handler
            ):
                logger.info(
                    "extraction_registry: source=%s handler[%d] process=%s type=%s module=%s entry_point=%s",
                    record.id,
                    index,
                    process.id,
                    _log_identifier(handler_type),
                    _log_identifier(handler.get("module")),
                    _log_identifier(handler.get("entry_point")),
                )
            if handler_type in {"Python", "PythonV0"}:
                # Write targets come from python_modules AST — never import loaders here.
                self._defer_python_process(process)
                continue
            metadata = self._provider.resolve_process_metadata(handler)
            self._apply_metadata(process, metadata, now, details)

    def _defer_python_process(self, process: Asset) -> None:
        attributes = dict(process.attributes)
        attributes["metadata_status"] = MetadataStatus.DEFERRED
        attributes["lineage_status"] = LineageStatus.UNRESOLVED
        process.attributes = attributes
        self._store.upsert_asset(process)

    def _apply_metadata(
        self,
        process: Asset,
        metadata: LoaderMetadata,
        now: datetime.datetime,
        details: dict,
    ) -> None:
        attributes = dict(process.attributes)
        attributes["metadata_status"] = metadata.metadata_status
        attributes["handler_name"] = metadata.name
        if metadata.metadata_status != MetadataStatus.OK:
            attributes["lineage_status"] = LineageStatus.UNRESOLVED
            process.attributes = attributes
            self._store.upsert_asset(process)
            self._diagnostic(
                process.id,
                now,
                metadata.diagnostic
                or {"code": metadata.metadata_status, "message": metadata.metadata_status},
            )
            details["diagnostics"] += 1
            return

        unresolved = 0
        write_targets = [t for t in metadata.writes_to if not _is_derived_view_target(t)]
        derived_targets = [t for t in metadata.writes_to if _is_derived_view_target(t)]
        for target in write_targets:
            if _is_storage_write_target(target):
                dest = self._resolve_storage_write_target(target, process.id, now, details)
            else:
                dest = self._resolve_relation_write_target(target, process.id, now, details)
            if dest.attributes.get("unresolved"):
                unresolved += 1
            self._rel(process.id, dest.id, RelationshipType.WRITES_TO)
        for target in derived_targets:
            if target.derived_from is None:
                self._diagnostic(
                    process.id,
                    now,
                    {
                        "code": "VIEW_DERIVED_FROM_MISSING",
                        "message": (
                            f"{target.database}.{target.schema}.{target.name} is a view; "
                            "set derived_from to the base table (PROCESS must not WRITES_TO a view)"
                        ),
                        "target_ref": {
                            "type": target.type,
                            "database": target.database,
                            "schema": target.schema,
                            "name": target.name,
                        },
                    },
                )
                details["diagnostics"] += 1
                unresolved += 1
                continue
            view_asset = self._resolve_relation_target(target, process.id, now, details)
            base_asset = self._resolve_relation_target(
                target.derived_from, process.id, now, details
            )
            if view_asset.attributes.get("unresolved") or base_asset.attributes.get("unresolved"):
                unresolved += 1
            # VIEW DERIVED_FROM → TABLE
            self._rel(view_asset.id, base_asset.id, RelationshipType.DERIVED_FROM)
        attributes["lineage_status"] = (
            LineageStatus.UNRESOLVED
            if unresolved and not metadata.writes_to
            else LineageStatus.PARTIAL if unresolved else LineageStatus.RESOLVED
        )
        if not write_targets:
            attributes["lineage_status"] = LineageStatus.UNRESOLVED
        process.attributes = attributes
        self._store.upsert_asset(process)

    def _resolve_storage_write_target(
        self,
        target: LoaderTarget,
        process_id: uuid.UUID,
        now: datetime.datetime,
        details: dict,
    ) -> Asset:
        path = (target.path or target.name or "").strip()
        if not path:
            details["unresolved"] += 1
            details["diagnostics"] += 1
            self._diagnostic(
                process_id,
                now,
                {
                    "code": "TARGET_UNRESOLVED",
                    "message": "storage writes_to target requires path",
                    "target_ref": {"type": target.type},
                },
            )
            return self._unresolved_storage_target(target.type, now)
        return upsert_storage(
            self._store, PROVIDER, path, now, {"path": path, "storage_kind": target.type}
        )

    def _resolve_relation_write_target(
        self,
        target: LoaderTarget,
        process_id: uuid.UUID,
        now: datetime.datetime,
        details: dict,
    ) -> Asset:
        kind = str(target.type).lower() or "table"
        if kind not in WRITE_RELATION_TYPES:
            # Unknown relation write kind — still try resolve, but flag.
            self._diagnostic(
                process_id,
                now,
                {
                    "code": "WRITE_TARGET_KIND_UNEXPECTED",
                    "message": (
                        f"writes_to type={target.type!r} is not table/materialized_view/storage; "
                        "resolving as relation"
                    ),
                    "target_ref": {
                        "type": target.type,
                        "database": target.database,
                        "schema": target.schema,
                        "name": target.name,
                    },
                },
            )
            details["diagnostics"] += 1
        return self._resolve_relation_target(target, process_id, now, details)

    def _resolve_relation_target(
        self,
        target: LoaderTarget,
        process_id: uuid.UUID,
        now: datetime.datetime,
        details: dict,
    ) -> Asset:
        if not target.database or not target.schema or not target.name:
            details["unresolved"] += 1
            details["diagnostics"] += 1
            self._diagnostic(
                process_id,
                now,
                {
                    "code": "TARGET_UNRESOLVED",
                    "message": "relation target requires database, schema, name",
                    "target_ref": {"type": target.type},
                },
            )
            return self._unresolved_target("?", "?", "?", now)
        connection = self._settings.connection_identity
        asset = find_relation(self._store, connection, target.database, target.schema, target.name)
        if asset is not None:
            return asset
        details["unresolved"] += 1
        self._diagnostic(
            process_id,
            now,
            {
                "code": "TARGET_UNRESOLVED",
                "message": f"{target.database}.{target.schema}.{target.name} was not found",
                "target_ref": {
                    "type": target.type,
                    "database": target.database,
                    "schema": target.schema,
                    "name": target.name,
                },
            },
        )
        details["diagnostics"] += 1
        return self._unresolved_target(target.database, target.schema, target.name, now)

    def _unresolved_storage_target(self, kind: str, now: datetime.datetime) -> Asset:
        label = f"unresolved-storage:{kind}"
        qualified_name, identity_key = unresolved_target_identity("_", "_", label)
        return self._store.upsert_asset(
            Asset(
                asset_type=AssetType.STORAGE_LOCATION,
                qualified_name=qualified_name,
                name=label,
                source_provider=PROVIDER,
                identity_key=identity_key,
                first_seen_at=now,
                last_seen_at=now,
                attributes={"unresolved": True, "storage_kind": kind},
            )
        )

    def _upsert_extraction(self, record: ExtractionSourceRecord, now: datetime.datetime) -> Asset:
        qualified_name, identity_key = extraction_source_identity(record.id)
        extract_options = strip_secrets(record.extract_options)
        return self._store.upsert_asset(
            Asset(
                asset_type=AssetType.EXTRACTION_SOURCE,
                qualified_name=qualified_name,
                name=record.name or record.id,
                description=record.descr,
                source_provider=PROVIDER,
                native_id=record.id,
                identity_key=identity_key,
                first_seen_at=now,
                last_seen_at=now,
                attributes={
                    "access_level": record.access_level,
                    "is_active": record.is_active,
                    "extract_source_type_id": record.extract_source_type_id,
                    "extract_options": extract_options,
                    "load_schedule_id": record.load_schedule_id,
                    "tags": record.tags,
                    "comment": record.comment,
                },
            )
        )

    def _upsert_data_source(self, record: ExtractionSourceRecord, now: datetime.datetime) -> Asset:
        native_id = record.data_source_id or record.name or "source"
        qualified_name, identity_key = data_source_identity(native_id)
        existing = self._store.find_by_identity(PROVIDER, identity_key)
        attributes = dict(existing.attributes) if existing else {}
        # Only set when registry exposes kind; never require the DB column.
        if record.data_source_kind:
            attributes["kind"] = record.data_source_kind
        return self._store.upsert_asset(
            Asset(
                asset_type=AssetType.DATA_SOURCE,
                qualified_name=qualified_name,
                name=record.data_source_name or native_id,
                source_provider=PROVIDER,
                native_id=native_id,
                identity_key=identity_key,
                first_seen_at=existing.first_seen_at if existing else now,
                last_seen_at=now,
                attributes=attributes,
            )
        )

    def _upsert_storage(self, record: ExtractionSourceRecord, now: datetime.datetime) -> Asset:
        cleaned = strip_secrets(record.storage_options)
        path = str(cleaned.get("path") or record.id)
        return upsert_storage(self._store, PROVIDER, path, now, cleaned)

    def _upsert_process(
        self,
        record: ExtractionSourceRecord,
        handler: dict,
        handler_key: str,
        now: datetime.datetime,
    ) -> Asset:
        qualified_name, identity_key = process_identity(record.id, handler_key)
        return self._store.upsert_asset(
            Asset(
                asset_type=AssetType.PROCESS,
                qualified_name=qualified_name,
                name=str(handler.get("name") or handler.get("module") or handler_key),
                source_provider=PROVIDER,
                identity_key=identity_key,
                first_seen_at=now,
                last_seen_at=now,
                attributes={
                    "handler_type": handler.get("handler_type"),
                    "module": handler.get("module"),
                    "entry_point": (
                        handler["entry_point"]
                        if isinstance(handler.get("entry_point"), str)
                        and all(part.isidentifier() for part in handler["entry_point"].split("."))
                        else None
                    ),
                    "entry_point_invalid": (
                        "entry_point" in handler
                        and handler["entry_point"] is not None
                        and (
                            not isinstance(handler["entry_point"], str)
                            or not all(
                                part.isidentifier() for part in handler["entry_point"].split(".")
                            )
                        )
                    ),
                    "extraction_source_id": record.id,
                },
            )
        )

    def _unresolved_target(
        self, database: str, schema: str, name: str, now: datetime.datetime
    ) -> Asset:
        return unresolved_table(
            self._store, PROVIDER, database, schema, name, now, include_type=True
        )

    def _rel(self, from_id: uuid.UUID, to_id: uuid.UUID, rel_type: RelationshipType) -> None:
        record_relationship(self._store, PROVIDER, from_id, to_id, rel_type)

    def _diagnostic(self, asset_id: uuid.UUID, now: datetime.datetime, payload: dict) -> None:
        record_diagnostic(self._store, asset_id, now, payload)
