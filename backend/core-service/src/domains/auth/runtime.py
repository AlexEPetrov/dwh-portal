from __future__ import annotations

from functools import lru_cache

from domains.auth.env_directory import EnvIdentityDirectory, parse_users_spec
from domains.auth.models import CredentialAccount
from domains.auth.ports import IdentityDirectory
from settings.auth import AuthSettings


def _legacy_accounts(settings: AuthSettings) -> list[CredentialAccount]:
    """Preserve Phase-1 local/viewer env keys as opaque accounts."""
    accounts: list[CredentialAccount] = []
    if settings.local_username and settings.local_password:
        accounts.append(
            CredentialAccount(
                id=settings.local_username,
                password=settings.local_password,
                roles=("admin",),
            )
        )
    if settings.viewer_username and settings.viewer_password:
        accounts.append(
            CredentialAccount(
                id=settings.viewer_username,
                password=settings.viewer_password,
                roles=("viewer",),
            )
        )
    return accounts


@lru_cache(maxsize=1)
def get_identity_directory() -> IdentityDirectory:
    """Build the active identity directory.

    Swap this factory later for OIDC/LDAP without changing routers.
    """
    settings = AuthSettings()
    accounts = list(parse_users_spec(settings.users))
    legacy = _legacy_accounts(settings)
    known_ids = {account.id for account in accounts}
    for account in legacy:
        if account.id not in known_ids:
            accounts.append(account)
    return EnvIdentityDirectory(accounts)


def reset_identity_directory_cache() -> None:
    """Test helper to rebuild directory after env changes."""
    get_identity_directory.cache_clear()
