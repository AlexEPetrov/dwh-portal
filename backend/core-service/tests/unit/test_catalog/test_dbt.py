import json
from pathlib import Path

from domains.catalog.collection.registry import load_lineage_collectors
from domains.catalog.identity import relation_identity
from domains.catalog.models import Asset, AssetType, Relationship, RelationshipType
from domains.catalog.services.asset_service import AssetService
from domains.catalog.services.lineage_service import LineageService
from settings.portal import DwhCollectorSettings


def physical_edges(store):
    return store.list_relationships(types={RelationshipType.DERIVED_FROM})


def physical(store, now, name, database="warehouse"):
    qualified, key = relation_identity("dwh", database, "public", name)
    return store.upsert_asset(
        Asset(
            name=name,
            qualified_name=qualified,
            identity_key=key,
            source_provider="postgres",
            asset_type=AssetType.TABLE,
            first_seen_at=now,
            last_seen_at=now,
            attributes={"database": database, "schema": "public"},
        )
    )


def artifact(tmp_path, project, linked=True, environment="prod"):
    path = tmp_path / f"{project}-{environment}.json"
    src = f"source.{project}.raw.source"
    mid = f"model.{project}.middle"
    dst = f"model.{project}.destination"
    path.write_text(
        json.dumps(
            {
                "metadata": {"project_name": project},
                "sources": {
                    src: {
                        "resource_type": "source",
                        "unique_id": src,
                        "identifier": "raw",
                        "database": "warehouse",
                        "schema": "public",
                    }
                },
                "nodes": {
                    mid: {
                        "resource_type": "model",
                        "unique_id": mid,
                        "config": {"materialized": "ephemeral"},
                        "depends_on": {"nodes": [src]},
                    },
                    dst: {
                        "resource_type": "model",
                        "unique_id": dst,
                        "alias": "mart",
                        "database": "warehouse",
                        "schema": "public",
                        "compiled_code": "PRIVATE",
                        "depends_on": {"nodes": [mid] if linked else []},
                    },
                },
            }
        ),
        encoding="utf-8",
    )
    return {"path": str(path), "project": project, "environment": environment}


def collectors(store, *targets):
    return load_lineage_collectors(
        store,
        DwhCollectorSettings(
            lineage_adapters="dbt", dbt_manifests=json.dumps(targets), connection_identity="dwh"
        ),
    )


def test_duckdb_database_fallback_only_after_exact_miss(store, now, tmp_path, monkeypatch):
    target = artifact(tmp_path, "sales")
    path = Path(target["path"])
    data = json.loads(path.read_text())
    data["metadata"]["adapter_type"] = "duckdb"
    data["nodes"]["model.sales.destination"]["database"] = "pg"
    path.write_text(json.dumps(data))
    physical(store, now, "raw")
    mapped = physical(store, now, "mart")
    setting = "APP_DWH_DBT_DATABASE_FALLBACKS"
    monkeypatch.setenv(setting, '{"sales":{"dev":{"pg":"warehouse"}}}')
    assert collectors(store, target)[0].collect(now).details["matched"] == 1
    monkeypatch.setenv(setting, '{"sales":{"prod":{"pg":"warehouse"}}}')
    assert collectors(store, target)[0].collect(now).details["matched"] == 2
    assert physical_edges(store)[0].from_asset_id == mapped.id
    data["metadata"]["adapter_type"] = "postgres"
    path.write_text(json.dumps(data))
    assert collectors(store, target)[0].collect(now).details["matched"] == 1
    data["metadata"]["adapter_type"] = "duckdb"
    path.write_text(json.dumps(data))
    exact = physical(store, now, "mart", database="pg")
    assert collectors(store, target)[0].collect(now).details["matched"] == 2
    assert physical_edges(store)[0].from_asset_id == exact.id


def test_single_project_enriches_without_replacing_physical_objects(store, now, tmp_path):
    raw, mart = (physical(store, now, name) for name in ("raw", "mart"))
    target = artifact(tmp_path, "sales")
    for _ in range(2):
        run = collectors(store, target)[0].collect(now)
        assert run.status == "SUCCESS"
        assert run.details == {"matched": 2, "unresolved": 0, "edges": 1}
    assert {k: v for k, v in store.assets.items() if v.source_provider == "postgres"} == {
        raw.id: raw,
        mart.id: mart,
    }
    assert len(store.assets) == 5
    (project,) = [a for a in store.assets.values() if a.asset_type == AssetType.DBT_PROJECT]
    members = AssetService(store).get_asset(project.id).attributes["models"]
    assert {m["unique_id"] for m in members} == {"model.sales.middle", "model.sales.destination"}
    assert len(store.list_relationships(types={RelationshipType.CONTAINS})) == 2
    assert len(store.list_relationships(types={RelationshipType.READS_FROM})) == 2
    (output,) = store.list_relationships(types={RelationshipType.WRITES_TO})
    assert output.to_asset_id == mart.id
    assert store.assets[output.from_asset_id].attributes["unique_id"] == "model.sales.destination"
    assert LineageService(store).list_panorama()["traits"] == {mart.id: ["dbt_managed"]}
    (edge,) = physical_edges(store)
    assert (edge.from_asset_id, edge.to_asset_id) == (mart.id, raw.id)
    assert edge.relationship_type == RelationshipType.DERIVED_FROM
    assert "PRIVATE" not in repr(store.dbt_snapshots)
    assert str(tmp_path) not in repr(run.details)


def test_shared_claims_and_invalid_manifest_are_isolated(store, now, tmp_path):
    physical(store, now, "raw")
    physical(store, now, "mart")
    sales = artifact(tmp_path, "sales")
    finance = artifact(tmp_path, "finance")
    assert all(c.collect(now).status == "SUCCESS" for c in collectors(store, sales, finance))
    (edge,) = physical_edges(store)
    (tmp_path / "sales-prod.json").write_text("{PRIVATE")
    artifact(tmp_path, "finance", linked=False)
    runs = [c.collect(now) for c in collectors(store, sales, finance)]
    assert [r.status for r in runs] == ["FAILED", "SUCCESS"]
    assert "PRIVATE" not in repr(runs)
    assert physical_edges(store) == [edge]
    artifact(tmp_path, "sales", linked=False)
    assert collectors(store, sales)[0].collect(now).status == "SUCCESS"
    assert not physical_edges(store)


def test_provider_removal_does_not_remove_foreign_evidence(store, now, tmp_path):
    raw, mart = (physical(store, now, name) for name in ("raw", "mart"))
    edge = store.upsert_relationship(
        Relationship(
            from_asset_id=mart.id,
            to_asset_id=raw.id,
            source_provider="postgres_sql",
            relationship_type=RelationshipType.DERIVED_FROM,
            attributes={"source": "view"},
        )
    )
    target = artifact(tmp_path, "sales")
    collectors(store, target)[0].collect(now)
    assert physical_edges(store) == [edge]
    store.delete_relationships({edge.id}, source_provider="postgres_sql")
    assert physical_edges(store)[0].source_provider == "dbt"
    store.upsert_relationship(edge)
    collectors(store, artifact(tmp_path, "sales", linked=False))[0].collect(now)
    assert physical_edges(store) == [edge]


def test_targets_and_unknown_objects(store, now, tmp_path):
    physical(store, now, "mart")
    prod = artifact(tmp_path, "sales")
    dev = artifact(tmp_path, "sales", environment="dev")
    runs = [c.collect(now) for c in collectors(store, prod, dev)]
    assert all(run.details["unresolved"] == 1 for run in runs)
    assert len(store.assets) == 7 and not physical_edges(store)
    path = Path(prod["path"])
    data = json.loads(path.read_text())
    del data["nodes"]["model.sales.middle"]
    data["nodes"]["model.sales.destination"]["depends_on"]["nodes"] = []
    path.write_text(json.dumps(data))
    assert collectors(store, prod)[0].collect(now).status == "SUCCESS"
    (deleted,) = [a for a in store.assets.values() if a.deleted_at]
    assert deleted.attributes["environment"] == "prod"
    assert deleted.attributes["unique_id"] == "model.sales.middle"
    assert not store.list_relationships(asset_id=deleted.id)
    assert len(store.dbt_snapshots) == 2
    assert collectors(store, prod, prod)[0].collect(now).status == "FAILED"
    store.purge()
    assert not store.dbt_snapshots


def test_long_names_and_cyclic_input_preserve_previous_result(store, now, tmp_path):
    physical(store, now, "raw")
    physical(store, now, "mart")
    project = "p" * 64
    target = artifact(tmp_path, project)
    first, second = collectors(store, target, artifact(tmp_path, project, environment="dev"))
    assert first.name != second.name and len(first.name) == len(second.name) == 64
    assert first.collect(now).status == "SUCCESS"
    path = tmp_path / f"{project}-prod.json"
    manifest = json.loads(path.read_text())
    manifest["nodes"][f"model.{project}.middle"]["depends_on"]["nodes"] = [
        f"model.{project}.destination"
    ]
    path.write_text(json.dumps(manifest))
    assert first.collect(now).status == "FAILED"
    assert len(physical_edges(store)) == 1


def test_flat_discovery_refresh_and_duplicate_isolation(store, now, tmp_path):
    physical(store, now, "raw")
    physical(store, now, "mart")
    settings = DwhCollectorSettings(
        dbt_root=str(tmp_path), dbt_manifests=None, lineage_adapters="", connection_identity="dwh"
    )

    def collect():
        return {
            c.name: c.collect(now)
            for c in load_lineage_collectors(store, settings)
            if c.name.startswith("dbt")
        }

    (tmp_path / "nested").mkdir()
    (tmp_path / "nested" / "manifest.json").write_text("invalid")
    (tmp_path / ".staging.json").write_text("invalid")
    (tmp_path / "ignore.tmp").write_text("invalid")
    assert collect()["dbt"].details["skipped"]
    artifact(tmp_path, "sales")
    path = tmp_path / "arbitrary.json"
    (tmp_path / "sales-prod.json").rename(path)
    (tmp_path / "link.json").symlink_to(path)
    assert set(collect()) == {"dbt:sales:prod"}
    artifact(tmp_path, "finance")
    assert set(collect()) == {"dbt:sales:prod", "dbt:finance:prod"}
    artifact(tmp_path, "sales", linked=False)
    (tmp_path / "broken.json").write_text("{")
    runs = collect()
    assert runs["dbt"].status == "FAILED" and runs["dbt"].details["rejected"] == 3
    assert runs["dbt:finance:prod"].status == "SUCCESS"
    assert store.dbt_snapshots[("sales", "prod")].edges
