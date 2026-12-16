"""Parse declarative loader metadata without importing or executing loaders."""
from __future__ import annotations
from typing import Any
from domains.catalog.providers.protocols import STORAGE_TARGET_TYPES, LoaderMetadata, LoaderTarget


def parse_loader_metadata(payload: dict[str, Any], *, default_name: str) -> LoaderMetadata:
    writes = [target for item in payload.get("writes_to") or [] if (target := _parse_target(item)) is not None]
    reads = [target for item in payload.get("reads_from") or [] if (target := _parse_target(item)) is not None]
    return LoaderMetadata(schema_version=str(payload.get("schema_version") or "1.0"),
                          name=str(payload.get("name") or default_name), description=payload.get("description"),
                          writes_to=writes, reads_from=reads, metadata_status="OK")


def _parse_target(item: Any, *, allow_derived_from: bool = True) -> LoaderTarget | None:
    if not isinstance(item, dict):
        return None
    target_type = str(item.get("type") or "table").lower()
    if target_type in STORAGE_TARGET_TYPES:
        path = item.get("path") or item.get("name")
        return LoaderTarget(type=target_type, path=str(path)) if path else None
    if not item.get("database") or not item.get("schema") or not item.get("name"):
        return None
    derived_from = None
    raw_derived = item.get("derived_from") if allow_derived_from else None
    if isinstance(raw_derived, dict):
        derived_from = _parse_target(raw_derived, allow_derived_from=False)
    return LoaderTarget(type=target_type, database=str(item["database"]), schema=str(item["schema"]),
                        name=str(item["name"]), derived_from=derived_from)
