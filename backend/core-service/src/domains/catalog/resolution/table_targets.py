"""Canonical resolution of code-proven relation names against the catalog."""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime
from typing import Iterable

from domains.catalog.analysis.models import TableRef
from domains.catalog.identity import relation_identity, unresolved_target_identity
from domains.catalog.models import Asset, AssetQuery, AssetStatus, AssetType
from domains.catalog.repositories.ports import PortalStore


def active_assets(store: PortalStore, *, kinds: set[AssetType] | None = None):
    page = 1
    while True:
        items, total = store.list_assets(AssetQuery(status=AssetStatus.ACTIVE, page=page, page_size=1000))
        yield from (item for item in items if kinds is None or item.asset_type in kinds)
        if not items or page * 1000 >= total:
            return
        page += 1


def catalog_write_targets(store: PortalStore, kinds: set[AssetType]) -> list[Asset]:
    return [item for item in active_assets(store, kinds=kinds) if not item.attributes.get('unresolved')]


def find_relation(store: PortalStore, connection: str, database: str, schema: str, name: str) -> Asset | None:
    _, identity = relation_identity(connection, database, schema, name)
    asset = store.find_by_identity('postgres', identity)
    if asset is None or asset.deleted_at is not None or asset.attributes.get('unresolved'):
        return None
    return asset


def unresolved_table(store: PortalStore, provider: str, database: str, schema: str, name: str,
                     now: datetime, *, include_type: bool = False) -> Asset:
    qualified_name, identity_key = unresolved_target_identity(database, schema, name)
    target_ref = {'database': database, 'schema': schema, 'name': name}
    if include_type:
        target_ref['type'] = 'table'
    attrs = {'unresolved': True, 'target_ref': target_ref, 'database': database,
             'schema': schema, 'display_name': f'{schema}.{name}'}
    asset = store.find_by_identity(provider, identity_key)
    if asset is not None:
        asset.last_seen_at = now
        asset.deleted_at = None
        asset.attributes = {**asset.attributes, **attrs}
    else:
        asset = Asset(asset_type=AssetType.TABLE, qualified_name=qualified_name, name=name,
                      source_provider=provider, identity_key=identity_key, first_seen_at=now,
                      last_seen_at=now, attributes=attrs)
    return store.upsert_asset(asset)


class TableTargetIndex:
    """One index per collection stage. A qualified reference never falls back to name-only."""

    def __init__(self, assets: Iterable[Asset]):
        self.by_name = defaultdict(list)
        self.by_schema = defaultdict(list)
        self.by_database = defaultdict(list)
        for asset in assets:
            if asset.deleted_at is not None or asset.attributes.get('unresolved'):
                continue
            name = asset.name.lower()
            schema = str(asset.attributes.get('schema') or '').lower()
            database = str(asset.attributes.get('database') or '').lower()
            self.by_name[name].append(asset)
            self.by_schema[(schema, name)].append(asset)
            self.by_database[(database, schema, name)].append(asset)

    @staticmethod
    def parts(ref: TableRef) -> tuple[str | None, str | None, str]:
        if ref.schema is not None:
            return None, ref.schema, ref.name
        parts = ref.name.split('.')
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

    def resolve(self, ref: TableRef, *, store: PortalStore, provider: str, database: str,
                mode: str, now: datetime) -> Asset | None:
        asset = self.match(ref)
        if asset is not None:
            return asset
        if mode != 'code':
            return None
        db, schema, name = self.parts(ref)
        if not name or '.' in name and ref.schema is None:
            return None
        return unresolved_table(store, provider, db or database, schema or '_', name, now)


@dataclass
class TargetResolution:
    matched: list[Asset]
    unmatched: list[TableRef]


def resolve_targets(index: TableTargetIndex, refs: Iterable[TableRef], *, store: PortalStore,
                    provider: str, database: str, mode: str, now: datetime,
                    attach=None) -> TargetResolution:
    """Resolve every proven reference once; deduplicate only canonical asset IDs.

    A qualified miss must never be silently replaced by a same-named object.
    Multiple distinct references can legitimately resolve to one asset.
    """
    matched = {}
    unmatched = []
    for ref in refs:
        asset = index.resolve(ref, store=store, provider=provider, database=database,
                              mode=mode, now=now)
        if asset is None:
            unmatched.append(ref)
            continue
        if attach is not None:
            asset = attach(asset, ref)
        matched[asset.id] = asset
    return TargetResolution(list(matched.values()), unmatched)
