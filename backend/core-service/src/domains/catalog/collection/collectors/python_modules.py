"""AST lineage for extraction_registry PROCESS modules. Never import loaders."""

from __future__ import annotations

import datetime
import logging
import time
from pathlib import Path
from typing import Any

from domains.catalog.analysis.models import TableRef
from domains.catalog.analysis.python.analyzer import PythonLoaderAnalyzer
from domains.catalog.analysis.python.modules import PythonModuleRoots
from domains.catalog.analysis.python.storage_paths import storage_paths
from domains.catalog.analysis.python.values import AmbiguousModule
from domains.catalog.collection.evidence import record_diagnostic, record_relationship
from domains.catalog.collection.runs import record_run, skipped_run
from domains.catalog.models import (
    Asset,
    AssetType,
    CollectionRun,
    CollectorStatus,
    LineageStatus,
    MetadataStatus,
    RelationshipType,
)
from domains.catalog.repositories.ports import PortalStore
from domains.catalog.resolution.storage_targets import upsert_storage
from domains.catalog.resolution.table_targets import (
    TableTargetIndex,
    active_assets,
    catalog_write_targets,
    resolve_targets,
)
from settings.portal import DwhCollectorSettings

logger = logging.getLogger(__name__)

PROVIDER = "python_modules"
REGISTRY_PROVIDER = "extraction_registry"
WRITE_TYPES = {AssetType.TABLE, AssetType.VIEW, AssetType.MATERIALIZED_VIEW}
PYTHON_HANDLERS = frozenset({"Python", "PythonV0"})


class PythonModulesCollector:
    """Attach WRITES_TO to registry PROCESS assets by scanning module sources."""

    name = "python_modules"

    def __init__(
        self,
        store: PortalStore,
        settings: DwhCollectorSettings | None = None,
        **_kwargs: Any,
    ):
        self._store = store
        self._settings = settings or DwhCollectorSettings()

    def collect(self, now: datetime.datetime | None = None) -> CollectionRun:
        started = now or datetime.datetime.now(datetime.timezone.utc)
        sources = PythonModuleRoots.from_setting(self._settings.python_modules_root)
        for label in sources.invalid:
            record_diagnostic(
                self._store,
                None,
                started,
                {
                    "code": "MODULES_ROOT_UNAVAILABLE",
                    "message": "Configured Python source root is unavailable",
                    "root": label,
                },
            )
        if not sources.roots:
            logger.info("python_modules: корень модулей не задан, поиск не выполняется")
            return skipped_run(
                self._store,
                name=self.name,
                started=started,
                reason="MODULES_ROOT_MISSING",
                message="Python modules root is not configured",
            )
        mode = _lineage_mode(self._settings)
        details = {
            "processes": 0,
            "resolved": 0,
            "writes": 0,
            "storages": 0,
            "unresolved": 0,
            "diagnostics": len(sources.invalid),
            "mode": mode,
            "module_outcomes": {},
        }
        try:
            catalog_tables = TableTargetIndex(catalog_write_targets(self._store, WRITE_TYPES))
            processes = self._registry_python_processes()
            details["processes"] = len(processes)
            logger.info(
                "python_modules: ищем модули в %s, процессов %s, mode=%s",
                ", ".join(str(root) for root in sources.roots),
                len(processes),
                mode,
            )
            for index, process in enumerate(processes, 1):
                module_name = str(process.attributes.get("module") or "").strip()
                entry_point = process.attributes.get("entry_point") or "<auto>"
                tick = time.monotonic()
                before = {
                    key: details[key] for key in ("writes", "storages", "unresolved", "diagnostics")
                }
                logger.info(
                    "python_modules: [%s/%s] анализ модуля %s, entry_point=%s, process=%s",
                    index,
                    len(processes),
                    module_name,
                    entry_point,
                    process.id,
                )
                try:
                    outcome = self._ingest_process(
                        process, sources, catalog_tables, started, mode, details
                    )
                except Exception:
                    logger.exception(
                        "python_modules: ошибка анализа модуля %s, process=%s",
                        module_name,
                        process.id,
                    )
                    raise
                outcomes = details["module_outcomes"]
                outcomes[outcome] = outcomes.get(outcome, 0) + 1
                logger.info(
                    "python_modules: [%s/%s] модуль %s завершён, status=%s, "
                    "writes=%s, storages=%s, unresolved=%s, diagnostics=%s, elapsed_ms=%d",
                    index,
                    len(processes),
                    module_name,
                    outcome,
                    *(details[key] - before[key] for key in before),
                    (time.monotonic() - tick) * 1000,
                )
            logger.info(
                "python_modules: сбор завершён, outcomes=%s, writes=%s, storages=%s",
                details["module_outcomes"],
                details["writes"],
                details["storages"],
            )
            message = (
                f"Scanned {details['processes']} processes, "
                f"resolved {details['resolved']}, writes {details['writes']}"
            )
            status = (
                CollectorStatus.PARTIAL
                if details["diagnostics"] and details["writes"]
                else CollectorStatus.SUCCESS
            )
        except Exception:
            # Full exception paths belong in server logs, not persisted run details.
            logger.exception("python_modules: source analysis failed")
            return record_run(
                self._store,
                name=self.name,
                started=started,
                status=CollectorStatus.FAILED,
                message="Python source analysis failed; see server logs",
                details={"error": "PYTHON_SOURCE_ANALYSIS_FAILED"},
            )
        return record_run(
            self._store,
            name=self.name,
            started=started,
            status=status,
            message=message,
            details=details,
        )

    def _registry_python_processes(self) -> list[Asset]:
        result: list[Asset] = []
        for item in active_assets(self._store, kinds={AssetType.PROCESS}):
            if item.asset_type != AssetType.PROCESS:
                continue
            if item.source_provider != REGISTRY_PROVIDER:
                continue
            handler = str(item.attributes.get("handler_type") or "")
            if handler not in PYTHON_HANDLERS:
                if item.attributes.get("module"):
                    logger.warning("python_modules: process=%s SKIP_HANDLER_TYPE", item.id)
                continue
            if not item.attributes.get("module"):
                logger.warning("python_modules: process=%s SKIP_MISSING_MODULE", item.id)
                continue
            result.append(item)
        return result

    def _ingest_process(
        self,
        process: Asset,
        sources: PythonModuleRoots,
        catalog_tables: TableTargetIndex,
        now: datetime.datetime,
        mode: str,
        details: dict,
    ) -> str:
        module_name = str(process.attributes.get("module") or "").strip()
        try:
            entry = sources.resolve(module_name)
        except AmbiguousModule:
            details["diagnostics"] += 1
            record_diagnostic(
                self._store,
                process.id,
                now,
                {
                    "code": "MODULE_AMBIGUOUS",
                    "message": "Registry module has multiple configured source candidates",
                    "module": module_name,
                },
            )
            process.attributes = {**process.attributes, "write_evidence": []}
            self._mark_process(
                process, MetadataStatus.MISSING, LineageStatus.UNRESOLVED, now, source_files=[]
            )
            return "MODULE_AMBIGUOUS"
        if entry is None:
            for root in sources.roots:
                _log_module_lookup(module_name, root, None, [], [])
            details["diagnostics"] += 1
            record_diagnostic(
                self._store,
                process.id,
                now,
                {
                    "code": "MODULE_FILE_MISSING",
                    "message": f"module {module_name!r} not found under python modules root",
                    "module": module_name,
                },
            )
            process.attributes = {**process.attributes, "write_evidence": []}
            self._mark_process(
                process, MetadataStatus.MISSING, LineageStatus.UNRESOLVED, now, source_files=[]
            )
            return "MODULE_FILE_MISSING"

        analyzer = PythonLoaderAnalyzer(sources)
        analysis = analyzer.analyze(
            entry,
            (
                "__invalid_entry_point__"
                if process.attributes.get("entry_point_invalid")
                else process.attributes.get("entry_point")
            ),
        )
        refs = analysis.refs
        process.attributes = {**process.attributes, "write_evidence": analysis.evidence}
        resolution = resolve_targets(
            catalog_tables,
            refs,
            store=self._store,
            provider=PROVIDER,
            database=self._settings.connection_identity or "dwh",
            mode=mode,
            now=now,
        )
        matched = resolution.matched
        path_refs = storage_paths(analyzer, entry) if mode == "code" else []
        analyzer.finish()
        for diagnostic in analysis.diagnostics:
            details["diagnostics"] += 1
            record_diagnostic(self._store, process.id, now, diagnostic)
        if analysis.diagnostics:
            # Avoid logging SQL or runtime payloads. Codes and source positions
            # are sufficient to diagnose missing/partial static lineage.
            preview = "; ".join(
                f"{d.get('code')}@{d.get('file', '?')}:{d.get('line', '?')}"
                for d in analysis.diagnostics[:12]
            )
            logger.info(
                "python_modules: модуль %s, диагностика (%d): %s%s",
                module_name,
                len(analysis.diagnostics),
                preview,
                f"; ещё {len(analysis.diagnostics) - 12}" if len(analysis.diagnostics) > 12 else "",
            )
        if resolution.unmatched:
            details["diagnostics"] += 1
            record_diagnostic(
                self._store,
                process.id,
                now,
                {
                    "code": "TABLE_TARGET_UNMATCHED",
                    "message": "One or more proven targets have no unique catalog match",
                },
            )

        _log_module_lookup(module_name, sources.owner(entry), entry, refs, matched)
        if not matched and not path_refs:
            if not refs:
                details["diagnostics"] += 1
                record_diagnostic(
                    self._store,
                    process.id,
                    now,
                    {
                        "code": "NO_WRITE_TARGETS",
                        "message": f"no write targets found in module closure for {module_name}",
                        "module": module_name,
                        "entry": sources.label(entry),
                    },
                )
            self._mark_process(
                process,
                MetadataStatus.OK if refs else MetadataStatus.MISSING,
                LineageStatus.UNRESOLVED,
                now,
                source_files=analysis.source_files,
            )
            return "TABLE_TARGET_UNMATCHED" if refs else "NO_WRITE_TARGETS"

        unresolved = 0
        for table in matched:
            record_relationship(
                self._store, PROVIDER, process.id, table.id, RelationshipType.WRITES_TO
            )
            details["writes"] += 1
            if table.attributes.get("unresolved"):
                unresolved += 1
                details["unresolved"] += 1
        for path_ref in path_refs:
            storage = upsert_storage(
                self._store,
                PROVIDER,
                path_ref.path,
                now,
                {
                    "path": path_ref.path,
                    "origin": "python_modules",
                    "display_name": path_ref.path,
                    "source_files": [sources.label(Path(path_ref.source_path))],
                    "discovery_kind": "static_path_candidate",
                },
                reuse_canonical=True,
            )
            record_relationship(
                self._store, PROVIDER, process.id, storage.id, RelationshipType.READS_FROM
            )
            details["storages"] += 1

        lineage = (
            LineageStatus.PARTIAL
            if unresolved or analysis.diagnostics or resolution.unmatched
            else LineageStatus.RESOLVED if matched else LineageStatus.UNRESOLVED
        )
        self._mark_process(
            process, MetadataStatus.OK, lineage, now, source_files=analysis.source_files
        )
        details["resolved"] += 1
        if not matched:
            return "STORAGE_ONLY"
        if unresolved or analysis.diagnostics or resolution.unmatched:
            return "PARTIAL"
        return "RESOLVED"

    def _mark_process(
        self,
        process: Asset,
        metadata_status: MetadataStatus,
        lineage_status: LineageStatus,
        now: datetime.datetime,
        *,
        source_files: list[str] | None = None,
    ) -> None:
        process.last_seen_at = now
        attrs = dict(process.attributes)
        attrs["metadata_status"] = metadata_status
        attrs["lineage_status"] = lineage_status
        if source_files is not None:
            attrs["source_files"] = source_files
        process.attributes = attrs
        self._store.upsert_asset(process)


def _module_candidate(module_name: str, root: Path) -> Path:
    parts = [part for part in module_name.split(".") if part]
    if not parts:
        return root
    return root.joinpath(*parts).with_suffix(".py")


def _ref_label(ref: TableRef) -> str:
    if ref.schema:
        return f"{ref.schema}.{ref.name}"
    return ref.name


def _asset_label(asset: Asset) -> str:
    schema = str(asset.attributes.get("schema") or "")
    if schema:
        return f"{schema}.{asset.name}"
    return asset.name


def _log_module_lookup(
    module_name: str,
    root: Path,
    entry: Path | None,
    refs: list[TableRef],
    matched: list[Asset],
) -> None:
    candidate = _module_candidate(module_name, root)
    if entry is None:
        logger.info(
            "python_modules: модуль %s ищем в %s — не найден",
            module_name,
            candidate,
        )
        return
    targets = ", ".join(_ref_label(ref) for ref in refs) or "нет"
    catalog = [_asset_label(item) for item in matched if not item.attributes.get("unresolved")]
    catalog_text = ", ".join(catalog) or "нет"
    logger.info(
        "python_modules: модуль %s ищем в %s — найден %s, schema/table: %s, в каталоге: %s",
        module_name,
        candidate,
        entry,
        targets,
        catalog_text,
    )


def _lineage_mode(settings: DwhCollectorSettings) -> str:
    mode = (settings.python_modules_lineage_mode or "catalog").strip().lower()
    return mode if mode in {"catalog", "code"} else "catalog"
