from __future__ import annotations

from typing import Protocol

from domains.auth.models import Account


class IdentityDirectory(Protocol):
    """Swappable identity source for portal principals.

    Current implementation is env-backed opaque test accounts.
    A future OIDC/LDAP/Keycloak adapter should implement the same
    surface so API/session wiring stays unchanged.
    """

    def authenticate(self, username: str, password: str) -> Account | None:
        """Validate credentials and return an opaque account, or None."""

    def resolve(self, subject: str) -> Account | None:
        """Resolve a session/API subject id to an account, or None."""
