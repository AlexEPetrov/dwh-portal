"""Wrapper publication and dbt history collection contracts (no dbt/DWH required)."""

import datetime as dt
import importlib.util
import json
import shutil
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

from domains.catalog.collection.registry import load_lineage_collectors
from settings.portal import DwhCollectorSettings

from .test_dbt import artifact, physical


def publish(
    root,
    now,
    *,
    project="sales",
    environment="prod",
    command="build",
    exit_code=0,
    linked=True,
    early_failure=False,
):
    key, invocation = uuid4(), uuid4()
    path = root / "runs" / project / environment / str(key)
    path.mkdir(parents=True)
    artifacts = []
    if not early_failure:
        source = artifact(root, project, linked, environment)
        original = Path(source["path"])
        manifest = json.loads(original.read_text())
        original.unlink()
        manifest["metadata"].update(invocation_id=str(invocation), dbt_version="1.11.0")
        test_id = f"test.{project}.unique"
        model_id = f"model.{project}.destination"
        manifest["nodes"][test_id] = {
            "unique_id": test_id,
            "resource_type": "test",
            "depends_on": {"nodes": [model_id]},
            "compiled_code": "SECRET_SQL",
        }
        (path / "manifest.json").write_text(json.dumps(manifest))
        artifacts.append("manifest.json")
        if command == "freshness":
            name = "sources.json"
            results = [
                {
                    "unique_id": f"source.{project}.raw.source",
                    "status": "pass",
                    "max_loaded_at": now.isoformat(),
                    "max_loaded_at_time_ago_in_s": 3.5,
                    "execution_time": 0.12,
                }
            ]
        else:
            name = "run_results.json"
            results = [
                {
                    "unique_id": model_id,
                    "status": "success",
                    "execution_time": 2.5,
                    "timing": [
                        {
                            "name": "execute",
                            "started_at": now.isoformat(),
                            "completed_at": (now + dt.timedelta(seconds=2)).isoformat(),
                        }
                    ],
                },
                {
                    "unique_id": test_id,
                    "status": "fail" if exit_code else "pass",
                    "failures": int(bool(exit_code)),
                    "execution_time": 0.5,
                    "message": "SECRET_ERROR",
                    "compiled_code": "SECRET_SQL",
                },
            ]
        if command == "test":
            results = results[1:]
        elif command == "run":
            results = results[:1]
        (path / name).write_text(
            json.dumps(
                {
                    "metadata": {"invocation_id": str(invocation), "dbt_version": "1.11.0"},
                    "elapsed_time": 3.0,
                    "results": results,
                }
            )
        )
        artifacts.append(name)
    (path / "run.json").write_text(
        json.dumps(
            {
                "version": 1,
                "run_id": str(key),
                "project": project,
                "environment": environment,
                "command": command,
                "exit_code": exit_code,
                "started_at": now.isoformat(),
                "finished_at": (now + dt.timedelta(seconds=4)).isoformat(),
                "git_commit": "0123456789abcdef",
                "artifacts": artifacts,
            }
        )
    )
    return key, path


def collect(store, root, now):
    settings = DwhCollectorSettings(
        lineage_adapters="dbt", dbt_root=str(root), connection_identity="dwh"
    )
    return {c.name: c.collect(now) for c in load_lineage_collectors(store, settings)}


def test_target_history_is_independent_and_repeatable(store, tmp_path, now):
    physical(store, now, "raw")
    physical(store, now, "mart")
    mask = tmp_path / "*" / "target"
    target = tmp_path / "sales" / "target"
    target.mkdir(parents=True)
    key = uuid4()
    data = {
        "metadata": {"invocation_id": str(key), "generated_at": now.isoformat()},
        "args": {"which": "build"},
        "elapsed_time": 2.5,
        "results": [{"unique_id": "model.sales.destination", "status": "error"}],
    }
    results = target / "run_results.json"
    results.write_text(json.dumps(data))
    (target / "other.json").write_text("invalid")
    (tmp_path / "alias").symlink_to(target.parent)
    nested = tmp_path / "more" / "nested" / "target"
    nested.mkdir(parents=True)
    (nested / results.name).write_text("invalid")
    assert collect(store, mask, now)["dbt:history"].details == {
        "imported": 1,
        "rejected": 0,
        "skipped": 0,
    }
    run = store.get_dbt_run(key)
    assert run.publication.exit_code is None and not run.publication.lineage_candidate
    assert (run.publication.project, run.publication.environment) == ("sales", "prod")
    assert run.publication.started_at == now - dt.timedelta(seconds=2.5)
    assert run.publication.finished_at == now and run.elapsed_time == 2.5
    assert run.results[0].status == "error" and run.snapshot is None
    assert collect(store, mask, now)["dbt:history"].details["skipped"] == 1
    manifest = json.loads(Path(artifact(tmp_path, "sales", True, "prod")["path"]).read_text())
    manifest["metadata"]["invocation_id"] = str(key)
    (target / "manifest.json").write_text(json.dumps(manifest))
    second = uuid4()
    data["metadata"]["invocation_id"] = str(second)
    results.write_text(json.dumps(data))
    stages = collect(store, mask, now)
    assert stages["dbt:sales:prod"].status == "SUCCESS"
    assert store.get_dbt_run(second).manifest_sha256 is None
    results.unlink()
    results.symlink_to(nested / results.name)
    assert collect(store, mask, now)["dbt:history"].details["rejected"] == 0
    published, _ = publish(tmp_path, now)
    collect(store, tmp_path, now)
    assert store.latest_dbt_lineage_run("sales") == published
    skipped = collect(store, mask, now)["dbt:sales:prod"]
    assert skipped.details == {"skipped": True, "reason": "DBT_HISTORY_AUTHORITATIVE"}


def test_immutable_history_and_latest_successful_prod_lineage(store, tmp_path, now):
    physical(store, now, "raw")
    physical(store, now, "mart")
    first, first_path = publish(tmp_path, now)
    failed, _ = publish(tmp_path, now + dt.timedelta(minutes=1), exit_code=1, linked=False)
    dev, _ = publish(tmp_path, now + dt.timedelta(minutes=2), environment="dev", linked=False)
    test, _ = publish(tmp_path, now + dt.timedelta(minutes=3), command="test", linked=False)
    fresh, _ = publish(tmp_path, now + dt.timedelta(minutes=4), command="freshness")
    early, _ = publish(tmp_path, now + dt.timedelta(minutes=5), exit_code=2, early_failure=True)
    other, _ = publish(tmp_path, now, project="finance", environment="dev")
    runs = collect(store, tmp_path, now)
    assert runs["dbt:history"].status == "SUCCESS"
    assert runs["dbt:history"].details == {"imported": 7, "skipped": 0, "rejected": 0}
    assert runs["dbt:sales:prod"].status == "SUCCESS"
    assert len(store.list_relationships()) == 1
    assert set(store.dbt_snapshots) == {("sales", "prod")}
    result = store.get_dbt_run(failed)
    assert result.publication.exit_code == 1
    assert result.graph_complete is True
    assert result.results[1].failures == 1
    assert result.snapshot.nodes["test.sales.unique"].depends_on == ["model.sales.destination"]
    assert result.results[0].execution_time == 2.5
    assert result.snapshot.nodes["model.sales.destination"].relation["name"] == "mart"
    assert "relation" not in result.results[0].model_dump()
    assert "depends_on" not in result.results[0].model_dump()
    assert "SECRET" not in repr(result)
    assert store.get_dbt_run(early).results == []
    assert store.get_dbt_run(early).publication.artifact_error == "incomplete"
    assert store.get_dbt_run(early).graph_complete is None
    assert store.get_dbt_run(fresh).results[0].age_seconds == 3.5
    assert store.known_dbt_run_ids() == {first, failed, dev, test, fresh, early, other}
    assert len(store.list_dbt_runs(project="sales", environment="prod")) == 5
    assert all(not x.results for x in store.list_dbt_runs(limit=2))
    assert collect(store, tmp_path, now)["dbt:history"].details["skipped"] == 7

    second, second_path = publish(tmp_path, now + dt.timedelta(hours=1), linked=False)
    assert collect(store, tmp_path, now)["dbt:sales:prod"].status == "SUCCESS"
    assert not store.list_relationships()
    # Removing the newest bundle never resurrects an older deployment.
    shutil.rmtree(second_path)
    assert collect(store, tmp_path, now)["dbt:sales:prod"].status == "FAILED"
    assert not store.list_relationships()
    assert store.get_dbt_run(second) is not None
    assert first_path.exists()
    store.purge()
    assert store.get_dbt_run(first) is not None


def test_staging_corrupt_and_cross_invocation_isolation(store, tmp_path, now):
    physical(store, now, "raw")
    physical(store, now, "mart")
    good, good_path = publish(tmp_path, now)
    bad, bad_path = publish(tmp_path, now + dt.timedelta(hours=1), project="finance")
    result_path = bad_path / "run_results.json"
    result = json.loads(result_path.read_text())
    result["metadata"]["invocation_id"] = str(uuid4())
    result_path.write_text(json.dumps(result))
    staged = good_path.parent / ".staging-incomplete"
    staged.mkdir()
    (staged / "run.json").write_text("{")
    runs = collect(store, tmp_path, now)
    assert runs["dbt:history"].status == "PARTIAL"
    assert runs["dbt:history"].details["rejected"] == 1
    assert runs["dbt:sales:prod"].status == "SUCCESS"
    assert runs["dbt:finance:prod"].status == "FAILED"
    assert store.known_dbt_run_ids() == {good}
    assert store.get_dbt_run(bad) is None

    # After import, changed manifest bytes cannot silently rewrite the graph.
    manifest_path = good_path / "manifest.json"
    manifest_path.write_text(manifest_path.read_text() + " ")
    assert collect(store, tmp_path, now)["dbt:sales:prod"].status == "FAILED"
    assert len(store.list_relationships()) == 1


def test_wrapper_passthrough_and_stale_artifacts(tmp_path, monkeypatch):
    path = Path(__file__).resolve().parents[5] / "integrations/dbt/dbt_publish.py"
    spec = importlib.util.spec_from_file_location("dbt_publish", path)
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    project = tmp_path / "project"
    project.mkdir()
    (project / "dbt_project.yml").write_text("name: sales")
    target = project / "target"
    target.mkdir()
    cache = target / "partial_parse.msgpack"
    cache.write_bytes(b"reuse")
    root = tmp_path / "artifacts"
    monkeypatch.setenv("DBT_ARTIFACT_ROOT", str(root))
    monkeypatch.setenv("DBT_EXECUTABLE", "/bin/real-dbt")
    monkeypatch.setattr(wrapper, "read_yaml", lambda _: {"name": "sales"})
    args = [
        "build",
        "--project-dir",
        str(project),
        "--target",
        "prod",
        "--select",
        "tag:commercial",
        "--vars",
        '{"x": "a b"}',
    ]
    codes = iter([0, 1, 2])
    actual = []

    def fake_dbt(cmd, check):
        actual.append(cmd)
        code = next(codes)
        assert cache.read_bytes() == b"reuse"
        if code != 2:
            invocation = str(uuid4())
            meta = {"project_name": "sales", "invocation_id": invocation}
            (target / "manifest.json").write_text(json.dumps({"metadata": meta}))
            (target / "run_results.json").write_text(
                json.dumps(
                    {
                        "metadata": meta,
                        "args": {"which": "build", "target": "prod"},
                    }
                )
            )
        return SimpleNamespace(returncode=code)

    monkeypatch.setattr(wrapper.subprocess, "run", fake_dbt)
    assert [wrapper.main(args) for _ in range(3)] == [0, 1, 2]
    assert actual == [["/bin/real-dbt", *args]] * 3
    paths = list((root / "runs/sales/prod").iterdir())
    assert len(paths) == 3
    markers = {
        m["exit_code"]: (p, m) for p in paths for m in [json.loads((p / "run.json").read_text())]
    }
    assert set(markers) == {0, 1, 2}
    assert markers[0][1]["artifacts"] == ["manifest.json", "run_results.json"]
    assert markers[1][1]["artifacts"] == ["manifest.json", "run_results.json"]
    assert markers[2][1]["artifacts"] == []
    assert markers[2][1]["artifact_error"] == "incomplete"
    assert all(not (p / "partial_parse.msgpack").exists() for p in paths)
    assert cache.exists() and (target / "manifest.json").exists()
    assert (markers[0][0] / "manifest.json").read_text() != (
        markers[1][0] / "manifest.json"
    ).read_text()
    monkeypatch.setattr(wrapper.subprocess, "run", lambda cmd, check: SimpleNamespace(returncode=3))
    assert wrapper.main(["test", "--project-dir", str(project), "--target", "prod"]) == 3
    markers = [
        json.loads((p / "run.json").read_text()) for p in (root / "runs/sales/prod").iterdir()
    ]
    assert len(markers) == 4
    [test_marker] = [m for m in markers if m["command"] == "test"]
    assert test_marker["exit_code"] == 3 and test_marker["artifact_error"] == "incomplete"
    assert test_marker["artifacts"] == []
    # Other CLI commands still pass through without publication.
    assert wrapper.main(["deps", "--project-dir", str(project)]) == 3
    assert len(list((root / "runs/sales/prod").iterdir())) == 4


def test_wrapper_custom_target_global_flags_and_mismatch(tmp_path, monkeypatch):
    path = Path(__file__).resolve().parents[5] / "integrations/dbt/dbt_publish.py"
    spec = importlib.util.spec_from_file_location("dbt_publish", path)
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    target = tmp_path / "custom"
    target.mkdir()
    root = tmp_path / "artifacts"
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("DBT_ARTIFACT_ROOT", str(root))
    monkeypatch.setenv("DBT_EXECUTABLE", "dbt")
    args = ["--quiet", "build", "--target-path", "custom", "-t", "dev"]

    def fake_dbt(cmd, check):
        assert cmd == ["dbt", *args]
        (target / "manifest.json").write_text(
            json.dumps(
                {
                    "metadata": {"project_name": "sales", "invocation_id": str(uuid4())},
                }
            )
        )
        (target / "run_results.json").write_text(
            json.dumps(
                {
                    "metadata": {"invocation_id": str(uuid4())},
                    "args": {"which": "build", "target": "dev"},
                }
            )
        )
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(wrapper.subprocess, "run", fake_dbt)
    assert wrapper.main(args) == 0
    [path] = list((root / "runs/sales/dev").iterdir())
    marker = json.loads((path / "run.json").read_text())
    assert marker["artifact_error"] == "mismatched"
    assert marker["artifacts"] == []
    assert list(path.iterdir()) == [path / "run.json"]


def test_graph_dedup_and_monitoring_pages(store, tmp_path, now):
    first, _ = publish(tmp_path, now)
    second, second_path = publish(tmp_path, now + dt.timedelta(minutes=5))
    marker_path = second_path / "run.json"
    marker = json.loads(marker_path.read_text())
    marker["git_commit"] = "123456789abcdef"
    marker_path.write_text(json.dumps(marker))
    results_path = second_path / "run_results.json"
    results = json.loads(results_path.read_text())
    results["results"][0]["execution_time"] = 5.5
    results["results"][0]["thread_id"] = "Thread-1"
    results_path.write_text(json.dumps(results))
    failure, _ = publish(tmp_path, now + dt.timedelta(minutes=10), exit_code=1, linked=False)
    early, _ = publish(tmp_path, now + dt.timedelta(minutes=15), exit_code=2, early_failure=True)
    publish(tmp_path, now, environment="dev")
    collect(store, tmp_path, now)
    a, b = store.get_dbt_run(first), store.get_dbt_run(second)
    assert a.graph_hash == b.graph_hash
    assert a.manifest_sha256 != b.manifest_sha256
    assert a.graph_hash != store.get_dbt_run(failure).graph_hash
    assert len(store.dbt_graphs) == 3  # two prod graphs + independent dev graph
    assert b.results[0].thread_id == "Thread-1"
    assert b.results[0].timing[0].name == "execute"
    assert store.dbt_runs[first].snapshot is None
    scopes = store.dbt_monitoring_overview(now)
    scope = next(s for s in scopes if s.environment == "prod")
    assert scope.runs == 4 and scope.successful_runs == 2 and scope.incomplete_runs == 1
    assert scope.test_failed == 1 and scope.latest.publication.run_id == early
    page = store.dbt_run_page(project="sales", environment="prod", since=now, limit=2, offset=1)
    assert page.total == 4
    assert [r.publication.run_id for r in page.items] == [failure, second]
    detail = store.dbt_run_detail(second, limit=1, offset=0)
    assert detail.total == 2 and len(detail.results) == 1
    assert list(detail.resources) == ["model.sales.destination"]
    perf = store.dbt_model_performance(project="sales", environment="prod", since=now, limit=100)
    assert perf[0].executions == 3  # successful model in failed build also counts
    assert perf[0].mean_seconds == pytest.approx(3.5)
    assert perf[0].p95_seconds == pytest.approx(5.2)
    assert perf[0].latest_seconds == 2.5


def test_monitoring_read_only_http(store, tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from tests.unit.helpers_auth import bypass_portal_auth

    from api.portal import portal_router
    from domains.catalog.runtime import get_dbt_monitoring_service
    from domains.catalog.services.dbt_monitoring_service import DbtMonitoringService

    now = dt.datetime.now(dt.timezone.utc)
    run_id, _ = publish(tmp_path, now)
    collect(store, tmp_path, now)
    app = FastAPI()
    app.include_router(portal_router)
    bypass_portal_auth(app)
    app.dependency_overrides[get_dbt_monitoring_service] = lambda: DbtMonitoringService(store)
    client = TestClient(app)
    base = "/api/v1/dbt/monitoring"
    overview = client.get(
        base + "/overview", params={"days": 7, "project": "sales", "environment": "prod"}
    )
    assert overview.status_code == 200
    assert overview.json()["scopes"][0]["runs"] == 1
    assert overview.json()["last_import"]["imported"] == 1
    runs = client.get(base + "/runs", params={"limit": 1})
    assert runs.json()["total"] == 1
    assert "results" not in runs.json()["items"][0]
    detail = client.get(base + "/runs/" + str(run_id), params={"limit": 1})
    assert detail.status_code == 200 and len(detail.json()["results"]) == 1
    assert len(detail.json()["resources"]) == 1
    assert client.get(base + "/runs/" + str(uuid4())).status_code == 404
    assert client.get(base + "/runs", params={"limit": 201}).status_code == 422
    assert client.get(base + "/overview", params={"project": "sales"}).status_code == 422
    assert client.post(base + "/runs").status_code == 405


def test_existing_flat_manifest_and_new_bundle_precedence(store, tmp_path, now):
    physical(store, now, "raw")
    physical(store, now, "mart")
    artifact(tmp_path, "sales")
    assert collect(store, tmp_path, now)["dbt:sales:prod"].status == "SUCCESS"
    assert len(store.list_relationships()) == 1
    key, path = publish(tmp_path, now, linked=False)
    # The publish fixture writes a temporary manifest; recreate the external legacy file.
    artifact(tmp_path, "sales")
    assert collect(store, tmp_path, now)["dbt:sales:prod"].status == "SUCCESS"
    assert not store.list_relationships()
    shutil.rmtree(path)
    result = collect(store, tmp_path, now)["dbt:sales:prod"]
    assert result.details["reason"] == "DBT_HISTORY_AUTHORITATIVE"
    assert store.get_dbt_run(key) is not None
    assert not store.list_relationships()


def test_sql_history_orm_has_independent_run_identity():
    from infrastructure.db.models.portal import (
        PortalDbtManifestSnapshot,
        PortalDbtNodeResult,
        PortalDbtRun,
    )

    header, results = PortalDbtRun.__table__, PortalDbtNodeResult.__table__
    assert [c.name for c in header.primary_key] == ["run_id"]
    assert {fk.target_fullname for fk in header.foreign_keys} == {
        f"{header.schema}.portal_dbt_manifest_snapshots.graph_hash"
    }
    assert [c.name for c in PortalDbtManifestSnapshot.__table__.primary_key] == ["graph_hash"]
    assert "depends_on" not in results.c and "relation" not in results.c
    assert [c.name for c in results.primary_key] == ["run_id", "unique_id"]
    assert {fk.target_fullname for fk in results.foreign_keys} == {
        f"{header.schema}.portal_dbt_runs.run_id"
    }


def test_history_only_cli_never_enters_full_collection(store, tmp_path, monkeypatch):
    from domains.catalog import collect as cli
    from settings.portal import PortalSettings

    now = dt.datetime.now(dt.timezone.utc)
    run_id, _ = publish(tmp_path, now)
    monkeypatch.setattr(cli, "get_portal_settings", lambda: PortalSettings(store="sql"))
    monkeypatch.setattr(cli, "create_portal_store", lambda _: store)
    monkeypatch.setenv("APP_DWH_DBT_ROOT", str(tmp_path))
    monkeypatch.delenv("APP_DWH_DBT_MANIFESTS", raising=False)

    def forbidden(*a, **kw):
        pytest.fail("full collection must not be called")

    monkeypatch.setattr(cli, "CollectionService", forbidden)
    assert cli.main(["--dbt-history-only"]) == 0
    assert cli.main(["--dbt-history-only"]) == 0
    assert store.known_dbt_run_ids() == {run_id}
    assert cli.main(["--dbt-history-only", "--reset"]) == 2
    assert store.get_dbt_run(run_id) is not None


def test_legacy_partial_publication_retains_available_results(store, tmp_path, now):
    key, path = publish(tmp_path, now, exit_code=2)
    marker_path = path / "run.json"
    marker = json.loads(marker_path.read_text())
    marker["artifacts"] = ["run_results.json"]
    marker_path.write_text(json.dumps(marker))
    (path / "manifest.json").unlink()
    collect(store, tmp_path, now)
    run = store.get_dbt_run(key)
    assert run.publication.artifact_error == "incomplete"
    assert run.publication.artifacts == ["run_results.json"]
    assert run.graph_hash is None and run.graph_complete is None
    assert run.counts.results == 2
    # Persisted/reloaded publication must also accept this legacy shape.
    assert type(run.publication).model_validate(run.publication.model_dump()) == run.publication


def test_dbt_upgrade_is_single_linear_head():
    from alembic.script import ScriptDirectory

    versions = Path(__file__).resolve().parents[3] / "src" / "alembic"
    # tests/unit/test_catalog/file -> core-service
    script = ScriptDirectory(str(versions))
    assert script.get_heads() == ["0005_dbt_unknown_exit"]
    assert script.get_revision("0005_dbt_unknown_exit").down_revision == "0004_dbt_monitoring"
    revision = script.get_revision("0004_dbt_monitoring")
    assert revision.down_revision == "0003_atlas_visibility"
    assert "0003_dbt_history" not in {r.revision for r in script.walk_revisions()}


def test_dbt_upgrade_can_generate_postgresql_sql_without_database():
    import io

    from alembic.operations import Operations
    from alembic.runtime.migration import MigrationContext
    from alembic.script import ScriptDirectory

    versions = Path(__file__).resolve().parents[3] / "src" / "alembic"
    revision = ScriptDirectory(str(versions)).get_revision("0004_dbt_monitoring")
    buffer = io.StringIO()
    context = MigrationContext.configure(
        dialect_name="postgresql",
        opts={"as_sql": True, "output_buffer": buffer},
    )
    with Operations.context(context):
        revision.module.upgrade()
        sql = buffer.getvalue()
        ScriptDirectory(str(versions)).get_revision("0005_dbt_unknown_exit").module.upgrade()
    assert "ALTER COLUMN exit_code DROP NOT NULL" in buffer.getvalue()[len(sql) :]
    for name in ("portal_dbt_manifest_snapshots", "portal_dbt_runs", "portal_dbt_node_results"):
        assert f"CREATE TABLE sol_dwh_portal.{name}" in sql
    assert (
        sql.index("CREATE TABLE sol_dwh_portal.portal_dbt_manifest_snapshots")
        < sql.index("CREATE TABLE sol_dwh_portal.portal_dbt_runs")
        < sql.index("CREATE TABLE sol_dwh_portal.portal_dbt_node_results")
    )
    for column in ("graph_complete", "artifact_error", "counts", "thread_id", "timing"):
        assert column in sql
    assert "fk_dbt_run_graph_hash" in sql
    assert "CREATE TEMP TABLE" not in sql
    assert "ALTER TABLE" not in sql
    assert "DROP COLUMN" not in sql


@pytest.mark.parametrize("command", ["run", "test"])
@pytest.mark.parametrize("leading_flag", [False, True])
def test_wrapper_publishes_run_and_test_without_rewriting_cli(
    tmp_path, monkeypatch, command, leading_flag
):
    path = Path(__file__).resolve().parents[5] / "integrations/dbt/dbt_publish.py"
    spec = importlib.util.spec_from_file_location("dbt_publish", path)
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    project = tmp_path / "project"
    project.mkdir()
    (project / "dbt_project.yml").write_text("name: sales")
    target = project / "target"
    target.mkdir()
    root = tmp_path / "artifacts"
    monkeypatch.setenv("DBT_ARTIFACT_ROOT", str(root))
    monkeypatch.setenv("DBT_EXECUTABLE", "dbt-core")
    args = (["--quiet"] if leading_flag else []) + [
        command,
        "--project-dir",
        str(project),
        "--target",
        "prod",
        "--select",
        "destination",
    ]
    outcomes = iter([0, 1])

    def fake_dbt(cmd, check):
        assert cmd == ["dbt-core", *args]
        code = next(outcomes)
        invocation = str(uuid4())
        metadata = {"project_name": "sales", "invocation_id": invocation}
        (target / "manifest.json").write_text(json.dumps({"metadata": metadata}))
        (target / "run_results.json").write_text(
            json.dumps(
                {
                    "metadata": metadata,
                    "args": {"which": command, "target": "prod"},
                }
            )
        )
        return SimpleNamespace(returncode=code)

    monkeypatch.setattr(wrapper.subprocess, "run", fake_dbt)
    assert wrapper.main(args) == 0
    assert wrapper.main(args) == 1
    paths = list((root / "runs/sales/prod").iterdir())
    assert len(paths) == 2
    markers = [json.loads((p / "run.json").read_text()) for p in paths]
    assert {m["command"] for m in markers} == {command}
    assert {m["exit_code"] for m in markers} == {0, 1}
    assert all(m["artifacts"] == ["manifest.json", "run_results.json"] for m in markers)
