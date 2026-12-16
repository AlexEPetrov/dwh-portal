from __future__ import annotations

from typing import Any

from domains.catalog.providers.protocols import ExtractionSourceRecord, LoaderMetadata
from domains.catalog.providers.rest_metadata import resolve_rest_metadata
from settings.portal import DwhCollectorSettings


class ExtractionRegistryMissing(Exception):
    """Target DWH has no sys.data_extraction_sources table."""


def _is_undefined_table(exc: Exception) -> bool:
    if type(exc).__name__ == "UndefinedTable":
        return True
    return getattr(exc, "pgcode", None) == "42P01"


class ExtractionRegistryProvider:
    """Read sys.data_extraction_sources and resolve loader metadata contracts."""

    def __init__(self, settings: DwhCollectorSettings | None = None, connection: Any | None = None):
        self._settings = settings or DwhCollectorSettings()
        self._connection = connection

    def list_extraction_sources(self) -> list[ExtractionSourceRecord]:
        connection = self._connection or self._connect()
        should_close = self._connection is None
        try:
            return self._read_registry(connection)
        except ExtractionRegistryMissing:
            raise
        except Exception as exc:
            if _is_undefined_table(exc):
                raise ExtractionRegistryMissing(
                    "sys.data_extraction_sources is not present"
                ) from exc
            raise
        finally:
            if should_close:
                connection.close()

    def resolve_process_metadata(self, handler: dict[str, Any]) -> LoaderMetadata:
        handler_type = str(handler.get("handler_type") or "")
        name = str(handler.get("name") or handler.get("module") or handler_type or "loader")
        if handler_type in {"Python", "PythonV0"}:
            # Defense in depth: registry collector must not import loaders.
            # Write targets are resolved by the python_modules AST adapter.
            return LoaderMetadata(
                schema_version="1.0",
                name=name,
                metadata_status="DEFERRED",
                diagnostic={
                    "code": "PYTHON_METADATA_DEFERRED",
                    "message": (
                        "Python get_metadata()/import is disabled; "
                        "use python_modules adapter with APP_DWH_PYTHON_MODULES_ROOT"
                    ),
                    "module": handler.get("module"),
                },
            )
        if handler_type == "RestApi":
            url_path = handler.get("url_path")
            if not url_path:
                return LoaderMetadata(
                    schema_version="1.0",
                    name=name,
                    metadata_status="MISSING",
                    diagnostic={"code": "URL_MISSING", "message": "RestApi handler has no url_path"},
                )
            return resolve_rest_metadata(str(url_path), name)
        return LoaderMetadata(
            schema_version="1.0",
            name=name,
            metadata_status="MISSING",
            diagnostic={"code": "UNSUPPORTED_HANDLER", "message": handler_type},
        )

    def _connect(self):
        from domains.catalog.providers.connection import connect_dwh_readonly

        return connect_dwh_readonly(self._settings)

    def _read_registry(self, connection) -> list[ExtractionSourceRecord]:
        # Live DWH columns drift between environments (descr vs description,
        # load_schedule_id vs schedule_id). Resolve against information_schema.
        columns = self._table_columns(connection, "sys", "data_extraction_sources")
        if not columns:
            raise ExtractionRegistryMissing("sys.data_extraction_sources is not present")
        descr_expr = self._first_existing(columns, "descr", "description")
        schedule_expr = self._first_existing(columns, "load_schedule_id", "schedule_id")
        access_expr = "s.access_level" if "access_level" in columns else "NULL"
        active_expr = "s.is_active" if "is_active" in columns else "TRUE"
        type_expr = (
            "s.extract_source_type_id" if "extract_source_type_id" in columns else "NULL"
        )
        tags_expr = "s.tags" if "tags" in columns else "NULL"
        comment_expr = "s.comment" if "comment" in columns else "NULL"
        ds_columns = self._table_columns(connection, "sys", "data_source_items")
        if ds_columns:
            ds_join = "LEFT JOIN sys.data_source_items d ON d.id = s.data_source_id"
            # Live DWH may expose bilingual names (name_eng/name_rus) or a
            # single name column; take the first present in priority order.
            ds_name_expr = self._coalesce_existing(
                ds_columns, "name", "slug", table_alias="d"
            )
            # kind is optional — many DWH schemas do not have it yet.
            ds_kind_expr = "d.kind" if "kind" in ds_columns else "NULL"
        else:
            ds_join = ""
            ds_name_expr = "NULL"
            ds_kind_expr = "NULL"
        with connection.cursor() as cursor:
            cursor.execute(
                f"""
                SELECT
                    s.id,
                    s.name,
                    {descr_expr},
                    {access_expr},
                    {active_expr},
                    {type_expr},
                    s.extract_options,
                    s.storage_options,
                    s.load_options,
                    {schedule_expr},
                    s.data_source_id,
                    {ds_name_expr},
                    {tags_expr},
                    s.parent_id,
                    {comment_expr},
                    {ds_kind_expr}
                FROM sys.data_extraction_sources s
                {ds_join}
                """
            )
            rows = cursor.fetchall()
        records = []
        for row in rows:
            raw_kind = row[15]
            kind = (
                raw_kind.strip()
                if isinstance(raw_kind, str) and raw_kind.strip()
                else None
            )
            records.append(
                ExtractionSourceRecord(
                    id=str(row[0]),
                    name=row[1],
                    descr=row[2],
                    access_level=row[3],
                    is_active=row[4] if row[4] is not None else True,
                    extract_source_type_id=row[5],
                    extract_options=row[6] or {},
                    storage_options=row[7] or {},
                    load_options=row[8] or {},
                    load_schedule_id=str(row[9]) if row[9] else None,
                    data_source_id=str(row[10]) if row[10] else None,
                    data_source_name=row[11],
                    tags=row[12],
                    parent_id=str(row[13]) if row[13] else None,
                    comment=row[14],
                    data_source_kind=kind,
                )
            )
        return records

    @staticmethod
    def _table_columns(connection, schema: str, table: str) -> set[str]:
        with connection.cursor() as cursor:
            cursor.execute(
                """
                SELECT column_name
                FROM information_schema.columns
                WHERE table_schema = %s AND table_name = %s
                """,
                (schema, table),
            )
            return {str(row[0]) for row in cursor.fetchall()}

    @staticmethod
    def _first_existing(columns: set[str], *names: str, table_alias: str = "s") -> str:
        for name in names:
            if name in columns:
                return f"{table_alias}.{name}"
        return "NULL"

    @staticmethod
    def _coalesce_existing(
        columns: set[str], *names: str, table_alias: str = "s"
    ) -> str:
        parts = [f"{table_alias}.{name}" for name in names if name in columns]
        if not parts:
            return "NULL"
        if len(parts) == 1:
            return parts[0]
        return f"COALESCE({', '.join(parts)})"
