"""Discover executable Airflow task entry points in the common Python engine.

We statically interpret graph construction, not the Airflow runtime. SQL text
in an unused function or variable is not evidence of a task write. Task return
values are runtime values (XCom), not statically known table identities.
"""
from __future__ import annotations
import ast
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from domains.catalog.analysis.models import LoaderAnalysis
from domains.catalog.analysis.python.engine_io import IoEvidenceMixin
from domains.catalog.analysis.python.analyzer import PythonLoaderAnalyzer
from domains.catalog.analysis.python.modules import PythonModuleRoots
from domains.catalog.analysis.python.values import (
    UNKNOWN, _Bound, _External, _Limit, _LocalFunction, _Method, _Symbol,
)
from domains.catalog.analysis.python import limits


class AirflowRoots(PythonModuleRoots):
    """A configured dags directory may be imported as the package `dags`."""
    def resolve(self, spec, from_file=None, level=0):
        found = super().resolve(spec, from_file, level)
        if found is not None or level or not spec.startswith('dags.'):
            return found
        if any((root / 'dags').exists() for root in self.roots):
            return None
        return super().resolve(spec[5:], from_file, level)

    def namespace(self, spec):
        if super().namespace(spec):
            return True
        if any((root / 'dags').exists() for root in self.roots):
            return False
        return spec == 'dags' or (spec.startswith('dags.') and super().namespace(spec[5:]))


@dataclass(eq=False)
class _TaskFactory:
    callback: Any
    args: tuple = ()
    kwargs: dict = field(default_factory=dict)


@dataclass(eq=False)
class _DagFactory:
    callback: Any


@dataclass(eq=False)
class _TaskHandle:
    """An opaque dependency handle, never a known data value."""


def _airflow_name(value):
    if not isinstance(value, _External) or not value.name.startswith('airflow.'):
        return None
    return value.name.rsplit('.', 1)[-1]


class AirflowAnalyzer(IoEvidenceMixin, PythonLoaderAnalyzer):
    """Airflow-specific entry discovery; all DB semantics live in the base engine."""
    def __init__(self, roots: Path | PythonModuleRoots):
        super().__init__(roots if isinstance(roots, PythonModuleRoots) else AirflowRoots(roots))
        self.task_count = 0
        self._task_depth = 0

    def analyze_dag(self, entry: Path) -> LoaderAnalysis:
        entry = entry.resolve()
        try:
            module = self._module(entry)
            if module is None:
                return self.finish()
            # Graph construction must not itself emit task writes. A recognized
            # task invocation or operator callback explicitly enables evidence.
            self.pure += 1
            try:
                self._block(list(self._module_statements(module.tree.body)), {}, entry)
            finally:
                self.pure -= 1
            if not self.task_count:
                self._diagnostic('DAG_TASK_ENTRY_UNKNOWN', entry)
        except (_Limit, RecursionError):
            self._diagnostic('ANALYSIS_LIMIT', entry)
        return self.finish()

    def _decorator_kind(self, decorators, env, path):
        kinds = []
        for decorator in decorators:
            expr = decorator.func if isinstance(decorator, ast.Call) else decorator
            value = self._expr(expr, env, path)
            name = _airflow_name(value)
            if name == 'dag':
                kinds.append('dag')
            elif name == 'task' or (isinstance(value, _External) and '.task.' in value.name and value.name.startswith('airflow.') and name in {'branch', 'virtualenv', 'external_python', 'short_circuit'}):
                kinds.append('task')
            else:
                return None
        return kinds[0] if len(kinds) == 1 else None

    def _declare_function(self, node, env, path):
        if not node.decorator_list:
            return super()._declare_function(node, env, path)
        kind = self._decorator_kind(node.decorator_list, env, path)
        callback = _LocalFunction(path, node, env, dict(env))
        if kind == 'task':
            return _TaskFactory(callback)
        if kind == 'dag':
            return _DagFactory(callback)
        self._diagnostic('DECORATOR_UNSUPPORTED', path, node)
        return UNKNOWN

    def _factory(self, value):
        # Imported TaskFlow definitions are source-visible symbols too.
        if isinstance(value, _Symbol):
            node = self._node(value)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.decorator_list:
                kind = self._decorator_kind(node.decorator_list, {}, value.path)
                if kind == 'task':
                    return _TaskFactory(value)
                if kind == 'dag':
                    return _DagFactory(value)
        return value

    def _attr(self, value, name, seen=None):
        value = self._factory(value) if isinstance(value, _Symbol) and value.name else value
        if isinstance(value, _TaskFactory) and name in {'override', 'partial', 'expand', 'expand_kwargs'}:
            return _Method(value, name)
        return super()._attr(value, name, seen)

    def _run_task(self, callback, args, kwargs, path, node, *, context=False):
        if not isinstance(callback, (_LocalFunction, _Symbol, _Bound)):
            self._diagnostic('DAG_TASK_ENTRY_UNKNOWN', path, node)
            return _TaskHandle()
        self.task_count += 1
        pure = self.pure
        self.pure = 0
        self._task_depth += 1
        try:
            self._invoke(callback, list(args), kwargs, entry=context)
        finally:
            self._task_depth -= 1
            self.pure = pure
        return _TaskHandle()

    def _call_extension(self, function, args, kwargs, path, node):
        if self._task_depth:
            # Ordinary task code obeys the same Python semantics as a loader.
            return False, UNKNOWN
        function = self._factory(function)
        if isinstance(function, _DagFactory):
            self._invoke(function.callback, args, kwargs)
            return True, UNKNOWN
        if isinstance(function, _TaskFactory):
            if function.kwargs.keys() & kwargs.keys():
                self._diagnostic('CALL_ARGUMENTS_UNKNOWN', path, node)
                return True, _TaskHandle()
            return True, self._run_task(function.callback, (*function.args, *args), {**function.kwargs, **kwargs}, path, node)
        if isinstance(function, _Method) and isinstance(function.receiver, _TaskFactory):
            factory = function.receiver
            if function.name == 'override':
                return True, factory
            if function.name == 'partial' and not args and not factory.kwargs.keys() & kwargs.keys():
                return True, _TaskFactory(factory.callback, factory.args, {**factory.kwargs, **kwargs})
            # Bounded mapping: evaluate actual finite combinations only. Dynamic
            # mapping does not justify guessing table identifiers.
            if function.name == 'expand' and not args and not factory.kwargs.keys() & kwargs.keys():
                if kwargs and all(isinstance(value, tuple) for value in kwargs.values()):
                    from itertools import product
                    combinations = 1
                    for value in kwargs.values():
                        combinations *= len(value)
                    if combinations > limits.MAX_ITEMS:
                        self._diagnostic('ANALYSIS_LIMIT', path, node)
                        return True, _TaskHandle()
                    for row in product(*kwargs.values()):
                        self._run_task(factory.callback, factory.args, {**factory.kwargs, **dict(zip(kwargs, row))}, path, node)
                    return True, _TaskHandle()
                self._diagnostic('DYNAMIC_TASK_MAPPING', path, node)
                return True, self._run_task(factory.callback, factory.args, {**factory.kwargs, **dict.fromkeys(kwargs, UNKNOWN)}, path, node)
            if function.name == 'expand_kwargs' and len(args) == 1 and isinstance(args[0], tuple) and not kwargs:
                for row in args[0]:
                    if not isinstance(row, dict) or not all(isinstance(key, str) for key in row) or factory.kwargs.keys() & row.keys():
                        self._diagnostic('DYNAMIC_TASK_MAPPING', path, node)
                        return True, _TaskHandle()
                    self._run_task(factory.callback, factory.args, {**factory.kwargs, **row}, path, node)
                return True, _TaskHandle()
            self._diagnostic('DAG_TASK_ENTRY_UNKNOWN', path, node)
            return True, _TaskHandle()
        name = _airflow_name(function)
        if name in {'PythonOperator', 'BranchPythonOperator', 'ShortCircuitOperator', 'PythonVirtualenvOperator', 'ExternalPythonOperator'}:
            callback = kwargs.get('python_callable', UNKNOWN)
            positional = kwargs.get('op_args', ())
            named = kwargs.get('op_kwargs', {})
            if isinstance(positional, tuple) and isinstance(named, dict) and all(isinstance(key, str) for key in named):
                return True, self._run_task(callback, positional, named, path, node, context=True)
            self._diagnostic('CALL_ARGUMENTS_UNKNOWN', path, node)
            return True, _TaskHandle()
        if name in {'SQLExecuteQueryOperator', 'PostgresOperator'}:
            self.task_count += 1
            statement = kwargs.get('sql', UNKNOWN)
            # .sql template file: only a confined literal file, never a template
            # evaluation or an arbitrary filesystem read.
            if isinstance(statement, str) and statement.endswith('.sql') and '\n' not in statement:
                root = self.sources.owner(path)
                target = (path.parent / statement).resolve()
                try:
                    if root is None or not target.is_relative_to(root) or target.stat().st_size > limits.MAX_FILE_BYTES:
                        raise ValueError('SQL source outside configured root or oversized')
                    statement = target.read_text(encoding='utf-8')
                    for text in (statement,):
                        self._sql(text, target, node)
                except (OSError, UnicodeError, ValueError):
                    self._diagnostic('SQL_SOURCE_UNAVAILABLE', path, node)
            else:
                for text in statement if isinstance(statement, tuple) else (statement,):
                    self._sql(text, path, node)
            return True, _TaskHandle()
        if name and name.endswith('Operator'):
            self._diagnostic('DAG_OPERATOR_UNSUPPORTED', path, node)
            return True, _TaskHandle()
        return False, UNKNOWN
