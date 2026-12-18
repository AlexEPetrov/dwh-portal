from domains.catalog.collection.collectors.changes import ChangeCollector
from domains.catalog.collection.collectors.postgres_catalog import CatalogCollector
from domains.catalog.models import AssetType, CollectorStatus
from domains.catalog.providers.postgres import DirectPostgresMetadataProvider
from domains.catalog.providers.protocols import CatalogObject
from settings.portal import DwhCollectorSettings


def test_recursive_sources_are_exact_and_cycle_safe():
    class Graph(_Connection):
        def rows_for(self, sql):
            if "pg_depend" not in sql:
                return super().rows_for(sql)
            rows = [("mart", "v", "core", "mv")]
            if "unnest" in sql:
                rows += [("core", "mv", "raw", "t"), ("core", "mv", "mart", "v")]
            return rows

    connection = Graph([(1, "mart", None), (2, "raw", None), (3, "core", None)])
    provider = DirectPostgresMetadataProvider(
        DwhCollectorSettings(auto_collect_dependencies=True),
        connection=connection,
        schemas=("mart",),
    )
    provider.list_assets()
    assert provider.partial_schemas == {"core", "raw"}
    assert len(provider.list_relation_dependencies()) == 3
    for sql, params in connection.statements[-2:]:
        assert "unnest" in sql
        assert params == (["mart"], ["core", "raw"], ["mv", "t"])


class _Cursor:
    def __init__(self, connection: "_Connection"):
        self._connection = connection
        self._rows: list = []

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def execute(self, sql, params=None):
        self._connection.statements.append((sql, params))
        self._rows = self._connection.rows_for(sql)

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def fetchall(self):
        return list(self._rows)


class _Connection:
    def __init__(self, schema_rows):
        self.schema_rows = schema_rows
        self.statements: list[tuple[str, object]] = []

    def cursor(self):
        return _Cursor(self)

    def close(self):
        return None

    def rows_for(self, sql: str):
        if "pg_namespace" in sql and "pg_class" not in sql and "pg_depend" not in sql:
            return self.schema_rows
        return []


def test_schema_allow_list_limits_size_and_column_queries():
    connection = _Connection(
        [
            (1, "raw", None),
            (2, "core", None),
            (3, "mart", None),
        ]
    )
    provider = DirectPostgresMetadataProvider(connection=connection, schemas=("raw", "core"))
    objects = provider.list_assets()
    names = [item.name for item in objects if item.asset_type.value == "SCHEMA"]
    assert names == ["raw", "core"]
    filtered = [sql for sql, params in connection.statements if params is not None]
    assert len(filtered) == 2
    assert all("pg_relation_size" in sql or "pg_attribute" in sql for sql in filtered)
    assert all(params == (["raw", "core"],) for _sql, params in connection.statements if params)
    assert all("mart" not in sql for sql, _params in connection.statements)
    for sql, params in connection.statements:
        if params is None:
            continue
        assert "LIKE 'pg_%%'" in sql
        assert "%" not in sql.replace("%%", "").replace("%s", "")


def test_missing_schema_does_not_widen_or_abort_query():
    connection = _Connection([(1, "raw", None)])
    provider = DirectPostgresMetadataProvider(connection=connection, schemas=("raw", "missing"))
    objects = provider.list_assets()
    assert provider.missing_requested_schemas == {"missing"}
    assert [item.name for item in objects if item.asset_type == AssetType.SCHEMA] == ["raw"]
    assert any(
        "pg_relation_size" in sql and params == (["raw", "missing"],)
        for sql, params in connection.statements
    )


def test_selected_rename_with_typo_and_read_failure(store, now, caplog):
    settings = DwhCollectorSettings(psg_db="dwh")

    class Initial:
        def list_assets(self):
            return [
                CatalogObject(database="dwh", schema=name, name=obj, asset_type=kind)
                for name in ("A", "D")
                for kind, obj in ((AssetType.SCHEMA, name), (AssetType.TABLE, "t"))
            ]

    assert (
        CatalogCollector(store, Initial(), settings).collect(now).status == CollectorStatus.SUCCESS
    )
    previous = {a.id for a in store.panorama_assets() if a.attributes["schema"] == "D"}
    assert len(previous) == 2

    class Connection(_Connection):
        fail = True

        def rows_for(self, sql):
            if self.fail and "pg_attribute" in sql:
                raise PermissionError("read failed after namespace query")
            return super().rows_for(sql)

    connection = Connection([(1, "C", None), (2, "E", None)])
    provider = DirectPostgresMetadataProvider(
        settings, connection=connection, schemas=("C", "D", "E", "X")
    )
    collector = CatalogCollector(store, provider, settings)
    assert collector.collect(now).status == CollectorStatus.FAILED
    assert len(store.panorama_assets()) == 4
    connection.fail = False
    run = collector.collect(now)
    assert run.status == CollectorStatus.SUCCESS
    assert run.details["unknown_schemas"] == ["dwh.X"]
    assert "possible typo" in caplog.text
    assert {a.qualified_name for a in store.panorama_assets()} == {
        "dwh.A",
        "dwh.A.t",
        "dwh.C",
        "dwh.E",
    }
    assert previous <= collector.changed_ids
    assert ChangeCollector(store, scoped_ids=previous).collect(now).details["events"] == 2
    assert collector.collect(now).details["unknown_schemas"] == ["dwh.X"]
    assert not previous.intersection(collector.changed_ids)


def test_dependency_query_filters_dependent_schema():
    connection = _Connection([])
    provider = DirectPostgresMetadataProvider(connection=connection, schemas=("raw",))
    assert provider.list_relation_dependencies() == []
    sql, params = connection.statements[-1]
    assert "dependent_ns.nspname = ANY(%s)" in sql
    assert "LIKE 'pg_%%'" in sql
    assert "%" not in sql.replace("%%", "").replace("%s", "")
    assert params == (["raw"],)
