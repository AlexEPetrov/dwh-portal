#!/usr/bin/env python3
"""Pass dbt CLI arguments through unchanged and archive new build/run/test artifacts."""

import datetime as dt
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

ARTIFACTS = ("manifest.json", "run_results.json")
PUBLISH_COMMANDS = {"build", "run", "test"}
SCOPE = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*")


def utc_now():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def option(argv, *names):
    """Inspect only path/scope flags, without parsing or changing the dbt command."""
    found = None
    for i, arg in enumerate(argv):
        if arg == "--":
            break
        for name in names:
            if arg == name and i + 1 < len(argv):
                found = argv[i + 1]
            elif arg.startswith(name + "="):
                found = arg[len(name) + 1:]
            elif name == "-t" and arg.startswith("-t") and not arg.startswith("--") and len(arg) > 2:
                found = arg[2:]
    return found


def read_yaml(path):
    """dbt Core already uses PyYAML; optional for resolving non-templated defaults."""
    try:
        import yaml
        value = yaml.safe_load(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except Exception:
        return {}


def resolve(argv):
    explicit_project = option(argv, "--project-dir") or os.getenv("DBT_PROJECT_DIR")
    project = Path(explicit_project or Path.cwd()).resolve()
    if not explicit_project:
        project = next((p for p in (project, *project.parents)
                        if (p / "dbt_project.yml").is_file()), project)
    config = read_yaml(project / "dbt_project.yml")
    target_flag = (option(argv, "--target-path") or os.getenv("DBT_TARGET_PATH")
                   or config.get("target-path") or "target")
    directory = (project / str(target_flag)).resolve()
    environment = option(argv, "--target", "-t") or os.getenv("DBT_TARGET")
    if not environment:
        profiles = option(argv, "--profiles-dir") or os.getenv("DBT_PROFILES_DIR")
        paths = [Path(profiles) / "profiles.yml"] if profiles else [
            project / "profiles.yml", Path.home() / ".dbt/profiles.yml"
        ]
        profile = option(argv, "--profile") or os.getenv("DBT_PROFILE") or config.get("profile")
        for path in paths:
            if path.is_file():
                environment = (read_yaml(path).get(profile) or {}).get("target")
                break
    return project, directory, config.get("name"), environment


def fingerprint(path):
    try:
        stat = path.stat()
        return stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns
    except OSError:
        return None


def read_fresh(path, before):
    """Reject an unchanged/stale artifact and files replaced while being read."""
    current = fingerprint(path)
    if current is None or current == before or path.is_symlink():
        return None
    payload = path.read_bytes()
    if fingerprint(path) != current:
        raise ValueError("artifact changed during publication")
    data = json.loads(payload)
    if not isinstance(data, dict):
        raise ValueError("artifact is not an object")
    return data, payload


def valid_scope(value, max_length):
    return isinstance(value, str) and len(value) <= max_length and SCOPE.fullmatch(value)


def publish(root, directory, project, environment, before, started, finished, code,
            standard_command):
    artifacts = {}
    artifact_error = None
    for name in ARTIFACTS:
        try:
            item = read_fresh(directory / name, before.get(name))
            if item is not None:
                artifacts[name] = item
        except (OSError, ValueError, TypeError):
            artifact_error = "incomplete"
    manifest = artifacts.get("manifest.json", ({}, b""))[0]
    result = artifacts.get("run_results.json", ({}, b""))[0]
    # Fresh run_results identifies commands with leading global flags. A direct
    # build/run/test also records early failures without new JSON.
    reported_command = (result.get("args") or {}).get("which")
    command = standard_command or reported_command
    if command not in PUBLISH_COMMANDS:
        return False
    if reported_command and reported_command != command:
        artifacts.clear()
        artifact_error = "mismatched"
        manifest, result = {}, {}
    project = manifest.get("metadata", {}).get("project_name") or project
    target_name = result.get("args", {}).get("target") or environment
    if not valid_scope(project, 64):
        raise ValueError("unknown dbt project name")
    # Never silently assign unknown or templated targets to production.
    environment = target_name if valid_scope(target_name, 48) else "unknown"
    if artifact_error == "mismatched":
        artifacts.clear()
    elif len(artifacts) == 2:
        invocations = [x[0].get("metadata", {}).get("invocation_id") for x in artifacts.values()]
        if not all(invocations) or len(set(invocations)) != 1:
            artifacts.clear()
            artifact_error = "mismatched"
    elif artifacts:
        # A solitary manifest/result cannot establish a complete matching invocation.
        artifacts.clear()
        artifact_error = "incomplete"
    else:
        artifact_error = "incomplete"
    git_commit = os.getenv("DBT_PROJECT_GIT_COMMIT")
    if git_commit and not re.fullmatch(r"[a-fA-F0-9]{7,64}", git_commit):
        git_commit = None
    run_id = str(uuid.uuid4())
    parent = root / "runs" / project / environment
    parent.mkdir(mode=0o750, parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=".staging-", dir=parent))
    try:
        for name, (_, data) in artifacts.items():
            path = stage / name
            path.write_bytes(data)
            path.chmod(0o640)
        marker = stage / "run.json"
        marker.write_text(json.dumps({
            "version": 1, "run_id": run_id, "project": project, "environment": environment,
            "command": command, "started_at": started, "finished_at": finished,
            "exit_code": code, "git_commit": git_commit, "artifacts": sorted(artifacts),
            "artifact_error": artifact_error,
        }, indent=2), encoding="utf-8")
        marker.chmod(0o640)
        stage.chmod(0o750)
        stage.rename(parent / run_id)
    except Exception:
        shutil.rmtree(stage, ignore_errors=True)
        raise
    print(f"dbt artifact bundle published: {run_id}", file=sys.stderr)
    return True


def main(argv=None):
    """The only exit status returned is dbt's; telemetry errors are separate warnings."""
    args = list(sys.argv[1:] if argv is None else argv)
    root = os.getenv("DBT_ARTIFACT_ROOT")
    context = None
    standard_command = args[0] if args and args[0] in PUBLISH_COMMANDS else None
    if root and args and (standard_command or args[0].startswith("-")):
        try:
            _, directory, project, environment = resolve(args)
            before = {name: fingerprint(directory / name) for name in ARTIFACTS}
            context = (directory, project, environment, before)
        except Exception:
            print("dbt artifact warning: could not resolve output paths", file=sys.stderr)
    started = utc_now()
    try:
        result = subprocess.run([os.getenv("DBT_EXECUTABLE", "dbt"), *args], check=False)
        code = result.returncode if result.returncode >= 0 else 128 - result.returncode
    except FileNotFoundError:
        code = 127
    if context is not None:
        try:
            publish(Path(root).resolve(), *context, started, utc_now(), code,
                    standard_command)
        except Exception:
            # Never retry an already successful DWH build because the artifact mount failed.
            print("dbt artifact warning: publication failed (dbt exit code preserved)", file=sys.stderr)
    return code


if __name__ == "__main__":
    sys.exit(main())
