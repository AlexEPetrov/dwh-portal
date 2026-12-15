from fastapi import FastAPI

from api.dependencies.security import Principal, get_principal


def bypass_portal_auth(app: FastAPI) -> None:
    """Allow catalog unit tests to focus on domain behavior, not auth wiring."""
    app.dependency_overrides[get_principal] = lambda: Principal(
        auth_type="api_key",
        subject="service",
        roles=("service",),
    )
