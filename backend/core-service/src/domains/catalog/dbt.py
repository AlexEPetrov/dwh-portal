"""Compact project snapshot; no raw manifest, SQL or host paths in storage."""

from dataclasses import dataclass, field
from uuid import UUID


@dataclass
class DbtSnapshot:
    """All physical bindings and declared dependencies of one project target."""

    project: str
    environment: str
    bindings: dict[str, tuple[UUID, dict]] = field(default_factory=dict)
    edges: set[tuple[UUID, UUID]] = field(default_factory=set)

    @property
    def scope(self) -> tuple[str, str]:
        return self.project, self.environment
