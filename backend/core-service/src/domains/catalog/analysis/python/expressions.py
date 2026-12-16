from __future__ import annotations

import ast
import re
import string

from domains.catalog.analysis.python import limits
from domains.catalog.analysis.python.values import (
    UNKNOWN,
    _BLOCKED_IMPORT,
    _OPAQUE,
    _UNKNOWN_TEXT,
    _MISSING,
    _Symbol,
    _Bound,
    _External,
    _Namespace,
    _Super,
    _Dml,
    _Metadata,
    _Base,
    _Receiver,
    _SqlText,
    _SqlFragment,
    _Instance,
    _Method,
    _Limit,
    _LocalFunction,
)


class Expressions:
    def _expr(self, node, env, path):
        self._tick()
        if isinstance(node, ast.Constant):
            return node.value if isinstance(node.value, (str, int, bool, type(None))) else UNKNOWN
        if isinstance(node, ast.Name):
            if node.id in env:
                return env[node.id]
            if node.id == "__name__" and node.id not in self._module(path).bindings:
                root = self.sources.owner(path)
                if root:
                    relative = path.relative_to(root).with_suffix("")
                    return ".".join(part for part in relative.parts if part != "__init__")
            return self._value(_Symbol(path, node.id))
        if isinstance(node, ast.Attribute):
            return self._attr(self._expr(node.value, env, path), node.attr)
        if isinstance(node, (ast.Tuple, ast.List)):
            if len(node.elts) > limits.MAX_ITEMS:
                raise _Limit()
            values = []
            for item in node.elts:
                value = self._expr(item.value if isinstance(item, ast.Starred) else item, env, path)
                if isinstance(item, ast.Starred):
                    if not isinstance(value, (tuple, list)):
                        return UNKNOWN
                    values.extend(value)
                else:
                    values.append(value)
            if len(values) > limits.MAX_ITEMS:
                raise _Limit()
            return tuple(values)
        if isinstance(node, ast.Dict):
            if len(node.keys) > limits.MAX_ITEMS:
                raise _Limit()
            result = {}
            for key, value in zip(node.keys, node.values):
                v = self._expr(value, env, path)
                if key is None:
                    if not isinstance(v, dict):
                        return UNKNOWN
                    result.update(v)
                else:
                    k = self._expr(key, env, path)
                    if not isinstance(k, (str, int, tuple)):
                        return UNKNOWN
                    try:
                        result[k] = v
                    except TypeError:
                        return UNKNOWN
                if len(result) > limits.MAX_ITEMS:
                    raise _Limit()
            return result
        if isinstance(node, ast.ListComp):
            return self._list_comprehension(node, env, path)
        if isinstance(node, ast.Subscript):
            value = self._expr(node.value, env, path)
            key = self._expr(node.slice, env, path)
            try:
                if isinstance(value, str) and _UNKNOWN_TEXT.lower() in value.lower():
                    return UNKNOWN
                return value[key] if isinstance(value, (dict, tuple, str)) else UNKNOWN
            except (KeyError, IndexError, TypeError):
                return UNKNOWN
        if isinstance(node, ast.JoinedStr):
            parts = []
            for item in node.values:
                if isinstance(item, ast.FormattedValue):
                    value = self._expr(item.value, env, path)
                    spec = self._expr(item.format_spec, env, path) if item.format_spec else ""
                    value = self._format_value(value, spec, item.conversion)
                else:
                    value = self._expr(item, env, path)
                parts.append(value if isinstance(value, str) else _UNKNOWN_TEXT)
            return self._text("".join(parts))
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            operand = self._expr(node.operand, env, path)
            return not operand if self._known_truth(operand) else UNKNOWN
        if isinstance(node, ast.BoolOp):
            # Python short-circuits; do not visit provably unreachable operands.
            for index, operand in enumerate(node.values):
                value = self._expr(operand, env, path)
                if not self._known_truth(value):
                    self._diagnostic("CONTROL_FLOW_UNKNOWN", path, node)
                    return UNKNOWN
                if index == len(node.values) - 1 or (
                    isinstance(node.op, ast.And) and not value
                ) or (isinstance(node.op, ast.Or) and value):
                    return value
        if isinstance(node, ast.IfExp):
            test = self._expr(node.test, env, path)
            if self._known_truth(test):
                return self._expr(node.body if test else node.orelse, env, path)
            self._diagnostic("CONTROL_FLOW_UNKNOWN", path, node)
            return UNKNOWN
        if isinstance(node, ast.Compare) and len(node.ops) == 1:
            left = self._expr(node.left, env, path)
            right = self._expr(node.comparators[0], env, path)
            if type(left) in (str, int, bool, type(None)) and type(right) in (
                str, int, bool, type(None)
            ):
                if isinstance(node.ops[0], ast.Eq):
                    return left == right
                if isinstance(node.ops[0], ast.NotEq):
                    return left != right
            return UNKNOWN
        if isinstance(node, ast.BinOp):
            left, right = self._expr(node.left, env, path), self._expr(node.right, env, path)
            if isinstance(node.op, ast.Add):
                if isinstance(left, str) and isinstance(right, str):
                    return self._text(left + right)
                if isinstance(left, tuple) and isinstance(right, tuple):
                    if len(left) + len(right) > limits.MAX_ITEMS:
                        raise _Limit()
                    return left + right
                if isinstance(left, _SqlFragment) and isinstance(right, _SqlFragment):
                    return _SqlFragment(self._text(left.text + right.text))
            if isinstance(node.op, ast.BitOr) and isinstance(left, dict) and isinstance(right, dict):
                result = {**left, **right}
                if len(result) > limits.MAX_ITEMS:
                    raise _Limit()
                return result
            if isinstance(node.op, ast.Mod) and isinstance(left, str):
                return self._percent_format(left, right)
            return UNKNOWN
        if isinstance(node, ast.Lambda):
            function = ast.FunctionDef(
                name="<lambda>", args=node.args, body=[ast.Return(value=node.body)],
                decorator_list=[], returns=None, type_comment=None,
            )
            ast.copy_location(function, node)
            return _LocalFunction(path, function, env, dict(env))
        if isinstance(node, ast.Call):
            return self._call(node, env, path)
        if isinstance(node, ast.Await):
            return self._expr(node.value, env, path)
        if isinstance(node, ast.NamedExpr):
            value = self._expr(node.value, env, path)
            self._assign(node.target, value, env, path)
            return value
        # An unsupported expression can contain lazy/unreachable calls. Do not
        # walk it as if every nested call were executed.
        if node is not None and isinstance(node, ast.expr):
            self._diagnostic("EXPRESSION_UNSUPPORTED", path, node)
        return UNKNOWN

    def _list_comprehension(self, node, env, path):
        result = []
        def visit(index, local):
            if index == len(node.generators):
                result.append(self._expr(node.elt, local, path))
                if len(result) > limits.MAX_ITEMS:
                    raise _Limit()
                return
            generator = node.generators[index]
            values = self._expr(generator.iter, local, path)
            if isinstance(values, dict):
                values = tuple(values)
            if not isinstance(values, tuple):
                self._diagnostic("DYNAMIC_LOOP", path, node)
                values = (UNKNOWN,)
            for value in values:
                self.iterations += 1
                if self.iterations > limits.MAX_ITERATIONS:
                    raise _Limit()
                scope = dict(local)
                self._assign(generator.target, value, scope, path)
                include = True
                for condition in generator.ifs:
                    test = self._expr(condition, scope, path)
                    if self._known_truth(test) and not test:
                        include = False
                        break
                    if not self._known_truth(test):
                        self._diagnostic("CONTROL_FLOW_UNKNOWN", path, node)
                if include:
                    visit(index + 1, scope)
        visit(0, dict(env))
        return tuple(result)

    @staticmethod
    def _text(value):
        if len(value) > limits.MAX_TEXT:
            raise _Limit()
        return value

    def _format_value(self, value, spec="", conversion=-1):
        if type(value) not in (str, int, bool, type(None)) or not isinstance(spec, str):
            return UNKNOWN
        if isinstance(value, str) and _UNKNOWN_TEXT.lower() in value.lower():
            return UNKNOWN
        # Only a small, bounded subset of built-in formatting. No arbitrary
        # attribute access, dynamic format protocols or excessive field widths.
        if len(spec) > 32 or any(int(n) > 1024 for n in re.findall(r"[0-9]+", spec)):
            return UNKNOWN
        try:
            if conversion == ord("r"):
                value = repr(value)
            elif conversion == ord("a"):
                value = ascii(value)
            elif conversion == ord("s"):
                value = str(value)
            elif conversion != -1:
                return UNKNOWN
            return self._text(format(value, spec))
        except (ValueError, TypeError, OverflowError):
            return UNKNOWN

    def _format_text(self, template, args, kwargs, *, sql=False):
        parts = []
        auto = 0
        auto_used = manual_used = False
        try:
            for literal, field, spec, conversion in string.Formatter().parse(template):
                parts.append(literal)
                if field is None:
                    continue
                if not field:
                    auto_used = True
                    field = str(auto)
                    auto += 1
                elif field.isdecimal():
                    manual_used = True
                if auto_used and manual_used:
                    return UNKNOWN
                if field.isdecimal():
                    if len(field) > 6:
                        return UNKNOWN
                    index = int(field)
                    if index >= len(args):
                        return UNKNOWN
                    value = args[index]
                elif field.isidentifier():
                    if field not in kwargs:
                        return UNKNOWN
                    value = kwargs[field]
                else:
                    # Do not invoke Python attribute or item formatting hooks.
                    return UNKNOWN
                if sql:
                    if spec or conversion:
                        return UNKNOWN
                    value = value.text if isinstance(value, _SqlFragment) else UNKNOWN
                else:
                    value = self._format_value(value, spec, ord(conversion) if conversion else -1)
                parts.append(value if isinstance(value, str) else _UNKNOWN_TEXT)
                if len(parts) > limits.MAX_ITEMS * 2:
                    raise _Limit()
            return self._text("".join(parts))
        except (ValueError, TypeError, IndexError, OverflowError):
            return UNKNOWN

    def _percent_format(self, template, values):
        # Old-style % interpolation is common in ETL, but only simple %s/%d
        # and mapping substitutions are modeled. SQL placeholders not used in
        # Python interpolation are left untouched by the SQL recognizer.
        parts = []
        position = index = 0
        args = values if isinstance(values, tuple) else (values,)
        mapping = values if isinstance(values, dict) else None
        for match in re.finditer(r"%(%|(?:\(([A-Za-z_][A-Za-z_0-9]*)\))?([sd]))", template):
            if "%" in template[position:match.start()]:
                return UNKNOWN
            parts.append(template[position:match.start()])
            if match.group(1) == "%":
                parts.append("%")
            else:
                key = match.group(2)
                if key:
                    if mapping is None or key not in mapping:
                        return UNKNOWN
                    value = mapping[key]
                else:
                    if index >= len(args):
                        return UNKNOWN
                    value = args[index]
                    index += 1
                if match.group(3) == "d" and type(value) not in (int, bool):
                    value = UNKNOWN
                value = self._format_value(value, "", ord("s"))
                parts.append(value if isinstance(value, str) else _UNKNOWN_TEXT)
            position = match.end()
            if len(parts) > limits.MAX_ITEMS * 2:
                raise _Limit()
        if "%" in template[position:] or (mapping is None and index != len(args)):
            return UNKNOWN
        parts.append(template[position:])
        return self._text("".join(parts))

    def _dict_call(self, owner, name, args, kwargs):
        if name == "get" and len(args) in (1, 2) and not kwargs:
            try:
                return owner.get(args[0], UNKNOWN if _MISSING in owner else args[1] if len(args) > 1 else None)
            except TypeError:
                return UNKNOWN
        if name in {"items", "keys", "values", "copy"} and not args and not kwargs:
            return owner.copy() if name == "copy" else tuple(getattr(owner, name)())
        if name == "update":
            self._mark_mutated(owner)
            if len(args) > 1 or (args and not isinstance(args[0], dict)):
                self._invalidate_dict(owner)
            elif args:
                if _MISSING in args[0]:
                    self._invalidate_dict(owner)
                owner.update(args[0])
            owner.update(kwargs)
            if len(owner) > limits.MAX_ITEMS:
                raise _Limit()
            return None
        if name == "clear" and not args and not kwargs:
            self._mark_mutated(owner)
            owner.clear()
            return None
        if name in {"setdefault", "pop"} and len(args) in (1, 2) and not kwargs:
            self._mark_mutated(owner)
            try:
                if _MISSING in owner and args[0] not in owner:
                    return UNKNOWN
                if name == "setdefault":
                    if len(owner) >= limits.MAX_ITEMS and args[0] not in owner:
                        raise _Limit()
                    return owner.setdefault(*args)
                return owner.pop(*args)
            except (KeyError, TypeError):
                return UNKNOWN
        if name == "popitem" and not args and not kwargs:
            self._mark_mutated(owner)
            if _MISSING in owner:
                self._invalidate_dict(owner)
                return UNKNOWN
            return owner.popitem() if owner else UNKNOWN
        return _OPAQUE

    def _string_call(self, owner, name, args, kwargs):
        if name == "format":
            return self._format_text(owner, args, kwargs)
        if name == "format_map" and len(args) == 1 and isinstance(args[0], dict) and not kwargs:
            return self._format_text(owner, [], args[0])
        if kwargs:
            return UNKNOWN
        if name in {"lower", "upper", "casefold", "capitalize", "title"} and not args:
            return self._text(getattr(owner, name)())
        if name in {"strip", "lstrip", "rstrip"} and len(args) <= 1 and all(isinstance(a, str) for a in args):
            return getattr(owner, name)(*args)
        if name in {"removeprefix", "removesuffix"} and len(args) == 1 and isinstance(args[0], str):
            return getattr(owner, name)(args[0])
        if name == "replace" and len(args) in (2, 3) and all(isinstance(a, str) for a in args[:2]):
            count = args[2] if len(args) == 3 else -1
            if type(count) is not int:
                return UNKNOWN
            hits = owner.count(args[0]) if count < 0 else min(owner.count(args[0]), count)
            if len(owner) + hits * max(0, len(args[1]) - len(args[0])) > limits.MAX_TEXT:
                raise _Limit()
            return owner.replace(args[0], args[1], count)
        if name == "join" and len(args) == 1 and isinstance(args[0], tuple) and all(isinstance(a, str) for a in args[0]):
            if sum(map(len, args[0])) + len(owner) * max(0, len(args[0]) - 1) > limits.MAX_TEXT:
                raise _Limit()
            return owner.join(args[0])
        if name in {"split", "rsplit"} and len(args) <= 2:
            sep = args[0] if args else None
            limit = args[1] if len(args) == 2 else -1
            if (sep is None or isinstance(sep, str)) and sep != "" and type(limit) is int:
                parts = getattr(owner, name)(sep, min(limit, limits.MAX_ITEMS) if limit >= 0 else limits.MAX_ITEMS)
                if len(parts) > limits.MAX_ITEMS:
                    raise _Limit()
                return tuple(parts)
        return UNKNOWN

    @staticmethod
    def _argument(args, kwargs, name, position, default=UNKNOWN):
        if name in kwargs:
            return kwargs[name] if position >= len(args) else UNKNOWN
        return args[position] if position < len(args) else default

    def _call(self, node, env, path):
        name = node.func.attr if isinstance(node.func, ast.Attribute) else getattr(node.func, "id", "")
        owner = self._expr(node.func.value, env, path) if isinstance(node.func, ast.Attribute) else UNKNOWN
        function = self._attr(owner, name) if isinstance(node.func, ast.Attribute) else self._expr(node.func, env, path)
        args = []
        for item in node.args:
            value = self._expr(item.value if isinstance(item, ast.Starred) else item, env, path)
            if isinstance(item, ast.Starred):
                if not isinstance(value, tuple):
                    self._diagnostic("CALL_ARGUMENTS_UNKNOWN", path, node)
                    return UNKNOWN
                args.extend(value)
            else:
                args.append(value)
        kwargs = {}
        unknown_bindings = False
        for item in node.keywords:
            value = self._expr(item.value, env, path)
            if item.arg:
                if item.arg in kwargs:
                    self._diagnostic("CALL_ARGUMENTS_UNKNOWN", path, node)
                    return UNKNOWN
                kwargs[item.arg] = value
            elif isinstance(value, dict) and all(isinstance(key, str) for key in value):
                if kwargs.keys() & value.keys():
                    self._diagnostic("CALL_ARGUMENTS_UNKNOWN", path, node)
                    return UNKNOWN
                kwargs.update(value)
            elif (
                # The positional SQL statement is independent of runtime bind
                # values. Do not extend this exception to user-defined wrappers
                # or to calls where kwargs could supply the destination.
                not self.pure
                and isinstance(node.func, ast.Attribute)
                and name in {"execute", "executemany", "exec_driver_sql", "copy_expert", "copy"}
                and (owner is UNKNOWN or isinstance(owner, _Receiver) and owner.kind in {
                    "engine", "connection", "cursor", "session"
                })
                and args and isinstance(args[0], (str, _SqlText, _SqlFragment, _Dml))
                and (value is UNKNOWN or isinstance(value, dict) and _MISSING in value
                     and all(key is _MISSING or isinstance(key, str) for key in value))
            ):
                unknown_bindings = True
            else:
                self._diagnostic("CALL_ARGUMENTS_UNKNOWN", path, node)
                return UNKNOWN
        if len(args) + len(kwargs) > limits.MAX_ITEMS:
            raise _Limit()
        if unknown_bindings:
            # _method_call still validates the receiver and _sql/_orm still
            # require a proven target. Unknown SQL identifiers remain unknown.
            return self._method_call(owner, name, args, kwargs, path, node)
        if owner is _BLOCKED_IMPORT or function is _BLOCKED_IMPORT:
            return _BLOCKED_IMPORT
        if owner is _OPAQUE or function is _OPAQUE:
            return _OPAQUE
        if isinstance(node.func, ast.Name) and function is UNKNOWN and name not in env and name not in self._module(path).bindings:
            if name == "super" and self.stack:
                current = self.stack[-1]
                declaration = self._node(current)
                if not isinstance(declaration, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    return UNKNOWN
                params = declaration.args.posonlyargs + declaration.args.args
                receiver = env.get(params[0].arg, UNKNOWN) if params else UNKNOWN
                if len(args) == 2 and not kwargs:
                    base, receiver = args
                    if self._class_symbol(base) and self._class_symbol(receiver):
                        return _Super(base, receiver)
                elif not args and not kwargs and current.owner and self._class_symbol(receiver):
                    owner_parts = current.owner.split(".")
                    base = _Symbol(current.path, owner_parts[-1], ".".join(owner_parts[:-1]), definition=current.definition)
                    return _Super(base, receiver)
            if name == "getattr" and len(args) in (2, 3) and isinstance(args[1], str) and not kwargs:
                # A default applies only to a known absent member, not an unknown value.
                if len(args) == 3 and self._class_symbol(args[0]) and self._class_member(args[0], args[1]) is _MISSING:
                    if not isinstance(args[0], _Instance) or args[1] not in args[0].attrs:
                        return args[2]
                return self._attr(args[0], args[1])
            if name == "type" and len(args) == 1 and not kwargs and isinstance(args[0], _Instance):
                return args[0].model
            if name == "str" and len(args) == 1 and not kwargs:
                return self._format_value(args[0], "", ord("s"))
            if name == "dict" and len(args) <= 1 and (not args or isinstance(args[0], dict)):
                value = {**(args[0] if args else {}), **kwargs}
                if len(value) > limits.MAX_ITEMS:
                    raise _Limit()
                return value
            if name in {"tuple", "list"} and len(args) <= 1 and not kwargs:
                return tuple(args[0]) if args and isinstance(args[0], (tuple, dict)) else () if not args else UNKNOWN
            if name == "zip" and all(isinstance(value, tuple) for value in args) and not kwargs:
                return tuple(zip(*args))
            if name == "enumerate" and len(args) in (1, 2) and isinstance(args[0], tuple) and not kwargs and (len(args) == 1 or type(args[1]) is int):
                return tuple(enumerate(args[0], args[1] if len(args) == 2 else 0))
            if name == "range" and 1 <= len(args) <= 3 and all(type(value) is int for value in args) and not kwargs:
                try:
                    values = range(*args)
                    if len(values) > limits.MAX_ITEMS:
                        raise _Limit()
                    return tuple(values)
                except (ValueError, OverflowError):
                    return UNKNOWN
        if isinstance(owner, dict):
            return self._dict_call(owner, name, args, kwargs)
        if isinstance(owner, str):
            if _UNKNOWN_TEXT.lower() in owner.lower() and name not in {"format", "format_map"}:
                return UNKNOWN
            return self._string_call(owner, name, args, kwargs)
        handled, extension = self._call_extension(function, args, kwargs, path, node)
        if handled:
            return extension
        if isinstance(function, _LocalFunction):
            return self._invoke(function, args, kwargs)
        if isinstance(function, (_Symbol, _Bound)):
            symbol = function.function if isinstance(function, _Bound) else function
            if isinstance(self._node(symbol), ast.ClassDef):
                return self._construct(symbol, args, kwargs)
            return self._invoke(function, args, kwargs)
        if isinstance(function, _External):
            result = self._external_call(function, args, kwargs, path, node)
            if result is UNKNOWN and not self.pure and function.name not in {"psycopg2.extras.execute_values", "psycopg2.extras.execute_batch", "pandas.io.sql.to_sql", "pandas.DataFrame.to_sql", "pandas.core.frame.DataFrame.to_sql"}:
                self._forget_arguments([*args, *kwargs.values()])
            return result
        if isinstance(function, _Method):
            return self._method_call(function.receiver, function.name, args, kwargs, path, node)
        if isinstance(function, _Receiver) and function.kind == "session_factory":
            return _Receiver("session")
        if self.pure:
            return UNKNOWN
        # Legacy untyped dataframe/cursor arguments remain supported. Do not
        # guess writes for known non-writer objects, including local classes.
        if owner is UNKNOWN and isinstance(node.func, ast.Attribute):
            if name not in {"to_sql", "execute", "executemany", "exec_driver_sql", "copy_expert", "copy_from", "copy", "add", "add_all", "bulk_insert_mappings", "bulk_update_mappings", "bulk_save_objects", "delete", "merge"}:
                self._forget_arguments([*args, *kwargs.values()])
            return self._method_call(owner, name, args, kwargs, path, node)
        if isinstance(owner, (_Symbol, _Instance, _Namespace, _Super, _Metadata, _Base)):
            self._forget_arguments([owner, *args, *kwargs.values()])
            return _OPAQUE
        if function is UNKNOWN and name not in {"super", "getattr", "type", "str", "dict"}:
            self._forget_arguments([*args, *kwargs.values()])
        return UNKNOWN
