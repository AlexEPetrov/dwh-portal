from __future__ import annotations

import ast

from domains.catalog.analysis.python import limits
from domains.catalog.analysis.python.values import (
    UNKNOWN,
    _BREAK,
    _CONTINUE,
    _UNKNOWN_TEXT,
    _MISSING,
    _Symbol,
    _Bound,
    _Receiver,
    _Instance,
    _Limit,
    _LocalFunction,
)


class Interpreter:
    def _locals(self, node):
        names = set()
        pending = list(node.body)
        while pending:
            child = pending.pop()
            self._tick()
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                names.add(child.name)
                continue
            if isinstance(child, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                continue
            if isinstance(child, ast.Name) and isinstance(child.ctx, (ast.Store, ast.Del)):
                names.add(child.id)
            elif isinstance(child, (ast.Import, ast.ImportFrom)):
                names.update(alias.asname or alias.name.split(".")[0] for alias in child.names if alias.name != "*")
            elif isinstance(child, ast.ExceptHandler) and child.name:
                names.add(child.name)
            elif isinstance(child, (ast.Global, ast.Nonlocal)):
                # The local model cannot safely update module/nonlocal state.
                names.update(child.names)
            pending.extend(ast.iter_child_nodes(child))
        return names

    def _invoke(self, function, args, kwargs, *, entry=False):
        local = function if isinstance(function, _LocalFunction) else None
        symbol = (_Symbol(local.path, local.node.name, definition=local.node.lineno) if local
                  else function.function if isinstance(function, _Bound) else function)
        node = local.node if local else self._node(symbol)
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return UNKNOWN
        if symbol in self.stack:
            self._diagnostic("CALL_CYCLE", symbol.path, node)
            return UNKNOWN
        self.calls += 1
        if self.calls > limits.MAX_CALLS or len(self.stack) >= limits.MAX_DEPTH:
            raise _Limit()
        params = node.args.posonlyargs + node.args.args
        values = ([function.receiver] if isinstance(function, _Bound) else []) + args
        env = dict(local.closure) if local else {}
        env.update({name: UNKNOWN for name in self._locals(node)})
        env.update({param.arg: UNKNOWN for param in params + node.args.kwonlyargs})
        defaults = set()
        previous = self.cutoffs.get(symbol.path)
        self.cutoffs[symbol.path] = node.lineno
        self.pure += 1
        try:
            for param, default in zip(params[-len(node.args.defaults):], node.args.defaults):
                env[param.arg] = self._expr(default, local.definition_env if local else {}, symbol.path)
                defaults.add(param.arg)
            for param, default in zip(node.args.kwonlyargs, node.args.kw_defaults):
                if default is not None:
                    env[param.arg] = self._expr(default, local.definition_env if local else {}, symbol.path)
                    defaults.add(param.arg)
        finally:
            self.pure -= 1
            if previous is None:
                self.cutoffs.pop(symbol.path, None)
            else:
                self.cutoffs[symbol.path] = previous
        bound = {param.arg for param, value in zip(params, values)}
        env.update({param.arg: value for param, value in zip(params, values)})
        invalid = len(values) > len(params) and node.args.vararg is None
        if node.args.vararg:
            env[node.args.vararg.arg] = tuple(values[len(params):])
        extras = {}
        keyword_params = {param.arg for param in node.args.args + node.args.kwonlyargs}
        for name, value in kwargs.items():
            if name in keyword_params:
                if name in bound:
                    invalid = True
                env[name] = value
                bound.add(name)
            else:
                extras[name] = value
        if extras and node.args.kwarg is None:
            invalid = True
        if node.args.kwarg:
            env[node.args.kwarg.arg] = extras
        if not entry and any(param.arg not in bound | defaults for param in params + node.args.kwonlyargs):
            invalid = True
        if invalid:
            self._diagnostic("CALL_ARGUMENTS_UNKNOWN", symbol.path, node)
            return UNKNOWN
        for param in params + node.args.kwonlyargs:
            if env[param.arg] is UNKNOWN:
                env[param.arg] = self._annotation(param.annotation, symbol.path)
        # Calls during module/class initialization must see the bindings that
        # exist at that point, not a later reassignment in the source file.
        self.stack.append(symbol)
        try:
            returned, value = self._block(node.body, env, symbol.path)
            if isinstance(function, _Bound) and isinstance(function.receiver, _Instance) and params:
                receiver = env.get(params[0].arg)
                if isinstance(receiver, _Instance) and receiver is not function.receiver:
                    function.receiver.attrs.clear()
                    function.receiver.attrs.update(receiver.attrs)
            return (value if value is not _BREAK and value is not _CONTINUE else UNKNOWN) if returned else None
        finally:
            self.stack.pop()

    def _mask_descendants(self, value, origin):
        """On a fresh source evaluation, discard mutated nested values only."""
        paths = self.invalidated_descendants.get(origin, ())
        for trail in sorted(paths, key=len):
            current = value
            for key in trail[:-1]:
                if not isinstance(current, dict) or key not in current:
                    break
                current = current[key]
            else:
                if isinstance(current, dict) and trail[-1] in current:
                    current[trail[-1]] = UNKNOWN
        return value

    def _track_origin(self, value, origin, seen=None, trail=()):
        seen = set() if seen is None else seen
        if id(value) in seen or not isinstance(value, (dict, tuple, _Instance)):
            return
        # Track every alias path, not just the first path through the value.
        # The recursion stack still prevents cycles; _tick bounds alias fanout.
        seen = seen | {id(value)}
        self._tick()
        if isinstance(value, (dict, _Instance)):
            _, origins = self.mutable_origins.setdefault(id(value), (value, set()))
            origins.add((origin, trail))
        if isinstance(value, dict):
            for key, child in value.items():
                child_trail = (*trail, key) if trail is not None and key is not _MISSING else None
                self._track_origin(child, origin, seen, child_trail)
        else:
            children = value.attrs.values() if isinstance(value, _Instance) else value
            for child in children:
                # Unknown container semantics: invalidate the entire origin.
                self._track_origin(child, origin, seen, None)

    def _mark_mutated(self, value):
        if self.pure:
            return
        entry = self.mutable_origins.get(id(value))
        if entry:
            for origin, trail in entry[1]:
                kind, owner, name = origin
                if trail:
                    paths = self.invalidated_descendants.setdefault(origin, set())
                    if len(paths) >= limits.MAX_ITEMS and trail not in paths:
                        # Fall back to invalidating the whole origin at the cap.
                        paths.clear()
                    else:
                        paths.add(trail)
                        continue
                if kind == "module":
                    self.invalidated_globals.add((owner, name))
                else:
                    self.invalidated_members.add((owner, name))

    @staticmethod
    def _invalidate_dict(value):
        for key in value:
            value[key] = UNKNOWN
        value[_MISSING] = UNKNOWN

    def _forget_arguments(self, values):
        if self.pure:
            return
        seen = set()
        def forget(value):
            if id(value) in seen:
                return
            seen.add(id(value))
            self._tick()
            if isinstance(value, dict):
                self._mark_mutated(value)
                for item in tuple(value.values()):
                    forget(item)
                self._invalidate_dict(value)
            elif isinstance(value, _Instance):
                self._mark_mutated(value)
                for item in tuple(value.attrs.values()):
                    forget(item)
                for key in value.attrs:
                    value.attrs[key] = UNKNOWN
                value.attrs[_MISSING] = UNKNOWN
            elif isinstance(value, tuple):
                for item in value:
                    forget(item)
        for value in values:
            forget(value)

    def _assign(self, target, value, env, path):
        if isinstance(target, ast.Name):
            env[target.id] = value
        elif isinstance(target, (ast.Tuple, ast.List)):
            values = value if isinstance(value, (tuple, list)) else ()
            stars = [index for index, item in enumerate(target.elts) if isinstance(item, ast.Starred)]
            if not stars and len(values) == len(target.elts):
                for item, part in zip(target.elts, values):
                    self._assign(item, part, env, path)
            elif len(stars) == 1 and len(values) >= len(target.elts) - 1:
                index = stars[0]
                tail = len(target.elts) - index - 1
                parts = (*values[:index], tuple(values[index:len(values)-tail]), *values[len(values)-tail:])
                for item, part in zip(target.elts, parts):
                    self._assign(item.value if isinstance(item, ast.Starred) else item, part, env, path)
            else:
                for name in self._target_names(target):
                    env[name] = UNKNOWN
        elif isinstance(target, ast.Attribute):
            owner = self._expr(target.value, env, path)
            if isinstance(owner, _Instance):
                self._mark_mutated(owner)
                if len(owner.attrs) >= limits.MAX_ITEMS and target.attr not in owner.attrs:
                    raise _Limit()
                owner.attrs[target.attr] = value
            elif isinstance(owner, _Symbol):
                # Runtime class/module assignment may change the identity on
                # every subsequent access. Never resurrect its source default.
                if not self.pure:
                    if owner.name:
                        self.invalidated_members.add((owner, target.attr))
                    else:
                        self.invalidated_globals.add((owner.path, target.attr))
                self._diagnostic("STATEMENT_UNSUPPORTED", path, target)
        elif isinstance(target, ast.Subscript):
            owner = self._expr(target.value, env, path)
            key = self._expr(target.slice, env, path)
            if isinstance(owner, dict):
                self._mark_mutated(owner)
                if len(owner) >= limits.MAX_ITEMS and (not isinstance(key, (str, int)) or key not in owner):
                    raise _Limit()
                if isinstance(key, (str, int)):
                    owner[key] = value
                else:
                    self._invalidate_dict(owner)

    @staticmethod
    def _known_truth(value):
        """Only literal values have a safe Python truth value in this domain."""
        return type(value) in (bool, int, str, tuple, dict, type(None)) and (
            not isinstance(value, str) or _UNKNOWN_TEXT.lower() not in value.lower()
        )

    def _fork(self, env):
        # Copy nested mutable abstract values while preserving sentinel identity.
        memo = {}

        def clone(value):
            if isinstance(value, dict):
                if id(value) not in memo:
                    memo[id(value)] = {}
                    memo[id(value)].update({key: clone(item) for key, item in value.items()})
                    if id(value) in self.mutable_origins:
                        self.mutable_origins[id(memo[id(value)])] = (memo[id(value)], set(self.mutable_origins[id(value)][1]))
                return memo[id(value)]
            if isinstance(value, _Instance):
                if id(value) not in memo:
                    memo[id(value)] = _Instance(value.model)
                    memo[id(value)].attrs.update({key: clone(item) for key, item in value.attrs.items()})
                    if id(value) in self.mutable_origins:
                        self.mutable_origins[id(memo[id(value)])] = (memo[id(value)], set(self.mutable_origins[id(value)][1]))
                return memo[id(value)]
            if isinstance(value, tuple):
                return tuple(clone(item) for item in value)
            return value

        return {key: clone(value) for key, value in env.items()}

    @staticmethod
    def _merge(env, branches):
        keys = set().union(*(branch.keys() for branch in branches))
        for key in keys:
            values = [branch.get(key, UNKNOWN) for branch in branches]
            if all(isinstance(value, _Instance) for value in values) and all(value.model == values[0].model for value in values):
                attrs = {}
                for name in set().union(*(value.attrs.keys() for value in values)):
                    members = [value.attrs.get(name, UNKNOWN) for value in values]
                    attrs[name] = members[0] if all(member == members[0] for member in members) else UNKNOWN
                env[key] = _Instance(values[0].model, attrs)
            else:
                env[key] = values[0] if all(value == values[0] for value in values) else UNKNOWN

    def _forget_mutations(self, env, statements, path):
        """Discard facts that may be invalidated by an unmodeled execution path."""
        pending = list(statements)
        has_call = False
        while pending:
            node = pending.pop()
            self._tick()
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                env[node.name] = UNKNOWN
                continue
            if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
                env[node.id] = UNKNOWN
            elif isinstance(node, (ast.Attribute, ast.Subscript)) and isinstance(node.ctx, (ast.Store, ast.Del)):
                root = node.value
                while isinstance(root, (ast.Attribute, ast.Subscript)):
                    root = root.value
                if isinstance(root, ast.Name):
                    env[root.id] = UNKNOWN
            elif isinstance(node, ast.Call):
                has_call = True
            elif isinstance(node, ast.MatchAs) and node.name:
                env[node.name] = UNKNOWN
            elif isinstance(node, ast.MatchStar) and node.name:
                env[node.name] = UNKNOWN
            elif isinstance(node, ast.MatchMapping) and node.rest:
                env[node.rest] = UNKNOWN
            pending.extend(ast.iter_child_nodes(node))
        if has_call:
            # Unknown calls may mutate aliased mutable values; literals and
            # source symbols remain useful when no assignment changed them.
            for key, value in env.items():
                if isinstance(value, (dict, _Instance, tuple)):
                    env[key] = UNKNOWN

    def _block(self, statements, env, path):
        for node in statements:
            self._tick()
            if isinstance(node, (ast.Assign, ast.AnnAssign)):
                value = self._expr(node.value, env, path)
                for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                    self._assign(target, value, env, path)
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                for name, binding in self._imports_for(node, path, self._module(path)).items():
                    env[name] = self._value(binding) if isinstance(binding, _Symbol) else binding
            elif isinstance(node, ast.AugAssign):
                value = self._expr(ast.BinOp(left=node.target, op=node.op, right=node.value), env, path)
                self._assign(node.target, value, env, path)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                env[node.name] = self._declare_function(node, env, path)
            elif isinstance(node, (ast.Global, ast.Nonlocal)):
                self._diagnostic("STATEMENT_UNSUPPORTED", path, node)
                return True, UNKNOWN
            elif isinstance(node, ast.Expr):
                if not isinstance(node.value, ast.Constant):
                    self._expr(node.value, env, path)
            elif isinstance(node, ast.Return):
                return True, self._expr(node.value, env, path)
            elif isinstance(node, ast.Break):
                return True, _BREAK
            elif isinstance(node, ast.Continue):
                return True, _CONTINUE
            elif isinstance(node, (ast.For, ast.AsyncFor)):
                values = self._expr(node.iter, env, path)
                if isinstance(values, dict):
                    values = tuple(values)
                if not isinstance(values, (tuple, list)):
                    # The loop can be empty or execute an arbitrary number of
                    # times. Keep its evidence, but do not guess post-loop state.
                    self._diagnostic("DYNAMIC_LOOP", path, node)
                    branch = self._fork(env)
                    self._assign(node.target, UNKNOWN, branch, path)
                    self._block(node.body, branch, path)
                    self._forget_mutations(env, [node.target, *node.body, *node.orelse], path)
                    self._block(node.orelse, self._fork(env), path)
                    continue
                if len(values) > limits.MAX_ITEMS:
                    raise _Limit()
                for value in values:
                    self.iterations += 1
                    if self.iterations > limits.MAX_ITERATIONS:
                        raise _Limit()
                    self._assign(node.target, value, env, path)
                    stopped, result = self._block(node.body, env, path)
                    if stopped:
                        if result is _BREAK:
                            break
                        if result is _CONTINUE:
                            continue
                        return stopped, result
                else:
                    stopped, result = self._block(node.orelse, env, path)
                    if stopped:
                        return stopped, result
            elif isinstance(node, ast.If):
                test = self._expr(node.test, env, path)
                if self._known_truth(test):
                    returned, value = self._block(node.body if test else node.orelse, env, path)
                    if returned:
                        return returned, value
                else:
                    branches = []
                    exits = []
                    for branch in (node.body, node.orelse):
                        branch_env = self._fork(env)
                        stopped, value = self._block(branch, branch_env, path)
                        if stopped:
                            exits.append(value)
                        else:
                            branches.append(branch_env)
                    if not branches:
                        if exits[0] is exits[1] or exits[0] == exits[1]:
                            return True, exits[0]
                        self._diagnostic("CONTROL_FLOW_UNKNOWN", path, node)
                        return True, UNKNOWN
                    self._merge(env, branches)
                    if exits:
                        self._diagnostic("CONTROL_FLOW_UNKNOWN", path, node)
            elif isinstance(node, (ast.With, ast.AsyncWith)):
                for item in node.items:
                    value = self._expr(item.context_expr, env, path)
                    if item.optional_vars is not None:
                        # Known SQLAlchemy/driver sessions, connections and cursors
                        # return themselves from their context manager. Do not
                        # assume arbitrary managers implement that protocol.
                        entered = value if isinstance(value, _Receiver) and value.kind in {"session", "connection", "cursor"} else UNKNOWN
                        if entered is UNKNOWN:
                            context_value = getattr(self, "_io_context_value", None)
                            if context_value is not None:
                                entered = context_value(value)
                        self._assign(item.optional_vars, entered, env, path)
                returned, value = self._block(node.body, env, path)
                if returned:
                    return returned, value
            elif isinstance(node, ast.Try):
                # Exception flow is not modeled precisely. Do not promote
                # values from the normal path into exception/finally paths.
                normal = self._fork(env)
                stopped, value = self._block(node.body, normal, path)
                if not stopped:
                    stopped, value = self._block(node.orelse, normal, path)
                branches = [] if stopped else [normal]
                exits = [value] if stopped else []
                for handler in node.handlers:
                    branch = {key: UNKNOWN for key in env.keys() | normal.keys()}
                    if handler.name:
                        branch[handler.name] = UNKNOWN
                    handler_stop, handler_value = self._block(handler.body, branch, path)
                    if handler_stop:
                        exits.append(handler_value)
                    else:
                        branches.append(branch)
                if node.handlers:
                    self._diagnostic("CONTROL_FLOW_UNKNOWN", path, node)
                if node.finalbody:
                    final_env = self._fork(normal) if not node.handlers else {
                        key: UNKNOWN for key in env.keys() | normal.keys()
                    }
                    final_stop, final_value = self._block(node.finalbody, final_env, path)
                    if final_stop:
                        return final_stop, final_value
                    if branches:
                        self._merge(env, [final_env])
                elif branches:
                    self._merge(env, branches)
                if not branches:
                    return True, exits[0] if all(v == exits[0] for v in exits) else UNKNOWN
            elif isinstance(node, ast.While):
                while True:
                    test = self._expr(node.test, env, path)
                    if not self._known_truth(test):
                        self._diagnostic("DYNAMIC_LOOP", path, node)
                        branch = self._fork(env)
                        self._block(node.body, branch, path)
                        # A dynamic loop may execute zero or many times. The
                        # else path is reachable unless it leaves via break.
                        self._forget_mutations(env, node.body, path)
                        self._block(node.orelse, self._fork(env), path)
                        self._forget_mutations(env, node.orelse, path)
                        break
                    if not test:
                        stopped, value = self._block(node.orelse, env, path)
                        if stopped:
                            return stopped, value
                        break
                    self.iterations += 1
                    if self.iterations > limits.MAX_ITERATIONS:
                        raise _Limit()
                    stopped, value = self._block(node.body, env, path)
                    if stopped and value is _BREAK:
                        break
                    if stopped and value is not _CONTINUE:
                        return stopped, value
            elif isinstance(node, ast.Assert):
                test = self._expr(node.test, env, path)
                if self._known_truth(test) and not test:
                    return True, UNKNOWN
                if not self._known_truth(test):
                    self._diagnostic("CONTROL_FLOW_UNKNOWN", path, node)
            elif isinstance(node, ast.Delete):
                for target in node.targets:
                    self._assign(target, UNKNOWN, env, path)
            elif isinstance(node, ast.Raise):
                self._expr(node.exc, env, path)
                self._diagnostic("CONTROL_FLOW_UNKNOWN", path, node)
                return True, UNKNOWN
            elif not isinstance(node, (ast.Pass, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                self._diagnostic("STATEMENT_UNSUPPORTED", path, node)
                self._forget_mutations(env, [node], path)
        return False, UNKNOWN
