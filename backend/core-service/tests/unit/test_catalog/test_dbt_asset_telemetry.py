"""Asset telemetry must be scoped to a current producer and exact historical relation."""

import datetime as dt
import json
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

from sqlalchemy.dialects import postgresql

from domains.catalog.dbt import DbtSnapshot
from domains.catalog.dbt_asset_telemetry import ASSET_HISTORY_LIMIT, ASSET_TEST_LIMIT
from domains.catalog.repositories.sql import SqlPortalStore

from .test_dbt import artifact, physical
from .test_dbt_history import collect, publish


UID = "model.sales.destination"
SCOPE = {"project": "sales", "environment": "prod", "unique_id": UID}


def edit(path, filename, mutate):
    target = path / filename
    data = json.loads(target.read_text())
    mutate(data)
    target.write_text(json.dumps(data))


def test_asset_bindings_and_history_isolate_scope_relation_and_tests(store, tmp_path, now):
    source = physical(store, now, "raw")
    asset = physical(store, now, "mart")
    another = physical(store, now, "other")
    first, _ = publish(tmp_path, now)
    failed, failed_path = publish(tmp_path, now + dt.timedelta(minutes=1), exit_code=1)

    # A test of an unrelated resource must not enter the asset's counts.
    def extra_tests(manifest):
        manifest["nodes"]["test.sales.other"] = {
            "unique_id": "test.sales.other", "resource_type": "test",
            "depends_on": {"nodes": ["model.sales.middle"]},
        }
        for i in range(25):
            uid = f"test.sales.asset_{i:02d}"
            manifest["nodes"][uid] = {
                "unique_id": uid, "resource_type": "test",
                "depends_on": {"nodes": [UID]},
            }

    def extra_results(result):
        result["results"].extend([
            {"unique_id": "test.sales.other", "status": "fail", "failures": 10},
            *[{"unique_id": f"test.sales.asset_{i:02d}", "status": "pass"} for i in range(25)],
        ])

    edit(failed_path, "manifest.json", extra_tests)
    edit(failed_path, "run_results.json", extra_results)

    # Newer invocation has no result for this selected model.
    _, selected = publish(tmp_path, now + dt.timedelta(minutes=2), exit_code=1)
    edit(selected, "run_results.json", lambda d: d.update(results=[d["results"][1]]))
    # Same uid but model writes a different physical relation.
    _, renamed = publish(tmp_path, now + dt.timedelta(minutes=3), exit_code=1)
    edit(renamed, "manifest.json", lambda d: d["nodes"][UID].update(alias="other"))
    publish(tmp_path, now + dt.timedelta(minutes=4), environment="dev")
    publish(tmp_path, now + dt.timedelta(minutes=5), project="finance", environment="dev")
    publish(tmp_path, now + dt.timedelta(minutes=6), exit_code=2, early_failure=True)

    collect(store, tmp_path, now)
    bindings = store.list_dbt_asset_bindings(asset.id)
    assert [(b.project, b.environment, b.unique_id) for b in bindings] == [("sales", "prod", UID)]
    assert store.list_dbt_asset_bindings(source.id) == []
    assert store.list_dbt_asset_bindings(another.id) == []
    assert store.list_dbt_asset_bindings(uuid4()) == []
    assert store.get_dbt_asset_telemetry(another.id, **SCOPE) is None
    assert store.get_dbt_asset_telemetry(asset.id, **dict(SCOPE, environment="dev")) is None

    telemetry = store.get_dbt_asset_telemetry(asset.id, **SCOPE)
    assert [r.run_id for r in telemetry.history] == [failed, first]
    # CLI failed due to a test; the actual model succeeded.
    assert telemetry.history[0].status == "success"
    assert telemetry.test_status_counts == {"pass": 25, "fail": 1}
    assert len(telemetry.tests) == ASSET_TEST_LIMIT
    assert telemetry.tests[0].unique_id == "test.sales.unique"
    assert telemetry.tests[0].status == "fail"

    # Source or ephemeral bindings do not qualify even if present in storage.
    store.replace_dbt_snapshot(DbtSnapshot("aux", "prod", bindings={
        "source.aux.raw": (asset.id, {"resource_type": "source"}),
        "model.aux.temp": (asset.id, {"resource_type": "model", "materialized": "ephemeral"}),
        "seed.aux.table": (asset.id, {"resource_type": "seed"}),
    }))
    assert {b.unique_id for b in store.list_dbt_asset_bindings(asset.id)} == {UID, "seed.aux.table"}
    empty = store.get_dbt_asset_telemetry(
        asset.id, project="aux", environment="prod", unique_id="seed.aux.table"
    )
    assert empty is not None and empty.history == [] and empty.test_status_counts == {}
    store.replace_dbt_snapshot(DbtSnapshot("sales", "prod"))
    assert store.get_dbt_asset_telemetry(asset.id, **SCOPE) is None


def test_asset_recent_history_is_bounded_and_legacy_graph_is_not_used(store, tmp_path, now):
    asset = physical(store, now, "mart")
    physical(store, now, "raw")
    ids = [publish(tmp_path, now + dt.timedelta(minutes=i))[0]
           for i in range(ASSET_HISTORY_LIMIT + 3)]
    collect(store, tmp_path, now)
    sample = store.get_dbt_run(ids[-1])
    publication = sample.publication.model_copy(update={
        "run_id": uuid4(), "finished_at": now + dt.timedelta(days=1),
    })
    store.add_dbt_run(sample.model_copy(update={"publication": publication, "graph_complete": False}))
    telemetry = store.get_dbt_asset_telemetry(asset.id, **SCOPE)
    assert [r.run_id for r in telemetry.history] == list(reversed(ids[-ASSET_HISTORY_LIMIT:]))
    older = store.get_dbt_asset_telemetry(asset.id, **SCOPE, run_id=ids[0])
    assert older.selected.run_id == ids[0]
    assert older.test_status_counts == {"pass": 1}
    assert len(older.history) == ASSET_HISTORY_LIMIT
    assert store.get_dbt_asset_telemetry(asset.id, **SCOPE, run_id=publication.run_id) is None


def test_flat_manifest_binding_without_run_history(store, tmp_path, now):
    asset = physical(store, now, "mart")
    physical(store, now, "raw")
    artifact(tmp_path, "sales")
    collect(store, tmp_path, now)
    assert store.list_dbt_asset_bindings(asset.id)[0].unique_id == UID
    assert store.get_dbt_asset_telemetry(asset.id, **SCOPE).history == []


def test_sql_asset_discovery_and_telemetry_use_narrow_statements(store, now):
    asset = physical(store, now, "mart")
    binding = SimpleNamespace(project="sales", environment="prod", unique_id=UID,
                              attributes={"resource_type": "model"})
    session = MagicMock()
    session.execute.return_value = [(binding, asset)]
    sql_store = SqlPortalStore(session=session)
    assert sql_store.list_dbt_asset_bindings(asset.id)[0].unique_id == UID
    session.execute.assert_called_once()

    def compiled(stmt):
        return str(stmt.compile(dialect=postgresql.dialect())).lower()

    discovery_sql = compiled(session.execute.call_args.args[0])
    assert "portal_dbt_bindings.asset_id" in discovery_sql and "where" in discovery_sql
    assert "portal_dbt_runs" not in discovery_sql

    session.reset_mock()
    current = MagicMock()
    current.one_or_none.return_value = (binding, asset)
    rows = MagicMock()
    run_id = uuid4()
    values = dict(run_id=run_id, run_finished_at=now, command="build", artifact_error=None,
                  status="success", execution_time=1.5, finished_at=now, graph_hash="abc")
    rows.all.return_value = [SimpleNamespace(_mapping=values, run_id=run_id, graph_hash="abc", run_finished_at=now)]
    test_rows = MagicMock()
    test_rows.all.return_value = []
    counts = MagicMock()
    counts.all.return_value = [("pass", 2)]
    session.execute.side_effect = [current, rows, test_rows, counts]
    session.scalars.return_value = []
    telemetry = sql_store.get_dbt_asset_telemetry(asset.id, **SCOPE)
    assert telemetry.history[0].run_id == run_id
    assert telemetry.selected.run_id == run_id
    assert telemetry.test_status_counts == {"pass": 2}
    history_stmt = session.execute.call_args_list[1].args[0]
    history_sql = compiled(history_stmt)
    assert "portal_dbt_runs.project" in history_sql and "portal_dbt_runs.environment" in history_sql
    assert "portal_dbt_node_results.unique_id" in history_sql and "graph_complete is true" in history_sql
    assert "limit" in history_sql and "jsonb_each" not in history_sql
    assert {"database": "warehouse", "schema": "public", "name": "mart"} in history_stmt.compile(
        dialect=postgresql.dialect()
    ).params.values()
    test_history_sql = compiled(session.execute.call_args_list[2].args[0])
    assert "asset_test_resources" in test_history_sql and "exists" in test_history_sql
    assert "jsonb_exists" in test_history_sql and "limit" in test_history_sql
    count_sql = compiled(session.execute.call_args_list[3].args[0])
    assert "jsonb_exists" in count_sql and "group by" in count_sql and "limit" not in count_sql
    test_sql = compiled(session.scalars.call_args.args[0])
    assert "jsonb_exists" in test_sql and "limit" in test_sql


def test_asset_telemetry_read_only_api(store, tmp_path, now):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from api.portal import portal_router
    from domains.catalog.runtime import get_dbt_monitoring_service
    from domains.catalog.services.dbt_monitoring_service import DbtMonitoringService
    from tests.unit.helpers_auth import bypass_portal_auth

    asset = physical(store, now, "mart")
    physical(store, now, "raw")
    key, _ = publish(tmp_path, now)
    collect(store, tmp_path, now)
    app = FastAPI()
    app.include_router(portal_router)
    bypass_portal_auth(app)
    app.dependency_overrides[get_dbt_monitoring_service] = lambda: DbtMonitoringService(store)
    client = TestClient(app)
    base = f"/api/v1/dbt/monitoring/assets/{asset.id}"
    bindings = client.get(base + "/bindings")
    assert bindings.status_code == 200 and bindings.json()[0]["unique_id"] == UID
    telemetry = client.get(base + "/telemetry", params=SCOPE)
    assert telemetry.status_code == 200
    assert telemetry.json()["history"][0]["run_id"] == str(key)
    assert telemetry.json()["selected"]["run_id"] == str(key)
    chosen = client.get(base + "/telemetry", params=dict(SCOPE, run_id=str(key)))
    assert chosen.status_code == 200 and chosen.json()["selected"]["run_id"] == str(key)
    assert client.get(base + "/telemetry", params=dict(SCOPE, run_id=str(uuid4()))).status_code == 404
    assert client.get(base + "/telemetry", params=dict(SCOPE, unique_id="model.other")).status_code == 404
    assert client.get(base + "/telemetry", params={"project": "sales"}).status_code == 422
    assert client.post(base + "/telemetry").status_code == 405


def test_asset_run_build_and_test_are_selectable_and_isolated(store, tmp_path, now):
    asset = physical(store, now, "mart")
    physical(store, now, "raw")
    build, _ = publish(tmp_path, now)
    run, _ = publish(tmp_path, now + dt.timedelta(minutes=1), command="run")
    test_failed, _ = publish(tmp_path, now + dt.timedelta(minutes=2), command="test", exit_code=1)
    test_ok, _ = publish(tmp_path, now + dt.timedelta(minutes=3), command="test", linked=False)
    # Tests for a different relation and environment must not be shown.
    other, path = publish(tmp_path, now + dt.timedelta(minutes=4), command="test")
    edit(path, "manifest.json", lambda d: d["nodes"][UID].update(alias="other"))
    dev, _ = publish(tmp_path, now + dt.timedelta(minutes=5), command="test", environment="dev")
    unrelated, path = publish(tmp_path, now + dt.timedelta(minutes=6), command="test")
    edit(path, "manifest.json", lambda d: d["nodes"]["test.sales.unique"]["depends_on"].update(nodes=["model.sales.middle"]))
    early, _ = publish(tmp_path, now + dt.timedelta(minutes=7), command="test", exit_code=2, early_failure=True)
    collect(store, tmp_path, now)
    latest = store.get_dbt_asset_telemetry(asset.id, **SCOPE)
    assert [r.run_id for r in latest.history] == [test_ok, test_failed, run, build]
    assert latest.selected.run_id == test_ok
    assert latest.selected.command == "test"
    assert latest.selected.status is None and latest.selected.execution_time is None
    assert latest.test_status_counts == {"pass": 1}
    failed = store.get_dbt_asset_telemetry(asset.id, **SCOPE, run_id=test_failed)
    assert failed.selected.run_id == test_failed
    assert failed.selected.status is None and failed.test_status_counts == {"fail": 1}
    assert failed.tests[0].failures == 1
    model = store.get_dbt_asset_telemetry(asset.id, **SCOPE, run_id=run)
    assert model.selected.command == "run" and model.selected.status == "success"
    assert model.test_status_counts == {} and model.tests == []
    combined = store.get_dbt_asset_telemetry(asset.id, **SCOPE, run_id=build)
    assert combined.selected.status == "success" and combined.test_status_counts == {"pass": 1}
    for unrelated_id in (other, dev, unrelated, early, uuid4()):
        assert store.get_dbt_asset_telemetry(asset.id, **SCOPE, run_id=unrelated_id) is None
    assert store.latest_dbt_lineage_run("sales") == run
    perf = store.dbt_model_performance(project="sales", environment="prod", since=now, limit=50)
    assert perf[0].executions == 2  # the build and run, not the test-only invocations


def test_sql_selects_test_only_run_without_model_result(store, now):
    asset = physical(store, now, "mart")
    binding = SimpleNamespace(project="sales", environment="prod", unique_id=UID,
                              attributes={"resource_type": "model"})
    session = MagicMock()
    current = MagicMock()
    current.one_or_none.return_value = (binding, asset)
    build_id, test_id = uuid4(), uuid4()
    def row(key, finished_at, command, status, seconds):
        values = dict(run_id=key, run_finished_at=finished_at, command=command, artifact_error=None,
                      status=status, execution_time=seconds, finished_at=None, graph_hash="abc")
        return SimpleNamespace(_mapping=values, run_id=key, graph_hash="abc", run_finished_at=finished_at)
    producer, test_only, counts = MagicMock(), MagicMock(), MagicMock()
    producer.all.return_value = [row(build_id, now, "build", "success", 2.5)]
    test_only.all.return_value = [row(test_id, now + dt.timedelta(minutes=1), "test", None, None)]
    counts.all.return_value = [("fail", 1)]
    session.execute.side_effect = [current, producer, test_only, counts]
    session.scalars.return_value = []
    sql_store = SqlPortalStore(session=session)
    telemetry = sql_store.get_dbt_asset_telemetry(asset.id, **SCOPE, run_id=test_id)
    assert [r.run_id for r in telemetry.history] == [test_id, build_id]
    assert telemetry.selected.command == "test" and telemetry.selected.status is None
    assert telemetry.test_status_counts == {"fail": 1}
    selected_count = session.execute.call_args_list[3].args[0]
    assert test_id in selected_count.compile(dialect=postgresql.dialect()).params.values()
