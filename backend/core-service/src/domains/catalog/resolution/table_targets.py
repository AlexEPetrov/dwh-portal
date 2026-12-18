"""Canonical resolution of code-proven relation names against the catalog."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime
from typing import Iterable
from uuid import uuid4

from domains.catalog.analysis.models import TableRef
from domains.catalog.identity import relation_identity, unresolved_target_identity
from domains.catalog.models import Asset, AssetQuery, AssetStatus, AssetType, RelationshipType
from domains.catalog.repositories.ports import PortalStore


def active_assets(store: PortalStore, *, kinds: set[AssetType] | None = None):
    yield from _assets(store, AssetStatus.ACTIVE, kinds)


def _assets(store: PortalStore, status: AssetStatus, kinds: set[AssetType] | None):
    page = 1
    while True:
        items, total = store.list_assets(AssetQuery(status=status, page=page, page_size=1000))
        yield from (item for item in items if kinds is None or item.asset_type in kinds)
        if not items or page * 1000 >= total:
            return
        page += 1


def catalog_write_targets(store: PortalStore, kinds: set[AssetType]) -> list[Asset]:
    return [
        item for item in active_assets(store, kinds=kinds) if not item.attributes.get("unresolved")
    ]


def find_relation(
    store: PortalStore, connection: str, database: str, schema: str, name: str
) -> Asset | None:
    _, identity = relation_identity(connection, database, schema, name)
    asset = store.find_by_identity("postgres", identity)
    if asset is None or asset.deleted_at is not None or asset.attributes.get("unresolved"):
        return None
    return asset


def unresolved_table(
    store: PortalStore,
    provider: str,
    database: str,
    schema: str,
    name: str,
    now: datetime,
    *,
    include_type: bool = False,
    connection=None,
    explicit_database=False,
) -> Asset:
    qualified_name, identity_key = unresolved_target_identity(database, schema, name)
    target_ref = {"database": database, "schema": schema, "name": name}
    if include_type:
        target_ref["type"] = "table"
    attrs = {
        "unresolved": True,
        "target_ref": target_ref,
        "database": database,
        "schema": schema,
        "display_name": f"{schema}.{name}",
    }
    if connection is not None:
        identity_key = f"{connection}:{identity_key}"
        attrs["connection_identity"] = connection
    if explicit_database:
        attrs["explicit_database"] = True
    asset = store.find_by_identity(provider, identity_key)
    if asset is not None:
        asset.last_seen_at = now
        asset.deleted_at = None
        asset.attributes = {**asset.attributes, **attrs}
    else:
        asset = Asset(
            asset_type=AssetType.TABLE,
            qualified_name=qualified_name,
            name=name,
            source_provider=provider,
            identity_key=identity_key,
            first_seen_at=now,
            last_seen_at=now,
            attributes=attrs,
        )
    return store.upsert_asset(asset)


def reconcile_targets(store: PortalStore, now: datetime) -> None:
    """Resolve retained evidence without refreshing the physical endpoints."""
    kinds = {AssetType.TABLE, AssetType.VIEW, AssetType.MATERIALIZED_VIEW}
    physical = defaultdict(list)
    pending = []
    for asset in active_assets(store, kinds=kinds):
        if asset.attributes.get("unresolved"):
            if asset.source_provider in {"postgres", "airflow_dags", "python_modules"}:
                pending.append(asset)
        elif asset.source_provider == "postgres":
            physical[asset.attributes.get("schema"), asset.name].append(asset)

    # Older global sweeps hid PostgreSQL placeholders but retained their edges.
    pending.extend(
        item
        for item in _assets(store, AssetStatus.DELETED, {AssetType.TABLE})
        if item.source_provider == "postgres" and item.attributes.get("unresolved")
    )
    for placeholder in pending:
        attrs = placeholder.attributes
        ref = attrs.get("target_ref") or attrs
        schema, name, db = ref.get("schema"), ref.get("name"), ref.get("database")
        if not schema or schema == "_" or not name:
            continue
        hits = physical[schema, name]
        pg = placeholder.source_provider == "postgres"
        if pg or attrs.get("explicit_database"):
            hits = [a for a in hits if db and a.attributes.get("database") == db]
        if not hits:
            continue
        for edge in store.list_relationships(asset_id=placeholder.id):
            if edge.source_provider != placeholder.source_provider:
                continue
            candidates = hits
            if pg:
                if (
                    edge.relationship_type != RelationshipType.DERIVED_FROM
                    or edge.to_asset_id != placeholder.id
                ):
                    continue
                parent = store.get_asset(edge.from_asset_id, include_deleted=False)
                if (
                    not parent
                    or parent.source_provider != "postgres"
                    or parent.attributes.get("database") != db
                ):
                    continue
                # Legacy placeholders lack a connection; the dependent view owns the evidence.
                suffix = f":{db}:{parent.attributes.get('schema')}:{parent.name}"
                key = parent.identity_key
                if not key.startswith("rel:") or not key.endswith(suffix):
                    continue
                connection = key[4 : -len(suffix)]
                if attrs.get("connection_identity", connection) != connection:
                    continue
                identity = relation_identity(connection, db, schema, name)[1]
                candidates = [a for a in hits if a.identity_key == identity]
            elif edge.relationship_type not in {
                RelationshipType.READS_FROM,
                RelationshipType.WRITES_TO,
            }:
                continue
            if len(candidates) != 1:
                continue
            target = candidates[0].id
            src = target if edge.from_asset_id == placeholder.id else edge.from_asset_id
            dst = target if edge.to_asset_id == placeholder.id else edge.to_asset_id
            if src == dst:
                continue
            existing = next(
                (
                    e
                    for e in store.list_relationships(asset_id=src)
                    if e.from_asset_id == src
                    and e.to_asset_id == dst
                    and e.relationship_type == edge.relationship_type
                ),
                None,
            )
            if existing is None:
                store.upsert_relationship(
                    edge.model_copy(
                        update={
                            "id": uuid4(),
                            "from_asset_id": src,
                            "to_asset_id": dst,
                        }
                    )
                )
            elif existing.source_provider != edge.source_provider:
                continue
            store.delete_relationships({edge.id}, source_provider=edge.source_provider)
        if placeholder.deleted_at is None and not store.list_relationships(asset_id=placeholder.id):
            placeholder.deleted_at = now
            store.upsert_asset(placeholder)


class TableTargetIndex:
    """One index per collection stage. A qualified reference never falls back to name-only."""

    def __init__(self, assets: Iterable[Asset]):
        self.by_name = defaultdict(list)
        self.by_schema = defaultdict(list)
        self.by_database = defaultdict(list)
        for asset in assets:
            if asset.deleted_at is not None or asset.attributes.get("unresolved"):
                continue
            name = asset.name.lower()
            schema = str(asset.attributes.get("schema") or "").lower()
            database = str(asset.attributes.get("database") or "").lower()
            self.by_name[name].append(asset)
            self.by_schema[(schema, name)].append(asset)
            self.by_database[(database, schema, name)].append(asset)

    @staticmethod
    def parts(ref: TableRef) -> tuple[str | None, str | None, str]:
        if ref.schema is not None:
            return None, ref.schema, ref.name
        parts = ref.name.split(".")
        if len(parts) == 2:
            return None, parts[0], parts[1]
        if len(parts) == 3:
            return parts[0], parts[1], parts[2]
        return None, None, ref.name

    def match(self, ref: TableRef) -> Asset | None:
        database, schema, name = self.parts(ref)
        if not name or (schema is not None and not schema):
            return None
        if database:
            hits = self.by_database[(database.lower(), schema.lower(), name.lower())]
        elif schema:
            hits = self.by_schema[(schema.lower(), name.lower())]
        else:
            hits = self.by_name[name.lower()]
        return hits[0] if len(hits) == 1 else None

    def resolve(
        self,
        ref: TableRef,
        *,
        store: PortalStore,
        provider: str,
        database: str,
        mode: str,
        now: datetime,
    ) -> Asset | None:
        db, schema, name = self.parts(ref)
        qualified_only = provider in {"airflow_dags", "python_modules"}
        asset = self.match(ref) if schema or not qualified_only else None
        if asset is not None:
            return asset
        if mode != "code":
            return None
        if not name or "." in name and ref.schema is None:
            return None
        return unresolved_table(
            store, provider, db or database, schema or "_", name, now, explicit_database=bool(db)
        )


@dataclass
class TargetResolution:
    matched: list[Asset]
    unmatched: list[TableRef]


def resolve_targets(
    index: TableTargetIndex,
    refs: Iterable[TableRef],
    *,
    store: PortalStore,
    provider: str,
    database: str,
    mode: str,
    now: datetime,
    attach=None,
) -> TargetResolution:
    """Resolve every proven reference once; deduplicate only canonical asset IDs.

    A qualified miss must never be silently replaced by a same-named object.
    Multiple distinct references can legitimately resolve to one asset.
    """
    matched = {}
    unmatched = []
    for ref in refs:
        asset = index.resolve(
            ref, store=store, provider=provider, database=database, mode=mode, now=now
        )
        if asset is None:
            unmatched.append(ref)
            continue
        if attach is not None:
            asset = attach(asset, ref)
        matched[asset.id] = asset
    return TargetResolution(list(matched.values()), unmatched)
