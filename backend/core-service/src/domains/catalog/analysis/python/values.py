"""Abstract Python values. Never instantiate actual loader objects."""
from __future__ import annotations

import ast
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

UNKNOWN = object()
_BLOCKED_IMPORT = object()
_OPAQUE = object()
_BREAK = object()
_CONTINUE = object()
_UNKNOWN_TEXT = "__PORTAL_UNKNOWN_VALUE__"
_MISSING = object()


@dataclass(frozen=True)
class _Symbol:
    path: Path
    name: str = ""
    owner: str = ""
    absolute: str = ""
    definition: int = 0


@dataclass(frozen=True)
class _Imported(_Symbol):
    """A from-import, resolved as a package attribute before submodule fallback."""


@dataclass(frozen=True)
class _Bound:
    function: _Symbol
    receiver: Any


@dataclass(frozen=True)
class _External:
    name: str


@dataclass(frozen=True)
class _Namespace:
    name: str
    source: Path


@dataclass(frozen=True)
class _Super:
    owner: _Symbol
    receiver: Any


@dataclass(frozen=True)
class _Dml:
    model: Any


@dataclass(frozen=True)
class _OrmTable:
    model: _Symbol


@dataclass(frozen=True)
class _Constraint:
    pass


@dataclass(frozen=True)
class _Metadata:
    schema: Any


@dataclass(frozen=True)
class _Table:
    schema: Any
    name: Any


@dataclass(frozen=True)
class _Base:
    metadata: _Metadata


@dataclass(frozen=True)
class _Receiver:
    kind: str


@dataclass(frozen=True)
class _SqlText:
    text: str


@dataclass(frozen=True)
class _ReadStatement:
    pass


@dataclass(frozen=True)
class _OrmQuery:
    model: Any


@dataclass(frozen=True)
class _SqlFragment:
    text: str


@dataclass
class _Instance:
    model: _Symbol
    attrs: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class _EnumMember:
    name: str
    value: Any


@dataclass(frozen=True)
class _Field:
    default: Any = _MISSING
    factory: Any = _MISSING
    init: Any = True
    kw_only: Any = _MISSING


@dataclass(frozen=True)
class _Method:
    receiver: Any
    name: str


@dataclass
class _Module:
    tree: ast.Module
    symbols: dict[str, ast.AST] = field(default_factory=dict)
    imports: dict[str, Any] = field(default_factory=dict)
    dependencies: set[Path] = field(default_factory=set)
    bindings: dict[str, list[tuple[int, Any]]] = field(default_factory=dict)



class _Limit(Exception):
    pass


class AmbiguousModule(Exception):
    """Multiple confined source files claim the same absolute module name."""

@dataclass(eq=False)
class _LocalFunction:
    path: Path
    node: ast.FunctionDef | ast.AsyncFunctionDef
    closure: dict[str, Any]
    definition_env: dict[str, Any]
