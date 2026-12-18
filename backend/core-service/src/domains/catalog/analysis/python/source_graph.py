from __future__ import annotations

import ast
from pathlib import Path

from domains.catalog.analysis.python import limits
from domains.catalog.analysis.python.values import (
    _BLOCKED_IMPORT,
    UNKNOWN,
    AmbiguousModule,
    _External,
    _Imported,
    _Limit,
    _Module,
    _Namespace,
    _Symbol,
)
from domains.catalog.analysis.source_policy import parse_source


class SourceGraph:
    def _module(self, path):
        path = path.resolve()
        if self.sources.owner(path) is None:
            return None
        if path in self.modules:
            return self.modules[path]
        if len(self.modules) >= limits.MAX_MODULES:
            raise _Limit()
        self.modules[path] = None
        try:
            if path.stat().st_size > limits.MAX_FILE_BYTES:
                self._diagnostic("SOURCE_LIMIT", path)
                return None
            tree = parse_source(path.read_text(encoding="utf-8"), str(path))
        except (OSError, UnicodeError, SyntaxError, ValueError):
            self._diagnostic("MODULE_UNAVAILABLE", path)
            return None
        if sum(1 for _ in ast.walk(tree)) > limits.MAX_NODES:
            self._diagnostic("SOURCE_LIMIT", path)
            return None
        module = _Module(tree)
        self.modules[path] = module
        self.result.source_files.append(self.sources.label(path))
        for node in self._module_statements(tree.body):
            bindings = {}
            if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                bindings[node.name] = node
            elif isinstance(node, (ast.Assign, ast.AnnAssign)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                for target in targets:
                    for name in self._target_names(target):
                        bindings[name] = node
                    if isinstance(target, (ast.Attribute, ast.Subscript)):
                        # Do not reuse a stale constant after an unsupported mutation.
                        root = target.value
                        while isinstance(root, (ast.Attribute, ast.Subscript)):
                            root = root.value
                        if isinstance(root, ast.Name):
                            bindings[root.id] = UNKNOWN
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                bindings = self._imports_for(node, path, module)
            elif isinstance(
                node,
                (
                    ast.If,
                    ast.Try,
                    ast.For,
                    ast.While,
                    ast.With,
                    ast.AugAssign,
                    ast.Delete,
                    ast.Match,
                ),
            ):
                # Conditional or unsupported module-level definitions cannot be assumed to run.
                for child in ast.walk(node):
                    if isinstance(child, ast.Name) and isinstance(child.ctx, (ast.Store, ast.Del)):
                        bindings[child.id] = UNKNOWN
                    elif isinstance(child, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                        bindings[child.name] = UNKNOWN
                    elif isinstance(child, (ast.Import, ast.ImportFrom)):
                        for alias in child.names:
                            if alias.name != "*":
                                bindings[alias.asname or alias.name.split(".")[0]] = UNKNOWN
            for name, binding in bindings.items():
                module.bindings.setdefault(name, []).append((node.lineno, binding))
                if isinstance(binding, ast.AST):
                    module.symbols[name] = binding
                    module.imports.pop(name, None)
                else:
                    module.symbols.pop(name, None)
                    module.imports[name] = binding
        return module

    @staticmethod
    def _module_statements(statements):
        for node in statements:
            if isinstance(node, ast.If):
                test = node.test
                if isinstance(test, ast.Constant) and type(test.value) in (
                    bool,
                    int,
                    str,
                    type(None),
                ):
                    yield from SourceGraph._module_statements(
                        node.body if test.value else node.orelse
                    )
                    continue
                if (
                    isinstance(test, ast.Compare)
                    and len(test.ops) == 1
                    and isinstance(test.ops[0], (ast.Eq, ast.NotEq))
                ):
                    pair = (test.left, test.comparators[0])
                    if any(isinstance(x, ast.Name) and x.id == "__name__" for x in pair) and any(
                        isinstance(x, ast.Constant) and x.value == "__main__" for x in pair
                    ):
                        yield from SourceGraph._module_statements(
                            node.orelse if isinstance(test.ops[0], ast.Eq) else node.body
                        )
                        continue
            yield node

    @staticmethod
    def _target_names(target):
        if isinstance(target, ast.Name):
            yield target.id
        elif isinstance(target, (ast.Tuple, ast.List)):
            for child in target.elts:
                yield from SourceGraph._target_names(child)
        elif isinstance(target, ast.Starred):
            yield from SourceGraph._target_names(target.value)

    def _star_exports(self, dep):
        """Resolve local package re-exports without executing package code."""
        if not isinstance(dep, Path):
            return None
        source = self._module(dep)
        if source is None:
            return None
        if "__all__" in source.bindings:
            declaration = source.symbols.get("__all__")
            if not isinstance(declaration, (ast.Assign, ast.AnnAssign)):
                return None
            value = declaration.value
            if not isinstance(value, (ast.List, ast.Tuple)):
                return None
            if not all(
                isinstance(item, ast.Constant)
                and isinstance(item.value, str)
                and item.value in source.bindings
                for item in value.elts
            ):
                return None
            names = [item.value for item in value.elts]
        else:
            names = [name for name in source.bindings if not name.startswith("_")]
        return names if len(names) <= limits.MAX_ITERATIONS else None

    def _imports_for(self, node, path, module):
        bindings = {}
        if isinstance(node, ast.Import):
            for alias in node.names:
                spec = alias.name if alias.asname else alias.name.split(".")[0]
                full = self._resolve_import(alias.name, path, node)
                dep = (
                    self._resolve_import(spec, path, node) if full is not _BLOCKED_IMPORT else full
                )
                if isinstance(full, Path):
                    module.dependencies.add(full)
                bindings[alias.asname or spec] = (
                    _BLOCKED_IMPORT
                    if dep is _BLOCKED_IMPORT
                    else (
                        _Symbol(dep, absolute=spec)
                        if dep
                        else (
                            _Namespace(spec, path)
                            if isinstance(full, Path) or self.sources.namespace(spec)
                            else _External(spec)
                        )
                    )
                )
        else:
            dep = self._resolve_import(node.module or "", path, node, node.level)
            if isinstance(dep, Path):
                module.dependencies.add(dep)
            for alias in node.names:
                if alias.name == "*":
                    names = self._star_exports(dep)
                    if names is None:
                        self._diagnostic("IMPORT_UNRESOLVED", path, node)
                    else:
                        for name in names:
                            self._tick()
                            bindings[name] = _Imported(
                                dep, name, absolute=(node.module or "") if not node.level else ""
                            )
                    continue
                spec = ".".join(filter(None, [node.module, alias.name]))
                nested = self._resolve_import(spec, path, node, node.level)
                if isinstance(nested, Path) and dep is not _BLOCKED_IMPORT:
                    module.dependencies.add(nested)
                if dep is _BLOCKED_IMPORT or nested is _BLOCKED_IMPORT:
                    value = _BLOCKED_IMPORT
                elif isinstance(dep, Path):
                    # A package's explicit exported attribute wins over a sibling module.
                    value = _Imported(
                        dep, alias.name, absolute=(node.module or "") if not node.level else ""
                    )
                elif isinstance(nested, Path):
                    value = _Symbol(nested, absolute=spec if not node.level else "")
                elif node.level:
                    value = _BLOCKED_IMPORT
                    self._diagnostic("IMPORT_UNRESOLVED", path, node)
                else:
                    value = _External(spec)
                bindings[alias.asname or alias.name] = value
        return bindings

    def _resolve_import(self, spec, path, node, level=0):
        try:
            return self.sources.resolve(spec, path, level)
        except AmbiguousModule:
            self._diagnostic("MODULE_AMBIGUOUS", path, node)
            return _BLOCKED_IMPORT

    def _node(self, symbol):
        module = self._module(symbol.path)
        if module is None:
            return None
        parts = (symbol.owner or symbol.name).split(".")
        if not parts[0]:
            return None
        if symbol.definition:
            node = next(
                (
                    binding
                    for line, binding in module.bindings.get(parts[0], ())
                    if line == symbol.definition and isinstance(binding, ast.AST)
                ),
                None,
            )
        else:
            node = module.symbols.get(parts[0])
        for part in parts[1:] + ([symbol.name] if symbol.owner else []):
            if not isinstance(node, ast.ClassDef):
                return None
            node = next(
                (item for item in reversed(node.body) if getattr(item, "name", None) == part), None
            )
        return node

    def _value(self, symbol):
        self._tick()
        if isinstance(symbol, _Imported):
            return self._attr(_Symbol(symbol.path, absolute=symbol.absolute), symbol.name)
        module = self._module(symbol.path)
        if module is None:
            return UNKNOWN
        if not symbol.name:
            return symbol
        if (symbol.path, symbol.name) in self.invalidated_globals:
            return UNKNOWN
        if symbol.owner or symbol.definition:
            return (
                symbol
                if isinstance(
                    self._node(symbol), (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)
                )
                else UNKNOWN
            )
        cutoff = self.cutoffs.get(symbol.path, float("inf"))
        history = module.bindings.get(symbol.name, ())
        if (
            any(line == cutoff for line, _ in history)
            and sum(line == cutoff for line, _ in history) > 1
        ):
            return UNKNOWN
        binding = next(((line, value) for line, value in reversed(history) if line < cutoff), None)
        if binding is None:
            return UNKNOWN
        line, node = binding
        key = (symbol.path, symbol.name, line)
        if key in self.resolving or len(self.resolving) >= limits.MAX_DEPTH:
            self._diagnostic("RESOLUTION_CYCLE", symbol.path)
            return UNKNOWN
        self.resolving.add(key)
        try:
            if isinstance(node, _Symbol):
                return self._value(node)
            if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                return _Symbol(symbol.path, symbol.name, definition=line)
            if isinstance(node, (ast.Assign, ast.AnnAssign)):
                previous = self.cutoffs.get(symbol.path)
                self.cutoffs[symbol.path] = line
                self.pure += 1
                try:
                    value = self._expr(node.value, {}, symbol.path)
                    targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                    env = {}
                    for target in targets:
                        self._assign(target, value, env, symbol.path)
                    origin = ("module", symbol.path, symbol.name)
                    resolved = self._mask_descendants(env.get(symbol.name, UNKNOWN), origin)
                    self._track_origin(resolved, origin)
                    return resolved
                finally:
                    self.pure -= 1
                    if previous is None:
                        self.cutoffs.pop(symbol.path, None)
                    else:
                        self.cutoffs[symbol.path] = previous
            return node if not isinstance(node, ast.AST) else UNKNOWN
        finally:
            self.resolving.remove(key)
