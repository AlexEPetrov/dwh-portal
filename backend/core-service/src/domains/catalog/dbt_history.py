"""Immutable dbt invocation history and compact, content-addressed declared graph."""

import datetime as dt
import hashlib
import json
from typing import Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

ArtifactName = Literal["manifest.json", "run_results.json", "sources.json", "freshness.json"]
Command = Literal["build", "run", "test", "freshness"]


class DbtPublication(BaseModel):
    """Completed invocation marker published by the external launcher."""

    model_config = ConfigDict(extra="forbid")
    version: Literal[1]
    run_id: UUID
    project: str = Field(pattern=r"^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$")
    environment: str = Field(pattern=r"^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,47}$")
    command: Command
    started_at: AwareDatetime
    finished_at: AwareDatetime
    exit_code: int | None = Field(ge=0)
    git_commit: str | None = Field(default=None, pattern=r"^[a-fA-F0-9]{7,64}$")
    artifacts: list[ArtifactName]
    artifact_error: Literal["incomplete", "mismatched"] | None = None

    @model_validator(mode="after")
    def consistent(self):
        if self.finished_at < self.started_at or len(set(self.artifacts)) != len(self.artifacts):
            raise ValueError("Invalid publication")
        if self.artifact_error == "mismatched" and self.artifacts:
            raise ValueError("Mismatched publication must not claim artifacts")
        return self

    @property
    def lineage_candidate(self) -> bool:
        """Only a complete successful production model invocation updates declared lineage."""
        return (
            self.environment == "prod"
            and self.command in {"build", "run"}
            and self.exit_code == 0
            and self.artifact_error is None
            and {"manifest.json", "run_results.json"}.issubset(self.artifacts)
        )


class DbtResourceDefinition(BaseModel):
    """Sanitized definition used only for graph/physical-relation reconstruction."""

    resource_type: str = Field(max_length=32)
    materialization: str | None = None
    relation: dict[str, str] = Field(default_factory=dict)
    depends_on: list[str] = Field(default_factory=list)


class DbtManifestSnapshot(BaseModel):
    """Once-per-distinct graph projection, not a copy or version of source code."""

    project: str
    environment: str
    nodes: dict[str, DbtResourceDefinition]
    graph_hash: str = Field(pattern=r"^[0-9a-f]{64}$")

    @classmethod
    def from_nodes(cls, project, environment, nodes):
        normalized = {}
        for uid, node in nodes.items():
            kind = node.get("resource_type", uid.split(".", 1)[0])
            name = node.get("identifier" if kind == "source" else "alias") or node.get("name")
            relation = {
                k: v
                for k, v in (
                    ("database", node.get("database")),
                    ("schema", node.get("schema")),
                    ("name", name),
                )
                if isinstance(v, str)
            }
            normalized[uid] = DbtResourceDefinition(
                resource_type=kind,
                materialization=(node.get("config") or {}).get("materialized"),
                relation=relation,
                depends_on=sorted(set((node.get("depends_on") or {}).get("nodes") or [])),
            )
        # Version the projection format itself; invocation metadata, Git commit and
        # compiled SQL deliberately do not participate in graph identity.
        payload = {
            "version": 1,
            "project": project,
            "environment": environment,
            "nodes": {uid: node.model_dump(mode="json") for uid, node in normalized.items()},
        }
        digest = hashlib.sha256(
            json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()
        return cls(project=project, environment=environment, nodes=normalized, graph_hash=digest)


class DbtTiming(BaseModel):
    """dbt-reported timing for one phase (compile or execute)."""

    name: str = Field(max_length=32)
    started_at: AwareDatetime | None = None
    completed_at: AwareDatetime | None = None


class DbtNodeResult(BaseModel):
    """Per-resource telemetry; the compact graph is stored independently."""

    unique_id: str = Field(min_length=1, max_length=1024)
    resource_type: str = Field(max_length=32)
    status: str = Field(min_length=1, max_length=32)
    execution_time: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    failures: int | None = Field(default=None, ge=0)
    started_at: AwareDatetime | None = None
    finished_at: AwareDatetime | None = None
    max_loaded_at: AwareDatetime | None = None
    age_seconds: float | None = Field(default=None, allow_inf_nan=False)
    thread_id: str | None = Field(default=None, max_length=128)
    timing: list[DbtTiming] = Field(default_factory=list)


class DbtRunCounts(BaseModel):
    """Exact run-level counts; telemetry gaps are not treated as zero failures."""

    results: int = 0
    models: int = 0
    model_errors: int = 0
    tests: int = 0
    test_passed: int = 0
    test_failed: int = 0
    test_warned: int = 0
    test_errors: int = 0
    skipped: int = 0

    @classmethod
    def from_results(cls, rows):
        models = [r for r in rows if r.resource_type == "model"]
        tests = [r for r in rows if r.resource_type in {"test", "unit_test"}]
        return cls(
            results=len(rows),
            models=len(models),
            model_errors=sum(r.status in {"error", "fail"} for r in models),
            tests=len(tests),
            test_passed=sum(r.status in {"pass", "success"} for r in tests),
            test_failed=sum(r.status == "fail" for r in tests),
            test_warned=sum(r.status == "warn" for r in tests),
            test_errors=sum(r.status == "error" for r in tests),
            skipped=sum(r.status == "skipped" for r in rows),
        )


class DbtRunHistory(BaseModel):
    """Header, optional graph and normalized telemetry of one invocation."""

    publication: DbtPublication
    invocation_id: UUID | None = None
    dbt_version: str | None = Field(default=None, max_length=64)
    manifest_sha256: str | None = None
    graph_hash: str | None = None
    graph_complete: bool | None = None  # False: legacy executed-resource projection; None: absent.
    snapshot: DbtManifestSnapshot | None = None
    elapsed_time: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    imported_at: dt.datetime
    counts: DbtRunCounts = Field(default_factory=DbtRunCounts)
    results: list[DbtNodeResult] = Field(default_factory=list)


class DbtRunSummary(BaseModel):
    """Bounded header for monitoring lists; excludes graph and individual results."""

    publication: DbtPublication
    invocation_id: UUID | None = None
    dbt_version: str | None = None
    graph_hash: str | None = None
    graph_complete: bool | None = None  # False: legacy executed-resource projection; None: absent.
    elapsed_time: float | None = None
    imported_at: dt.datetime
    counts: DbtRunCounts

    @classmethod
    def from_run(cls, run: DbtRunHistory):
        return cls.model_validate(run.model_dump(include=set(cls.model_fields)))


class DbtScopeSummary(BaseModel):
    project: str
    environment: str
    latest: DbtRunSummary
    runs: int = 0
    successful_runs: int = 0
    unknown_runs: int = 0
    incomplete_runs: int = 0
    model_errors: int = 0
    test_failed: int = 0
    test_errors: int = 0
    test_warned: int = 0


class DbtRunPage(BaseModel):
    items: list[DbtRunSummary]
    total: int
    offset: int
    limit: int


class DbtRunDetail(BaseModel):
    run: DbtRunSummary
    results: list[DbtNodeResult]
    resources: dict[str, DbtResourceDefinition]
    total: int
    offset: int
    limit: int


class DbtModelPerformance(BaseModel):
    unique_id: str
    executions: int
    mean_seconds: float
    p95_seconds: float
    max_seconds: float
    latest_seconds: float
    latest_at: AwareDatetime
