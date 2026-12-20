import datetime

import pytest
from sqlalchemy import create_engine, event, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

from domains.catalog.collection import transactions as workflow
from domains.catalog.models import CollectionRun, CollectorStatus
from domains.catalog.repositories.sql import SqlPortalStore
from domains.catalog.services.collection_service import CollectionService
from infrastructure.db.models.portal import PORTAL_SCHEMA, PortalCollectionRunDbModel
from settings.portal import PortalSettings


@pytest.fixture
def portal_database(tmp_path):
    engine = create_engine(
        f"sqlite:///{tmp_path / 'portal.db'}",
        execution_options={"schema_translate_map": {PORTAL_SCHEMA: None}},
    )

    @event.listens_for(engine, "connect")
    def disable_legacy_transactions(connection, _record):
        connection.isolation_level = None

    @event.listens_for(engine, "begin")
    def begin(connection):
        # In sqlite's legacy mode a savepoint can otherwise precede BEGIN.
        connection.exec_driver_sql("BEGIN")

    with engine.begin() as connection:
        connection.execute(text("CREATE TABLE snapshot (name TEXT PRIMARY KEY)"))
        connection.execute(
            text(
                "CREATE TABLE portal_asset_snapshots (id TEXT PRIMARY KEY, asset_id TEXT, snapshot_at DATETIME)"
            )
        )
        connection.execute(text("INSERT INTO snapshot VALUES ('previous')"))
        connection.execute(text("""
            CREATE TABLE portal_collection_runs (
                id TEXT PRIMARY KEY, collector_name TEXT, started_at DATETIME,
                finished_at DATETIME, status TEXT, message TEXT, details JSON
            )
        """))
    try:
        yield sessionmaker(bind=engine)
    finally:
        engine.dispose()


def test_sql_incremental_reconciliation(portal_database):
    from domains.catalog.collection.collectors.postgres_catalog import CatalogCollector
    from domains.catalog.models import AssetType, Relationship, RelationshipType
    from domains.catalog.providers.protocols import CatalogObject
    from domains.catalog.resolution.table_targets import unresolved_table

    with portal_database.begin() as session:
        session.execute(text("""CREATE TABLE portal_assets (
            id TEXT PRIMARY KEY, asset_type TEXT, qualified_name TEXT, name TEXT,
            atlas_visible BOOLEAN NOT NULL DEFAULT TRUE,
            description TEXT, source_provider TEXT, native_id TEXT, identity_key TEXT,
            first_seen_at DATETIME, last_seen_at DATETIME, deleted_at DATETIME, attributes JSON,
            UNIQUE(source_provider, identity_key))"""))
        session.execute(text("""CREATE TABLE portal_relationships (
            id TEXT PRIMARY KEY, from_asset_id TEXT, to_asset_id TEXT, relationship_type TEXT,
            source_provider TEXT, native_id TEXT, attributes JSON,
            UNIQUE(from_asset_id, to_asset_id, relationship_type))"""))
        session.execute(text("CREATE TABLE portal_dbt_evidence (relationship_id TEXT)"))
        session.execute(
            text(
                """CREATE TABLE portal_asset_columns (id TEXT PRIMARY KEY,
            asset_id TEXT, ordinal INTEGER, name TEXT, data_type TEXT, nullable BOOLEAN, description TEXT)"""
            )
        )
        for column in (
            "table_bytes",
            "index_bytes",
            "total_bytes",
            "row_estimate",
            "object_count",
            "structure_hash",
        ):
            session.execute(text(f"ALTER TABLE portal_asset_snapshots ADD COLUMN {column}"))

    store = SqlPortalStore(portal_database)
    now = datetime.datetime(2026, 1, 1)

    def scan(schema, name, kind):
        class Provider:
            def list_assets(self):
                return [
                    CatalogObject(
                        database="dwh", schema=schema, name=schema, asset_type=AssetType.SCHEMA
                    ),
                    CatalogObject(database="dwh", schema=schema, name=name, asset_type=kind),
                ]

        run = CatalogCollector(store, Provider()).collect(now)
        assert run.status == CollectorStatus.SUCCESS, run.message
        return store.find_by_qualified_name(f"dwh.{schema}.{name}")

    view = scan("mart", "v", AssetType.VIEW)
    from api.portal.dto import lineage_node

    assert lineage_node(view).atlas_visible is True
    with portal_database.begin() as session:
        session.execute(text("UPDATE portal_assets SET atlas_visible = FALSE WHERE name = 'v'"))
    view = scan("mart", "v", AssetType.VIEW)
    assert lineage_node(view).atlas_visible is False
    assert lineage_node(view, counts={}).atlas_visible is False
    temporary = unresolved_table(store, "postgres", "dwh", "raw", "mv", now)
    store.upsert_relationship(
        Relationship(
            from_asset_id=view.id,
            to_asset_id=temporary.id,
            source_provider="postgres",
            relationship_type=RelationshipType.DERIVED_FROM,
        )
    )
    temporary.deleted_at = now
    store.upsert_asset(temporary)
    now += datetime.timedelta(hours=1)
    source = scan("raw", "mv", AssetType.MATERIALIZED_VIEW)
    assert store.get_asset(temporary.id).deleted_at == temporary.deleted_at
    assert store.get_asset(view.id, include_deleted=False).last_seen_at == view.last_seen_at
    now += datetime.timedelta(hours=1)
    assert scan("mart", "v", AssetType.VIEW).id == view.id
    assert store.get_asset(source.id, include_deleted=False).last_seen_at == source.last_seen_at
    edges = store.list_relationships(asset_id=view.id, types={RelationshipType.DERIVED_FROM})
    assert [(e.to_asset_id, e.source_provider) for e in edges] == [(source.id, "postgres")]


def test_sql_retention_preserves_monthly_keys(portal_database):
    import uuid

    asset = uuid.uuid4().hex
    with portal_database.begin() as session:
        for day in ("2026-11-10", "2026-11-30", "2026-12-01"):
            session.execute(
                text("INSERT INTO portal_asset_snapshots VALUES (:id, :asset, :stamp)"),
                {"id": uuid.uuid4().hex, "asset": asset, "stamp": day + " 00:00:00+03:00"},
            )
    store = SqlPortalStore(portal_database)
    assert store.maintain_snapshots(datetime.date(2026, 12, 10), prune=True).snapshots == 1
    assert store.maintain_snapshots(datetime.date(2026, 12, 11), prune=True).deleted == 1
    with portal_database() as session:
        assert session.execute(
            text(
                "SELECT substr(snapshot_at, 1, 10) FROM portal_asset_snapshots ORDER BY snapshot_at"
            )
        ).scalars().all() == ["2026-11-30", "2026-12-01"]


def test_sql_dbt_shared_edges(portal_database):
    from uuid import uuid4

    from domains.catalog.dbt import DbtSnapshot

    with portal_database.begin() as session:
        session.execute(text("""CREATE TABLE portal_assets (
            id TEXT PRIMARY KEY, asset_type TEXT, qualified_name TEXT, name TEXT,
            description TEXT, source_provider TEXT, native_id TEXT, identity_key TEXT,
            first_seen_at TIMESTAMP, last_seen_at TIMESTAMP, deleted_at TIMESTAMP,
            atlas_visible BOOLEAN, attributes JSON, UNIQUE(source_provider, identity_key))"""))
        session.execute(text("""CREATE TABLE portal_relationships (
            id TEXT PRIMARY KEY, from_asset_id TEXT, to_asset_id TEXT,
            relationship_type TEXT, source_provider TEXT, native_id TEXT, attributes JSON,
            UNIQUE (from_asset_id, to_asset_id, relationship_type))"""))
        session.execute(text("""CREATE TABLE portal_dbt_bindings (
            project TEXT, environment TEXT, unique_id TEXT, asset_id TEXT, attributes JSON)"""))
        session.execute(text("""CREATE TABLE portal_dbt_evidence (
            project TEXT, environment TEXT, relationship_id TEXT)"""))
    store = SqlPortalStore(portal_database)
    src, dst = uuid4(), uuid4()
    for name in ("a", "b", "a"):
        store.replace_dbt_snapshot(DbtSnapshot(name, "prod", {"model": (src, {})}, {(src, dst)}))
    (edge,) = store.list_relationships()
    store.replace_dbt_snapshot(DbtSnapshot("a", "prod"))
    assert store.list_relationships() == [edge]
    store.replace_dbt_snapshot(DbtSnapshot("b", "prod"))
    assert not store.list_relationships()

    snapshot = DbtSnapshot("sales", "prod", {"model.sales.mart": (src, {})})
    snapshot.build_catalog(
        {"model.sales.mart": ("mart", "table")}, {"model.sales.mart": []}, datetime.datetime.now()
    )
    for _ in range(2):
        store.replace_dbt_snapshot(snapshot)
    assert len(store.panorama_assets()) == 2
    assert len(store.list_relationships()) == 2
    store.replace_dbt_snapshot(DbtSnapshot("sales", "prod"))
    assert not store.panorama_assets() and not store.list_relationships()


def _write_snapshot(store, name):
    with store._session(commit=True) as session:
        session.execute(text("INSERT INTO snapshot VALUES (:name)"), {"name": name})


def _record_run(store, name, status):
    now = datetime.datetime.now(datetime.timezone.utc)
    return store.add_collection_run(
        CollectionRun(collector_name=name, started_at=now, finished_at=now, status=status)
    )


def _published(session_factory):
    with session_factory() as session:
        return (
            session.execute(text("SELECT name FROM snapshot ORDER BY name")).scalars().all(),
            dict(
                session.execute(
                    select(
                        PortalCollectionRunDbModel.collector_name, PortalCollectionRunDbModel.status
                    )
                ).all()
            ),
        )


def test_failed_stage_rolls_back_but_airflow_and_failure_status_are_published(
    portal_database,
    monkeypatch,
):
    def collect(store, *, run_stage, **_):
        def catalog():
            _write_snapshot(store, "incomplete catalog")
            try:
                _write_snapshot(store, "previous")
            except IntegrityError:
                return _record_run(store, "catalog", CollectorStatus.FAILED)
            pytest.fail("Expected duplicate snapshot to fail")

        def airflow():
            with store._session() as session:
                assert session.execute(text("SELECT name FROM snapshot")).scalars().all() == [
                    "previous"
                ]
            _write_snapshot(store, "airflow")
            return _record_run(store, "airflow", CollectorStatus.SUCCESS)

        runs = {"catalog": run_stage(catalog), "airflow": run_stage(airflow)}
        assert _published(portal_database) == (["previous"], {})
        return runs

    monkeypatch.setattr(workflow, "run_daily_collection", collect)
    service = CollectionService(SqlPortalStore(portal_database), PortalSettings(store="sql"))
    result = service.run()
    assert result.failed
    assert _published(portal_database) == (
        ["airflow", "previous"],
        {"catalog": "FAILED", "airflow": "SUCCESS"},
    )


def test_interrupted_collection_rolls_back_released_stages_and_statuses(
    portal_database,
    monkeypatch,
):
    def collect(store, *, run_stage, **_):
        def catalog():
            _write_snapshot(store, "new catalog")
            return _record_run(store, "catalog", CollectorStatus.PARTIAL)

        def interrupted():
            _write_snapshot(store, "incomplete airflow")
            raise KeyboardInterrupt

        run_stage(catalog)
        run_stage(interrupted)

    monkeypatch.setattr(workflow, "run_daily_collection", collect)
    service = CollectionService(SqlPortalStore(portal_database), PortalSettings(store="sql"))
    with pytest.raises(KeyboardInterrupt):
        service.run()
    assert _published(portal_database) == (["previous"], {})
