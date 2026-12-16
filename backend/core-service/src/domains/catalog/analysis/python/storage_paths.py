"""Shared, conservative storage-path candidates from a confined source closure.

A path literal is a discovery candidate, not evidence of a SQL write. Preserve
its source provenance and never import or execute the source modules.
"""
from __future__ import annotations
import ast
import re
from pathlib import Path

from domains.catalog.analysis.models import StoragePathRef
from domains.catalog.analysis.python import limits
from domains.catalog.analysis.python.values import _Limit, _Symbol

_HTTP_URL = re.compile(r"(?i)^https?://")
_SQL_START = re.compile(r"(?i)^\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|MERGE|COPY|ALTER)\b")
_STORAGE_URI = re.compile(r"(?i)^(?:s3|gs|abfss|wasbs|file|hdfs)://")
_WIN_PATH = re.compile(r"^[A-Za-z]:[\\/]")
_WEB_PREFIXES = ("/content/", "/static/", "/assets/", "/img/", "/images/", "/css/", "/js/", "/media/", "/fonts/", "/public/", "/dist/", "/build/", "/favicon", "/scripts/", "/styles/", "/vendor/")
_WEB_EXT = {".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp", ".css", ".js", ".mjs", ".woff", ".woff2", ".ttf", ".eot", ".map", ".html", ".htm"}
_DATA_EXT = {".csv", ".parquet", ".json", ".jsonl", ".ndjson", ".xml", ".xlsx", ".xls", ".zip", ".gz", ".tsv", ".txt", ".orc", ".avro", ".pkl", ".feather"}
_POSIX_ROOTS = ("/data/", "/mnt/", "/opt/", "/var/", "/tmp/", "/home/", "/app/", "/srv/", "/warehouse/", "/datalake/")
_DATA_HINTS = ("landing", "airflow_files", "warehouse", "datalake", "/raw/", "/staging/", "/bronze/", "/silver/", "/extract", "/inbox", "/outbox")


def _looks_like_storage_path(text: str) -> bool:
    value = text.strip()
    if not 4 <= len(value) <= 512 or _HTTP_URL.match(value) or _SQL_START.match(value):
        return False
    if "\n" in value or "?" in value or "#" in value:
        return False
    lowered = value.lower().replace("\\", "/")
    if any(lowered.startswith(prefix.rstrip("/")) for prefix in _WEB_PREFIXES):
        return False
    ext = Path(value).suffix.lower()
    if _STORAGE_URI.match(value):
        return True
    if _WIN_PATH.match(value) or value.startswith("\\\\"):
        return any(hint in lowered for hint in _DATA_HINTS) or ext in _DATA_EXT
    if not value.startswith("/") or ext in _WEB_EXT:
        return False
    return (any(lowered.startswith(root) for root in _POSIX_ROOTS)
            or any(hint in lowered for hint in _DATA_HINTS)
            or ext in _DATA_EXT and value.count("/") >= 2)


def storage_paths(analyzer, entry: Path) -> list[StoragePathRef]:
    """Use the same module graph and bounds as the symbolic interpreter."""
    queue = list(dict.fromkeys([entry.resolve(), *analyzer.modules]))
    seen = set()
    found = {}
    while queue and len(seen) < limits.MAX_MODULES:
        path = queue.pop(0)
        if path in seen:
            continue
        seen.add(path)
        try:
            module = analyzer._module(path)
        except (_Limit, RecursionError):
            analyzer._diagnostic('ANALYSIS_LIMIT', entry)
            break
        if module is None:
            continue
        queue.extend(sorted(module.dependencies - seen))
        queue.extend(v.path for v in module.imports.values()
                     if isinstance(v, _Symbol) and v.path not in seen)
        for statement in analyzer._module_statements(module.tree.body):
            for node in ast.walk(statement):
                if isinstance(node, ast.Constant) and isinstance(node.value, str) and _looks_like_storage_path(node.value):
                    value = node.value.strip()
                    found.setdefault(value.lower(), StoragePathRef(value, str(path)))
    if any(path not in seen for path in queue):
        analyzer._diagnostic('ANALYSIS_LIMIT', entry)
    analyzer.finish()
    return list(found.values())
