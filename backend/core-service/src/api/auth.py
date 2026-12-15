from typing import Annotated, List, Literal

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field

from api.dependencies.security import Principal, create_session_cookie_value, get_principal
from domains.auth.runtime import get_identity_directory
from settings.auth import AuthSettings

auth_router = APIRouter(prefix="/api/auth", tags=["auth"])


class LoginRequest(BaseModel):
    username: str = Field(..., min_length=1)
    password: str = Field(..., min_length=1)


class AuthUser(BaseModel):
    """Session principal without personal data fields."""

    id: str
    roles: List[str] = Field(default_factory=list)


class AuthSessionResponse(BaseModel):
    is_authenticated: bool
    auth_type: str | None = None
    user: AuthUser | None = None


def _cookie_name() -> str:
    return AuthSettings().session_cookie_name


def _cookie_secure() -> bool:
    return AuthSettings().session_secure_cookie


def _cookie_samesite() -> Literal["lax", "strict", "none"]:
    value = AuthSettings().session_samesite.lower()
    if value in {"lax", "strict", "none"}:
        return value  # type: ignore[return-value]
    return "lax"


@auth_router.post("/login", response_model=AuthSessionResponse)
def login(request: LoginRequest, response: Response) -> AuthSessionResponse:
    account = get_identity_directory().authenticate(request.username, request.password)
    if account is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid credentials")

    settings = AuthSettings()
    cookie_value = create_session_cookie_value(subject=account.id)
    response.set_cookie(
        key=_cookie_name(),
        value=cookie_value,
        httponly=True,
        secure=_cookie_secure(),
        samesite=_cookie_samesite(),
        max_age=settings.session_ttl_seconds,
        path="/",
    )
    return AuthSessionResponse(
        is_authenticated=True,
        auth_type="session",
        user=AuthUser(id=account.id, roles=list(account.roles)),
    )


@auth_router.post("/logout", response_model=AuthSessionResponse)
def logout(response: Response) -> AuthSessionResponse:
    response.delete_cookie(key=_cookie_name(), path="/")
    return AuthSessionResponse(is_authenticated=False)


@auth_router.get("/session", response_model=AuthSessionResponse)
def get_session(principal: Annotated[Principal, Depends(get_principal)]) -> AuthSessionResponse:
    if principal.auth_type == "api_key":
        return AuthSessionResponse(
            is_authenticated=True,
            auth_type="api_key",
            user=AuthUser(id="service", roles=["service"]),
        )

    return AuthSessionResponse(
        is_authenticated=True,
        auth_type="session",
        user=AuthUser(id=principal.subject, roles=list(principal.roles)),
    )
