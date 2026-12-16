"""Observe resolved calls in the bounded Python interpreter, without executing them."""
from __future__ import annotations

import ast

from domains.catalog.analysis.python.io_evidence import IoTrace, IoValue, UNHANDLED
from domains.catalog.analysis.python.values import UNKNOWN, _Method, _Receiver


class IoEvidenceMixin:
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.io_trace = IoTrace()

    def _observe_io(self, path, node, **kwargs):
        return self.io_trace.observe(
            active=not self.pure, file=self.sources.label(path),
            line=getattr(node, "lineno", 1),
            unknown=lambda: self._diagnostic("IO_TARGET_UNKNOWN", path, node),
            **kwargs,
        )

    def _attr(self, value, name, seen=None):
        if isinstance(value, IoValue):
            return _Method(value, name)
        return super()._attr(value, name, seen)

    def _external_call(self, function, args, kwargs, path, node):
        result = self._observe_io(path, node, name=function.name, args=args, kwargs=kwargs)
        if result is not UNHANDLED:
            return UNKNOWN if result is None else result
        return super()._external_call(function, args, kwargs, path, node)

    def _method_call(self, owner, name, args, kwargs, path, node):
        result = self._observe_io(path, node, owner=owner, method=name,
                                  dataframe=isinstance(owner, _Receiver) and owner.kind == "dataframe",
                                  args=args, kwargs=kwargs)
        if result is not UNHANDLED:
            return UNKNOWN if result is None else result
        return super()._method_call(owner, name, args, kwargs, path, node)

    def _call(self, node, env, path):
        # The interpreter does not model builtin open(). Only intercept a real,
        # unshadowed builtin; a local function named open is ordinary Python.
        if (isinstance(node.func, ast.Name) and node.func.id == "open"
                and "open" not in env and "open" not in self._module(path).bindings
                and not any(isinstance(arg, ast.Starred) for arg in node.args)
                and all(kw.arg is not None for kw in node.keywords)
                and len({kw.arg for kw in node.keywords}) == len(node.keywords)):
            args = [self._expr(arg, env, path) for arg in node.args]
            kwargs = {kw.arg: self._expr(kw.value, env, path) for kw in node.keywords}
            result = self._observe_io(path, node, name="open", args=args, kwargs=kwargs)
            return UNKNOWN if result is None or result is UNHANDLED else result
        return super()._call(node, env, path)

    @staticmethod
    def _io_context_value(value):
        # File and HTTP client context managers return the same handle.
        return value if isinstance(value, IoValue) and value.kind in {"file", "http"} else UNKNOWN
