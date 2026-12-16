from __future__ import annotations

import ast
from dataclasses import dataclass, field

from domains.catalog.analysis.python import limits
from domains.catalog.analysis.python.values import (
    UNKNOWN,
    _BLOCKED_IMPORT,
    _OPAQUE,
    _MISSING,
    _Symbol,
    _Bound,
    _External,
    _Namespace,
    _Super,
    _Dml,
    _OrmTable,
    _Metadata,
    _Table,
    _Base,
    _Receiver,
    _SqlText,
    _ReadStatement,
    _OrmQuery,
    _SqlFragment,
    _Instance,
    _EnumMember,
    _Field,
    _Method,
    _Limit,
    AmbiguousModule,
)


class Inheritance:
    def _entry_method(self, model):
        # Registry selects load_file, not constructor writes. Constructors may
        # nevertheless supply static instance configuration to the selected method.
        method = self._attr(model, "load_file")
        if isinstance(method, _Bound):
            return method
        if isinstance(method, _Symbol):
            declaration = self._node(method)
            if isinstance(declaration, (ast.FunctionDef, ast.AsyncFunctionDef)) and any(
                self._decorator(item, method.path) == "staticmethod" for item in declaration.decorator_list
            ):
                return method
        instance = self._construct(model, [], {}, pure=True)
        return self._attr(instance, "load_file")

    def _construct(self, model, args, kwargs, pure=False):
        instance = _Instance(model)
        if pure:
            self.pure += 1
        try:
            generated = self._generated_initializer(model)
            if generated is not None:
                if not self._initialize_config(instance, generated, args, kwargs, entry=pure):
                    return _OPAQUE
                return instance
            constructor = self._attr(instance, "__init__")
            if isinstance(constructor, _Bound):
                self._invoke(constructor, args, kwargs, entry=pure)
            elif (args or kwargs) and self._attr(model, "__table__") is UNKNOWN:
                # A class with no source-visible constructor cannot supply a
                # known instance field from an unmodeled constructor argument.
                instance.attrs[_MISSING] = UNKNOWN
            return instance
        finally:
            if pure:
                self.pure -= 1

    def _config_kind(self, owner):
        if owner in self.generated_configs:
            return self.generated_configs[owner]
        node = self._node(owner)
        previous = self.cutoffs.get(owner.path)
        self.cutoffs[owner.path] = node.lineno
        self.pure += 1
        result = None
        try:
            for decorator in node.decorator_list:
                expression = decorator.func if isinstance(decorator, ast.Call) else decorator
                value = self._expr(expression, {}, owner.path)
                if isinstance(value, _External) and value.name == "dataclasses.dataclass":
                    options = {}
                    if isinstance(decorator, ast.Call):
                        if decorator.args or any(item.arg is None for item in decorator.keywords):
                            options["init"] = UNKNOWN
                        else:
                            options = {item.arg: self._expr(item.value, {}, owner.path) for item in decorator.keywords}
                    result = ("dataclass", options)
                    break
            if result is None:
                for expression in node.bases:
                    value = self._expr(expression, {}, owner.path)
                    if isinstance(value, _External):
                        if value.name == "typing.NamedTuple":
                            result = ("namedtuple", {})
                            break
                        if value.name in {"enum.Enum", "enum.IntEnum", "enum.StrEnum"}:
                            result = ("enum", {})
                            break
        finally:
            self.pure -= 1
            if previous is None:
                self.cutoffs.pop(owner.path, None)
            else:
                self.cutoffs[owner.path] = previous
        self.generated_configs[owner] = result
        return result

    def _generated_initializer(self, model):
        chain = self._class_chain(model)
        if chain is None:
            return None
        for owner in chain:
            if not isinstance(owner, _Symbol):
                return None
            node = self._node(owner)
            if any(isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == "__init__" for item in node.body):
                return None
            kind = self._config_kind(owner)
            if kind and kind[0] in {"dataclass", "namedtuple"} and kind[1].get("init", True) is not False:
                return owner, kind
        return None

    def _initialize_config(self, instance, initializer, args, kwargs, *, entry):
        owner, (kind, options) = initializer
        if options.get("init", True) is not True or type(options.get("kw_only", False)) is not bool:
            self._diagnostic("CALL_ARGUMENTS_UNKNOWN", owner.path, self._node(owner))
            return False
        chain = self._class_chain(owner) or []
        fields = {}
        for parent in reversed(chain):
            if not isinstance(parent, _Symbol):
                continue
            parent_kind = self._config_kind(parent)
            if not parent_kind or parent_kind[0] != kind:
                continue
            for item in self._node(parent).body:
                if not isinstance(item, ast.AnnAssign) or not isinstance(item.target, ast.Name):
                    continue
                name = item.target.id
                annotation = item.annotation.value if isinstance(item.annotation, ast.Subscript) else item.annotation
                resolved = self._expr(annotation, {}, parent.path) if isinstance(annotation, (ast.Name, ast.Attribute)) else UNKNOWN
                if isinstance(resolved, _External) and resolved.name in {"typing.ClassVar", "typing_extensions.ClassVar"}:
                    continue
                if isinstance(resolved, _External) and resolved.name == "dataclasses.InitVar":
                    self._diagnostic("CALL_ARGUMENTS_UNKNOWN", parent.path, item)
                    return False
                default = self._own_member(parent, name, instance.model) if item.value is not None else _MISSING
                if isinstance(default, _Field):
                    field_value = default
                    # Retain the factory until binding: a supplied argument
                    # suppresses its execution in a real dataclass constructor.
                    default = field_value
                    init = field_value.init
                    kw_only = parent_kind[1].get("kw_only", False) if field_value.kw_only is _MISSING else field_value.kw_only
                else:
                    init = True
                    kw_only = parent_kind[1].get("kw_only", False)
                if type(init) is not bool or type(kw_only) is not bool:
                    self._diagnostic("CALL_ARGUMENTS_UNKNOWN", parent.path, item)
                    return False
                fields[name] = (default, init, kw_only)
                if len(fields) > limits.MAX_ITEMS:
                    raise _Limit()
        positional = [name for name, (_, init, kw_only) in fields.items() if init and not kw_only]
        if len(args) > len(positional) or any(name not in fields or not fields[name][1] for name in kwargs):
            self._diagnostic("CALL_ARGUMENTS_UNKNOWN", owner.path, self._node(owner))
            return False
        bound = dict(zip(positional, args))
        if bound.keys() & kwargs.keys():
            self._diagnostic("CALL_ARGUMENTS_UNKNOWN", owner.path, self._node(owner))
            return False
        bound.update(kwargs)
        for name, (default, init, _) in fields.items():
            if name in bound:
                value = bound[name]
            elif isinstance(default, _Field):
                if default.factory is not _MISSING:
                    factory = default.factory
                    value = self._invoke(factory, [], {}) if isinstance(factory, (_Symbol, _Bound)) else UNKNOWN
                elif default.default is not _MISSING:
                    value = default.default
                elif entry or not init:
                    value = UNKNOWN
                else:
                    self._diagnostic("CALL_ARGUMENTS_UNKNOWN", owner.path, self._node(owner))
                    return False
            elif default is not _MISSING:
                value = default
            elif entry or not init:
                value = UNKNOWN
            else:
                self._diagnostic("CALL_ARGUMENTS_UNKNOWN", owner.path, self._node(owner))
                return False
            instance.attrs[name] = value
        if kind == "dataclass":
            post_init = self._attr(instance, "__post_init__")
            if isinstance(post_init, _Bound):
                self._invoke(post_init, [], {})
        return True

    def _class_symbol(self, value):
        if isinstance(value, _Instance):
            return value.model
        return value if isinstance(value, _Symbol) and isinstance(self._node(value), ast.ClassDef) else None

    def _class_chain(self, value, seen=None):
        """C3 order for source-visible classes; reject inconsistent hierarchies."""
        self._tick()
        seen = set() if seen is None else seen
        if value in seen or len(seen) >= limits.MAX_DEPTH:
            self._diagnostic("RESOLUTION_CYCLE", value.path)
            return None
        node = self._node(value)
        if not isinstance(node, ast.ClassDef):
            return None
        if value in self.mro_cache:
            return self.mro_cache[value]
        seen = seen | {value}
        bases = []
        previous = self.cutoffs.get(value.path)
        self.cutoffs[value.path] = node.lineno
        try:
            for expression in node.bases:
                base = self._expr(expression, {}, value.path)
                # Generic Base[T] has the same lookup base for our source model.
                if base is UNKNOWN and isinstance(expression, ast.Subscript):
                    base = self._expr(expression.value, {}, value.path)
                if isinstance(base, _Symbol) and isinstance(self._node(base), ast.ClassDef):
                    bases.append(base)
                elif isinstance(base, _Base):
                    bases.append(base)
                elif isinstance(base, _External) and base.name in {"sqlalchemy.orm.DeclarativeBase", "sqlalchemy.orm.decl_api.DeclarativeBase", "typing.Generic", "typing.Protocol", "abc.ABC", "typing.NamedTuple", "enum.Enum", "enum.IntEnum", "enum.StrEnum"}:
                    continue
                elif isinstance(expression, ast.Name) and expression.id == "object" and base is UNKNOWN:
                    continue
                else:
                    # An opaque base can shadow later members; do not choose them.
                    bases.append(_External("<opaque_base>"))
        finally:
            if previous is None:
                self.cutoffs.pop(value.path, None)
            else:
                self.cutoffs[value.path] = previous
        sequences = []
        for base in bases:
            chain = self._class_chain(base, seen) if isinstance(base, _Symbol) else [base]
            if chain is None:
                return None
            sequences.append(list(chain))
        sequences.append(list(bases))
        result = [value]
        while any(sequences):
            self._tick()
            candidate = next((seq[0] for seq in sequences if seq and
                              not any(seq[0] in other[1:] for other in sequences)), None)
            if candidate is None:
                self._diagnostic("INHERITANCE_UNRESOLVED", value.path, node)
                return None
            result.append(candidate)
            for seq in sequences:
                if seq and seq[0] == candidate:
                    seq.pop(0)
            if len(result) > limits.MAX_ITEMS:
                raise _Limit()
        self.mro_cache[value] = result
        return result

    def _decorator(self, node, path):
        if isinstance(node, ast.Name) and node.id in {"classmethod", "staticmethod", "property"}:
            module = self._module(path)
            if not module or node.id not in module.bindings:
                return node.id
        value = self._expr(node, {}, path)
        if isinstance(value, _External):
            if value.name in {"builtins.classmethod", "builtins.staticmethod", "builtins.property"}:
                return value.name.rsplit(".", 1)[1]
            if value.name in {
                "sqlalchemy.orm.declared_attr", "sqlalchemy.orm.decl_api.declared_attr",
                "sqlalchemy.orm.declared_attr.directive", "sqlalchemy.orm.declared_attr.cascading",
                "sqlalchemy.orm.decl_api.declared_attr.directive", "sqlalchemy.orm.decl_api.declared_attr.cascading",
            }:
                return "declared_attr"
        return None

    def _own_member(self, owner, name, receiver):
        node = self._node(owner)
        class_env = {}
        # Class bodies evaluate in definition order and in module definition scope.
        previous = self.cutoffs.get(owner.path)
        self.cutoffs[owner.path] = node.lineno
        self.pure += 1
        try:
            for item in node.body:
                self._tick()
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    function = _Symbol(owner.path, item.name, ".".join(filter(None, [owner.owner, owner.name])), definition=owner.definition)
                    decorators = {self._decorator(d, owner.path) for d in item.decorator_list}
                    class_env[item.name] = (function, decorators)
                elif isinstance(item, ast.ClassDef):
                    class_env[item.name] = _Symbol(owner.path, item.name, ".".join(filter(None, [owner.owner, owner.name])), definition=owner.definition)
                elif isinstance(item, (ast.Assign, ast.AnnAssign)) and item.value is not None:
                    targets = item.targets if isinstance(item, ast.Assign) else [item.target]
                    resolved = self._expr(item.value, class_env, owner.path)
                    for target in targets:
                        self._assign(target, resolved, class_env, owner.path)
                elif isinstance(item, (ast.If, ast.Try, ast.For, ast.While, ast.With)):
                    for child in ast.walk(item):
                        if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Store):
                            class_env[child.id] = UNKNOWN
                        elif isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                            class_env[child.name] = UNKNOWN
            found = class_env.get(name, _MISSING)
        finally:
            self.pure -= 1
            if previous is None:
                self.cutoffs.pop(owner.path, None)
            else:
                self.cutoffs[owner.path] = previous
        if isinstance(found, tuple) and len(found) == 2 and isinstance(found[0], _Symbol) and isinstance(found[1], set):
            function, decorators = found
            model = self._class_symbol(receiver)
            if None in decorators:
                return UNKNOWN
            if "declared_attr" in decorators or ("property" in decorators and isinstance(receiver, _Instance)):
                self.pure += 1
                try:
                    return self._invoke(_Bound(function, model if "declared_attr" in decorators else receiver), [], {})
                finally:
                    self.pure -= 1
            if "property" in decorators:
                return UNKNOWN
            if "staticmethod" in decorators:
                return function
            if "classmethod" in decorators:
                return _Bound(function, model)
            return _Bound(function, receiver) if isinstance(receiver, _Instance) else function
        kind = self._config_kind(owner)
        if kind and kind[0] == "enum" and not name.startswith("_") and isinstance(found, (str, int, tuple)):
            return _EnumMember(name, found)
        return found

    def _class_member(self, receiver, name, *, after=None):
        model = self._class_symbol(receiver)
        if model is None:
            return _MISSING
        chain = self._class_chain(model)
        if chain is None:
            return UNKNOWN
        if after is not None:
            index = next((i for i, item in enumerate(chain) if isinstance(item, _Symbol)
                          and (item.path, item.name, item.owner, item.definition) == (after.path, after.name, after.owner, after.definition)), None)
            if index is None:
                return UNKNOWN
            chain = chain[index + 1:]
        for base in chain:
            if isinstance(base, _Base):
                if name == "metadata":
                    return base.metadata
                continue
            if isinstance(base, _External):
                # Unknown base may declare this member. Never fall through to
                # a known but lower-precedence base or an unqualified schema.
                return UNKNOWN
            if (base, name) in self.invalidated_members:
                return UNKNOWN
            found = self._own_member(base, name, receiver)
            if found is not _MISSING:
                origin = ("class", base, name)
                found = self._mask_descendants(found, origin)
                self._track_origin(found, origin)
                return found
        return _MISSING

    def _attr(self, value, name, seen=None):
        self._tick()
        if value is _BLOCKED_IMPORT or value is _OPAQUE:
            return value
        if isinstance(value, _OrmTable):
            if name == "name":
                return self._attr(value.model, "__tablename__")
            if name == "schema":
                return self._orm_schema(value.model)
            if name == "fullname":
                schema, table = self._orm_schema(value.model), self._attr(value.model, "__tablename__")
                return self._fullname(schema, table)
            if name in {"insert", "update", "delete", "select"}:
                return _Method(value, name)
            return UNKNOWN
        if isinstance(value, _Table):
            if name in {"name", "schema"}:
                return getattr(value, name)
            if name == "fullname":
                return self._fullname(value.schema, value.name)
            if name in {"insert", "update", "delete", "select"}:
                return _Method(value, name)
            return UNKNOWN
        if isinstance(value, (_Receiver, _Dml, _SqlFragment, _SqlText, _OrmQuery, _ReadStatement)):
            return _Method(value, name)
        if isinstance(value, _EnumMember):
            return value.value if name == "value" else value.name if name == "name" else UNKNOWN
        if isinstance(value, _Metadata):
            return value.schema if name == "schema" else UNKNOWN
        if isinstance(value, _Base):
            return value.metadata if name == "metadata" else UNKNOWN
        if isinstance(value, _Namespace):
            spec = f"{value.name}.{name}"
            try:
                dep = self.sources.resolve(spec)
            except AmbiguousModule:
                self._diagnostic("MODULE_AMBIGUOUS", value.source)
                return _BLOCKED_IMPORT
            return (
                _Symbol(dep, absolute=spec)
                if dep
                else (_Namespace(spec, value.source) if self.sources.namespace(spec) else UNKNOWN)
            )
        if isinstance(value, _External):
            return _External(f"{value.name}.{name}")
        if isinstance(value, _Super):
            found = self._class_member(value.receiver, name, after=value.owner)
            return UNKNOWN if found is _MISSING else found
        if isinstance(value, _Symbol) and not value.name:
            found = self._value(_Symbol(value.path, name))
            if found is UNKNOWN:
                module = self._module(value.path)
                # An explicitly declared but unresolved value is not a submodule.
                if module and name in module.bindings:
                    return UNKNOWN
                if module and value.path.name == "__init__.py":
                    if value.absolute:
                        spec = f"{value.absolute}.{name}"
                        try:
                            nested = self.sources.resolve(spec)
                        except AmbiguousModule:
                            self._diagnostic("MODULE_AMBIGUOUS", value.path)
                            return _BLOCKED_IMPORT
                        return _Symbol(nested, absolute=spec) if nested else UNKNOWN
                    nested = self.sources.resolve(name, value.path, 1)
                    return _Symbol(nested) if nested else UNKNOWN
            return found
        model = self._class_symbol(value)
        if model is None:
            return UNKNOWN
        if isinstance(value, _Instance):
            if name == "__class__":
                return model
            if name in value.attrs:
                return value.attrs[name]
            if _MISSING in value.attrs:
                return UNKNOWN
        if name == "__name__" and not isinstance(value, _Instance):
            return model.name
        key = (model.path, model.owner, model.name, name, "member")
        if key in self.resolving or len(self.resolving) >= limits.MAX_DEPTH:
            self._diagnostic("RESOLUTION_CYCLE", model.path)
            return UNKNOWN
        self.resolving.add(key)
        try:
            found = self._class_member(value, name)
            if found is _MISSING and name == "__table__":
                tablename = self._attr(model, "__tablename__")
                if isinstance(tablename, str):
                    return _OrmTable(model)
            if isinstance(found, _Field):
                return found.default if found.default is not _MISSING else UNKNOWN
            return UNKNOWN if found is _MISSING else found
        finally:
            self.resolving.remove(key)

    @staticmethod
    def _fullname(schema, table):
        if not isinstance(table, str) or (schema is not None and not isinstance(schema, str)):
            return UNKNOWN
        return f"{schema}.{table}" if schema else table
