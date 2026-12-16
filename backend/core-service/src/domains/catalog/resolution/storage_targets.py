"""Shared storage identity and upsert policy; caller supplies provider provenance."""
from __future__ import annotations
from datetime import datetime
from typing import Any
from domains.catalog.identity import storage_location_identity
from domains.catalog.models import Asset, AssetType
from domains.catalog.repositories.ports import PortalStore


def upsert_storage(store: PortalStore, provider: str, path: str, now: datetime,
                   attributes: dict[str, Any], *, reuse_canonical: bool = False) -> Asset:
    qualified_name, identity_key = storage_location_identity(path)
    asset = store.find_by_identity(provider, identity_key)
    if asset is None and reuse_canonical:
        asset = store.find_by_qualified_name(qualified_name)
    attrs = dict(attributes)
    if asset is not None:
        if 'source_files' in attrs:
            old = asset.attributes.get('source_files') or []
            attrs['source_files'] = sorted(set(old if isinstance(old, list) else []) | set(attrs['source_files']))
        asset.last_seen_at = now
        asset.deleted_at = None
        asset.attributes = {**asset.attributes, **attrs}
    else:
        asset = Asset(asset_type=AssetType.STORAGE_LOCATION, qualified_name=qualified_name,
                      name=path, source_provider=provider, identity_key=identity_key,
                      first_seen_at=now, last_seen_at=now, attributes=attrs)
    return store.upsert_asset(asset)
