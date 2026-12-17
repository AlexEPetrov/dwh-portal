"""Read local dbt artifacts without executing the project or querying the DWH."""

import datetime as dt
import hashlib
import json
import re
from collections import Counter
from functools import lru_cache
from graphlib import TopologicalSorter
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter

from domains.catalog.collection.runs import record_run, skipped_run
from domains.catalog.dbt import DbtSnapshot
from domains.catalog.identity import relation_identity
from domains.catalog.models import AssetType, CollectorStatus


class Manifest(BaseModel):
    """A complete published artifact for a single deployment target."""

    model_config = ConfigDict(extra="forbid")
    project: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,64}$")
    environment: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,48}$")
    path: Path


def _project(path: Path) -> str:
    # dbt normally writes metadata first. Avoid parsing the entire artifact twice.
    with path.open(encoding="utf-8") as stream:
        prefix = stream.read(16384)
        match = re.match(r'^\s*\{\s*"metadata"\s*:\s*', prefix)
        if match:
            try:
                metadata, _ = json.JSONDecoder().raw_decode(prefix, match.end())
                return metadata["project_name"]
            except json.JSONDecodeError:
                pass
        stream.seek(0)
        return json.load(stream)["metadata"]["project_name"]


def _discover(root: Path):
    """Use a dedicated publication directory; ignore staging files and symlinks."""
    targets = []
    errors = 0

    if root.is_symlink() or not root.is_dir():
        raise ValueError("invalid manifest directory")
    for path in sorted(root.iterdir()):
        if path.name.startswith(".") or path.suffix.lower() != ".json":
            continue
        try:
            if path.is_symlink() or not path.is_file():
                continue
            targets.append(Manifest(project=_project(path), environment="prod", path=path))
        except (OSError, ValueError, TypeError, KeyError, RecursionError):
            errors += 1
    counts = Counter(t.project for t in targets)
    unique = [t for t in targets if counts[t.project] == 1]
    return unique, errors + len(targets) - len(unique)


def dbt_collectors(store, settings):
    """Share one lazy physical index but isolate each project's collection stage."""

    @lru_cache(maxsize=1)
    def index():
        result = {}
        for asset in store.panorama_assets():
            if asset.source_provider != "postgres" or asset.asset_type not in {
                AssetType.TABLE,
                AssetType.VIEW,
                AssetType.MATERIALIZED_VIEW,
            }:
                continue
            attrs = asset.attributes
            if attrs.get("unresolved"):
                continue
            key = (attrs.get("database"), attrs.get("schema"), asset.name)
            if asset.identity_key == relation_identity(settings.connection_identity, *key)[1]:
                result[key] = asset.id if key not in result else None
        return result

    errors = 0
    try:
        if settings.dbt_root:
            if settings.dbt_manifests:
                raise ValueError("configure directory or explicit targets, not both")
            targets, errors = _discover(Path(settings.dbt_root))
        else:
            targets = TypeAdapter(list[Manifest]).validate_json(settings.dbt_manifests or "[]")
        if len({(t.project, t.environment) for t in targets}) != len(targets):
            raise ValueError("duplicate target")
    except (ValueError, OSError):
        return [DbtCollector(store, None, index, invalid=True)]
    collectors = [DbtCollector(store, t, index) for t in targets]
    if errors:
        collectors.append(DbtCollector(store, None, index, rejected=errors))
    return collectors or [DbtCollector(store, None, index)]


def _parse(target, index):
    with target.path.open(encoding="utf-8") as stream:
        data = json.load(stream)
    if data["metadata"]["project_name"] != target.project:
        raise ValueError("wrong project")
    nodes, sources = data["nodes"], data["sources"]
    if not isinstance(nodes, dict) or not isinstance(sources, dict) or not nodes:
        raise ValueError("incomplete manifest")
    snapshot = DbtSnapshot(target.project, target.environment)
    dependencies = {}
    ephemeral = set()
    missing = 0
    for group in (nodes, sources):
        for uid, node in group.items():
            kind = node["resource_type"]
            if kind not in {"model", "seed", "snapshot", "source"}:
                continue
            if node["unique_id"] != uid or not uid.startswith(kind + "."):
                raise ValueError("invalid identifier")
            materialized = node.get("config", {}).get("materialized")
            if kind in {"model", "snapshot"}:
                refs = node["depends_on"]["nodes"]
                if not isinstance(refs, list) or not all(isinstance(r, str) for r in refs):
                    raise ValueError("invalid dependencies")
                dependencies[uid] = refs
            if kind == "model" and materialized == "ephemeral":
                ephemeral.add(uid)
                continue
            name = node.get("identifier" if kind == "source" else "alias") or node["name"]
            key = (node["database"], node["schema"], name)
            asset = index.get(key) if all(key) else None
            if asset is None:
                missing += 1
                continue
            snapshot.bindings[uid] = (
                asset,
                {
                    "resource_type": kind,
                    "materialized": materialized,
                    "package": node.get("package_name"),
                },
            )

    if any(
        ref not in nodes and ref not in sources for refs in dependencies.values() for ref in refs
    ):
        raise ValueError("incomplete dependency graph")
    # Drop compiled SQL and unrelated sections before expanding ephemeral chains.
    del data, nodes, sources, group
    upstream = {uid: {asset} for uid, (asset, _) in snapshot.bindings.items()}
    for uid in TopologicalSorter(dependencies).static_order():
        parents = {p for ref in dependencies.get(uid, ()) for p in upstream.get(ref, ())}
        if uid in ephemeral:
            upstream[uid] = parents
        elif uid in snapshot.bindings:
            child = snapshot.bindings[uid][0]
            snapshot.edges.update((child, parent) for parent in parents if parent != child)
    if not snapshot.bindings:
        raise ValueError("no physical matches")
    return snapshot, missing


class DbtCollector:
    """Publish only a completely parsed scope, preserving other projects on failure."""

    def __init__(self, store, target, index, invalid=False, rejected=0):
        self.store, self.target, self.index = store, target, index
        self.rejected = rejected
        self.invalid = invalid
        self.name = f"dbt:{target.project}:{target.environment}" if target else "dbt"
        if len(self.name) > 64:
            suffix = hashlib.sha256(self.name.encode()).hexdigest()[:16]
            self.name = f"{self.name[:47]}:{suffix}"

    def collect(self, now=None):
        """Return sanitized stage status; never log artifact contents or paths."""
        started = now or dt.datetime.now(dt.timezone.utc)
        args = dict(name=self.name, started=started)
        if self.rejected:
            return record_run(
                self.store,
                **args,
                status=CollectorStatus.FAILED,
                message="DBT_DISCOVERY_FAILED",
                details={"rejected": self.rejected},
            )
        if not self.target and not self.invalid:
            return skipped_run(
                self.store, **args, reason="NO_MANIFESTS", message="No dbt manifests"
            )
        code = "DBT_CONFIG_INVALID"
        try:
            if self.invalid:
                raise ValueError(code)
            code = "DBT_MANIFEST_INVALID"
            if self.target.path.is_symlink() or not self.target.path.is_file():
                raise ValueError(code)
            snapshot, missing = _parse(self.target, self.index())
            code = "DBT_PUBLICATION_FAILED"
            self.store.replace_dbt_snapshot(snapshot)
        except Exception:
            return record_run(
                self.store,
                **args,
                status=CollectorStatus.FAILED,
                message=code,
                details={"code": code},
            )
        return record_run(
            self.store,
            **args,
            status=CollectorStatus.SUCCESS,
            message="dbt imported",
            details={
                "matched": len(snapshot.bindings),
                "unresolved": missing,
                "edges": len(snapshot.edges),
            },
        )
