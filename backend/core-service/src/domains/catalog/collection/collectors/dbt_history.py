"""Discover and normalize immutable dbt publication bundles without DWH access."""

import datetime as dt
import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID

from domains.catalog.collection.runs import record_run
from domains.catalog.dbt_history import (
    DbtManifestSnapshot,
    DbtNodeResult,
    DbtPublication,
    DbtRunCounts,
    DbtRunHistory,
    DbtTiming,
)
from domains.catalog.models import CollectorStatus

_MAX_METADATA = 64 * 1024


@dataclass(frozen=True)
class Bundle:
    """Validated scope and location of one completed publication."""

    publication: DbtPublication
    path: Path


def _regular(path: Path) -> bool:
    return not path.is_symlink() and path.is_file()


def target_mode(root: Path) -> bool:
    """Recognize only a single project wildcard immediately before target."""
    return root.parts[-2:] == ("*", "target") and not any(
        char in str(root.parent.parent) for char in "*?["
    )


def target_files(root: Path, name: str):
    """Enumerate a single artifact without following directory links."""
    base = root.parent.parent
    if any(p.is_symlink() for p in reversed((base, *base.parents))) or not base.is_dir():
        raise ValueError("Invalid target root")
    for project in sorted(base.iterdir()):
        if project.name.startswith(".") or project.is_symlink() or not project.is_dir():
            continue
        target = project / "target"
        if not target.is_symlink() and target.is_dir() and _regular(target / name):
            yield target / name


def discover_bundles(root: Path) -> tuple[list[Bundle], int]:
    """Read only small publication markers in the exact reserved directory layout."""
    runs = root / "runs"
    if not runs.exists() and not runs.is_symlink():
        return [], 0
    if root.is_symlink() or runs.is_symlink() or not runs.is_dir():
        return [], 1
    bundles, rejected = [], 0
    try:
        for project in sorted(runs.iterdir()):
            if project.name.startswith(".") or project.is_symlink() or not project.is_dir():
                continue
            for environment in sorted(project.iterdir()):
                if (environment.name.startswith(".") or environment.is_symlink()
                        or not environment.is_dir()):
                    continue
                for directory in sorted(environment.iterdir()):
                    if (directory.name.startswith(".") or directory.is_symlink()
                            or not directory.is_dir()):
                        continue
                    try:
                        marker = directory / "run.json"
                        if not _regular(marker) or marker.stat().st_size > _MAX_METADATA:
                            raise ValueError("Invalid publication marker")
                        publication = DbtPublication.model_validate_json(marker.read_bytes())
                        if publication.exit_code is None:
                            raise ValueError("Published commands require an exit code")
                        if (publication.project, publication.environment, str(publication.run_id)) != (
                            project.name, environment.name, directory.name
                        ):
                            raise ValueError("Publication scope mismatch")
                        if any(not _regular(directory / x) for x in publication.artifacts):
                            raise ValueError("Missing artifact")
                        bundles.append(Bundle(publication, directory))
                    except (OSError, ValueError, TypeError):
                        rejected += 1
    except OSError:
        rejected += 1
    # A UUID belongs to exactly one published scope.
    counts = {}
    for bundle in bundles:
        key = bundle.publication.run_id
        counts[key] = counts.get(key, 0) + 1
    valid = [x for x in bundles if counts[x.publication.run_id] == 1]
    return valid, rejected + len(bundles) - len(valid)


def _load(bundle, name):
    if name not in bundle.publication.artifacts:
        return None, None
    path = bundle.path / name
    if not _regular(path):
        raise ValueError("Invalid artifact")
    payload = path.read_bytes()
    return json.loads(payload), hashlib.sha256(payload).hexdigest()


def _parse(bundle: Bundle, now: dt.datetime) -> DbtRunHistory:
    p = bundle.publication
    manifest, digest = _load(bundle, "manifest.json")
    result_name = "run_results.json"
    if p.command == "freshness":
        result_name = "freshness.json" if "freshness.json" in p.artifacts else "sources.json"
    result, _ = _load(bundle, result_name)
    return _normalize(p, manifest, digest, result, now)


def _normalize(p, manifest, digest, result, now):
    if p.exit_code == 0 and not p.artifact_error and (manifest is None or result is None):
        raise ValueError("Successful invocation lacks artifacts")
    if (manifest is None or result is None) and not p.artifact_error:
        # Compatibility with legacy failed invocations carrying partial artifacts.
        p = p.model_copy(update={"artifact_error": "incomplete"})

    metadata = []
    nodes = {}
    if manifest is not None:
        meta = manifest["metadata"]
        if meta["project_name"] != p.project:
            raise ValueError("Wrong manifest project")
        metadata.append(meta)
        nodes = {
            **manifest["nodes"], **manifest["sources"],
            **manifest.get("unit_tests", {}), **manifest.get("functions", {}),
        }
    snapshot = DbtManifestSnapshot.from_nodes(p.project, p.environment, nodes) if manifest is not None else None
    rows = []
    elapsed = None
    if result is not None:
        metadata.append(result["metadata"])
        elapsed = result.get("elapsed_time")
        seen = set()
        for item in result["results"]:
            uid = item["unique_id"]
            if uid in seen:
                raise ValueError("Duplicate result")
            seen.add(uid)
            node = nodes.get(uid, {})
            kind = node.get("resource_type", uid.split(".", 1)[0])
            timing = [
                DbtTiming(name=t["name"], started_at=t.get("started_at"),
                          completed_at=t.get("completed_at"))
                for t in (item.get("timing") or [])
            ]
            execution = next((x for x in timing if x.name == "execute"), None)
            rows.append(DbtNodeResult(
                unique_id=uid, resource_type=kind, status=item["status"],
                execution_time=item.get("execution_time"), failures=item.get("failures"),
                started_at=execution.started_at if execution else None,
                finished_at=execution.completed_at if execution else None,
                max_loaded_at=item.get("max_loaded_at"),
                age_seconds=item.get("max_loaded_at_time_ago_in_s"),
                thread_id=item.get("thread_id"), timing=timing,
            ))
    invocations = {UUID(x["invocation_id"]) for x in metadata if x.get("invocation_id")}
    if len(invocations) > 1 or (len(metadata) > 1 and not all(
        x.get("invocation_id") for x in metadata
    )):
        raise ValueError("Artifacts from different invocations")
    return DbtRunHistory(
        publication=p, invocation_id=next(iter(invocations), None),
        dbt_version=next((x["dbt_version"] for x in metadata if x.get("dbt_version")), None),
        manifest_sha256=digest, graph_hash=snapshot.graph_hash if snapshot else None,
        graph_complete=True if snapshot else None,
        snapshot=snapshot, elapsed_time=elapsed, imported_at=now,
        counts=DbtRunCounts.from_results(rows), results=rows,
    )


_INVALID = (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError, OverflowError)


def _target_run(path, result, key, now):
    finished = dt.datetime.fromisoformat(result["metadata"]["generated_at"])
    elapsed = result["elapsed_time"]
    if not isinstance(result["results"], list) or isinstance(elapsed, bool):
        raise ValueError("Invalid result")
    publication = DbtPublication(
        version=1, run_id=key, project=path.parent.parent.name, environment="prod",
        command=result["args"]["which"], exit_code=None, finished_at=finished,
        started_at=finished - dt.timedelta(seconds=elapsed), artifacts=["run_results.json"],
    )
    manifest_path = path.with_name("manifest.json")
    try:
        if _regular(manifest_path):
            payload = manifest_path.read_bytes()
            linked = publication.model_copy(update={"artifacts": ["manifest.json", "run_results.json"]})
            return _normalize(linked, json.loads(payload), hashlib.sha256(payload).hexdigest(), result, now)
    except _INVALID:
        # Mutable siblings may be from different invocations or still being written.
        pass
    return _normalize(publication, None, None, result, now)


class DbtHistoryCollector:
    """Import new complete bundles independently from current dbt lineage."""

    name = "dbt:history"

    def __init__(self, store, bundles, rejected=0, *, mask=None):
        self.mask = mask
        self.store, self.bundles, self.rejected = store, bundles, rejected

    def collect(self, now=None):
        started = now or dt.datetime.now(dt.timezone.utc)
        try:
            return self._collect(started)
        except Exception:
            # The transactional collection runner rolls back this stage, not unrelated
            # catalog collectors. Never put raw DB exceptions or file paths in status.
            return record_run(
                self.store, name=self.name, started=started,
                status=CollectorStatus.FAILED, message="DBT_HISTORY_IMPORT_FAILED",
                details={"code": "DBT_HISTORY_IMPORT_FAILED"},
            )

    def _collect(self, started):
        rejected, imported, skipped = self.rejected, 0, 0
        existing = self.store.known_dbt_run_ids({b.publication.run_id for b in self.bundles})
        for bundle in self.bundles:
            if bundle.publication.run_id in existing:
                skipped += 1
                continue
            try:
                run = _parse(bundle, started)
            except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
                rejected += 1
                continue
            if self.store.add_dbt_run(run):
                imported += 1
            else:
                skipped += 1
        if self.mask is not None:
            for path in target_files(self.mask, "run_results.json"):
                try:
                    result = json.loads(path.read_bytes())
                    key = UUID(result["metadata"]["invocation_id"])
                    if self.store.has_dbt_invocation(key):
                        skipped += 1
                        continue
                    run = _target_run(path, result, key, started)
                except _INVALID:
                    rejected += 1
                    continue
                if self.store.add_dbt_run(run):
                    imported += 1
                else:
                    skipped += 1
        return record_run(
            self.store, name=self.name, started=started,
            status=CollectorStatus.PARTIAL if rejected else CollectorStatus.SUCCESS,
            message="dbt artifact history imported",
            details={"imported": imported, "skipped": skipped, "rejected": rejected},
        )
