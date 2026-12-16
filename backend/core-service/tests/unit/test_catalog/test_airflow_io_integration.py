"""Real collector/repository integration; source files are never executed."""
from textwrap import dedent

from domains.catalog.analysis.airflow.analyzer import AirflowAnalyzer
from domains.catalog.collection.collectors.airflow_dags import AirflowDagsCollector
from domains.catalog.identity import airflow_extraction_identity, airflow_process_identity, storage_location_identity
from domains.catalog.models import Asset, AssetType, CollectorStatus, Relationship, RelationshipType
from settings.portal import DwhCollectorSettings


def test_reachable_imported_scraper_and_inherited_file_operations(tmp_path):
    (tmp_path / "scraper.py").write_text(dedent('''
        import requests
        import pandas as pd
        API = 'https://example.org'
        ROUTE = '/api/v1/operationalData.csv'
        UNUSED = '/data/never-used.csv'
        class Base:
            def fetch(self):
                requests.get(API + ROUTE)
                return pd.read_csv('/data/real.csv')
        class Loader(Base):
            pass
        def unused():
            requests.get('https://wrong.example.org/api')
    '''), encoding='utf-8')
    entry = tmp_path / 'dag.py'
    entry.write_text(dedent('''
        from airflow import DAG
        from airflow.operators.python import PythonOperator
        from scraper import Loader
        dag = DAG(dag_id='load')
        def task():
            df = Loader().fetch()
            df.to_csv('/data/result.csv')
            df.to_sql('orders', schema='raw', con=conn)
        PythonOperator(task_id='load', python_callable=task, dag=dag)
    '''), encoding='utf-8')
    analyzer = AirflowAnalyzer(tmp_path)
    result = analyzer.analyze_dag(entry)
    assert {(f.kind, f.target) for f in analyzer.io_trace.facts} == {
        ('source', 'https://example.org'), ('read', '/data/real.csv'), ('write', '/data/result.csv')}
    assert {(ref.schema, ref.name) for ref in result.refs} == {('raw', 'orders')}


def test_taskflow_with_file_context(tmp_path):
    entry = tmp_path / 'dag.py'
    entry.write_text(dedent('''
        from airflow.decorators import dag, task
        @dag(dag_id='load')
        def pipeline():
            @task
            def load():
                with open('/data/read.csv', 'r') as f:
                    f.read()
                with open('/data/write.csv', 'w') as f:
                    f.write('test')
                unused = '/data/not-a-storage.csv'
            load()
        pipeline()
    '''), encoding='utf-8')
    analyzer = AirflowAnalyzer(tmp_path)
    analyzer.analyze_dag(entry)
    assert {(f.kind, f.target) for f in analyzer.io_trace.facts} == {
        ('read', '/data/read.csv'), ('write', '/data/write.csv')}


def test_collect_replaces_guessed_io_and_preserves_foreign_edges(store, now, tmp_path):
    def asset(kind, pair, provider='airflow_dags'):
        name, key = pair
        return store.upsert_asset(Asset(asset_type=kind, qualified_name=name,
            name=name, identity_key=key, source_provider=provider, first_seen_at=now, last_seen_at=now))
    def edge(a, b, kind, provider='airflow_dags'):
        return store.upsert_relationship(Relationship(from_asset_id=a.id, to_asset_id=b.id,
            relationship_type=kind, source_provider=provider))
    process = asset(AssetType.PROCESS, airflow_process_identity('dag'))
    extraction = asset(AssetType.EXTRACTION_SOURCE, airflow_extraction_identity('load'))
    false = asset(AssetType.STORAGE_LOCATION, storage_location_identity('/api/v1/operationalData.csv'))
    shared = asset(AssetType.STORAGE_LOCATION, storage_location_identity('/data/shared.csv'), 'other')
    edge(extraction, process, RelationshipType.EXTRACTS_TO)
    edge(extraction, false, RelationshipType.EXTRACTS_TO)
    edge(process, false, RelationshipType.READS_FROM)
    foreign = edge(process, shared, RelationshipType.READS_FROM, 'other')
    entry = tmp_path / 'dag.py'
    entry.write_text(dedent('''
        from airflow import DAG
        from airflow.operators.python import PythonOperator
        import requests
        import pandas as pd
        dag = DAG(dag_id='load')
        def load():
            requests.get('https://example.org/api/v1/operationalData.csv')
            df = pd.read_csv('/data/real.csv')
            df.to_sql('orders', schema='raw', con=conn)
        PythonOperator(task_id='load', python_callable=load, dag=dag)
    '''), encoding='utf-8')
    collector = AirflowDagsCollector(store, DwhCollectorSettings(airflow_dags_root=str(tmp_path), airflow_lineage_mode='code'))
    for _ in range(2):
        assert collector.collect(now).status == CollectorStatus.SUCCESS
    source = store.find_by_qualified_name('datasource:url:https://example.org')
    real = store.find_by_qualified_name('storage:/data/real.csv')
    assert source and real
    assert store.get_asset(false.id).deleted_at is not None
    assert store.get_asset(extraction.id).deleted_at is not None
    assert store.get_asset(shared.id).deleted_at is None
    edges = store.list_relationships(asset_id=process.id)
    assert any(e.id == foreign.id for e in edges)
    assert not any(e.from_asset_id in {false.id, extraction.id} or e.to_asset_id in {false.id, extraction.id} for e in edges)
    assert sum(e.from_asset_id == source.id and e.relationship_type == RelationshipType.EXTRACTS_TO for e in edges) == 1
    assert sum(e.to_asset_id == real.id and e.relationship_type == RelationshipType.READS_FROM for e in edges) == 1
