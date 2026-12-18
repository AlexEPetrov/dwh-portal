import datetime
import uuid

from domains.catalog.collection.collectors.changes import ChangeCollector
from domains.catalog.collection.collectors.extraction_registry import ExtractionRegistryCollector
from domains.catalog.collection.collectors.postgres_catalog import CatalogCollector
from domains.catalog.collection.collectors.storage import StorageCollector
from domains.catalog.collection.runner import run_daily_collection
from domains.catalog.identity import compute_structure_hash
from domains.catalog.models import (
    AssetColumn,
    AssetQuery,
    AssetStatus,
    AssetType,
    CollectorStatus,
)
from domains.catalog.providers.loader_metadata import parse_loader_metadata
from domains.catalog.providers.protocols import (
    CatalogObject,
    ExtractionSourceRecord,
    LoaderMetadata,
    LoaderTarget,
)
from domains.catalog.providers.rest_metadata import metadata_url
from settings.portal import DwhCollectorSettings, PortalSettings


class FakeMetadataProvider:
    def __init__(self, objects):
        self._objects = objects

    def list_assets(self):
        return self._objects

    def get_asset(self, qualified_name: str):
        return None


class FakeLineageProvider:
    def __init__(self, records, metadata_by_key):
        self._records = records
        self._metadata_by_key = metadata_by_key

    def list_extraction_sources(self):
        return self._records

    def resolve_process_metadata(self, handler):
        key = handler.get("module") or handler.get("url_path") or handler.get("handler_type")
        return self._metadata_by_key[key]


def _table(name="ice_brent"):
    return CatalogObject(
        asset_type=AssetType.TABLE,
        database="dwh",
        schema="raw",
        name=name,
        description="ICE Brent",
        native_id="123",
        columns=[
            {
                "ordinal": 1,
                "name": "trade_date",
                "data_type": "date",
                "nullable": False,
                "description": "Trading date",
            }
        ],
        table_bytes=100,
        index_bytes=10,
        total_bytes=110,
        row_estimate=5,
    )


def _catalog_objects():
    return [
        CatalogObject(asset_type=AssetType.DATABASE, database="dwh", schema=None, name="dwh"),
        CatalogObject(asset_type=AssetType.SCHEMA, database="dwh", schema="raw", name="raw"),
        _table(),
    ]


def _schema(name: str) -> CatalogObject:
    return CatalogObject(asset_type=AssetType.SCHEMA, database="dwh", schema=name, name=name)


def _named_table(schema: str, name: str) -> CatalogObject:
    table = _table(name)
    return CatalogObject(
        asset_type=table.asset_type,
        database="dwh",
        schema=schema,
        name=name,
        description=table.description,
        native_id=f"{schema}.{name}",
        columns=table.columns,
        table_bytes=table.table_bytes,
        index_bytes=table.index_bytes,
        total_bytes=table.total_bytes,
        row_estimate=table.row_estimate,
    )


def test_schema_reconciliation_requires_full_inventory(store, now):
    from domains.catalog.providers.postgres import DirectPostgresMetadataProvider

    class Inventory(DirectPostgresMetadataProvider):
        def _read_catalog(self, connection):
            if self.rows is None:
                raise PermissionError("catalog unavailable")
            return self.rows

    settings = DwhCollectorSettings()
    full = Inventory(settings, connection=object())
    scoped = Inventory(settings, connection=object(), schemas=("mart",))
    database = _catalog_objects()[0]
    full.rows = _catalog_objects()
    collector = CatalogCollector(store, full, settings)
    assert collector.collect(now).status == CollectorStatus.SUCCESS
    original = {item.id for item in store.panorama_assets()}
    assert len(original) == 2

    scoped.rows = [database, _schema("mart"), _named_table("mart", "ice_brent")]
    assert CatalogCollector(store, scoped, settings).collect(now).status == CollectorStatus.SUCCESS
    full.rows = None
    assert collector.collect(now).status == CollectorStatus.FAILED
    assert len(store.panorama_assets()) == 4

    full.rows = scoped.rows
    later = now + datetime.timedelta(hours=1)
    assert collector.collect(later).status == CollectorStatus.SUCCESS
    assert {a.qualified_name for a in store.panorama_assets()} == {"dwh.mart", "dwh.mart.ice_brent"}
    assert all(store.get_asset(key).deleted_at == later for key in original)
    assert original <= collector.changed_ids
    changes = ChangeCollector(store, scoped_ids=original)
    assert changes.collect(later).details["events"] == 2
    assert changes.collect(later).details["events"] == 0

    full.rows = [database]
    assert collector.collect(later).status == CollectorStatus.SUCCESS
    assert not store.panorama_assets()
    full.rows = _catalog_objects()
    assert collector.collect(later).status == CollectorStatus.SUCCESS
    assert {item.id for item in store.panorama_assets()} == original


def test_catalog_preserves_unchecked_schemas(store, now):
    database = CatalogObject(asset_type=AssetType.DATABASE, database="dwh", schema=None, name="dwh")
    raw_only = [database, _schema("raw"), _named_table("raw", "ice_brent")]
    raw_and_core = raw_only + [_schema("core"), _named_table("core", "prices")]
    core_only = [database, _schema("core"), _named_table("core", "prices")]

    CatalogCollector(store, FakeMetadataProvider(raw_only)).collect(now)
    CatalogCollector(store, FakeMetadataProvider(raw_and_core)).collect(
        now + datetime.timedelta(hours=1)
    )
    active, _ = store.list_assets(AssetQuery(status=AssetStatus.ACTIVE, page_size=100))
    active_tables = {item.name for item in active if item.asset_type == AssetType.TABLE}
    assert active_tables == {"ice_brent", "prices"}

    CatalogCollector(store, FakeMetadataProvider(core_only)).collect(
        now + datetime.timedelta(hours=2)
    )
    active, _ = store.list_assets(AssetQuery(status=AssetStatus.ACTIVE, page_size=100))
    active_tables = {item.name for item in active if item.asset_type == AssetType.TABLE}
    deleted, _ = store.list_assets(AssetQuery(status=AssetStatus.DELETED, page_size=100))
    deleted_tables = {item.name for item in deleted if item.asset_type == AssetType.TABLE}
    assert active_tables == {"prices", "ice_brent"}
    assert not deleted_tables
    assert store.find_by_qualified_name(
        "dwh.raw.ice_brent"
    ).last_seen_at == now + datetime.timedelta(hours=1)


def test_mart_raw_mart_resolves_retained_edges(store, now):
    from domains.catalog.collection.collectors.postgres_lineage import PostgresLineageCollector
    from domains.catalog.models import Relationship, RelationshipType
    from domains.catalog.providers.protocols import RelationDependency
    from domains.catalog.resolution.table_targets import unresolved_table

    class Mart(FakeMetadataProvider):
        def list_relation_dependencies(self):
            return [
                RelationDependency(
                    database="dwh",
                    dependent_schema="mart",
                    dependent_name="v",
                    source_schema="raw",
                    source_name="t",
                )
            ]

    mart = Mart(
        [
            _schema("mart"),
            CatalogObject(asset_type=AssetType.VIEW, database="dwh", schema="mart", name="v"),
        ]
    )
    settings = DwhCollectorSettings(connection_identity="warehouse")
    lineage = PostgresLineageCollector(store, settings, metadata_provider=mart)
    CatalogCollector(store, mart, settings).collect(now)
    lineage.collect(now)
    view = store.find_by_qualified_name("dwh.mart.v")
    dag = unresolved_table(store, "airflow_dags", "warehouse", "raw", "t", now)
    store.upsert_relationship(
        Relationship(
            from_asset_id=view.id,
            to_asset_id=dag.id,
            relationship_type=RelationshipType.READS_FROM,
            source_provider="airflow_dags",
        )
    )
    raw = FakeMetadataProvider([_schema("raw"), _named_table("raw", "t")])
    later = now + datetime.timedelta(hours=1)
    assert CatalogCollector(store, raw, settings).collect(later).status == CollectorStatus.SUCCESS
    assert store.get_asset(view.id).last_seen_at == now
    table = store.find_by_qualified_name("dwh.raw.t")
    assert store.get_asset(dag.id).deleted_at == later
    assert len(store.list_relationships(asset_id=table.id)) == 3
    last = later + datetime.timedelta(hours=1)
    CatalogCollector(store, mart, settings).collect(last)
    lineage.collect(last)
    assert store.get_asset(table.id, include_deleted=False).last_seen_at == later
    assert len(store.list_relationships(asset_id=table.id)) == 3
    CatalogCollector(store, FakeMetadataProvider([_schema("raw")]), settings).collect(last)
    assert store.get_asset(table.id).deleted_at == last


def test_skipped_schema_does_not_replay_structure_changes(store, now):
    raw = FakeMetadataProvider([_schema("raw"), _table()])
    mart = FakeMetadataProvider([_schema("mart"), _named_table("mart", "v")])
    changed = _table()
    changed.columns[0]["data_type"] = "timestamp"
    for provider, count in [
        (raw, 1),
        (FakeMetadataProvider([_schema("raw"), changed]), 1),
        (mart, 1),
        (mart, 0),
    ]:
        runs = run_daily_collection(store, metadata_provider=provider, lineage_adapters=[])
        assert runs["catalog"].status == CollectorStatus.SUCCESS
        assert runs["changes"].details["events"] == count


def test_ambiguous_or_unqualified_python_target_is_not_merged(store, now):
    from domains.catalog.models import Relationship, RelationshipType
    from domains.catalog.resolution.table_targets import reconcile_targets, unresolved_table

    for connection in ("one", "two"):
        CatalogCollector(
            store,
            FakeMetadataProvider(_catalog_objects()),
            DwhCollectorSettings(connection_identity=connection),
        ).collect(now)
    for schema in ("raw", "_"):
        target = unresolved_table(store, "python_modules", "one", schema, "ice_brent", now)
        edge = store.upsert_relationship(
            Relationship(
                from_asset_id=uuid.uuid4(),
                to_asset_id=target.id,
                relationship_type=RelationshipType.WRITES_TO,
                source_provider="python_modules",
            )
        )
        reconcile_targets(store, now)
        assert store.get_asset(target.id).deleted_at is None
        assert store.list_relationships(asset_id=target.id) == [edge]


def test_partial_schema_upgrade_and_cli(store, now):
    from api.portal.dto import display_name_for
    from domains.catalog.collect import parse_args

    assert not parse_args([]).auto_collect_dependencies
    assert parse_args(["--auto-collect-dependencies"]).auto_collect_dependencies
    partial = FakeMetadataProvider([_schema("raw"), _named_table("raw", "a")])
    partial.partial_schemas = {"raw"}
    CatalogCollector(store, partial).collect(now)
    schema = store.find_by_qualified_name("dwh.raw")
    assert "частично" in display_name_for(schema)
    full = FakeMetadataProvider(partial.list_assets() + [_named_table("raw", "b")])
    CatalogCollector(store, full).collect(now + datetime.timedelta(hours=1))
    CatalogCollector(store, partial).collect(now + datetime.timedelta(hours=2))
    assert "частично" not in display_name_for(store.get_asset(schema.id))
    assert store.find_by_qualified_name("dwh.raw.b").deleted_at is None


def test_catalog_failure_does_not_soft_delete_existing_scope(store, now):
    class RaisingProvider:
        def list_assets(self):
            raise ValueError("schemas not found: missing")

    CatalogCollector(store, FakeMetadataProvider(_catalog_objects())).collect(now)
    run = CatalogCollector(store, RaisingProvider()).collect(now + datetime.timedelta(hours=1))
    assert run.status == CollectorStatus.FAILED
    assert "schemas not found: missing" in (run.message or "")
    active, _ = store.list_assets(AssetQuery(status=AssetStatus.ACTIVE, page_size=100))
    assert any(item.name == "ice_brent" for item in active)


def test_catalog_collector_is_idempotent(store, now):
    collector = CatalogCollector(store, FakeMetadataProvider(_catalog_objects()))
    collector.collect(now)
    collector.collect(now + datetime.timedelta(days=1))
    assets, _ = store.list_assets(AssetQuery(page_size=100))
    tables = [item for item in assets if item.asset_type == AssetType.TABLE]
    assert len(tables) == 1
    assert tables[0].first_seen_at == now


def _python_source():
    return ExtractionSourceRecord(
        id="src-1",
        name="Brent",
        descr="doc",
        access_level=1,
        is_active=True,
        extract_source_type_id=1,
        extract_options={"subject_patterns": ["Brent"]},
        storage_options={"path": "landing/ice/brent", "password": "secret"},
        load_options={
            "handlers": [
                {
                    "handler_type": "Python",
                    "module": "missing.loader",
                    "entry_point": "SelectedLoader",
                    "options": {"password": "secret"},
                }
            ]
        },
        load_schedule_id=None,
        data_source_id="ice",
        data_source_name="ICE",
        tags=None,
        parent_id=None,
        comment=None,
    )


def test_registry_removes_handler_edges_without_removing_table(store, now):
    from domains.catalog.collection.collectors.python_modules import PythonModulesCollector
    from domains.catalog.collection.evidence import record_relationship
    from domains.catalog.models import RelationshipType

    CatalogCollector(store, FakeMetadataProvider(_catalog_objects())).collect(now)
    record = _python_source()
    handlers = record.load_options["handlers"]
    handlers.append({"handler_type": "Python", "module": "other.loader"})
    collector = ExtractionRegistryCollector(store, FakeLineageProvider([record], {}))
    assert collector.collect(now).status == CollectorStatus.SUCCESS
    python = PythonModulesCollector(store, DwhCollectorSettings())
    processes = {p.name: p.id for p in python._registry_python_processes()}
    table = next(a for a in store.assets.values() if a.asset_type == AssetType.TABLE)
    for pid in processes.values():
        record_relationship(store, "python_modules", pid, table.id, RelationshipType.WRITES_TO)

    handlers.pop(0)
    later = now + datetime.timedelta(days=1)
    assert collector.collect(later).status == CollectorStatus.SUCCESS
    removed = processes["missing.loader"]
    assert store.get_asset(removed).deleted_at == later
    assert not store.list_relationships(asset_id=removed)
    assert [p.id for p in python._registry_python_processes()] == [processes["other.loader"]]
    assert any(
        e.from_asset_id == processes["other.loader"]
        for e in store.list_relationships(asset_id=table.id)
    )
    handlers.clear()
    assert collector.collect(later).status == CollectorStatus.SUCCESS
    assert not python._registry_python_processes()
    assert not store.list_relationships(asset_id=processes["other.loader"])
    assert store.get_asset(table.id).deleted_at is None
    assert any(
        a.asset_type == AssetType.EXTRACTION_SOURCE and not a.deleted_at
        for a in store.assets.values()
    )


def test_registry_empty_inventory_retires_source_but_failed_read_does_not(store, now):
    class Registry(FakeLineageProvider):
        def list_extraction_sources(self):
            if self._records is None:
                raise PermissionError("unavailable")
            return self._records

    registry = Registry([_python_source()], {})
    collector = ExtractionRegistryCollector(store, registry)
    assert collector.collect(now).status == CollectorStatus.SUCCESS
    ids = {
        a.id
        for a in store.assets.values()
        if a.asset_type in {AssetType.EXTRACTION_SOURCE, AssetType.PROCESS}
    }
    assert len(ids) == 2
    registry._records = None
    assert collector.collect(now).status == CollectorStatus.FAILED
    assert all(store.get_asset(key).deleted_at is None for key in ids)
    assert store.list_relationships(asset_ids=ids)
    registry._records = []
    assert collector.collect(now).status == CollectorStatus.SUCCESS
    assert all(store.get_asset(key).deleted_at == now for key in ids)
    assert not store.list_relationships(asset_ids=ids)
    registry._records = [_python_source()]
    assert collector.collect(now).status == CollectorStatus.SUCCESS
    assert all(store.get_asset(key).deleted_at is None for key in ids)


def test_python_handler_is_deferred_without_metadata_call(store, now):
    record = _python_source()

    class AssertNoResolve(FakeLineageProvider):
        def resolve_process_metadata(self, handler):
            raise AssertionError("Python handlers must not resolve get_metadata")

    ExtractionRegistryCollector(store, AssertNoResolve([record], {})).collect(now)
    processes = [item for item in store.assets.values() if item.asset_type == AssetType.PROCESS]
    assert len(processes) == 1
    assert processes[0].attributes["metadata_status"] == "DEFERRED"
    assert processes[0].attributes["lineage_status"] == "UNRESOLVED"
    assert processes[0].attributes["module"] == "missing.loader"
    assert processes[0].attributes["entry_point"] == "SelectedLoader"
    assert "options" not in processes[0].attributes
    assert "password" not in processes[0].attributes
    storage = next(
        item for item in store.assets.values() if item.asset_type == AssetType.STORAGE_LOCATION
    )
    assert "password" not in storage.attributes
    assert not store.list_diagnostics(processes[0].id)


def test_unresolved_target_is_kept_and_does_not_fail_run(store, now):
    record = ExtractionSourceRecord(
        id="src-2",
        name="Brent",
        descr=None,
        access_level=None,
        is_active=True,
        extract_source_type_id=1,
        extract_options={},
        storage_options={"path": "landing/ice/brent"},
        load_options={
            "handlers": [{"handler_type": "RestApi", "url_path": "https://loader.internal/ok"}]
        },
        load_schedule_id=None,
        data_source_id="ice",
        data_source_name="ICE",
        tags=None,
        parent_id=None,
        comment=None,
    )
    metadata = LoaderMetadata(
        schema_version="1.0",
        name="ok.loader",
        writes_to=[LoaderTarget(type="table", database="dwh", schema="raw", name="missing_table")],
    )
    run = ExtractionRegistryCollector(
        store, FakeLineageProvider([record], {"https://loader.internal/ok": metadata})
    ).collect(now)
    assert run.status == CollectorStatus.PARTIAL
    unresolved = [item for item in store.assets.values() if item.attributes.get("unresolved")]
    assert unresolved
    assert unresolved[0].qualified_name.startswith("unresolved:")


def test_writes_to_table_and_storage_view_is_derived_from(store, now):
    CatalogCollector(store, FakeMetadataProvider(_catalog_objects())).collect(now)
    view_obj = CatalogObject(
        asset_type=AssetType.VIEW,
        database="dwh",
        schema="raw",
        name="v_ice_brent_latest",
        native_id="124",
        columns=[],
    )
    CatalogCollector(store, FakeMetadataProvider(_catalog_objects() + [view_obj])).collect(now)
    record = ExtractionSourceRecord(
        id="src-3",
        name="Brent",
        descr=None,
        access_level=None,
        is_active=True,
        extract_source_type_id=1,
        extract_options={},
        storage_options={"path": "landing/ice/brent"},
        load_options={
            "handlers": [
                {
                    "handler_type": "RestApi",
                    "name": "brent_rest",
                    "url_path": "https://loader.internal/ok",
                }
            ]
        },
        load_schedule_id=None,
        data_source_id="ice",
        data_source_name="ICE",
        tags=None,
        parent_id=None,
        comment=None,
    )
    base = LoaderTarget(type="table", database="dwh", schema="raw", name="ice_brent")
    metadata = LoaderMetadata(
        schema_version="1.0",
        name="ok.loader",
        writes_to=[
            base,
            LoaderTarget(type="s3", path="s3://bucket/ice/brent/"),
            LoaderTarget(
                type="view",
                database="dwh",
                schema="raw",
                name="v_ice_brent_latest",
                derived_from=base,
            ),
        ],
    )
    run = ExtractionRegistryCollector(
        store, FakeLineageProvider([record], {"https://loader.internal/ok": metadata})
    ).collect(now)
    assert run.status == CollectorStatus.SUCCESS
    from domains.catalog.models import RelationshipType

    process = next(item for item in store.assets.values() if item.asset_type == AssetType.PROCESS)
    table = store.find_by_qualified_name("dwh.raw.ice_brent")
    view = store.find_by_qualified_name("dwh.raw.v_ice_brent_latest")
    assert table and view
    edges = store.list_relationships(asset_id=process.id)
    writes = [
        e
        for e in edges
        if e.relationship_type == RelationshipType.WRITES_TO and e.from_asset_id == process.id
    ]
    write_types = {store.get_asset(e.to_asset_id).asset_type for e in writes}
    assert write_types == {AssetType.TABLE, AssetType.STORAGE_LOCATION}
    derived = [
        e
        for e in store.list_relationships(asset_id=view.id)
        if e.relationship_type == RelationshipType.DERIVED_FROM
    ]
    assert len(derived) == 1
    assert derived[0].from_asset_id == view.id
    assert derived[0].to_asset_id == table.id


def test_change_detector_emits_added_and_structure_change(store, now):
    CatalogCollector(store, FakeMetadataProvider(_catalog_objects())).collect(now)
    ChangeCollector(store).collect(now)
    table = store.find_by_qualified_name("dwh.raw.ice_brent")
    assert table is not None
    columns = store.get_columns(table.id)
    later = now + datetime.timedelta(days=1)
    extra = columns + [
        AssetColumn(
            asset_id=table.id,
            ordinal=2,
            name="currency",
            data_type="varchar(3)",
            nullable=True,
        )
    ]
    store.replace_columns(table.id, extra)
    latest = store.latest_snapshot(table.id)
    store.add_snapshot(
        latest.model_copy(
            update={
                "id": uuid.uuid4(),
                "snapshot_at": later,
                "structure_hash": compute_structure_hash(AssetType.TABLE, extra),
            }
        )
    )
    ChangeCollector(store).collect(later)
    types = {
        event.change_type.value for event in store.changes.values() if event.asset_id == table.id
    }
    assert "ADDED" in types
    assert "STRUCTURE_CHANGED" in types


def test_storage_run_keeps_the_catalog_snapshot(store, now):
    provider = FakeMetadataProvider(_catalog_objects())
    CatalogCollector(store, provider).collect(now)
    storage_run = StorageCollector(store).collect(now + datetime.timedelta(minutes=1))
    table = store.find_by_qualified_name("dwh.raw.ice_brent")
    assert table is not None
    snapshots = store.list_snapshots(asset_id=table.id)

    assert storage_run.status == CollectorStatus.SUCCESS
    assert storage_run.details["recorded_by"] == "catalog"
    assert len(snapshots) == 1
    assert snapshots[0].structure_hash
    assert snapshots[0].total_bytes == 110


def test_structure_change_survives_storage_run(store, now):
    provider = FakeMetadataProvider(_catalog_objects())
    CatalogCollector(store, provider).collect(now)
    StorageCollector(store).collect(now)
    ChangeCollector(store).collect(now)
    table = store.find_by_qualified_name("dwh.raw.ice_brent")
    assert table is not None
    columns = store.get_columns(table.id)
    later = now + datetime.timedelta(days=1)
    extra = columns + [
        AssetColumn(
            asset_id=table.id,
            ordinal=2,
            name="currency",
            data_type="varchar(3)",
            nullable=True,
        )
    ]
    latest = store.latest_snapshot(table.id)
    store.add_snapshot(
        latest.model_copy(
            update={
                "id": uuid.uuid4(),
                "snapshot_at": later,
                "structure_hash": compute_structure_hash(AssetType.TABLE, extra),
            }
        )
    )
    StorageCollector(store).collect(later)
    ChangeCollector(store).collect(later)
    types = {
        event.change_type.value for event in store.changes.values() if event.asset_id == table.id
    }
    assert "STRUCTURE_CHANGED" in types


def test_change_detector_visits_every_asset_page(store, now):
    objects = [
        CatalogObject(asset_type=AssetType.DATABASE, database="dwh", schema=None, name="dwh"),
        _schema("raw"),
        _named_table("raw", "one"),
        _named_table("raw", "two"),
    ]
    CatalogCollector(store, FakeMetadataProvider(objects)).collect(now)
    ChangeCollector(store, page_size=1).collect(now)
    added_names = set()
    for event in store.changes.values():
        if event.change_type.value != "ADDED":
            continue
        asset = store.get_asset(event.asset_id)
        assert asset is not None
        added_names.add(asset.name)
    assert added_names == {"one", "two"}


def test_declarative_and_rest_discovery_helpers():
    resolved = parse_loader_metadata(
        {
            "schema_version": "1.0",
            "name": "ice_brent_loader",
            "writes_to": [
                {"type": "table", "database": "dwh", "schema": "raw", "name": "ice_brent"}
            ],
        },
        default_name="ice",
    )
    assert resolved.writes_to[0].name == "ice_brent"
    assert metadata_url("https://loader.internal/api/v1/ice/brent") == (
        "https://loader.internal/api/v1/ice/brent/metadata"
    )


def test_daily_runner_localizes_lineage_failure(store):
    class BrokenLineage:
        def list_extraction_sources(self):
            raise RuntimeError("registry unavailable")

        def resolve_process_metadata(self, handler):
            raise AssertionError("should not be called")

    result = run_daily_collection(
        store,
        metadata_provider=FakeMetadataProvider(_catalog_objects()),
        lineage_provider=BrokenLineage(),
        settings=DwhCollectorSettings(lineage_adapters="postgres_sql,extraction_registry"),
    )
    assert result["catalog"].status == CollectorStatus.SUCCESS
    assert result["extraction_registry"].status == CollectorStatus.FAILED
    assert result["postgres_sql"].status == CollectorStatus.SUCCESS
    assert result["postgres_sql"].details.get("skipped") is True
    assert store.find_by_qualified_name("dwh.raw.ice_brent") is not None


def test_portal_store_purge_drops_previous_snapshots(store, now):
    CatalogCollector(store, FakeMetadataProvider(_catalog_objects())).collect(now)
    assert not store.is_empty()
    store.purge()
    assert store.is_empty()
    assert store.relationships == {}
    assert store.runs == []


def test_collect_reset_purges_before_run(store, monkeypatch):
    from domains.catalog import collect as collect_mod

    CatalogCollector(store, FakeMetadataProvider(_catalog_objects())).collect()
    assert not store.is_empty()
    monkeypatch.setattr(
        collect_mod,
        "get_portal_settings",
        lambda: PortalSettings(store="memory", seed_demo=False, reset_on_collect=False),
    )
    monkeypatch.setattr(collect_mod, "create_portal_store", lambda settings: store)
    monkeypatch.setattr(
        "domains.catalog.services.collection_service.run_daily_collection",
        lambda portal_store, **kwargs: {},
    )
    assert collect_mod.main([]) == 0
    assert not store.is_empty()
    assert collect_mod.main(["--reset"]) == 0
    assert store.is_empty()


def test_collect_reset_on_collect_setting(store, monkeypatch):
    from domains.catalog import collect as collect_mod

    CatalogCollector(store, FakeMetadataProvider(_catalog_objects())).collect()
    monkeypatch.setattr(
        collect_mod,
        "get_portal_settings",
        lambda: PortalSettings(store="memory", seed_demo=False, reset_on_collect=True),
    )
    monkeypatch.setattr(collect_mod, "create_portal_store", lambda settings: store)
    monkeypatch.setattr(
        "domains.catalog.services.collection_service.run_daily_collection",
        lambda portal_store, **kwargs: {},
    )
    assert collect_mod.main([]) == 0
    assert store.is_empty()


def test_collect_cli_passes_airflow_lineage_mode(store, monkeypatch):
    from domains.catalog import collect as collect_mod

    captured = {}

    def fake_run(portal_store, **kwargs):
        captured["settings"] = kwargs.get("settings")
        return {}

    monkeypatch.setattr(
        collect_mod,
        "get_portal_settings",
        lambda: PortalSettings(store="memory", seed_demo=False),
    )
    monkeypatch.setattr(collect_mod, "create_portal_store", lambda settings: store)
    monkeypatch.setattr(
        "domains.catalog.services.collection_service.run_daily_collection",
        fake_run,
    )
    assert collect_mod.main(["--airflow-lineage-mode", "code"]) == 0
    assert captured["settings"].airflow_lineage_mode == "code"


def test_collect_cli_passes_growing_schema_list(store, monkeypatch):
    from domains.catalog import collect as collect_mod

    captured = {}

    def fake_run(portal_store, **kwargs):
        captured["schemas"] = kwargs.get("schemas")
        return {}

    monkeypatch.setattr(
        collect_mod,
        "get_portal_settings",
        lambda: PortalSettings(store="memory", seed_demo=False),
    )
    monkeypatch.setattr(collect_mod, "create_portal_store", lambda settings: store)
    monkeypatch.setattr(
        "domains.catalog.services.collection_service.run_daily_collection",
        fake_run,
    )
    assert collect_mod.main(["--schemas", "raw, core"]) == 0
    assert captured["schemas"] == ("raw", "core")
