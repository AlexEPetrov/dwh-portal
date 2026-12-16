"""Publish only operation-backed Airflow I/O edges and reconcile old guesses."""
from __future__ import annotations

from collections import defaultdict
from dataclasses import asdict
from urllib.parse import urlsplit

from domains.catalog.identity import airflow_extraction_identity, storage_location_identity, url_data_source_identity
from domains.catalog.models import Asset, AssetType, Relationship, RelationshipType

PROVIDER = "airflow_dags"


def _upsert_target(store, kind, target, facts, now):
    if kind == "source":
        asset_type = AssetType.DATA_SOURCE
        qualified, key = url_data_source_identity(target)
        name = urlsplit(target).netloc
        attrs = {"url": target, "origin": "airflow_dag", "display_name": name}
    else:
        asset_type = AssetType.STORAGE_LOCATION
        qualified, key = storage_location_identity(target)
        name = target
        attrs = {"path": target, "origin": "airflow_dag", "display_name": name}
    existing = store.find_by_identity(PROVIDER, key)
    if existing is None:
        existing = store.find_by_qualified_name(qualified)
    # Do not commandeer a catalog object published by another collector.
    if existing is not None and existing.source_provider != PROVIDER:
        if existing.asset_type != asset_type:
            raise ValueError("Airflow I/O identity conflicts with catalog asset type")
        return existing
    attrs["source_files"] = sorted(set(f.file for f in facts))
    attrs["discovery_kind"] = "static_io_operation"
    asset = existing or Asset(asset_type=asset_type, qualified_name=qualified,
        name=name, source_provider=PROVIDER, identity_key=key,
        first_seen_at=now, last_seen_at=now, attributes=attrs)
    if asset.asset_type != asset_type:
        raise ValueError("Airflow I/O identity conflicts with catalog asset type")
    asset.last_seen_at = now
    asset.deleted_at = None
    asset.attributes = {**asset.attributes, **attrs,
                        "source_files": sorted(set(asset.attributes.get("source_files") or ()) | set(attrs["source_files"]))}
    return store.upsert_asset(asset)


def publish_airflow_io(store, process, native_id, facts, now, *, include_storage=True):
    """Reconcile one DAG. Do not remove edges owned by another collector.

    Returns unique site and file counts. Database write edges are outside this
    function. Paths from string literals never reach the desired edge set.
    """
    by_target = defaultdict(list)
    for fact in facts:
        if fact.kind == "source" or include_storage and fact.kind in {"read", "write"}:
            by_target[("source" if fact.kind == "source" else "storage", fact.target)].append(fact)
    old_edges = store.list_relationships(asset_id=process.id)
    edge_key = lambda e: (e.from_asset_id, e.to_asset_id, e.relationship_type)
    desired = set()
    wanted_sites = wanted_storages = 0
    affected = set()
    for (kind, target), target_facts in sorted(by_target.items()):
        asset = _upsert_target(store, kind, target, target_facts, now)
        affected.add(asset.id)
        wanted_sites += kind == "source"
        wanted_storages += kind == "storage"
        for operation in sorted(set(f.kind for f in target_facts)):
            if operation == "source":
                src, dst, rel = asset.id, process.id, RelationshipType.EXTRACTS_TO
            else:
                src, dst = process.id, asset.id
                rel = RelationshipType.READS_FROM if operation == "read" else RelationshipType.WRITES_TO
            key = (src, dst, rel)
            desired.add(key)
            if any(edge_key(e) == key and e.source_provider != PROVIDER for e in old_edges):
                continue
            store.upsert_relationship(Relationship(from_asset_id=src, to_asset_id=dst,
                relationship_type=rel, source_provider=PROVIDER,
                attributes={"evidence": [asdict(f) for f in target_facts if f.kind == operation],
                            "discovery_kind": "static_io_operation"}))
    _, legacy_key = airflow_extraction_identity(native_id)
    legacy = store.find_by_identity(PROVIDER, legacy_key)
    legacy_ids = {legacy.id} if legacy is not None and legacy.source_provider == PROVIDER else set()
    stale = set()
    for edge in old_edges:
        if edge.source_provider != PROVIDER or edge_key(edge) in desired:
            continue
        peer_id = edge.to_asset_id if edge.from_asset_id == process.id else edge.from_asset_id
        peer = store.get_asset(peer_id)
        if peer is None:
            continue
        if (edge.to_asset_id == process.id and edge.relationship_type == RelationshipType.EXTRACTS_TO
                and peer.asset_type == AssetType.EXTRACTION_SOURCE and peer.source_provider == PROVIDER):
            legacy_ids.add(peer.id)
        if (edge.from_asset_id == process.id and peer.asset_type == AssetType.STORAGE_LOCATION
                and edge.relationship_type in {RelationshipType.READS_FROM, RelationshipType.WRITES_TO}
                or edge.to_asset_id == process.id and edge.relationship_type == RelationshipType.EXTRACTS_TO
                and (peer.asset_type == AssetType.DATA_SOURCE or peer.id in legacy_ids)):
            stale.add(edge.id)
            affected.add(peer.id)
    for legacy_id in legacy_ids:
        affected.add(legacy_id)
        for edge in store.list_relationships(asset_id=legacy_id):
            if edge.source_provider != PROVIDER or edge.from_asset_id != legacy_id or edge.relationship_type != RelationshipType.EXTRACTS_TO:
                continue
            target = store.get_asset(edge.to_asset_id)
            if target is not None and target.asset_type == AssetType.STORAGE_LOCATION:
                stale.add(edge.id)
                affected.add(target.id)
    if stale:
        store.delete_relationships(stale, source_provider=PROVIDER)
    # Soft-delete only obsolete, provider-owned nodes with no remaining edge.
    # Shared storage and independently registered sources are untouched.
    for asset_id in affected:
        asset = store.get_asset(asset_id)
        if (asset is not None and asset.source_provider == PROVIDER and asset.deleted_at is None
                and asset.asset_type in {AssetType.DATA_SOURCE, AssetType.STORAGE_LOCATION, AssetType.EXTRACTION_SOURCE}
                and not store.list_relationships(asset_id=asset_id)):
            asset.deleted_at = now
            store.upsert_asset(asset)
    return wanted_sites, wanted_storages
