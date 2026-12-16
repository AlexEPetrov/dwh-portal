"""Airflow task discovery must use the same bounded interpreter as loaders."""
from textwrap import dedent

from domains.catalog.analysis.airflow.analyzer import AirflowAnalyzer


def analyze(tmp_path, source, **modules):
    entry = tmp_path / 'dag.py'
    entry.write_text(dedent(source), encoding='utf-8')
    for name, content in modules.items():
        (tmp_path / f'{name}.py').write_text(dedent(content), encoding='utf-8')
    return AirflowAnalyzer(tmp_path).analyze_dag(entry)


def targets(result):
    return {(ref.schema, ref.name) for ref in result.refs}


def test_operator_reaches_imported_inherited_writer(tmp_path):
    result = analyze(tmp_path, '''
        from airflow import DAG
        from airflow.operators.python import PythonOperator
        from loader import Loader
        dag = DAG(dag_id='test')
        def task():
            Loader().save()
        PythonOperator(task_id='load', python_callable=task, dag=dag)
    ''', loader='''
        class Base:
            def save(self):
                df.to_sql(self.TABLE, schema=self.SCHEMA)
        class Loader(Base):
            TABLE = 'orders'
            SCHEMA = 'raw'
        class Unused(Base):
            TABLE = 'wrong'
            SCHEMA = 'raw'
    ''')
    assert targets(result) == {('raw', 'orders')}


def test_taskflow_nested_task_and_finite_mapping(tmp_path):
    result = analyze(tmp_path, '''
        from airflow.decorators import dag, task
        @dag(dag_id='demo')
        def pipeline():
            @task
            def save(table):
                df.to_sql(table, schema='raw')
            save.expand(table=['orders', 'prices'])
        pipeline()
    ''')
    assert targets(result) == {('raw', 'orders'), ('raw', 'prices')}


def test_unused_function_and_sql_literal_are_not_writes(tmp_path):
    result = analyze(tmp_path, '''
        from airflow import DAG
        from airflow.operators.python import PythonOperator
        dag = DAG(dag_id='demo')
        def unused():
            conn.execute('INSERT INTO raw.wrong VALUES (1)')
        def task():
            sql = 'INSERT INTO raw.also_wrong VALUES (1)'
        PythonOperator(task_id='load', python_callable=task, dag=dag)
    ''')
    assert not result.refs


def test_sql_operator_is_real_write_entry(tmp_path):
    result = analyze(tmp_path, '''
        from airflow import DAG
        from airflow.providers.common.sql.operators.sql import SQLExecuteQueryOperator
        dag = DAG(dag_id='demo')
        SQLExecuteQueryOperator(task_id='load', sql='INSERT INTO raw.orders VALUES (1)', dag=dag)
    ''')
    assert targets(result) == {('raw', 'orders')}
