from __future__ import annotations

import datetime
import threading
import uuid
from collections import Counter, defaultdict

from domains.catalog.dbt import DbtSnapshot
from domains.catalog.dbt_asset_telemetry import (
    ASSET_HISTORY_LIMIT,
    ASSET_TEST_LIMIT,
    DBT_TEST_TYPES,
    TEST_STATUS_PRIORITY,
    DbtAssetBinding,
    DbtAssetExecution,
    DbtAssetTelemetry,
    is_producer,
    physical_relation,
)
from domains.catalog.dbt_history import (
    DbtManifestSnapshot,
    DbtModelPerformance,
    DbtRunDetail,
    DbtRunHistory,
    DbtRunPage,
    DbtRunSummary,
    DbtScopeSummary,
)
from domains.catalog.models import (
    Asset,
    AssetColumn,
    AssetCountSummary,
    AssetListEntry,
    AssetQuery,
    AssetSnapshot,
    AssetStatus,
    AssetType,
    ChangeCountSummary,
    ChangeEvent,
    ChangeQuery,
    ChangeType,
    CollectionRun,
    DiscoveryDiagnostic,
    Relationship,
    RelationshipType,
    SchemaStorageRow,
    StorageObjectRow,
    StorageSummary,
)
from domains.catalog.search import compact_catalog_text
from domains.catalog.snapshot_retention import Retention, retain_snapshots

_STORAGE_TYPES = {
    AssetType.TABLE,
    AssetType.VIEW,
    AssetType.MATERIALIZED_VIEW,
    AssetType.STORAGE_LOCATION,
}


class InMemoryPortalStore:
    """Process-local snapshot store used by tests and the prototype default."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self.assets: dict[uuid.UUID, Asset] = {}
        self.columns: dict[uuid.UUID, list[AssetColumn]] = {}
        self.snapshots: list[AssetSnapshot] = []
        self.relationships: dict[uuid.UUID, Relationship] = {}
        self.dbt_runs: dict[uuid.UUID, DbtRunHistory] = {}
        self.dbt_graphs: dict[str, DbtManifestSnapshot] = {}
        self.dbt_snapshots: dict[tuple[str, str], DbtSnapshot] = {}
        self.changes: dict[uuid.UUID, ChangeEvent] = {}
        self.diagnostics: list[DiscoveryDiagnostic] = []
        self.runs: list[CollectionRun] = []
        self._identity_index: dict[tuple[str, str], uuid.UUID] = {}
        self._relationship_index: dict[tuple[uuid.UUID, uuid.UUID, str], uuid.UUID] = {}

    def upsert_asset(self, asset: Asset) -> Asset:
        with self._lock:
            existing_id = self._identity_index.get((asset.source_provider, asset.identity_key))
            if existing_id is not None:
                existing = self.assets[existing_id]
                asset.id = existing.id
                asset.first_seen_at = existing.first_seen_at
                asset.atlas_visible = existing.atlas_visible
            self.assets[asset.id] = asset
            self._identity_index[(asset.source_provider, asset.identity_key)] = asset.id
            return asset.model_copy(deep=True)

    def get_asset(self, asset_id: uuid.UUID, *, include_deleted: bool = True) -> Asset | None:
        asset = self.assets.get(asset_id)
        if asset is None:
            return None
        if not include_deleted and asset.deleted_at is not None:
            return None
        return asset.model_copy(deep=True)

    def panorama_assets(self) -> list[Asset]:
        """Return active non-database nodes in one pass."""
        return [
            asset.model_copy(deep=True)
            for asset in self.assets.values()
            if asset.deleted_at is None and asset.asset_type != AssetType.DATABASE
        ]

    def get_assets(self, asset_ids: set[uuid.UUID]) -> list[Asset]:
        """Return the requested assets, including soft-deleted rows, in one pass."""
        if not asset_ids:
            return []
        return [
            asset.model_copy(deep=True)
            for asset_id, asset in self.assets.items()
            if asset_id in asset_ids
        ]

    def find_by_identity(self, source_provider: str, identity_key: str) -> Asset | None:
        asset_id = self._identity_index.get((source_provider, identity_key))
        if asset_id is None:
            return None
        return self.get_asset(asset_id)

    def find_by_qualified_name(
        self, qualified_name: str, *, include_deleted: bool = False
    ) -> Asset | None:
        for asset in self.assets.values():
            if asset.qualified_name == qualified_name and (
                include_deleted or asset.deleted_at is None
            ):
                return asset.model_copy(deep=True)
        return None

    def list_assets(self, query: AssetQuery) -> tuple[list[Asset], int]:
        items = list(self.assets.values())
        if query.status == AssetStatus.ACTIVE:
            items = [item for item in items if item.deleted_at is None]
        elif query.status == AssetStatus.DELETED:
            items = [item for item in items if item.deleted_at is not None]
        if query.asset_types:
            allowed = set(query.asset_types)
            items = [item for item in items if item.asset_type in allowed]
        elif query.asset_type is not None:
            items = [item for item in items if item.asset_type == query.asset_type]
        if query.source:
            items = [item for item in items if item.source_provider == query.source]
        if query.database:
            items = [
                item
                for item in items
                if item.attributes.get("database") == query.database
                or item.qualified_name.startswith(f"{query.database}.")
                or item.name == query.database
            ]
        if query.schema_name:
            items = [
                item
                for item in items
                if item.attributes.get("schema") == query.schema_name
                or f".{query.schema_name}." in f".{item.qualified_name}."
            ]
        if query.q:
            needle = compact_catalog_text(query.q)
            items = [
                item
                for item in items
                if needle in compact_catalog_text(item.qualified_name)
                or needle in compact_catalog_text(item.name)
                or needle in compact_catalog_text(item.description)
                or any(
                    needle in compact_catalog_text(column.description)
                    for column in self.columns.get(item.id, [])
                )
            ]
        if query.changed_since is not None:
            changed_ids = {
                event.asset_id
                for event in self.changes.values()
                if event.detected_at >= query.changed_since
            }
            items = [item for item in items if item.id in changed_ids]
        reverse = query.sort.startswith("-")
        sort_key = query.sort.lstrip("-")
        if sort_key == "exact_name_first" and query.q:
            needle = query.q.strip().lower()

            def search_order(item: Asset) -> tuple[int, str, uuid.UUID]:
                if item.qualified_name.lower() == needle:
                    return 0, item.qualified_name, item.id
                if item.name.lower() == needle:
                    return 1, item.qualified_name, item.id
                return 2, item.qualified_name, item.id

            items.sort(key=search_order)
        else:
            items.sort(
                key=lambda item: getattr(item, sort_key, item.qualified_name), reverse=reverse
            )
        total = len(items)
        start = max(query.page - 1, 0) * query.page_size
        page_items = [item.model_copy(deep=True) for item in items[start : start + query.page_size]]
        return page_items, total

    def list_asset_page(self, query: AssetQuery) -> tuple[list[AssetListEntry], int]:
        assets, total = self.list_assets(query)
        return [
            AssetListEntry(
                asset=asset,
                snapshot=self.latest_snapshot(asset.id),
                last_changed_at=self._latest_change_at(asset.id),
            )
            for asset in assets
        ], total

    def count_assets(self) -> AssetCountSummary:
        active = [item for item in self.assets.values() if item.deleted_at is None]
        tables = sum(1 for item in active if item.asset_type == AssetType.TABLE)
        views = sum(
            1 for item in active if item.asset_type in {AssetType.VIEW, AssetType.MATERIALIZED_VIEW}
        )
        by_type = {kind.value: 0 for kind in AssetType}
        for item in active:
            by_type[item.asset_type.value] += 1
        return AssetCountSummary(total=len(active), tables=tables, views=views, by_type=by_type)

    def summarize_storage(self, *, largest_limit: int = 20) -> StorageSummary:
        by_schema: dict[str, int] = defaultdict(int)
        largest: list[StorageObjectRow] = []
        table_bytes = 0
        index_bytes = 0
        total_bytes = 0
        as_of: datetime.datetime | None = None
        for asset in self.assets.values():
            if asset.deleted_at is not None or asset.asset_type not in _STORAGE_TYPES:
                continue
            snapshot = self.latest_snapshot(asset.id)
            if snapshot is None:
                continue
            as_of = snapshot.snapshot_at if as_of is None else max(as_of, snapshot.snapshot_at)
            table_bytes += snapshot.table_bytes or 0
            index_bytes += snapshot.index_bytes or 0
            item_total = snapshot.total_bytes or (snapshot.table_bytes or 0) + (
                snapshot.index_bytes or 0
            )
            total_bytes += item_total
            schema_name = asset.attributes.get("schema") or asset.asset_type.value
            by_schema[str(schema_name)] += item_total
            if not largest_limit:
                continue
            largest.append(
                StorageObjectRow(
                    asset_id=asset.id,
                    qualified_name=asset.qualified_name,
                    display_name=str(asset.attributes.get("display_name") or asset.qualified_name),
                    asset_type=asset.asset_type,
                    total_bytes=item_total,
                    table_bytes=snapshot.table_bytes,
                    index_bytes=snapshot.index_bytes,
                    row_estimate=snapshot.row_estimate,
                )
            )
        largest.sort(key=lambda item: item.total_bytes, reverse=True)
        schema_rows = [
            SchemaStorageRow(schema_name=name, total_bytes=size)
            for name, size in sorted(by_schema.items(), key=lambda item: item[1], reverse=True)
        ]
        return StorageSummary(
            as_of=as_of,
            table_bytes=table_bytes,
            index_bytes=index_bytes,
            total_bytes=total_bytes,
            by_schema=schema_rows,
            largest_objects=largest[:largest_limit],
        )

    def count_changes(
        self,
        *,
        since: datetime.datetime | None = None,
        until: datetime.datetime | None = None,
    ) -> ChangeCountSummary:
        items = list(self.changes.values())
        if since is not None:
            items = [item for item in items if item.detected_at >= since]
        if until is not None:
            items = [item for item in items if item.detected_at <= until]
        added = sum(1 for item in items if item.change_type == ChangeType.ADDED)
        removed = sum(1 for item in items if item.change_type == ChangeType.REMOVED)
        return ChangeCountSummary(
            total=len(items),
            added=added,
            changed=len(items) - added - removed,
            removed=removed,
        )

    def schema_descriptions(self) -> dict[str, str]:
        descriptions: dict[str, str] = {}
        for item in self.assets.values():
            if item.deleted_at is not None or item.asset_type != AssetType.SCHEMA:
                continue
            if not item.description:
                continue
            name = item.attributes.get("schema") or item.name
            if isinstance(name, str):
                descriptions[name] = item.description
        return descriptions

    def _latest_change_at(self, asset_id: uuid.UUID) -> datetime.datetime | None:
        events, _ = self.list_changes(ChangeQuery(asset_id=asset_id, page=1, page_size=1))
        return events[0].detected_at if events else None

    def replace_columns(self, asset_id: uuid.UUID, columns: list[AssetColumn]) -> None:
        with self._lock:
            self.columns[asset_id] = [column.model_copy(deep=True) for column in columns]

    def get_columns(self, asset_id: uuid.UUID) -> list[AssetColumn]:
        columns = self.columns.get(asset_id, [])
        return [
            column.model_copy(deep=True)
            for column in sorted(columns, key=lambda item: item.ordinal)
        ]

    def maintain_snapshots(self, today: datetime.date, *, prune: bool) -> Retention:
        """Apply the same calendar policy to the in-memory snapshot list."""
        with self._lock:
            keys = sorted((s.asset_id, s.snapshot_at, s.id) for s in self.snapshots)
            removed: set[uuid.UUID] = set()

            def remove(ids: list[uuid.UUID]) -> int:
                removed.update(ids)
                return len(ids)

            result = retain_snapshots(keys, today, remove if prune else None)
            if removed:
                self.snapshots[:] = [s for s in self.snapshots if s.id not in removed]
            return result

    def add_snapshot(self, snapshot: AssetSnapshot) -> AssetSnapshot:
        with self._lock:
            self.snapshots.append(snapshot.model_copy(deep=True))
            return snapshot

    def latest_snapshot(self, asset_id: uuid.UUID) -> AssetSnapshot | None:
        matches = [item for item in self.snapshots if item.asset_id == asset_id]
        if not matches:
            return None
        latest = max(matches, key=lambda item: item.snapshot_at)
        return latest.model_copy(deep=True)

    def recent_snapshots(self, asset_id: uuid.UUID, *, limit: int = 2) -> list[AssetSnapshot]:
        """Return the newest snapshots for one asset, newest first."""
        matches = [item for item in self.snapshots if item.asset_id == asset_id]
        matches.sort(key=lambda item: item.snapshot_at, reverse=True)
        return [item.model_copy(deep=True) for item in matches[:limit]]

    def list_snapshots(
        self,
        *,
        asset_id: uuid.UUID | None = None,
        since: datetime.datetime | None = None,
        until: datetime.datetime | None = None,
    ) -> list[AssetSnapshot]:
        items = self.snapshots
        if asset_id is not None:
            items = [item for item in items if item.asset_id == asset_id]
        if since is not None:
            items = [item for item in items if item.snapshot_at >= since]
        if until is not None:
            items = [item for item in items if item.snapshot_at <= until]
        items = sorted(items, key=lambda item: item.snapshot_at)
        return [item.model_copy(deep=True) for item in items]

    def aggregate_storage_history(
        self,
        *,
        since: datetime.datetime | None = None,
        until: datetime.datetime | None = None,
    ) -> list[dict]:
        """Sum snapshot bytes by ``snapshot_at`` using the same zero-as-missing rule as SQL."""
        buckets: dict[datetime.datetime, dict[str, int]] = {}
        for snapshot in self.list_snapshots(since=since, until=until):
            table_bytes, index_bytes, total_bytes = snapshot.contributed_storage_bytes()
            bucket = buckets.setdefault(
                snapshot.snapshot_at, {"table_bytes": 0, "index_bytes": 0, "total_bytes": 0}
            )
            bucket["table_bytes"] += table_bytes
            bucket["index_bytes"] += index_bytes
            bucket["total_bytes"] += total_bytes
        return [
            {"snapshot_at": moment, **values}
            for moment, values in sorted(buckets.items(), key=lambda item: item[0])
        ]

    def known_dbt_run_ids(self, candidates: set[uuid.UUID] | None = None) -> set[uuid.UUID]:
        """Return only run identities for incremental imports."""
        return set(self.dbt_runs) if candidates is None else candidates.intersection(self.dbt_runs)

    def add_dbt_run(self, run: DbtRunHistory) -> bool:
        """Insert one complete invocation; never overwrite recorded history."""
        with self._lock:
            key = run.publication.run_id
            if key in self.dbt_runs:
                return False
            if run.snapshot:
                self.dbt_graphs.setdefault(
                    run.snapshot.graph_hash, run.snapshot.model_copy(deep=True)
                )
            self.dbt_runs[key] = run.model_copy(update={"snapshot": None}, deep=True)
            return True

    def get_dbt_run(self, run_id: uuid.UUID) -> DbtRunHistory | None:
        """Return the invocation and normalized node results."""
        value = self.dbt_runs.get(run_id)
        if value is None:
            return None
        return value.model_copy(
            update={"snapshot": self.dbt_graphs.get(value.graph_hash)}, deep=True
        )

    def list_dbt_runs(
        self,
        *,
        project: str | None = None,
        environment: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> list[DbtRunHistory]:
        """Page run summaries without loading node results."""
        values = (
            r
            for r in self.dbt_runs.values()
            if (project is None or r.publication.project == project)
            and (environment is None or r.publication.environment == environment)
        )
        ordered = sorted(
            values,
            key=lambda r: (r.publication.finished_at, str(r.publication.run_id)),
            reverse=True,
        )
        return [
            r.model_copy(update={"results": []}, deep=True)
            for r in ordered[max(0, offset) : max(0, offset) + min(200, max(1, limit))]
        ]

    def dbt_monitoring_overview(self, since: datetime.datetime) -> list[DbtScopeSummary]:
        groups = defaultdict(list)
        for run in self.dbt_runs.values():
            p = run.publication
            groups[(p.project, p.environment)].append(run)
        out = []
        for (project, environment), runs in sorted(groups.items()):
            latest = max(runs, key=lambda r: (r.publication.finished_at, r.publication.run_id))
            period = [r for r in runs if r.publication.finished_at >= since]
            out.append(
                DbtScopeSummary(
                    project=project,
                    environment=environment,
                    latest=DbtRunSummary.from_run(latest),
                    runs=len(period),
                    successful_runs=sum(r.publication.exit_code == 0 for r in period),
                    unknown_runs=sum(r.publication.exit_code is None for r in period),
                    incomplete_runs=sum(r.publication.artifact_error is not None for r in period),
                    model_errors=sum(r.counts.model_errors for r in period),
                    test_failed=sum(r.counts.test_failed for r in period),
                    test_errors=sum(r.counts.test_errors for r in period),
                    test_warned=sum(r.counts.test_warned for r in period),
                )
            )
        return out

    def dbt_run_page(self, *, project, environment, since, limit, offset) -> DbtRunPage:
        runs = sorted(
            (
                r
                for r in self.dbt_runs.values()
                if r.publication.finished_at >= since
                and (project is None or r.publication.project == project)
                and (environment is None or r.publication.environment == environment)
            ),
            key=lambda r: (r.publication.finished_at, r.publication.run_id),
            reverse=True,
        )
        return DbtRunPage(
            items=[DbtRunSummary.from_run(r) for r in runs[offset : offset + limit]],
            total=len(runs),
            offset=offset,
            limit=limit,
        )

    def dbt_run_detail(self, run_id, *, limit, offset) -> DbtRunDetail | None:
        run = self.dbt_runs.get(run_id)
        if run is None:
            return None
        ordered = sorted(
            run.results,
            key=lambda r: (
                r.started_at is None,
                r.started_at or run.publication.started_at,
                r.unique_id,
            ),
        )
        rows = ordered[offset : offset + limit]
        snapshot = self.dbt_graphs.get(run.graph_hash)
        resources = {
            r.unique_id: snapshot.nodes[r.unique_id]
            for r in rows
            if snapshot and r.unique_id in snapshot.nodes
        }
        return DbtRunDetail(
            run=DbtRunSummary.from_run(run),
            results=rows,
            resources=resources,
            total=len(ordered),
            offset=offset,
            limit=limit,
        )

    def dbt_model_performance(self, *, project, environment, since, limit):
        groups = defaultdict(list)
        for run in self.dbt_runs.values():
            p = run.publication
            if (
                (p.project, p.environment) != (project, environment)
                or p.finished_at < since
                or p.command not in {"build", "run"}
            ):
                continue
            for result in run.results:
                if (
                    result.resource_type == "model"
                    and result.status == "success"
                    and result.execution_time is not None
                ):
                    groups[result.unique_id].append(
                        (p.finished_at, p.run_id, result.execution_time)
                    )
        rows = []
        for uid, records in groups.items():
            samples = sorted(r[2] for r in records)
            # Same linear interpolation as PostgreSQL percentile_cont.
            k = 0.95 * (len(samples) - 1)
            low = int(k)
            p95 = samples[low] + (samples[min(low + 1, len(samples) - 1)] - samples[low]) * (
                k - low
            )
            latest = max(records)
            rows.append(
                DbtModelPerformance(
                    unique_id=uid,
                    executions=len(samples),
                    mean_seconds=sum(samples) / len(samples),
                    p95_seconds=p95,
                    max_seconds=max(samples),
                    latest_seconds=latest[2],
                    latest_at=latest[0],
                )
            )
        return sorted(rows, key=lambda r: (-r.p95_seconds, r.unique_id))[:limit]

    def dbt_producer_ids(self) -> set[uuid.UUID]:
        """Collect current producer claims across scopes without reading run history."""
        with self._lock:
            return {
                asset_id
                for snapshot in self.dbt_snapshots.values()
                for asset_id, attrs in snapshot.bindings.values()
                if is_producer(attrs)
            }

    def list_dbt_asset_bindings(self, asset_id: uuid.UUID) -> list[DbtAssetBinding]:
        """Discover producer bindings for one current resolved asset."""
        with self._lock:
            if physical_relation(self.assets.get(asset_id)) is None:
                return []
            return [
                DbtAssetBinding.from_attributes(project, environment, uid, attrs)
                for (project, environment), snapshot in sorted(self.dbt_snapshots.items())
                for uid, (bound_id, attrs) in sorted(snapshot.bindings.items())
                if bound_id == asset_id and is_producer(attrs)
            ]

    def get_dbt_asset_telemetry(
        self,
        asset_id: uuid.UUID,
        *,
        project: str,
        environment: str,
        unique_id: str,
        run_id: uuid.UUID | None = None,
    ) -> DbtAssetTelemetry | None:
        """Read model executions and test-only invocations for the current physical binding."""
        with self._lock:
            relation = physical_relation(self.assets.get(asset_id))
            snapshot = self.dbt_snapshots.get((project, environment))
            entry = snapshot.bindings.get(unique_id) if snapshot else None
            if relation is None or not entry or entry[0] != asset_id or not is_producer(entry[1]):
                return None
            binding = DbtAssetBinding.from_attributes(project, environment, unique_id, entry[1])
            telemetry = DbtAssetTelemetry(binding=binding)
            runs = sorted(
                (
                    run
                    for run in self.dbt_runs.values()
                    if (run.publication.project, run.publication.environment)
                    == (project, environment)
                    and run.graph_complete is True
                ),
                key=lambda run: (run.publication.finished_at, run.publication.run_id),
                reverse=True,
            )
            for run in runs:
                graph = self.dbt_graphs.get(run.graph_hash)
                definition = graph.nodes.get(unique_id) if graph else None
                if (
                    definition is None
                    or definition.relation != relation
                    or definition.resource_type != binding.resource_type
                    or definition.materialization == "ephemeral"
                ):
                    continue
                publication = run.publication
                # A test-only invocation may contain no result row for the producer.
                # The direct dependency in this invocation's graph is the association.
                tests = [
                    r
                    for r in run.results
                    if r.resource_type in DBT_TEST_TYPES
                    and (test := graph.nodes.get(r.unique_id)) is not None
                    and test.resource_type == r.resource_type
                    and unique_id in test.depends_on
                ]
                result = None
                if publication.command == "test":
                    if not tests:
                        continue
                elif publication.command in {"build", "run"}:
                    result = next(
                        (
                            r
                            for r in run.results
                            if r.unique_id == unique_id and r.resource_type == binding.resource_type
                        ),
                        None,
                    )
                    if result is None:
                        continue
                else:
                    continue
                execution = DbtAssetExecution(
                    run_id=publication.run_id,
                    run_finished_at=publication.finished_at,
                    command=publication.command,
                    artifact_error=publication.artifact_error,
                    status=result.status if result else None,
                    execution_time=result.execution_time if result else None,
                    finished_at=result.finished_at if result else None,
                )
                if len(telemetry.history) < ASSET_HISTORY_LIMIT:
                    telemetry.history.append(execution)
                if (run_id is None and telemetry.selected is None) or publication.run_id == run_id:
                    telemetry.selected = execution
                    telemetry.test_status_counts = dict(Counter(t.status for t in tests))
                    telemetry.tests = sorted(
                        tests, key=lambda t: (TEST_STATUS_PRIORITY.get(t.status, 3), t.unique_id)
                    )[:ASSET_TEST_LIMIT]
                if len(telemetry.history) == ASSET_HISTORY_LIMIT and telemetry.selected is not None:
                    break
            if run_id is not None and telemetry.selected is None:
                return None
            return telemetry.model_copy(deep=True)

    def has_dbt_invocation(self, key: uuid.UUID) -> bool:
        """Include invocations imported through publication markers."""
        return any(run.invocation_id == key for run in self.dbt_runs.values())

    def dbt_run_manifest_hash(self, run_id: uuid.UUID) -> str | None:
        """Read the archived digest without materializing the node result list."""
        run = self.dbt_runs.get(run_id)
        return run.manifest_sha256 if run else None

    def latest_dbt_lineage_run(self, project: str) -> uuid.UUID | None:
        """Find the latest successful production invocation, including archived files."""
        candidates = [
            r.publication
            for r in self.dbt_runs.values()
            if r.publication.project == project and r.publication.lineage_candidate
        ]
        return (
            max(candidates, key=lambda p: (p.finished_at, str(p.run_id))).run_id
            if candidates
            else None
        )

    def replace_dbt_snapshot(self, snapshot: DbtSnapshot) -> None:
        """Retire only edges for which this was the last remaining claim."""
        with self._lock:
            previous = self.dbt_snapshots.get(snapshot.scope)
            if previous:
                self.delete_relationships(
                    {e.id for e in previous.links}, source_provider="dbt_catalog"
                )
                current = {a.id for a in snapshot.catalog}
                for old in previous.catalog:
                    if old.id not in current and old.id in self.assets:
                        self.assets[old.id].deleted_at = (
                            snapshot.catalog[0].last_seen_at
                            if snapshot.catalog
                            else old.last_seen_at
                        )
            for item in snapshot.catalog:
                self.upsert_asset(item)
            for link in snapshot.links:
                self.upsert_relationship(link)
            kind = RelationshipType.DERIVED_FROM
            self.dbt_snapshots[snapshot.scope] = snapshot
            for src, dst in snapshot.edges:
                key = (src, dst, kind.value)
                if key not in self._relationship_index:
                    edge = Relationship(
                        from_asset_id=src,
                        to_asset_id=dst,
                        relationship_type=kind,
                        source_provider="dbt",
                    )
                    self.relationships[edge.id] = edge
                    self._relationship_index[key] = edge.id
            if previous:
                for src, dst in previous.edges - snapshot.edges:
                    key = (src, dst, kind.value)
                    edge_id = self._relationship_index.get(key)
                    if (
                        edge_id
                        and self.relationships[edge_id].source_provider == "dbt"
                        and not any(
                            (src, dst) in other.edges for other in self.dbt_snapshots.values()
                        )
                    ):
                        del self.relationships[edge_id]
                        del self._relationship_index[key]

    def upsert_relationship(self, relationship: Relationship) -> Relationship:
        with self._lock:
            key = (
                relationship.from_asset_id,
                relationship.to_asset_id,
                str(relationship.relationship_type),
            )
            existing_id = self._relationship_index.get(key)
            if existing_id is not None:
                relationship.id = existing_id
            self.relationships[relationship.id] = relationship.model_copy(deep=True)
            self._relationship_index[key] = relationship.id
            return relationship

    def delete_relationships(self, ids: set[uuid.UUID], *, source_provider: str) -> None:
        with self._lock:
            for edge_id in ids:
                edge = self.relationships.get(edge_id)
                if edge is None or edge.source_provider != source_provider:
                    continue
                key = (edge.from_asset_id, edge.to_asset_id, str(edge.relationship_type))
                if edge.relationship_type == RelationshipType.DERIVED_FROM and any(
                    key[:2] in target.edges for target in self.dbt_snapshots.values()
                ):
                    edge.source_provider = "dbt"
                    edge.attributes = {}
                    edge.native_id = None
                    continue
                self.relationships.pop(edge_id)
                self._relationship_index.pop(key, None)

    def list_relationships(
        self,
        *,
        asset_id: uuid.UUID | None = None,
        asset_ids: set[uuid.UUID] | None = None,
        types: set[RelationshipType] | None = None,
    ) -> list[Relationship]:
        """Return edges incident to the selected endpoints."""
        if asset_id is not None:
            asset_ids = {asset_id} if asset_ids is None else asset_ids & {asset_id}
        with self._lock:
            edges = list(self.relationships.values())
        return [
            edge.model_copy(deep=True)
            for edge in edges
            if (types is None or edge.relationship_type in types)
            and (
                asset_ids is None
                or edge.from_asset_id in asset_ids
                or edge.to_asset_id in asset_ids
            )
        ]

    def add_change(self, event: ChangeEvent) -> ChangeEvent:
        with self._lock:
            self.changes[event.id] = event.model_copy(deep=True)
            return event

    def get_change(self, change_id: uuid.UUID) -> ChangeEvent | None:
        event = self.changes.get(change_id)
        return event.model_copy(deep=True) if event else None

    def list_changes(self, query: ChangeQuery) -> tuple[list[ChangeEvent], int]:
        items = list(self.changes.values())
        if query.change_type is not None:
            items = [item for item in items if item.change_type == query.change_type]
        if query.since is not None:
            items = [item for item in items if item.detected_at >= query.since]
        if query.until is not None:
            items = [item for item in items if item.detected_at <= query.until]
        if query.asset_id is not None:
            items = [item for item in items if item.asset_id == query.asset_id]
        items.sort(key=lambda item: item.detected_at, reverse=True)
        total = len(items)
        start = max(query.page - 1, 0) * query.page_size
        page_items = [item.model_copy(deep=True) for item in items[start : start + query.page_size]]
        return page_items, total

    def add_diagnostic(self, diagnostic: DiscoveryDiagnostic) -> DiscoveryDiagnostic:
        with self._lock:
            self.diagnostics.append(diagnostic.model_copy(deep=True))
            return diagnostic

    def list_diagnostics(self, asset_id: uuid.UUID | None = None) -> list[DiscoveryDiagnostic]:
        items = self.diagnostics
        if asset_id is not None:
            items = [item for item in items if item.asset_id == asset_id]
        return [item.model_copy(deep=True) for item in items]

    def add_collection_run(self, run: CollectionRun) -> CollectionRun:
        with self._lock:
            self.runs.append(run.model_copy(deep=True))
            return run

    def latest_runs(self) -> list[CollectionRun]:
        latest: dict[str, CollectionRun] = {}
        for run in sorted(self.runs, key=lambda item: item.started_at):
            latest[run.collector_name] = run
        return [item.model_copy(deep=True) for item in latest.values()]

    def mark_missing_as_deleted(
        self,
        source_provider: str,
        seen_ids: set[uuid.UUID],
        deleted_at: datetime.datetime,
        asset_types: set[str] | None = None,
    ) -> list[Asset]:
        removed: list[Asset] = []
        with self._lock:
            for asset in self.assets.values():
                if asset.source_provider != source_provider or asset.deleted_at is not None:
                    continue
                if asset_types and asset.asset_type.value not in asset_types:
                    continue
                if asset.id in seen_ids:
                    continue
                asset.deleted_at = deleted_at
                removed.append(asset.model_copy(deep=True))
        return removed

    def is_empty(self) -> bool:
        return not self.assets

    def purge(self) -> None:
        """Drop current catalog snapshots, retaining independent dbt invocation history."""
        with self._lock:
            self.assets.clear()
            self.columns.clear()
            self.snapshots.clear()
            self.relationships.clear()
            self.dbt_snapshots.clear()
            self.changes.clear()
            self.diagnostics.clear()
            self.runs.clear()
            self._identity_index.clear()
            self._relationship_index.clear()
