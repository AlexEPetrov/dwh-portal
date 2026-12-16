from __future__ import annotations

import datetime
import logging
import time
from pathlib import Path
from typing import Any, Iterable

from domains.catalog.identity import airflow_extraction_identity, airflow_process_identity
from domains.catalog.analysis.airflow.analyzer import AirflowAnalyzer, AirflowRoots
from domains.catalog.analysis.airflow.dag_metadata import DagMeta, inspect_dag
from domains.catalog.analysis.python.storage_paths import storage_paths
from domains.catalog.analysis.source_policy import MAX_FILE_BYTES, SKIP_DIRS, parse_source
from domains.catalog.collection.runs import record_run, skipped_run
from domains.catalog.collection.evidence import record_diagnostic, record_relationship, log_analysis
from domains.catalog.resolution.table_targets import TableTargetIndex, catalog_write_targets, resolve_targets
from domains.catalog.resolution.storage_targets import upsert_storage
from domains.catalog.models import Asset, AssetType, CollectionRun, CollectorStatus, RelationshipType
from domains.catalog.repositories.ports import PortalStore
from settings.portal import DwhCollectorSettings

logger = logging.getLogger(__name__)
PROVIDER = "airflow_dags"
WRITE_TYPES = {AssetType.TABLE, AssetType.MATERIALIZED_VIEW}


class AirflowDagsCollector:
    """Reverse-reconstruct EXTRACTION_SOURCE -> PROCESS -> TABLE from DAG AST."""

    name = "airflow_dags"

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
        root = (self._settings.airflow_dags_root or "").strip()
        if not root:
            return skipped_run(
                self._store,
                name=self.name,
                started=started,
                reason="DAGS_ROOT_MISSING",
                message="Airflow DAG root is not configured",
            )
        path = Path(root)
        if not path.is_dir():
            return skipped_run(
                self._store,
                name=self.name,
                started=started,
                reason="DAGS_ROOT_MISSING",
                message=f"Airflow DAG root does not exist: {root}",
            )
        mode = _lineage_mode(self._settings)
        details = {
            "files": 0,
            "dags": 0,
            "processes": 0,
            "extraction_sources": 0,
            "writes": 0,
            "storages": 0,
            "unresolved": 0,
            "diagnostics": 0,
            "module_outcomes": {},
            "mode": mode,
        }
        try:
            catalog_tables = TableTargetIndex(catalog_write_targets(self._store, WRITE_TYPES))
            files = list(self._iter_python_files(path))
            details["files"] = len(files)
            resolved_root = path.resolve()
            sources = AirflowRoots(resolved_root)
            seen_processes: set[str] = set()
            for file_path, source in files:
                dag_path = file_path.resolve()
                try:
                    is_dag, meta = inspect_dag(parse_source(source, str(dag_path)))
                except SyntaxError:
                    logger.info("airflow_dags: invalid source %s", sources.label(dag_path))
                    continue
                if not is_dag:
                    continue
                details["dags"] += 1
                tick = time.monotonic()
                module_name = _module_name(dag_path, resolved_root)
                logger.info("airflow_dags: analysing %s", module_name)
                analyzer = AirflowAnalyzer(sources)
                analysis = analyzer.analyze_dag(dag_path)
                refs = analysis.refs
                resolution = resolve_targets(catalog_tables, refs, store=self._store,
                    provider=PROVIDER, database=self._settings.connection_identity or "dwh",
                    mode=mode, now=started,
                    attach=lambda asset, ref: self._attach_source_files(asset,
                        _relative_sources([ref.source_path], resolved_root)))
                matched = resolution.matched
                path_refs = storage_paths(analyzer, dag_path) if mode == "code" else []
                if resolution.unmatched:
                    analysis.diagnostics.append({"code": "TABLE_TARGET_UNMATCHED",
                        "message": "One or more proven targets have no unique catalog match",
                        "file": sources.label(dag_path)})
                if not refs:
                    analysis.diagnostics.append({"code": "NO_WRITE_TARGETS",
                        "message": "No reachable database write in discovered DAG tasks",
                        "file": sources.label(dag_path)})
                details["diagnostics"] += len(analysis.diagnostics)
                outcome = ("RESOLVED" if matched and not analysis.diagnostics and
                           not any(item.attributes.get("unresolved") for item in matched) else
                           "PARTIAL" if matched else "STORAGE_ONLY" if path_refs else
                           "TABLE_TARGET_UNMATCHED" if refs else "NO_WRITE_TARGETS")
                outcomes = details["module_outcomes"]
                outcomes[outcome] = outcomes.get(outcome, 0) + 1
                log_analysis(PROVIDER, module_name, refs=refs, matched=matched,
                             diagnostics=analysis.diagnostics, elapsed_ms=(time.monotonic()-tick)*1000)
                if not matched and not path_refs:
                    for diagnostic in analysis.diagnostics:
                        record_diagnostic(self._store, None, started, diagnostic)
                    continue
                dag_files = _relative_sources([str(dag_path)], resolved_root)
                process = self._upsert_process(module_name, dag_path, meta, started, dag_files)
                process.attributes = {**process.attributes, "write_evidence": analysis.evidence,
                    "analysis_source_files": analysis.source_files,
                    "lineage_status": "RESOLVED" if outcome == "RESOLVED" else "PARTIAL" if matched else "UNRESOLVED"}
                process = self._store.upsert_asset(process)
                for diagnostic in analysis.diagnostics:
                    record_diagnostic(self._store, process.id, started, diagnostic)
                extraction = self._upsert_extraction(
                    module_name, meta, dag_path, started, dag_files
                )
                details["extraction_sources"] += 1
                record_relationship(self._store, PROVIDER, extraction.id, process.id, RelationshipType.EXTRACTS_TO)
                for table in matched:
                    record_relationship(self._store, PROVIDER, process.id, table.id, RelationshipType.WRITES_TO)
                    details["writes"] += 1
                    if table.attributes.get("unresolved"):
                        details["unresolved"] += 1
                for path_ref in path_refs:
                    storage = upsert_storage(self._store, PROVIDER, path_ref.path, started,
                        {"path": path_ref.path, "origin": "airflow_dag",
                         "source_files": _relative_sources([path_ref.source_path], resolved_root),
                         "display_name": path_ref.path, "discovery_kind": "static_path_candidate"},
                        reuse_canonical=True)
                    record_relationship(self._store, PROVIDER, extraction.id, storage.id, RelationshipType.EXTRACTS_TO)
                    record_relationship(self._store, PROVIDER, process.id, storage.id, RelationshipType.READS_FROM)
                    details["storages"] += 1
                if module_name not in seen_processes:
                    seen_processes.add(module_name)
                    details["processes"] += 1
            message = (
                f"Scanned {details['files']} files, {details['dags']} DAGs, "
                f"{details['processes']} processes, {details['writes']} writes, "
                f"{details['storages']} storages"
            )
            status = CollectorStatus.SUCCESS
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

    def _attach_source_files(self, asset: Asset, files: list[str]) -> Asset:
        if not files:
            return asset
        asset.attributes = {
            **asset.attributes,
            "source_files": _merge_source_files(asset.attributes.get("source_files"), files),
        }
        return self._store.upsert_asset(asset)

    def _upsert_process(
        self,
        module_name: str,
        file_path: Path,
        meta: DagMeta,
        now: datetime.datetime,
        source_files: list[str],
    ) -> Asset:
        qualified_name, identity_key = airflow_process_identity(module_name)
        existing = self._store.find_by_identity(PROVIDER, identity_key)
        attributes = {
            "handler_type": "AirflowDag",
            "module_name": module_name,
            "dag_id": meta.dag_id,
            "source_path": str(file_path),
            "source_files": source_files,
            "metadata_status": "OK",
            "lineage_status": "RESOLVED",
        }
        display_name = Path(module_name).name
        description = meta.description or f"Airflow DAG module {display_name}"
        if existing is not None:
            existing.last_seen_at = now
            existing.deleted_at = None
            existing.name = display_name
            existing.description = description
            existing.attributes = {**existing.attributes, **attributes}
            return self._store.upsert_asset(existing)
        return self._store.upsert_asset(
            Asset(
                asset_type=AssetType.PROCESS,
                qualified_name=qualified_name,
                name=display_name,
                description=description,
                source_provider=PROVIDER,
                identity_key=identity_key,
                first_seen_at=now,
                last_seen_at=now,
                attributes=attributes,
            )
        )

    def _upsert_extraction(
        self,
        module_name: str,
        meta: DagMeta,
        file_path: Path,
        now: datetime.datetime,
        source_files: list[str],
    ) -> Asset:
        native_id = meta.dag_id or module_name
        qualified_name, identity_key = airflow_extraction_identity(native_id)
        existing = self._store.find_by_identity(PROVIDER, identity_key)
        attributes = {
            "dag_id": meta.dag_id,
            "module_name": module_name,
            "source_path": str(file_path),
            "source_files": source_files,
            "origin": "airflow_dag",
        }
        name = meta.dag_id or Path(module_name).name
        description = meta.description
        if existing is not None:
            existing.last_seen_at = now
            existing.deleted_at = None
            existing.name = name
            if description:
                existing.description = description
            existing.attributes = {**existing.attributes, **attributes}
            return self._store.upsert_asset(existing)
        return self._store.upsert_asset(
            Asset(
                asset_type=AssetType.EXTRACTION_SOURCE,
                qualified_name=qualified_name,
                name=name,
                description=description,
                source_provider=PROVIDER,
                identity_key=identity_key,
                first_seen_at=now,
                last_seen_at=now,
                attributes=attributes,
            )
        )

    def _iter_python_files(self, root: Path) -> Iterable[tuple[Path, str]]:
        for path in sorted(root.rglob("*.py")):
            if not path.resolve().is_relative_to(root.resolve()):
                continue
            if any(part in SKIP_DIRS for part in path.parts):
                continue
            if path.name.startswith("test_") or path.name.endswith("_test.py"):
                continue
            if path.name == "conftest.py":
                continue
            try:
                size = path.stat().st_size
            except OSError:
                continue
            if size > MAX_FILE_BYTES:
                continue
            try:
                text = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            yield path, text


def _lineage_mode(settings: DwhCollectorSettings) -> str:
    mode = (settings.airflow_lineage_mode or "catalog").strip().lower()
    return mode if mode in {"catalog", "code"} else "catalog"


def _relative_sources(paths: list[str | None], root: Path) -> list[str]:
    found: list[str] = []
    seen: set[str] = set()
    for raw in paths:
        if not raw:
            continue
        rel = _relative_to_root(raw, root)
        if rel in seen:
            continue
        seen.add(rel)
        found.append(rel)
    return found


def _relative_to_root(raw: str, root: Path) -> str:
    path = Path(raw)
    try:
        return path.resolve().relative_to(root.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def _merge_source_files(existing: Any, incoming: list[str]) -> list[str]:
    merged: list[str] = []
    seen: set[str] = set()
    for item in list(existing or []) + incoming:
        text = str(item).strip()
        if not text or text in seen:
            continue
        seen.add(text)
        merged.append(text)
    return merged


def _module_name(file_path: Path, root: Path) -> str:
    try:
        relative = file_path.resolve().relative_to(root.resolve())
    except ValueError:
        return file_path.stem
    return relative.with_suffix("").as_posix()
