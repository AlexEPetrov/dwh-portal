"""Schema context is explicit snapshot evidence, independent of lineage edges."""

import datetime

import pytest

from api.portal.dto import lineage_node
from domains.catalog.models import Asset, AssetType


@pytest.mark.parametrize("provider", ["airflow_dags", "python_modules"])
def test_code_hint_replaced_by_physical_schema(store, now, provider):
    from domains.catalog.collection.collectors.postgres_catalog import CatalogCollector
    from domains.catalog.models import CollectorStatus, Relationship, RelationshipType
    from domains.catalog.providers.protocols import CatalogObject
    from domains.catalog.resolution.table_targets import unresolved_table

    target = unresolved_table(store, provider, "connection", "entsog", "operational_data", now)
    for counts in (None, {"TABLE": 1}):
        hint = lineage_node(target, counts=counts)
        assert hint.unresolved and hint.code_schema_name == "entsog"
        assert hint.schema_name is None and hint.database is None
    for ref in (None, {}, {"schema": "_"}, {"schema": "  "}, {"schema": 1}):
        invalid = target.model_copy(deep=True)
        invalid.attributes["target_ref"] = ref
        assert lineage_node(invalid).code_schema_name is None

    class Provider:
        def list_assets(self):
            return [
                CatalogObject(asset_type=kind, database="warehouse", schema="entsog", name=name)
                for kind, name in [
                    (AssetType.SCHEMA, "entsog"),
                    (AssetType.TABLE, "operational_data"),
                ]
            ]

    import uuid

    process_id = uuid.uuid4()
    store.upsert_relationship(
        Relationship(
            from_asset_id=process_id,
            to_asset_id=target.id,
            source_provider=provider,
            relationship_type=RelationshipType.WRITES_TO,
        )
    )
    assert CatalogCollector(store, Provider()).collect(now).status == CollectorStatus.SUCCESS
    (edge,) = store.list_relationships(asset_id=process_id)
    resolved = lineage_node(store.get_asset(edge.to_asset_id))
    assert not resolved.unresolved and resolved.code_schema_name is None
    assert (resolved.database, resolved.schema_name) == ("warehouse", "entsog")
    assert store.get_asset(target.id, include_deleted=False) is None


@pytest.mark.parametrize("asset_type", list(AssetType))
@pytest.mark.parametrize("counts", [None, {"TABLE": 3}])
def test_membership_only_for_resolved_schemas_and_relations(asset_type, counts):
    now = datetime.datetime.now(datetime.UTC)
    asset = Asset(
        asset_type=asset_type,
        qualified_name="misleading.wrong.name",
        name="name",
        source_provider="test",
        identity_key="test",
        first_seen_at=now,
        last_seen_at=now,
        attributes={"database": "Db.with.dot", "schema": "Schema.with.dot"},
    )
    node = lineage_node(asset, counts=counts)
    relation = asset_type in {
        AssetType.SCHEMA,
        AssetType.TABLE,
        AssetType.VIEW,
        AssetType.MATERIALIZED_VIEW,
    }
    assert node.database == ("Db.with.dot" if relation else None)
    assert node.schema_name == ("Schema.with.dot" if relation else None)
    asset.attributes["unresolved"] = True
    unresolved = lineage_node(asset, counts=counts)
    assert unresolved.unresolved
    assert unresolved.database is None
    assert unresolved.schema_name is None


@pytest.mark.parametrize("value", [None, "", "  ", 123, ["raw"], {"schema": "raw"}])
def test_unknown_membership_is_not_inferred_or_coerced(value):
    now = datetime.datetime.now(datetime.UTC)
    asset = Asset(
        asset_type=AssetType.TABLE,
        qualified_name="dwh.raw.table",
        name="raw.table",
        source_provider="test",
        identity_key="test",
        first_seen_at=now,
        last_seen_at=now,
        attributes={"database": value, "schema": value},
    )
    node = lineage_node(asset)
    assert node.database is None
    assert node.schema_name is None
