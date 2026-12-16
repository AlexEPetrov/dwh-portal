from __future__ import annotations

import ast
import string

from domains.catalog.analysis.models import TableRef
from domains.catalog.analysis.python.values import (
    UNKNOWN,
    _UNKNOWN_TEXT,
    _MISSING,
    _External,
    _Dml,
    _OrmTable,
    _Constraint,
    _Metadata,
    _Table,
    _Base,
    _Receiver,
    _SqlText,
    _ReadStatement,
    _OrmQuery,
    _SqlFragment,
    _Instance,
    _Field,
)
from domains.catalog.analysis.sql.write_targets import sql_write_targets


class Receivers:
    @staticmethod
    def _external_receiver(name):
        if name in {"pandas.DataFrame", "pandas.core.frame.DataFrame"} or name in {
            "pandas.read_csv", "pandas.read_excel", "pandas.read_parquet", "pandas.read_sql",
            "pandas.read_sql_query", "pandas.read_sql_table", "pandas.read_json", "pandas.concat",
        }:
            return _Receiver("dataframe")
        if name in {"sqlalchemy.create_engine", "sqlalchemy.engine.create_engine", "sqlalchemy.engine.Engine"}:
            return _Receiver("engine")
        if name in {"sqlalchemy.orm.Session", "sqlalchemy.orm.session.Session", "sqlalchemy.ext.asyncio.AsyncSession"}:
            return _Receiver("session")
        if name in {"sqlalchemy.orm.sessionmaker", "sqlalchemy.orm.session.sessionmaker", "sqlalchemy.orm.scoped_session", "sqlalchemy.ext.asyncio.async_sessionmaker"}:
            return _Receiver("session_factory")
        if name in {"sqlalchemy.engine.Connection", "sqlalchemy.engine.base.Connection", "psycopg.connect", "psycopg2.connect", "psycopg.Connection", "psycopg2.extensions.connection", "psycopg.AsyncConnection.connect"}:
            return _Receiver("connection")
        if name in {"psycopg.Cursor", "psycopg.AsyncCursor", "psycopg2.extensions.cursor"}:
            return _Receiver("cursor")
        return UNKNOWN

    def _external_call(self, function, args, kwargs, path, node):
        name = function.name
        arg = self._argument
        receiver = self._external_receiver(name)
        if receiver is not UNKNOWN:
            return receiver
        if name == "dataclasses.field" and not args:
            return _Field(kwargs.get("default", _MISSING), kwargs.get("default_factory", _MISSING), kwargs.get("init", True), kwargs.get("kw_only", _MISSING))
        if name in {f"{prefix}.{constraint}" for prefix in ("sqlalchemy", "sqlalchemy.schema", "sqlalchemy.sql.schema") for constraint in ("UniqueConstraint", "CheckConstraint", "PrimaryKeyConstraint", "ForeignKeyConstraint", "Index") }:
            return _Constraint()
        if name in {"sqlalchemy.MetaData", "sqlalchemy.schema.MetaData", "sqlalchemy.sql.schema.MetaData"}:
            return _Metadata(arg(args, kwargs, "schema", 0, None))
        if name in {"sqlalchemy.Table", "sqlalchemy.schema.Table", "sqlalchemy.sql.schema.Table"}:
            table = arg(args, kwargs, "name", 0)
            metadata = arg(args, kwargs, "metadata", 1)
            schema = kwargs.get("schema", metadata.schema if isinstance(metadata, _Metadata) else UNKNOWN)
            if schema is None and isinstance(metadata, _Metadata):
                schema = metadata.schema
            return _Table(schema, table)
        if name in {"sqlalchemy.orm.declarative_base", "sqlalchemy.ext.declarative.declarative_base", "sqlalchemy.orm.decl_api.declarative_base"}:
            metadata = kwargs.get("metadata", _Metadata(None))
            return _Base(metadata if isinstance(metadata, _Metadata) else _Metadata(UNKNOWN))
        if name in {"sqlalchemy.insert", "sqlalchemy.update", "sqlalchemy.delete", "sqlalchemy.sql.insert", "sqlalchemy.sql.update", "sqlalchemy.sql.delete", "sqlalchemy.sql.dml.insert", "sqlalchemy.sql.dml.update", "sqlalchemy.sql.dml.delete", "sqlalchemy.dialects.postgresql.insert", "sqlalchemy.dialects.postgresql.dml.insert"}:
            return _Dml(arg(args, kwargs, "table", 0))
        if name in {"sqlalchemy.select", "sqlalchemy.sql.select", "sqlalchemy.sql.expression.select"}:
            return _ReadStatement()
        if name in {"sqlalchemy.text", "sqlalchemy.sql.text", "sqlalchemy.sql.expression.text"}:
            value = arg(args, kwargs, "text", 0)
            return _SqlText(value) if isinstance(value, str) else UNKNOWN
        if name in {"psycopg.sql.SQL", "psycopg2.sql.SQL"}:
            value = arg(args, kwargs, "string", 0)
            return _SqlFragment(value) if isinstance(value, str) else UNKNOWN
        if name in {"psycopg.sql.Identifier", "psycopg2.sql.Identifier"}:
            if not args or kwargs:
                return UNKNOWN
            parts = []
            for value in args:
                if not isinstance(value, str):
                    value = _UNKNOWN_TEXT
                parts.append('"' + value.replace('"', '""') + '"')
            return _SqlFragment(self._text(".".join(parts)))
        if name in {"psycopg.sql.Literal", "psycopg2.sql.Literal", "psycopg.sql.Placeholder", "psycopg2.sql.Placeholder"}:
            # Literals never supply relation identifiers.
            return _SqlFragment("'" + _UNKNOWN_TEXT + "'")
        if name in {"psycopg2.extras.execute_values", "psycopg2.extras.execute_batch"}:
            if not self.pure:
                self._sql(arg(args, kwargs, "sql", 1), path, node)
            return UNKNOWN
        if name in {"pandas.io.sql.to_sql", "pandas.DataFrame.to_sql", "pandas.core.frame.DataFrame.to_sql"}:
            if not self.pure:
                self._write(kwargs.get("schema", args[3] if len(args) > 3 else None), arg(args, kwargs, "name", 1), path, node, "to_sql")
            return UNKNOWN
        return UNKNOWN

    def _method_call(self, owner, name, args, kwargs, path, node):
        arg = self._argument
        if isinstance(owner, (_Table, _OrmTable)):
            if name in {"insert", "update", "delete"}:
                return _Dml(owner)
            if name == "select":
                return _ReadStatement()
        if isinstance(owner, _ReadStatement):
            if name in {"where", "filter", "filter_by", "order_by", "group_by", "limit", "offset", "join", "select_from", "distinct", "having", "execution_options"}:
                return owner
            return UNKNOWN
        if isinstance(owner, _Dml):
            if name in {"values", "returning", "where", "filter", "filter_by", "from_select", "ordered_values", "inline", "execution_options", "prefix_with", "on_conflict_do_update", "on_conflict_do_nothing"}:
                return owner
            return UNKNOWN
        if isinstance(owner, _SqlText):
            return owner if name in {"bindparams", "execution_options"} else UNKNOWN
        if isinstance(owner, _OrmQuery):
            if name in {"filter", "filter_by", "where"}:
                return owner
            if not self.pure and name in {"update", "delete"}:
                self._orm(owner.model, path, node)
            return UNKNOWN
        if isinstance(owner, _SqlFragment):
            if name == "format":
                value = self._format_text(owner.text, args, kwargs, sql=True)
                return _SqlFragment(value) if isinstance(value, str) else UNKNOWN
            if name == "join" and len(args) == 1 and isinstance(args[0], tuple) and all(isinstance(a, _SqlFragment) for a in args[0]):
                return _SqlFragment(self._text(owner.text.join(a.text for a in args[0])))
            return UNKNOWN
        kind = owner.kind if isinstance(owner, _Receiver) else None
        if kind == "engine" and name in {"connect", "begin", "raw_connection"}:
            return _Receiver("connection")
        if kind == "connection" and name == "cursor":
            return _Receiver("cursor")
        if kind == "session_factory" and name == "begin":
            return _Receiver("session")
        if kind == "session" and name == "connection":
            return _Receiver("connection")
        if kind == "session" and name == "query" and len(args) == 1 and not kwargs:
            return _OrmQuery(args[0])
        if kind == "dataframe" and name in {"copy", "assign", "rename", "drop", "astype", "reset_index", "set_index", "fillna", "dropna", "sort_values", "merge", "join", "replace", "query", "filter"}:
            return owner
        if self.pure:
            return UNKNOWN
        if name == "to_sql" and kind in {None, "dataframe"}:
            table = arg(args, kwargs, "name", 0)
            schema = arg(args, kwargs, "schema", 2, None)
            self._write(schema, table, path, node, "to_sql")
        elif name in {"add", "add_all", "bulk_insert_mappings", "bulk_update_mappings", "bulk_save_objects", "delete", "merge"}:
            if kind == "session" or (kind is None and name in {"bulk_insert_mappings", "bulk_update_mappings", "bulk_save_objects"}):
                keyword = "mapper" if name.endswith("_mappings") else "instances" if name in {"add_all", "bulk_save_objects"} else "instance"
                values = arg(args, kwargs, keyword, 0)
                for value in values if isinstance(values, tuple) else (values,):
                    if name.endswith("_mappings") or isinstance(value, _Instance):
                        self._orm(value, path, node)
                    else:
                        self._diagnostic("WRITE_TARGET_UNKNOWN", path, node)
            elif kind is None and args and any(self._class_symbol(value) for value in (args[0] if isinstance(args[0], tuple) else (args[0],))):
                self._diagnostic("WRITE_RECEIVER_UNKNOWN", path, node)
        elif name in {"execute", "executemany", "exec_driver_sql", "copy_expert", "copy"} and kind in {None, "engine", "connection", "cursor", "session"}:
            if args:
                statement = args[0]
            else:
                statement = next((kwargs[key] for key in ("statement", "query", "sql", "operation") if key in kwargs), UNKNOWN)
            if isinstance(statement, _Dml):
                self._orm(statement.model, path, node)
            elif not isinstance(statement, _ReadStatement):
                self._sql(statement, path, node)
        elif name == "copy_from" and kind in {None, "cursor"}:
            table = arg(args, kwargs, "table", 1)
            # psycopg2 copy_from quotes a table name as one identifier in modern
            # versions; historical dotted-name behavior is ambiguous.
            if isinstance(table, str) and "." in table:
                self._diagnostic("WRITE_TARGET_UNKNOWN", path, node)
            else:
                self._write(None, table, path, node, "copy_from")
        return UNKNOWN

    def _sql(self, statement, path, node):
        if isinstance(statement, (_SqlFragment, _SqlText)):
            statement = statement.text
        if not isinstance(statement, str):
            self._diagnostic("WRITE_TARGET_UNKNOWN", path, node)
            return
        targets, incomplete = sql_write_targets(statement)
        for schema, table in targets:
            self._write(schema, table, path, node, "sql")
        if incomplete:
            self._diagnostic("WRITE_TARGET_UNKNOWN", path, node)

    def _orm(self, value, path, node):
        if isinstance(value, _Table):
            self._write(value.schema, value.name, path, node, "orm")
            return
        if isinstance(value, _OrmTable):
            value = value.model
        model = self._class_symbol(value)
        if model is None:
            self._diagnostic("WRITE_TARGET_UNKNOWN", path, node)
            return
        table = self._attr(model, "__table__")
        if isinstance(table, _Table):
            self._write(table.schema, table.name, path, node, "orm")
        elif isinstance(table, _OrmTable):
            self._write(self._orm_schema(model), self._attr(model, "__tablename__"), path, node, "orm")
        else:
            self._diagnostic("WRITE_TARGET_UNKNOWN", path, node)

    def _orm_schema(self, value):
        options = self._class_member(value, "__table_args__")
        if isinstance(options, tuple):
            # SQLAlchemy permits an options dict as the final tuple element.
            if options and isinstance(options[-1], dict):
                options = options[-1]
            elif not options or all(isinstance(item, _Constraint) for item in options):
                options = None
            else:
                options = UNKNOWN
        if isinstance(options, dict):
            schema = options.get("schema")
            if schema is not None:
                return schema
        elif options is not _MISSING and options is not None:
            return UNKNOWN
        metadata = self._class_member(value, "metadata")
        if isinstance(metadata, _Metadata):
            return metadata.schema
        return None if metadata is _MISSING else UNKNOWN

    def _write(self, schema, table, path, node, pattern):
        if (
            not isinstance(table, str)
            or not table
            or _UNKNOWN_TEXT.lower() in table.lower()
            or (schema is not None and (not isinstance(schema, str) or not schema or _UNKNOWN_TEXT.lower() in schema.lower()))
        ):
            self._diagnostic("WRITE_TARGET_UNKNOWN", path, node)
            return
        ref = TableRef(schema, table, str(path))
        if not any((r.schema, r.name) == (schema, table) for r in self.result.refs):
            self.result.refs.append(ref)
        evidence = {
            "schema": schema,
            "table": table,
            "file": self.sources.label(path),
            "line": getattr(node, "lineno", 1),
            "pattern": pattern,
        }
        if evidence not in self.result.evidence:
            self.result.evidence.append(evidence)

    def _annotation(self, annotation, path):
        if annotation is None:
            return UNKNOWN
        if isinstance(annotation, ast.Constant) and isinstance(annotation.value, str) and len(annotation.value) < 256:
            try:
                annotation = ast.parse(annotation.value, mode="eval").body
            except SyntaxError:
                return UNKNOWN
        # Type annotations are hints, not executed expressions.
        if not isinstance(annotation, (ast.Name, ast.Attribute)):
            return UNKNOWN
        value = self._expr(annotation, {}, path)
        return self._external_receiver(value.name) if isinstance(value, _External) else UNKNOWN
