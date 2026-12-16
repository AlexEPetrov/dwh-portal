"""Canonical persistence for collection evidence and diagnostics."""
from __future__ import annotations
import datetime
import logging

from domains.catalog.models import DiscoveryDiagnostic, Relationship, RelationshipType
from domains.catalog.repositories.ports import PortalStore

logger = logging.getLogger(__name__)


def record_diagnostic(store: PortalStore, asset_id, now: datetime.datetime, payload: dict) -> None:
    store.add_diagnostic(DiscoveryDiagnostic(
        asset_id=asset_id, detected_at=now, severity="warning",
        code=str(payload.get("code") or "DIAGNOSTIC"),
        message=str(payload.get("message") or payload.get("code") or "diagnostic"),
        details=payload,
    ))


def record_relationship(store: PortalStore, provider: str, from_id, to_id,
                        rel_type: RelationshipType) -> None:
    store.upsert_relationship(Relationship(from_asset_id=from_id, to_asset_id=to_id,
        relationship_type=rel_type, source_provider=provider))


def log_analysis(name: str, module: str, *, refs, matched, diagnostics, elapsed_ms: float) -> None:
    codes = ", ".join(f"{d.get('code')}@{d.get('file', '?')}:{d.get('line', '?')}" for d in diagnostics[:12])
    logger.info("%s: module=%s targets=%d matched=%d diagnostics=%d elapsed_ms=%d%s", name, module,
                len(refs), len(matched), len(diagnostics), elapsed_ms,
                f" [{codes}]" if codes else "")
