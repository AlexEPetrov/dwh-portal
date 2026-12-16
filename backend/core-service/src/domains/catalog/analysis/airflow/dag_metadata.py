"""Airflow DAG identification and display metadata, not write inference."""
from __future__ import annotations
import ast
from dataclasses import dataclass

from domains.catalog.analysis.source_policy import parse_source


@dataclass(frozen=True)
class DagMeta:
    dag_id: str | None = None
    description: str | None = None


def _path(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        parent = _path(node.value)
        return f"{parent}.{node.attr}" if parent else ""
    return ""


def _constant(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def inspect_dag(tree: ast.Module) -> tuple[bool, DagMeta]:
    aliases = {}
    for statement in tree.body:
        if isinstance(statement, ast.Import):
            for alias in statement.names:
                aliases[alias.asname or alias.name.split('.')[0]] = alias.name if alias.asname else alias.name.split('.')[0]
        elif isinstance(statement, ast.ImportFrom) and statement.module and not statement.level:
            for alias in statement.names:
                aliases[alias.asname or alias.name] = f"{statement.module}.{alias.name}"

    def is_dag(node):
        name = _path(node)
        first, _, tail = name.partition('.')
        qualified = aliases.get(first, first) + ('.' + tail if tail else '')
        return qualified in {"DAG", "dag"} or (
            qualified.startswith("airflow.") and qualified.rsplit('.', 1)[-1] in {"DAG", "dag"}
        )

    # Do not treat a DAG appearing only in a __main__ test block as a real DAG.
    found = False
    for statement in tree.body:
        if isinstance(statement, ast.If) and any(
            isinstance(node, ast.Constant) and node.value == "__main__"
            for node in ast.walk(statement.test)
        ):
            continue
        for node in ast.walk(statement):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and any(
                is_dag(item.func if isinstance(item, ast.Call) else item) for item in node.decorator_list
            ):
                found = True
            if not isinstance(node, ast.Call) or not is_dag(node.func):
                continue
            found = True
            values = {item.arg: _constant(item.value) for item in node.keywords if item.arg}
            dag_id = values.get('dag_id') or (_constant(node.args[0]) if node.args else None)
            description = values.get('description')
            if dag_id or description:
                return True, DagMeta(dag_id, ' '.join(description.split()) if description else None)
    return found, DagMeta()


def parse_dag_meta(text: str) -> DagMeta:
    try:
        return inspect_dag(parse_source(text, '<dag>'))[1]
    except SyntaxError:
        return DagMeta()
