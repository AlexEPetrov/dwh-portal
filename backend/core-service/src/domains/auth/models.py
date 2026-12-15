from __future__ import annotations

from dataclasses import dataclass, field


@dataclass(frozen=True)
class Account:
    """Opaque local identity without personal data fields."""

    id: str
    roles: tuple[str, ...] = field(default_factory=tuple)


@dataclass(frozen=True)
class CredentialAccount(Account):
    """Account that can authenticate with a shared secret (test/local phase)."""

    password: str = ""
