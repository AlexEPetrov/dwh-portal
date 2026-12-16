from __future__ import annotations

import string
from collections.abc import Iterable
from pathlib import Path

from domains.catalog.analysis.python.values import (
    AmbiguousModule,
)


class PythonModuleRoots:
    """Normalize Python-only roots and resolve sources without search-order wins."""

    def __init__(self, roots: Path | Iterable[Path]):
        self.roots: list[Path] = []
        self.invalid: list[str] = []
        seen: set[Path] = set()
        for index, raw in enumerate([roots] if isinstance(roots, Path) else roots, 1):
            try:
                root = raw.resolve()
                if root in seen:
                    continue
                seen.add(root)
                if not root.is_dir():
                    self.invalid.append(f"root_{index}")
                    continue
                self.roots.append(root)
            except (OSError, ValueError, RuntimeError):
                self.invalid.append(f"root_{index}")

    @classmethod
    def from_setting(cls, value: str | None) -> PythonModuleRoots:
        """Split the existing string setting; empty components are not roots."""
        return cls(Path(part.strip()) for part in (value or "").split(";") if part.strip())

    def owner(self, path: Path) -> Path | None:
        """Use the most specific configured root for overlapping source trees."""
        try:
            resolved = path.resolve()
        except (OSError, ValueError, RuntimeError):
            return None
        owners = [root for root in self.roots if resolved.is_relative_to(root)]
        return max(owners, key=lambda root: len(root.parts)) if owners else None

    def label(self, path: Path) -> str:
        """Return portable provenance, never a host-specific absolute path."""
        root = self.owner(path)
        if root is None:
            return "<outside_python_roots>"
        relative = path.resolve().relative_to(root).as_posix()
        return relative if len(self.roots) == 1 else f"root_{self.roots.index(root) + 1}/{relative}"

    def _candidate(self, base: Path, root: Path) -> Path | None:
        try:
            for path in (base.with_suffix(".py"), base / "__init__.py"):
                if path.is_file() and path.resolve().is_relative_to(root):
                    return path.resolve()
        except (OSError, ValueError, RuntimeError):
            return None
        return None

    def namespace(self, spec: str) -> bool:
        """Recognize confined namespace directories without executing packages."""
        return any(
            (base := root.joinpath(*spec.split("."))).is_dir()
            and base.resolve().is_relative_to(root)
            for root in self.roots
        )

    def resolve(self, spec: str, from_file: Path | None = None, level: int = 0) -> Path | None:
        """Anchor relative imports; reject collisions in absolute module prefixes."""
        parts = spec.split(".") if spec else []
        if any(not part.isidentifier() for part in parts):
            return None
        if level:
            root = self.owner(from_file) if from_file is not None else None
            if root is None:
                return None
            base = from_file.resolve().parent
            for _ in range(level - 1):
                base = base.parent
            if not base.is_relative_to(root):
                return None
            return self._candidate(base.joinpath(*parts), root)
        if not parts:
            return None
        # A regular package owns its children. Namespace packages may span
        # roots, but a child from a different tree cannot complete a regular one.
        package_dir = None
        for length in range(1, len(parts) + 1):
            hits = {
                candidate
                for root in self.roots
                if (candidate := self._candidate(root.joinpath(*parts[:length]), root)) is not None
            }
            if len(hits) > 1:
                raise AmbiguousModule(spec)
            hit = next(iter(hits), None)
            if hit is not None and package_dir is not None and not hit.is_relative_to(package_dir):
                raise AmbiguousModule(spec)
            if length == len(parts):
                return hit
            if hit is not None:
                if hit.name != "__init__.py":
                    return None
                package_dir = hit.parent
        return None
