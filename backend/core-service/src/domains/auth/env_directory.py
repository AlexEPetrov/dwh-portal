from __future__ import annotations

import json
from typing import Iterable

from domains.auth.models import Account, CredentialAccount


def parse_users_spec(raw: str) -> list[CredentialAccount]:
    """Parse APP_AUTH_USERS into opaque credential accounts.

    Supported formats:
    - CSV: ``id:password:role`` or ``id:password:role1+role2`` (comma-separated)
    - JSON: ``[{"id":"t01","password":"...","roles":["viewer"]}, ...]``
    """
    text = (raw or "").strip()
    if not text:
        return []
    if text.startswith("["):
        return _parse_users_json(text)
    return _parse_users_csv(text)


def _parse_users_json(text: str) -> list[CredentialAccount]:
    payload = json.loads(text)
    if not isinstance(payload, list):
        raise ValueError("APP_AUTH_USERS JSON must be a list")
    accounts: list[CredentialAccount] = []
    for item in payload:
        if not isinstance(item, dict):
            raise ValueError("APP_AUTH_USERS JSON items must be objects")
        account_id = str(item.get("id") or "").strip()
        password = str(item.get("password") or "")
        roles_raw = item.get("roles") or []
        if not account_id or not password:
            raise ValueError("APP_AUTH_USERS JSON items require non-empty id and password")
        if isinstance(roles_raw, str):
            roles = _split_roles(roles_raw)
        elif isinstance(roles_raw, list):
            roles = tuple(str(role).strip() for role in roles_raw if str(role).strip())
        else:
            raise ValueError("APP_AUTH_USERS roles must be a string or list")
        accounts.append(CredentialAccount(id=account_id, password=password, roles=roles))
    return accounts


def _parse_users_csv(text: str) -> list[CredentialAccount]:
    accounts: list[CredentialAccount] = []
    for chunk in text.split(","):
        entry = chunk.strip()
        if not entry:
            continue
        try:
            account_id, rest = entry.split(":", 1)
            password, roles_part = rest.rsplit(":", 1)
        except ValueError as exc:
            raise ValueError(
                "APP_AUTH_USERS CSV entries must be id:password:role[+role]"
            ) from exc
        account_id = account_id.strip()
        password = password.strip()
        if not account_id or not password:
            raise ValueError("APP_AUTH_USERS CSV entries require non-empty id and password")
        accounts.append(
            CredentialAccount(id=account_id, password=password, roles=_split_roles(roles_part))
        )
    return accounts


def _split_roles(raw: str) -> tuple[str, ...]:
    return tuple(role.strip() for role in raw.replace("|", "+").split("+") if role.strip())


class EnvIdentityDirectory:
    """In-memory identity directory built from env credentials (no PII store)."""

    def __init__(self, accounts: Iterable[CredentialAccount]) -> None:
        by_id: dict[str, CredentialAccount] = {}
        for account in accounts:
            if account.id in by_id:
                raise ValueError(f"Duplicate auth account id: {account.id}")
            by_id[account.id] = account
        self._accounts = by_id

    def authenticate(self, username: str, password: str) -> Account | None:
        account = self._accounts.get(username)
        if account is None or account.password != password:
            return None
        return Account(id=account.id, roles=account.roles)

    def resolve(self, subject: str) -> Account | None:
        account = self._accounts.get(subject)
        if account is None:
            return None
        return Account(id=account.id, roles=account.roles)
