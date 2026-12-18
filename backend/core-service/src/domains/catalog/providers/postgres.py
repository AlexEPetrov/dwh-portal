from __future__ import annotations

from typing import Any

from domains.catalog.models import AssetType
from domains.catalog.providers.protocols import CatalogObject, RelationDependency
from settings.portal import DwhCollectorSettings

RELATION_KIND = {
    "r": AssetType.TABLE,
    "v": AssetType.VIEW,
    "m": AssetType.MATERIALIZED_VIEW,
}


class DirectPostgresMetadataProvider:
    """Read-only PostgreSQL catalog provider. Does not run COUNT(*)."""

    def __init__(
        self,
        settings: DwhCollectorSettings | None = None,
        connection: Any | None = None,
        schemas: tuple[str, ...] | None = None,
    ):
        self._settings = settings or DwhCollectorSettings()
        self._connection = connection
        self._schemas = schemas
        self.missing_requested_schemas: set[str] = set()
        self.partial_schemas: set[str] = set()
        self._extra: set[tuple[str, str]] = set()
        self._dependencies: list[RelationDependency] | None = None

    @property
    def complete_schema_inventory(self) -> bool:
        """Only unfiltered reads establish absence across the database."""
        return not self._schemas and not self.partial_schemas

    def list_assets(self) -> list[CatalogObject]:
        self.missing_requested_schemas.clear()
        connection = self._connection or self._connect()
        should_close = self._connection is None
        try:
            return self._read_catalog(connection)
        finally:
            if should_close:
                connection.close()

    def get_asset(self, qualified_name: str) -> CatalogObject | None:
        for item in self.list_assets():
            current = ".".join(part for part in [item.database, item.schema, item.name] if part)
            if current == qualified_name:
                return item
        return None

    def list_relation_dependencies(self) -> list[RelationDependency]:
        """Return view/matview → relation dependencies from pg_depend/pg_rewrite."""
        if self._dependencies is not None:
            return self._dependencies
        connection = self._connection or self._connect()
        should_close = self._connection is None
        try:
            return self._read_relation_dependencies(connection)
        finally:
            if should_close:
                connection.close()

    def _connect(self):
        from domains.catalog.providers.connection import connect_dwh_readonly

        return connect_dwh_readonly(self._settings)

    def _read_catalog(self, connection) -> list[CatalogObject]:
        database = self._settings.psg_db or "dwh"
        database_description: str | None = None
        with connection.cursor() as cursor:
            cursor.execute("""
                SELECT shobj_description(d.oid, 'pg_database')
                FROM pg_database d
                WHERE d.datname = current_database()
                """)
            row = cursor.fetchone()
            if row and row[0]:
                database_description = str(row[0]).strip() or None

        objects: list[CatalogObject] = [
            CatalogObject(
                asset_type=AssetType.DATABASE,
                database=database,
                schema=None,
                name=database,
                description=database_description,
            )
        ]
        with connection.cursor() as cursor:
            cursor.execute("""
                SELECT
                    n.oid,
                    n.nspname,
                    NULLIF(BTRIM(obj_description(n.oid, 'pg_namespace')), '')
                FROM pg_namespace n
                WHERE n.nspname NOT LIKE 'pg_%'
                  AND n.nspname <> 'information_schema'
                ORDER BY n.nspname
                """)
            rows = cursor.fetchall()
            schemas = self._select_schemas(rows)
            self._extra.clear()
            self.partial_schemas.clear()
            self._dependencies = None
            if self._schemas and self._settings.auto_collect_dependencies:
                while True:
                    dependencies = self._read_relation_dependencies(connection)
                    sources = {
                        (d.source_schema, d.source_name)
                        for d in dependencies
                        if d.source_schema not in self._schemas
                    }
                    if sources <= self._extra:
                        self._dependencies = dependencies
                        break
                    self._extra.update(sources)
                self.partial_schemas.update(schema for schema, _ in self._extra)
                schemas.extend(row for row in rows if row[1] in self.partial_schemas)
            for oid, name, description in schemas:
                objects.append(
                    CatalogObject(
                        asset_type=AssetType.SCHEMA,
                        database=database,
                        schema=name,
                        name=name,
                        description=description,
                        native_id=str(oid),
                    )
                )

            relation_sql, relation_params = self._with_schema_filter(
                """
                SELECT
                    c.oid,
                    n.nspname,
                    c.relname,
                    c.relkind,
                    NULLIF(BTRIM(obj_description(c.oid, 'pg_class')), ''),
                    pg_relation_size(c.oid),
                    pg_indexes_size(c.oid),
                    pg_total_relation_size(c.oid),
                    c.reltuples
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relkind IN ('r', 'v', 'm')
                  AND n.nspname NOT LIKE 'pg_%'
                  AND n.nspname <> 'information_schema'
                """,
                "n.nspname",
                "ORDER BY n.nspname, c.relname",
            )
            self._execute(cursor, relation_sql, relation_params)
            relations = cursor.fetchall()
            column_sql, column_params = self._with_schema_filter(
                """
                SELECT
                    c.oid,
                    a.attnum,
                    a.attname,
                    pg_catalog.format_type(a.atttypid, a.atttypmod),
                    NOT a.attnotnull,
                    NULLIF(BTRIM(col_description(c.oid, a.attnum)), '')
                FROM pg_attribute a
                JOIN pg_class c ON c.oid = a.attrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE a.attnum > 0
                  AND NOT a.attisdropped
                  AND c.relkind IN ('r', 'v', 'm')
                  AND n.nspname NOT LIKE 'pg_%'
                  AND n.nspname <> 'information_schema'
                """,
                "n.nspname",
                "ORDER BY c.oid, a.attnum",
            )
            self._execute(cursor, column_sql, column_params)
            columns_by_oid: dict[str, list[dict[str, Any]]] = {}
            for oid, attnum, attname, data_type, nullable, description in cursor.fetchall():
                columns_by_oid.setdefault(str(oid), []).append(
                    {
                        "ordinal": attnum,
                        "name": attname,
                        "data_type": data_type,
                        "nullable": nullable,
                        "description": description,
                    }
                )

        for (
            oid,
            schema,
            name,
            relkind,
            description,
            table_bytes,
            index_bytes,
            total_bytes,
            reltuples,
        ) in relations:
            asset_type = RELATION_KIND.get(relkind)
            if asset_type is None:
                continue
            objects.append(
                CatalogObject(
                    asset_type=asset_type,
                    database=database,
                    schema=schema,
                    name=name,
                    description=description,
                    native_id=str(oid),
                    columns=columns_by_oid.get(str(oid), []),
                    table_bytes=int(table_bytes) if table_bytes is not None else None,
                    index_bytes=int(index_bytes) if index_bytes is not None else None,
                    total_bytes=int(total_bytes) if total_bytes is not None else None,
                    row_estimate=(
                        int(reltuples) if reltuples is not None and reltuples >= 0 else None
                    ),
                )
            )
        return objects

    def _read_relation_dependencies(self, connection) -> list[RelationDependency]:
        database = self._settings.psg_db or "dwh"
        with connection.cursor() as cursor:
            dependency_sql, dependency_params = self._with_schema_filter(
                """
                SELECT DISTINCT
                    dependent_ns.nspname,
                    dependent_view.relname,
                    source_ns.nspname,
                    source_table.relname
                FROM pg_depend
                JOIN pg_rewrite ON pg_depend.objid = pg_rewrite.oid
                JOIN pg_class AS dependent_view ON pg_rewrite.ev_class = dependent_view.oid
                JOIN pg_class AS source_table ON pg_depend.refobjid = source_table.oid
                JOIN pg_namespace dependent_ns ON dependent_ns.oid = dependent_view.relnamespace
                JOIN pg_namespace source_ns ON source_ns.oid = source_table.relnamespace
                WHERE source_table.oid <> dependent_view.oid
                  AND pg_depend.classid = 'pg_rewrite'::regclass
                  AND pg_depend.refclassid = 'pg_class'::regclass
                  AND pg_rewrite.rulename = '_RETURN'
                  AND dependent_view.relkind IN ('v', 'm')
                  AND source_table.relkind IN ('r', 'v', 'm')
                  AND dependent_ns.nspname NOT LIKE 'pg_%'
                  AND dependent_ns.nspname <> 'information_schema'
                  AND source_ns.nspname NOT LIKE 'pg_%'
                  AND source_ns.nspname <> 'information_schema'
                  AND pg_depend.deptype = 'n'
                """,
                "dependent_ns.nspname",
                "ORDER BY 1, 2, 3, 4",
            )
            self._execute(cursor, dependency_sql, dependency_params)
            rows = cursor.fetchall()
        return [
            RelationDependency(
                database=database,
                dependent_schema=dependent_schema,
                dependent_name=dependent_name,
                source_schema=source_schema,
                source_name=source_name,
            )
            for dependent_schema, dependent_name, source_schema, source_name in rows
        ]

    def _select_schemas(self, rows: list[tuple]) -> list[tuple]:
        """Report absent requested names separately; never widen the SQL scope."""
        if not self._schemas:
            return rows
        allowed = set(self._schemas)
        self.missing_requested_schemas = allowed.difference(row[1] for row in rows)
        return [row for row in rows if row[1] in allowed]

    def _execute(self, cursor, sql: str, params: tuple[list[str], ...] | None) -> None:
        if params is None:
            cursor.execute(sql)
            return
        cursor.execute(sql, params)

    def _with_schema_filter(
        self, sql: str, column: str, order_by: str
    ) -> tuple[str, tuple[list[str], ...] | None]:
        if not self._schemas:
            return f"{sql}\n{order_by}", None
        # psycopg2 treats every % as a placeholder once parameters are bound.
        # LIKE 'pg_%' must be sent as 'pg_%%' or execute() raises
        # "tuple index out of range" before the query reaches PostgreSQL.
        escaped = sql.replace("%", "%%")
        if self._extra:
            relation = "dependent_view.relname" if column == "dependent_ns.nspname" else "c.relname"
            schemas, names = zip(*sorted(self._extra))
            predicate = (
                f"({column} = ANY(%s) OR ({column}, {relation}) IN "
                "(SELECT * FROM unnest(%s::text[], %s::text[])))"
            )
            return f"{escaped}\n  AND {predicate}\n{order_by}", (
                list(self._schemas),
                list(schemas),
                list(names),
            )
        return f"{escaped}\n  AND {column} = ANY(%s)\n{order_by}", (list(self._schemas),)
