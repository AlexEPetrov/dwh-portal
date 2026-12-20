"""Compact project snapshot; no raw manifest, SQL or host paths in storage."""

from dataclasses import dataclass, field
from uuid import NAMESPACE_URL, UUID, uuid5

from domains.catalog.models import Asset, AssetType, Relationship, RelationshipType


@dataclass
class DbtSnapshot:
    """All physical bindings and declared dependencies of one project target."""

    project: str
    environment: str
    bindings: dict[str, tuple[UUID, dict]] = field(default_factory=dict)
    edges: set[tuple[UUID, UUID]] = field(default_factory=set)
    catalog: list[Asset] = field(default_factory=list)
    links: list[Relationship] = field(default_factory=list)

    def build_catalog(self, models, dependencies, now):
        """Project logical models independently of their physical materializations."""
        scope = {"project": self.project, "environment": self.environment}
        prefix = f"dbt:{self.project}:{self.environment}"

        def asset(kind, name, key, **attrs):
            item = Asset(
                id=uuid5(NAMESPACE_URL, key),
                asset_type=kind,
                name=name[:256],
                qualified_name=key[:512],
                identity_key=str(uuid5(NAMESPACE_URL, key)),
                source_provider="dbt",
                first_seen_at=now,
                last_seen_at=now,
                attributes={**scope, **attrs},
            )
            self.catalog.append(item)
            return item.id

        def link(src, dst, kind):
            self.links.append(
                Relationship(
                    id=uuid5(NAMESPACE_URL, f"dbt:{src}:{kind}:{dst}"),
                    from_asset_id=src,
                    to_asset_id=dst,
                    relationship_type=kind,
                    source_provider="dbt_catalog",
                    attributes=scope,
                )
            )

        project_id = asset(AssetType.DBT_PROJECT, self.project, prefix)
        ids = {}
        for uid, (name, materialized) in models.items():
            ids[uid] = asset(
                AssetType.DBT_MODEL,
                name,
                f"{prefix}:{uid}",
                unique_id=uid,
                project_id=str(project_id),
                materialized=materialized,
            )
            link(project_id, ids[uid], RelationshipType.CONTAINS)
            if uid in self.bindings:
                self.catalog[-1].attributes["output_id"] = str(self.bindings[uid][0])
                link(ids[uid], self.bindings[uid][0], RelationshipType.WRITES_TO)
        for uid, model_id in ids.items():
            # A resolved input is read through its physical object. Local and
            # ephemeral inputs still participate as logical models.
            parents = {
                self.bindings[ref][0] if ref in self.bindings else ids.get(ref)
                for ref in dependencies[uid]
            }
            for parent in parents - {None}:
                link(model_id, parent, RelationshipType.READS_FROM)

    @property
    def scope(self) -> tuple[str, str]:
        return self.project, self.environment
