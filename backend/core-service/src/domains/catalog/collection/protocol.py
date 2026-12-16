"""Single contract for all catalog collection stages."""
from __future__ import annotations

import datetime
from typing import Protocol

from domains.catalog.models import CollectionRun


class Collector(Protocol):
    name: str

    def collect(self, now: datetime.datetime | None = None) -> CollectionRun:
        """Materialize a collection stage and record its outcome."""
        ...
