from __future__ import annotations

import textwrap

import pytest

from domains.catalog.analysis.python.analyzer import PythonLoaderAnalyzer


def analyze(tmp_path, sources, entry="Loader"):
    for name, source in sources.items():
        file = tmp_path / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(textwrap.dedent(source), encoding="utf-8")
    return PythonLoaderAnalyzer(tmp_path).analyze(tmp_path / "loader.py", entry)


def targets(result):
    return {(ref.schema, ref.name) for ref in result.refs}


def test_inherited_loader_preserves_subclass_destination(tmp_path):
    # The actual BaseFileModel.save_to_db pattern: defaults are None, the
    # effective destination is selected by the derived class at call time.
    result = analyze(
        tmp_path,
        {
            "pkg/base.py": """
            class Base:
                _TABLE_NAME = None
                _DB_SCHEMA = None
                @classmethod
                def save_to_db(cls, df, table_name=None, schema=None):
                    table_name = table_name or cls._TABLE_NAME
                    schema = schema or cls._DB_SCHEMA
                    df.to_sql(table_name, con=None, schema=schema)
            class Csv(Base):
                @classmethod
                def load_file(cls, df):
                    cls.save_to_db(df)
        """,
            "loader.py": """
            from pkg.base import Csv
            class Loader(Csv):
                _DB_SCHEMA = 'src_test'
                _TABLE_NAME = 'quotes'
        """,
        },
    )
    assert targets(result) == {("src_test", "quotes")}


def test_meteostat_csv_inherited_writer(tmp_path):
    result = analyze(
        tmp_path,
        {
            "lib/DB/base/tables.py": "ADM_SCHEMA = 'adm'",
            "lib/DB/base/__init__.py": "from .tables import *",
            "lib/DB/__init__.py": "from .base import ADM_SCHEMA\nfrom .models import *",
            "lib/DB/models.py": """
            __all__ = ['ExtWeather', 'AdmDivisions']
            class ExtWeather:
                __tablename__ = 'weather_observations'
                @classmethod
                def upsert_data_by_id(cls, *args): pass
            class AdmDivisions:
                __tablename__ = 'regions'
        """,
            "lib/files/base.py": """
            from pydantic.main import BaseModel
            class BaseFileModel(BaseModel):
                @classmethod
                def save_to_db(cls, df, table_name=None, schema=None, method=None, connection=None):
                    table_name = table_name or cls._TABLE_NAME
                    schema = schema or cls._DB_SCHEMA
                    method = method or cls._SAVE_METHOD
                    connection = connection or get_engine()
                    df.to_sql(table_name, con=connection, schema=schema, method=method)
        """,
            "lib/files/csv_template.py": """
            from lib.files.base import BaseFileModel
            import pandas as pd
            class CsvTemplateFileModel(BaseFileModel):
                _TABLE_NAME: str = None
                _DB_SCHEMA: str = None
                _SAVE_METHOD: callable = 'multi'
                @classmethod
                def load_file(cls, file_path, file_type=None):
                    df = cls.read_csv(file_path)
                    df = cls.process_file(df)
                    df = cls.add_data(df)
                    cls.save_to_db(df, table_name=cls._TABLE_NAME, schema=cls._DB_SCHEMA,
                                   method=cls._SAVE_METHOD)
                @classmethod
                def read_csv(cls, file):
                    return pd.read_csv(file, **cls._READ_CSV_PARAMS)
                @classmethod
                def add_data(cls, df): return df
        """,
            "loader.py": """
            from lib.DB import ADM_SCHEMA, ExtWeather, AdmDivisions
            from lib.files.csv_template import CsvTemplateFileModel
            class MeteostatFileModel(CsvTemplateFileModel):
                _TABLE_NAME = ExtWeather.__tablename__
                _DB_SCHEMA = ADM_SCHEMA
                _SAVE_METHOD = ExtWeather.upsert_data_by_id
                _READ_CSV_PARAMS = {'compression': 'zip'}
                _COLUMNS_MAPPING = {'temperature': ExtWeather.day_avg_temp.name}
                @classmethod
                def process_file(cls, df):
                    df = df.dropna(subset=['temperature'])
                    df = df.rename(columns=cls._COLUMNS_MAPPING)
                    for code, group in df.groupby(ExtWeather.region_name.name):
                        region = AdmDivisions.get_object(str(code))
                        df.loc[group.index, ExtWeather.region_id.name] = region.rid
                    df[ExtWeather.is_fact.name] = True
                    return df
        """,
        },
        "MeteostatFileModel",
    )
    assert targets(result) == {("adm", "weather_observations")}, result.diagnostics


def test_export_scenarios_pattern(tmp_path):
    # Reduced reproduction of the supplied export_scenarios loader: nested
    # runtime data is assigned to a static map, then its keys are used for DML.
    result = analyze(
        tmp_path,
        {"loader.py": """
        from sqlalchemy.sql import text
        from external_db import get_engine
        SCHEMA = 'sol_export_scnr'
        INFO = 'export_scenarios_info'
        SCENARIOS = 'export_scenarios'
        class Loader:
            _DB_SCHEMA = SCHEMA
            _TABLES_SCHEMA = {INFO: {'data': None, 'unique_key': 'info_unq'},
                              SCENARIOS: {'data': None, 'unique_key': 'scnr_unq'}}
            @classmethod
            def load_file(cls, runtime):
                cls._TABLES_SCHEMA[INFO]['data'] = runtime
                cls._TABLES_SCHEMA[SCENARIOS]['data'] = runtime
                cls.save_db_schema(cls._TABLES_SCHEMA)
            @classmethod
            def save_db_schema(cls, schema):
                engine = get_engine()
                with engine.begin() as conn:
                    for table_name, table in schema.items():
                        df = table['data']
                        fields = ', '.join(df.columns)
                        data = df.to_dict('records')
                        for row in data:
                            statement = text(f'INSERT INTO {cls._DB_SCHEMA}.{table_name} ({fields}) VALUES (1)')
                            conn.execute(statement, **row)
    """},
    )
    assert targets(result) == {
        ("sol_export_scnr", "export_scenarios_info"),
        ("sol_export_scnr", "export_scenarios"),
    }
    assert {item["pattern"] for item in result.evidence} == {"sql"}


def test_unknown_bindings_do_not_hide_literal_sql_target(tmp_path):
    result = analyze(
        tmp_path,
        {"loader.py": """
        def load(cursor, row):
            cursor.execute('INSERT INTO raw.confirmed VALUES (1)', **row)
    """},
        "load",
    )
    assert targets(result) == {("raw", "confirmed")}


@pytest.mark.parametrize(
    "body",
    [
        "cursor.execute(f'INSERT INTO raw.{runtime} VALUES (1)', **row)",
        "cursor.execute(**row)",
        "writer(runtime, **row)",
        "Local().execute('INSERT INTO raw.wrong VALUES (1)', **row)",
    ],
)
def test_dynamic_bindings_do_not_invent_targets(tmp_path, body):
    source = textwrap.dedent("""
        class Local:
            def execute(self, sql, **kwargs): pass
        def writer(target, **kwargs): pass
        def load(cursor, runtime, row):
    """) + "    " + body + "\n"
    result = analyze(tmp_path, {"loader.py": source}, "load")
    assert not result.refs


def test_mutated_nested_identity_is_not_reused(tmp_path):
    result = analyze(
        tmp_path,
        {"loader.py": """
        CONFIG = {'item': {'table': 'stale'}, 'other': {'table': 'valid'}}
        def load(df, runtime):
            CONFIG['item']['table'] = runtime
            df.to_sql(CONFIG['item']['table'], schema='raw')
            df.to_sql(CONFIG['other']['table'], schema='raw')
    """},
        "load",
    )
    assert targets(result) == {("raw", "valid")}


def test_unknown_outer_mutation_remains_unknown(tmp_path):
    result = analyze(
        tmp_path,
        {"loader.py": """
        CONFIG = {'old': {'data': None}}
        def load(df, runtime):
            CONFIG.update(runtime)
            for name in CONFIG:
                df.to_sql(name, schema='raw')
    """},
        "load",
    )
    assert not result.refs


def test_aliases_do_not_restore_mutated_dictionary(tmp_path):
    result = analyze(
        tmp_path,
        {"loader.py": """
        CONFIG = {'item': {'table': 'old'}}
        def load(df, runtime):
            alias = CONFIG['item']
            alias['table'] = runtime
            df.to_sql(CONFIG['item']['table'], schema='raw')
    """},
        "load",
    )
    assert not result.refs


@pytest.mark.parametrize("with_db_source", [True, False])
def test_extended_excel_template_inherits_imported_schema(tmp_path, with_db_source):
    sources = {
        "lib/files/base_file_model.py": """
            from pydantic.main import BaseModel
            class BaseFileModel(BaseModel):
                _TABLE_NAME = None
                _DB_SCHEMA = None
                _SAVE_METHOD = 'multi'
                @classmethod
                def save_to_db(cls, df, table_name=None, schema=None, method=None, connection=None):
                    table_name = table_name or cls._TABLE_NAME
                    schema = schema or cls._DB_SCHEMA
                    method = method or cls._SAVE_METHOD
                    df.to_sql(table_name, con=connection, schema=schema, method=method)
        """,
        "lib/files/base_excel_template_model_extended.py": """
            from lib.DB import INBOX_SCHEMA
            from lib.files.base_file_model import BaseFileModel
            class ExtendedExcelTemplateFileModel(BaseFileModel):
                _TABLE_NAME: str = None
                _DB_SCHEMA = INBOX_SCHEMA
                _INBOX_CLASS = None
                _SAVE_METHOD = 'multi'
                @classmethod
                def load_file(cls, file_path):
                    df = cls.process_data(file_path)
                    cls.save_to_db(df)
                @classmethod
                def process_data(cls, file_path):
                    import pandas as pd
                    return pd.read_excel(file_path)
        """,
        "loader.py": """
            from lib.files.base_excel_template_model_extended import ExtendedExcelTemplateFileModel
            class Loader(ExtendedExcelTemplateFileModel):
                _TABLE_NAME = 'actual_target'
        """,
    }
    if with_db_source:
        sources["lib/DB/__init__.py"] = "INBOX_SCHEMA = 'inbox'"
    result = analyze(tmp_path, sources)
    if with_db_source:
        assert targets(result) == {("inbox", "actual_target")}
    else:
        # The class and its write are visible, but the external schema is not.
        # Do not infer inbox from the constant's spelling or catalog uniqueness.
        assert not result.refs
        assert "WRITE_TARGET_UNKNOWN" in {d["code"] for d in result.diagnostics}


def test_extended_excel_inherits_orm_table_metadata(tmp_path):
    result = analyze(
        tmp_path,
        {
            "lib/DB/__init__.py": "INBOX_SCHEMA = 'inbox'",
            "lib/DB/models.py": """
            from lib.DB import INBOX_SCHEMA
            class Destination:
                __tablename__ = 'actual_target'
                __table_args__ = {'schema': INBOX_SCHEMA}
        """,
            "lib/files/base.py": """
            class Base:
                _TABLE_NAME = None
                _DB_SCHEMA = None
                @classmethod
                def save_to_db(cls, df):
                    df.to_sql(cls._TABLE_NAME, con=None, schema=cls._DB_SCHEMA)
                @classmethod
                def load_file(cls, df):
                    cls.save_to_db(df)
        """,
            "loader.py": """
            from lib.DB.models import Destination
            from lib.files.base import Base
            class Loader(Base):
                _TABLE_NAME = Destination.__tablename__
                _DB_SCHEMA = Destination.__table_args__['schema']
        """,
        },
    )
    assert targets(result) == {("inbox", "actual_target")}
