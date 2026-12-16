from __future__ import annotations

import ast
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from domains.catalog.analysis.models import LoaderAnalysis
from domains.catalog.analysis.python import limits
from domains.catalog.analysis.python.values import (
    UNKNOWN,
    _Symbol,
    _Bound,
    _Module,
    _Limit,
    _LocalFunction,
)
from domains.catalog.analysis.python.modules import PythonModuleRoots
from domains.catalog.analysis.python.source_graph import SourceGraph
from domains.catalog.analysis.python.inheritance import Inheritance
from domains.catalog.analysis.python.expressions import Expressions
from domains.catalog.analysis.python.receivers import Receivers
from domains.catalog.analysis.python.interpreter import Interpreter


class PythonLoaderAnalyzer(SourceGraph, Inheritance, Expressions, Receivers, Interpreter):
    """One bounded source-only interpreter for registry loaders and orchestrated Python tasks."""

    def __init__(self, root: Path | Iterable[Path] | PythonModuleRoots):
        self.sources = root if isinstance(root, PythonModuleRoots) else PythonModuleRoots(root)
        self.result = LoaderAnalysis()
        self.modules: dict[Path, _Module | None] = {}
        self.resolving: set[tuple] = set()
        self.stack: list[_Symbol] = []
        self.steps = 0
        self.calls = 0
        self.iterations = 0
        self.pure = 0
        self.cutoffs: dict[Path, int] = {}
        self.mro_cache: dict[_Symbol, list] = {}
        self.generated_configs: dict[_Symbol, Any] = {}
        self.invalidated_members: set[tuple[_Symbol, str]] = set()
        self.invalidated_globals: set[tuple[Path, str]] = set()
        # An update of a nested payload does not change the enclosing map's keys.
        # Keep only provable structure; never resurrect a mutated payload value.
        self.invalidated_descendants: dict[tuple, set[tuple]] = {}
        self.mutable_origins: dict[int, tuple[Any, set[tuple]]] = {}

    def analyze(self, entry: Path, entry_point: str | None = None) -> LoaderAnalysis:
        """Analyze selected code without importing or executing source modules."""
        try:
            module = self._module(entry)
            if module is None:
                return self.result
            selected: Any = UNKNOWN
            if entry_point:
                selected = _Symbol(entry.resolve())
                for part in entry_point.split("."):
                    selected = self._attr(selected, part)
            else:
                classes = [
                    _Symbol(entry.resolve(), name, definition=node.lineno)
                    for name, node in module.symbols.items()
                    if isinstance(node, ast.ClassDef)
                    and isinstance(
                        self._attr(_Symbol(entry.resolve(), name, definition=node.lineno), "load_file"), (_Symbol, _Bound)
                    )
                ]
                candidates = classes or [
                    _Symbol(entry.resolve(), name, definition=node.lineno)
                    for name, node in module.symbols.items()
                    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
                ]
                if len(candidates) == 1:
                    selected = candidates[0]
                else:
                    self._diagnostic("ENTRY_POINT_AMBIGUOUS", entry)
                    return self.result
            if isinstance(selected, _Symbol) and isinstance(self._node(selected), ast.ClassDef):
                selected = self._entry_method(selected)
            if not isinstance(selected, (_Symbol, _Bound)) or not isinstance(
                self._node(selected.function if isinstance(selected, _Bound) else selected),
                (ast.FunctionDef, ast.AsyncFunctionDef),
            ):
                self._diagnostic("ENTRY_POINT_MISSING", entry)
                return self.result
            self._invoke(selected, [], {}, entry=True)
        except (_Limit, RecursionError):
            self._diagnostic("ANALYSIS_LIMIT", entry)
        self.result.source_files = sorted(
            self.sources.label(path) for path, module in self.modules.items() if module is not None
        )
        return self.result

    def _tick(self):
        self.steps += 1
        if self.steps > limits.MAX_STEPS:
            raise _Limit()

    def _diagnostic(self, code, path, node=None):
        payload = {
            "code": code,
            "message": code.replace("_", " ").lower(),
            "file": self.sources.label(path),
            "line": getattr(node, "lineno", 1),
        }
        if payload not in self.result.diagnostics:
            self.result.diagnostics.append(payload)

    def _declare_function(self, node, env, path):
        if node.decorator_list:
            self._diagnostic("DECORATOR_UNSUPPORTED", path, node)
            return UNKNOWN
        return _LocalFunction(path, node, env, dict(env))

    def _call_extension(self, function, args, kwargs, path, node):
        return False, UNKNOWN

    def finish(self):
        self.result.source_files = sorted(
            self.sources.label(path) for path, module in self.modules.items() if module is not None
        )
        return self.result
