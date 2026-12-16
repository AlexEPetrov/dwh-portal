"""Shared confined Python source-reading policy."""
from __future__ import annotations
import ast
import warnings

MAX_FILE_BYTES = 1_000_000
SKIP_DIRS = frozenset({".git", ".venv", "venv", "__pycache__", "node_modules", ".mypy_cache"})


def parse_source(text: str, filename: str) -> ast.Module:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", SyntaxWarning)
        return ast.parse(text, filename=filename)
