"""Source-analysis facts, independent of the portal store and collectors."""
from __future__ import annotations
from dataclasses import dataclass, field


@dataclass(frozen=True)
class TableRef:
    schema: str | None
    name: str
    source_path: str | None = None


@dataclass(frozen=True)
class StoragePathRef:
    path: str
    source_path: str


@dataclass
class LoaderAnalysis:
    """Confirmed write identities, evidence and non-fatal diagnostics."""
    refs: list[TableRef] = field(default_factory=list)
    evidence: list[dict] = field(default_factory=list)
    diagnostics: list[dict] = field(default_factory=list)
    source_files: list[str] = field(default_factory=list)
