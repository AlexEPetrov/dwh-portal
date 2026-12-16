"""Contracts for reading catalog inventory, dependencies and loader metadata."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol

from domains.catalog.models import AssetType

STORAGE_TARGET_TYPES = frozenset({"storage", "storage_location", "s3", "file", "object_store"})
VIEW_TARGET_TYPES = frozenset({"view"})
WRITE_RELATION_TYPES = frozenset({"table", "materialized_view"})


@dataclass(frozen=True)
class RelationDependency:
    database: str
    dependent_schema: str
    dependent_name: str
    source_schema: str
    source_name: str


@dataclass(frozen=True)
class CatalogObject:
    asset_type: AssetType
    database: str
    schema: str | None
    name: str
    description: str | None = None
    native_id: str | None = None
    columns: list[dict[str, Any]] = field(default_factory=list)
    constraints: list[dict[str, Any]] = field(default_factory=list)
    table_bytes: int | None = None
    index_bytes: int | None = None
    total_bytes: int | None = None
    row_estimate: int | None = None
    attributes: dict[str, Any] = field(default_factory=dict)


class MetadataProvider(Protocol):
    def list_assets(self) -> list[CatalogObject]: ...
    def get_asset(self, qualified_name: str) -> CatalogObject | None: ...


@dataclass(frozen=True)
class LoaderTarget:
    type: str
    database: str | None = None
    schema: str | None = None
    name: str | None = None
    path: str | None = None
    derived_from: "LoaderTarget | None" = None


@dataclass(frozen=True)
class LoaderMetadata:
    schema_version: str
    name: str
    description: str | None = None
    writes_to: list[LoaderTarget] = field(default_factory=list)
    reads_from: list[LoaderTarget] = field(default_factory=list)
    metadata_status: str = "OK"
    diagnostic: dict[str, Any] | None = None


@dataclass(frozen=True)
class ExtractionSourceRecord:
    id: str
    name: str | None
    descr: str | None
    access_level: int | None
    is_active: bool | None
    extract_source_type_id: int | None
    extract_options: dict[str, Any]
    storage_options: dict[str, Any]
    load_options: dict[str, Any]
    load_schedule_id: str | None
    data_source_id: str | None
    data_source_name: str | None
    tags: str | None
    parent_id: str | None
    comment: str | None
    data_source_kind: str | None = None


class LineageProvider(Protocol):
    def list_extraction_sources(self) -> list[ExtractionSourceRecord]: ...
    def resolve_process_metadata(self, handler: dict[str, Any]) -> LoaderMetadata: ...
